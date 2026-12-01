"""Setup C: a LiveKit voice agent that teaches the three slides.

STT (Deepgram nova-3) -> our lesson controller -> TTS (Deepgram Aura-2). The controller is the same state machine as Setup A.
The session's own LLM reply is always suppressed (StopResponse); the controller asks OpenRouter itself, only for doubts.
LiveKit supplies the transport (WebRTC echo cancellation), STT/TTS plugins, the end-of-turn model, and RPC to the page.
"""
import asyncio
import json
import logging
import os
import pathlib
import time

from dotenv import load_dotenv

ROOT = pathlib.Path(__file__).resolve().parents[2]
load_dotenv(ROOT / ".env")

from livekit import agents, rtc  # noqa: E402
from livekit.agents import Agent, AgentServer, AgentSession, JobContext, TurnHandlingOptions, room_io  # noqa: E402
from livekit.agents.llm import StopResponse  # noqa: E402
from livekit.plugins import deepgram, openai, silero  # noqa: E402
from livekit.plugins.turn_detector.multilingual import MultilingualModel  # noqa: E402

from .config import CFG  # noqa: E402
from .controller import TutorController  # noqa: E402
from .intents import Router  # noqa: E402
from .io_livekit import LiveKitIO  # noqa: E402
from .metrics import Metrics  # noqa: E402
from .vision import VisionTask  # noqa: E402

log = logging.getLogger("tutor")
server = AgentServer()


@server.rtc_session()  # no agent_name: dispatched automatically to every new room
async def entry(ctx: JobContext):
    await ctx.connect()
    student = await ctx.wait_for_participant()
    lite = os.environ.get("LITE") == "1"
    metrics = Metrics({"lite": lite})
    lesson = json.loads((ROOT / "web/deck/lesson.json").read_text())
    router = Router(json.loads((ROOT / "shared/intents.json").read_text()))

    session = AgentSession(
        stt=deepgram.STT(model="nova-3", language="en-US", interim_results=True, punctuate=True, smart_format=True, endpointing_ms=300),
        llm=openai.LLM.with_openrouter(model=os.environ.get("LLM_MODEL", "google/gemini-2.5-flash-lite"), app_name="uprio-tiny-tutor"),
        tts=deepgram.TTS(model="aura-2-thalia-en"),
        vad=silero.VAD.load(),
        turn_handling=TurnHandlingOptions(
            turn_detection=MultilingualModel(),
            endpointing={"mode": "fixed", "min_delay": 0.5, "max_delay": 3.0},
            # The controller owns interruption policy (same echo guard and word gate as Setup A), so the two setups are comparable.
            interruption={"enabled": False},
            preemptive_generation={"enabled": False},
        ),
    )
    io = LiveKitIO(session, ctx.room, student.identity, metrics)
    ctl = TutorController(lesson, router, io, CFG)
    last_user_stop = {"t": None}

    class TutorAgent(Agent):
        async def on_user_turn_completed(self, turn_ctx, new_message):
            text = (new_message.text_content or "").strip()
            if text:
                meta = {"t_speech_end": last_user_stop["t"], "src": "livekit_user_state"} if last_user_stop["t"] else {}
                ctl.on_final_turn(text, meta)
            raise StopResponse()  # never let the framework reply; the controller decides

    @session.on("user_state_changed")
    def _user_state(ev):
        if ev.new_state == "speaking":
            ctl.on_speech_started()
        if ev.old_state == "speaking" and ev.new_state != "speaking":
            # LiveKit raises this event after its silence hangover; speech_timestamp is the backdated boundary of the speech itself
            ts = ev.speech_timestamp if ev.speech_timestamp is not None else ev.created_at
            last_user_stop["t"] = io.now() - (time.time() - ts) * 1000

    @session.on("user_input_transcribed")
    def _transcribed(ev):
        ctl.on_interim(ev.transcript)
        io.rpc("ui.caption", {"who": "you", "text": ev.transcript, "dim": not ev.is_final})

    def on_left(participant, *_):
        if participant.identity == student.identity and not io.closed:
            io.closed = True
            metrics.event("student_left")
            ctl.pause()  # stops the audio and every timer; nothing more is spoken

    ctx.room.on("participant_disconnected", on_left)

    @session.on("agent_state_changed")
    def _agent_state(ev):
        io.on_agent_state(ev.new_state)

    # ---- gestures from the student's camera ----
    def on_gesture(kind, meta):
        onset = round(meta["t"] - meta["onset"]) if meta.get("onset") is not None else None  # gesture started -> recognised
        metrics.event({"nod": "nod_fired", "nod_unarmed": "nod_unarmed", "hand_raise": "hand_fired"}[kind], onset_to_detect_ms=onset)
        ctl.on_gesture(kind, meta)

    last_dbg = {"t": 0.0, "stats": 0.0}

    def on_debug(stats):
        stats = {**stats, "state": ctl.state, "median_ms": metrics.median_latency(), "echo_dropped": ctl.stats["echoDropped"], "barge_ins": ctl.stats["bargeIns"]}
        if time.monotonic() - last_dbg["stats"] >= 5:
            last_dbg["stats"] = time.monotonic()
            metrics.event("vision_stats", fps=stats["fps"], ms=stats["ms"], frames_seen=stats["frames_seen"], frames_processed=stats["frames_processed"], dropped_busy=stats["dropped_busy"])
        if time.monotonic() - last_dbg["t"] >= 0.2:  # at most 5 per second
            last_dbg["t"] = time.monotonic()
            io.rpc("ui.debug", stats)

    vision = VisionTask(on_gesture, on_debug, lambda e, **d: metrics.event(e, **d), lite=lite)
    io.vision = vision
    asyncio.get_running_loop().run_in_executor(vision.executor, vision._init_models)  # load the models now: the first call takes ~8 s

    def attach_video(track, *_):
        if track.kind == rtc.TrackKind.KIND_VIDEO and not getattr(vision, "_task", None):
            vision.attach(track)

    ctx.room.on("track_subscribed", attach_video)
    for p in ctx.room.remote_participants.values():
        for pub in p.track_publications.values():
            if pub.track:
                attach_video(pub.track)

    await session.start(agent=TutorAgent(instructions="The lesson controller speaks; this prompt is not used."), room=ctx.room,
                        room_options=room_io.RoomOptions(video_input=False))

    started = {"v": False}

    async def rpc_ready(data: rtc.RpcInvocationData) -> str:
        if not started["v"]:  # the page has its handlers registered and its audio element attached
            started["v"] = True
            metrics.event("session_start")
            ctl.start()
        return "ok"

    async def rpc_pause(data: rtc.RpcInvocationData) -> str:
        ctl.pause()
        return "ok"

    async def rpc_resume(data: rtc.RpcInvocationData) -> str:
        ctl.unpause()
        return "ok"

    lp = ctx.room.local_participant
    lp.register_rpc_method("ready", rpc_ready)
    lp.register_rpc_method("pause", rpc_pause)
    lp.register_rpc_method("resume", rpc_resume)

    async def usage():
        metrics.post({"usage": "session", "tts_chars": io.tts_chars, "session_s": round(time.monotonic() - t_start)})
        metrics.event("session_end")

    t_start = time.monotonic()
    ctx.add_shutdown_callback(usage)


if __name__ == "__main__":
    agents.cli.run_app(server)
