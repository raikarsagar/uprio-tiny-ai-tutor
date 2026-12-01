"""Server-side gestures: the student's camera track -> MediaPipe (Face + Pose lite) in ONE worker thread -> gesture_logic.

Never runs MediaPipe on the event loop (that would stall the audio). Only the newest frame is kept; if the worker is
busy the frame is dropped, never queued. Same maths and frame-rate rule as tutor-browser/public/js/vision.js.
"""
import asyncio
import math
import pathlib
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np

from .config import CFG
from .gesture_logic import FrameGate, HandRaiseDetector, NodDetector

ROOT = pathlib.Path(__file__).resolve().parents[2]
FACE = dict(forehead=10, chin=152, nose=1, eye_l=33, eye_r=263)
POSE = dict(nose=0, wrist_l=15, wrist_r=16)


class VisionTask:
    def __init__(self, on_gesture, on_debug, log, lite: bool = False):
        self.on_gesture, self.on_debug, self.log = on_gesture, on_debug, log
        self.hand, self.nod = HandRaiseDetector(), NodDetector()
        self.target_fps = 8 if lite else CFG.VISION_FPS
        self.fps = self.target_fps
        self.gate = FrameGate(self.fps)
        self.width = 256 if lite else CFG.VISION_WIDTH
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mediapipe")
        self.face = self.pose = None
        self.busy = False
        self.last_run, self.last_ts = 0.0, 0
        self.ms_ring: list[float] = []
        self.total = self.headroom = 0
        self.stats = {"fps": 0, "ms": 0, "frames_seen": 0, "frames_processed": 0, "dropped_busy": 0}
        self._sec_start, self._sec_n = time.monotonic(), 0
        self.hand_up = False
        self._task = None

    def attach(self, track):
        from livekit import rtc

        self._stream = rtc.VideoStream(track, format=rtc.VideoBufferType.RGB24)
        self._task = asyncio.get_running_loop().create_task(self._reader())

    async def _reader(self):
        loop = asyncio.get_running_loop()
        async for ev in self._stream:
            self.stats["frames_seen"] += 1
            now = time.monotonic() * 1000
            if not self.gate.ready(now):
                continue
            if self.busy:
                self.stats["dropped_busy"] += 1
                continue
            self.last_run, self.busy = now, True
            frame = ev.frame
            arr = np.frombuffer(frame.data, dtype=np.uint8).reshape(frame.height, frame.width, 3).copy()
            loop.create_task(self._process(arr, now))

    # ---- worker thread ----
    def _init_models(self):
        import mediapipe as mp

        BaseOptions, V = mp.tasks.BaseOptions, mp.tasks.vision
        self.mp = mp
        self.face = V.FaceLandmarker.create_from_options(V.FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(ROOT / "models/face_landmarker.task")), running_mode=V.RunningMode.VIDEO, num_faces=1))
        self.pose = V.PoseLandmarker.create_from_options(V.PoseLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(ROOT / "models/pose_landmarker_lite.task")), running_mode=V.RunningMode.VIDEO, num_poses=1))

    def _infer(self, arr: np.ndarray):
        import cv2

        if self.face is None:
            self._init_models()
        h, w = arr.shape[:2]
        if w > self.width:
            arr = cv2.resize(arr, (self.width, round(h * self.width / w)), interpolation=cv2.INTER_AREA)
            h, w = arr.shape[:2]
        self.last_ts = max(self.last_ts + 1, int(time.monotonic() * 1000))  # strictly increasing
        img = self.mp.Image(image_format=self.mp.ImageFormat.SRGB, data=np.ascontiguousarray(arr))
        f = self.face.detect_for_video(img, self.last_ts)
        p = self.pose.detect_for_video(img, self.last_ts)
        out = {"pose": None, "face": None}
        if p.pose_landmarks:
            pl = p.pose_landmarks[0]
            out["pose"] = {"nose_y": pl[POSE["nose"]].y, "wrists": [{"y": pl[i].y, "visibility": pl[i].visibility} for i in (POSE["wrist_l"], POSE["wrist_r"])]}
        if f.face_landmarks:
            fl = f.face_landmarks[0]
            P = lambda i: (fl[i].x * w, fl[i].y * h)  # pixel units, so the aspect ratio does not skew pitch against yaw
            nose, fh, ch, el, er = (P(FACE[k]) for k in ("nose", "forehead", "chin", "eye_l", "eye_r"))
            face_h = math.hypot(fh[0] - ch[0], fh[1] - ch[1]) or 1.0
            eye_w = math.hypot(el[0] - er[0], el[1] - er[1]) or 1.0
            out["face"] = {"pitch": (nose[1] - (el[1] + er[1]) / 2) / face_h, "yaw": (nose[0] - (el[0] + er[0]) / 2) / eye_w}
        return out

    # ---- event loop ----
    async def _process(self, arr: np.ndarray, t: float):
        t0 = time.monotonic()
        try:
            res = await asyncio.get_running_loop().run_in_executor(self.executor, self._infer, arr)
        except Exception as e:  # noqa: BLE001
            self.log("vision_error", error=str(e)[:100])
            self.busy = False
            return
        ms = (time.monotonic() - t0) * 1000
        self.busy = False
        self.stats["frames_processed"] += 1
        hand_evt = nod_evt = None
        delta = 0.0
        if res["pose"]:
            wr, ny = res["pose"]["wrists"], res["pose"]["nose_y"]
            hand_evt = self.hand.push(t, wr, {"y": ny})
            self.hand_up = any(w["visibility"] >= 0.5 and w["y"] < ny - CFG.HAND_Y_MARGIN for w in wr)
        else:
            self.hand_up = False
        if res["face"]:
            nod_evt = self.nod.push(t, res["face"]["pitch"], res["face"]["yaw"], True)
            delta = self.nod.last_delta
        else:
            nod_evt = self.nod.push(t, 0.0, 0.0, False)
        if hand_evt:
            self.on_gesture("hand_raise", {"t": t, "onset": self.hand.last_onset})
        if nod_evt:
            self.on_gesture(nod_evt, {"t": t, "onset": self.nod.last_onset})
        self._adapt(ms)
        self.on_debug({"delta": round(delta, 4), "hand_up": self.hand_up, "armed": self.nod.armed, "nod_unarmed": self.nod.unarmed_count, **self.stats})

    def _adapt(self, ms: float):
        self.total += 1
        self._sec_n += 1
        if time.monotonic() - self._sec_start >= 1:
            self.stats["fps"], self._sec_n, self._sec_start = self._sec_n, 0, time.monotonic()
        if self.total <= CFG.VISION_WARMUP_FRAMES:
            return
        self.ms_ring = (self.ms_ring + [ms])[-30:]
        avg = sum(self.ms_ring) / len(self.ms_ring)
        self.stats["ms"] = round(avg)
        if len(self.ms_ring) < 30:
            return
        load = avg * self.fps / 1000
        if load > CFG.VISION_MAX_LOAD and self.fps > CFG.VISION_MIN_FPS:
            self.fps = max(CFG.VISION_MIN_FPS, min(self.fps - 1, int(CFG.VISION_TARGET_LOAD * 1000 / avg)))
            self.ms_ring, self.headroom = [], 0
            self.gate.set_fps(self.fps)
            self.log("vision_fps_change", fps=self.fps, avg_ms=round(avg), dir="down")
        elif load < CFG.VISION_TARGET_LOAD * 0.7 and self.fps < self.target_fps:
            self.headroom += 1
            if self.headroom >= 60:
                self.fps, self.headroom, self.ms_ring = min(self.target_fps, self.fps + 2), 0, []
                self.gate.set_fps(self.fps)
                self.log("vision_fps_change", fps=self.fps, avg_ms=round(avg), dir="up")
        else:
            self.headroom = 0
