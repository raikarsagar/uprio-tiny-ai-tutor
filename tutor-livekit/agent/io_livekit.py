"""Adapter: the controller's `io` on top of LiveKit. Speech goes through session.say, slides through RPC to the browser."""
import asyncio
import json
import time

from .llm_stream import stream_answer


class _Handle:
    def __init__(self, stop=None, abort=None):
        self._stop, self._abort = stop, abort

    def stop(self):
        if self._stop:
            self._stop()

    def abort(self):
        if self._abort:
            self._abort()


class LiveKitIO:
    def __init__(self, session, room, student_identity: str, metrics, log_fn=None):
        self.session, self.room, self.student, self.metrics = session, room, student_identity, metrics
        self.loop = asyncio.get_running_loop()
        self.timers: dict[str, asyncio.TimerHandle] = {}
        self.vision = None
        self._pending = None  # the speech waiting for its "first audio" signal
        self.tts_chars = 0
        self.closed = False  # the student left: stop speaking into a dead session
        self._rpc_q: asyncio.Queue = asyncio.Queue()
        self._rpc_task = self.loop.create_task(self._rpc_worker())

    # ---- RPC to the browser, strictly in order ----
    def rpc(self, method: str, payload: dict):
        self._rpc_q.put_nowait((method, payload))

    async def _rpc_worker(self):
        while True:
            method, payload = await self._rpc_q.get()
            try:
                await self.room.local_participant.perform_rpc(
                    destination_identity=self.student, method=method, payload=json.dumps(payload), response_timeout=2.0)
            except Exception as e:  # noqa: BLE001 - a missed UI update must never break the lesson
                self.metrics.event("rpc_failed", method=method, error=str(e)[:80])

    # ---- io interface ----
    def now(self) -> float:
        return time.monotonic() * 1000

    def set_timer(self, name: str, ms: float, fn):
        self.clear_timer(name)
        self.timers[name] = self.loop.call_later(ms / 1000, fn)

    def clear_timer(self, name: str):
        t = self.timers.pop(name, None)
        if t:
            t.cancel()

    def speak(self, text: str, cache_key=None, on_start=None, on_end=None):
        if self.closed:
            return _Handle()
        try:
            # in the chat context so LiveKit's end-of-turn model sees the tutor's question (the session LLM itself is never used)
            handle = self.session.say(text, allow_interruptions=True, add_to_chat_ctx=True)
        except RuntimeError as e:  # session already closed
            self.closed = True
            self.metrics.event("session_closed_while_speaking", error=str(e)[:80])
            return _Handle()
        self.tts_chars += len(text)
        st = {"on_start": on_start, "started": False, "stopped": False}
        self._pending = st
        self.rpc("ui.caption", {"who": "tutor", "text": text})

        async def watch():
            try:
                await handle.wait_for_playout()
            except asyncio.CancelledError:
                return
            except Exception:  # noqa: BLE001
                pass
            if st["stopped"]:
                return
            if not st["started"]:  # no "speaking" state change seen: report the start no later than the end
                self._fire_start(st)
            if on_end:
                on_end()

        task = self.loop.create_task(watch())

        def stop():
            st["stopped"] = True
            task.cancel()
            handle.interrupt(force=True)

        return _Handle(stop=stop)

    def _fire_start(self, st):
        st["started"] = True
        if st["on_start"]:
            n = self.now()
            st["on_start"]({"t_tts_first_audio": n, "t_playback_start": n})

    def on_agent_state(self, new_state: str):
        """LiveKit raises 'speaking' when the first audio frame goes out: our "playback started" signal."""
        st = self._pending
        if new_state == "speaking" and st and not st["started"] and not st["stopped"]:
            self._fire_start(st)

    def stop_audio(self):
        pass  # handle.stop() already interrupted the speech

    def llm_answer(self, req, on_first_token=None, on_sentence=None, on_done=None, on_error=None):
        def usage(u):
            self.metrics.post({"usage": "llm", **{k: v for k, v in u.items() if isinstance(v, (int, float))}})

        task = self.loop.create_task(stream_answer(req, on_first_token, on_sentence, on_done, on_error, on_usage=usage))
        return _Handle(abort=task.cancel)

    def deck_show(self, i, reveal_all=False, reveal=()):
        self.rpc("deck.show", {"i": i, "revealAll": reveal_all, "reveal": list(reveal)})

    def deck_reveal(self, el_id):
        self.rpc("deck.reveal", {"id": el_id})

    def nod_arm(self):
        if self.vision:
            self.vision.nod.arm()

    def nod_disarm(self):
        if self.vision:
            self.vision.nod.disarm()

    def log(self, event, **d):
        self.metrics.event(event, **d)  # includes each "turn" (transcript + intent): the processing log
        self.rpc("ui.log", {"line": f"{event} {json.dumps(d, default=str)[:100]}"})

    def metric(self, rec):
        self.metrics.turn(rec)
        self.rpc("ui.log", {"line": f"latency {rec['kind']} {rec['latency_ms']} ms (median {self.metrics.median_latency()})"})
