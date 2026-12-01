// Camera -> MediaPipe Face + Pose (lite) -> gesture detectors. Throttled and adaptive so it stays light on a weak laptop.
import { CFG } from "./config.js";
import { FrameGate, HandRaiseDetector, NodDetector } from "./gesture-logic.js";

const VER = "1.2.3"; // @mediapipe/tasks-vision, pinned
const CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VER}`;
const FACE = { forehead: 10, chin: 152, nose: 1, eyeL: 33, eyeR: 263 };
const POSE = { nose: 0, wristL: 15, wristR: 16 };

export class Vision {
  constructor({ video, overlay, onGesture, onFrame, log = () => {}, lite = false }) {
    Object.assign(this, { video, overlay, onGesture, onFrame, log, lite });
    this.hand = new HandRaiseDetector(); this.nod = new NodDetector();
    this.targetFps = lite ? 8 : CFG.VISION_FPS; this.fps = this.targetFps; this.gate = new FrameGate(this.fps); this.width = lite ? 256 : CFG.VISION_WIDTH;
    this.msRing = []; this.lastRun = 0; this.lastTs = 0; this.stats = { fps: 0, ms: 0, delegate: "?" };
    this.handUp = false;
  }

  async start() {
    this.video.srcObject = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480, frameRate: 30 } });
    await this.video.play();
    const { FilesetResolver, FaceLandmarker, PoseLandmarker } = await import(`${CDN}/vision_bundle.mjs`);
    const fileset = await FilesetResolver.forVisionTasks(`${CDN}/wasm`);
    const make = async (delegate) => {
      const base = (path) => ({ modelAssetPath: path, delegate });
      return Promise.all([
        FaceLandmarker.createFromOptions(fileset, { baseOptions: base("/models/face_landmarker.task"), runningMode: "VIDEO", numFaces: 1 }),
        PoseLandmarker.createFromOptions(fileset, { baseOptions: base("/models/pose_landmarker_lite.task"), runningMode: "VIDEO", numPoses: 1 }),
      ]);
    };
    try { [this.face, this.pose] = await make("GPU"); this.stats.delegate = "GPU"; }
    catch (e) { this.log("vision_gpu_failed", { error: String(e).slice(0, 80) }); [this.face, this.pose] = await make("CPU"); this.stats.delegate = "CPU"; }

    this.canvas = document.createElement("canvas");
    this.canvas.width = this.width; this.canvas.height = Math.round((this.width * this.video.videoHeight) / this.video.videoWidth) || Math.round(this.width * 0.75);
    this.ctx2d = this.canvas.getContext("2d", { willReadFrequently: false });
    this._loop();
    return this.stats;
  }

  _loop() {
    const tick = (now) => {
      if (this.video.readyState >= 2 && this.gate.ready(now)) { this.lastRun = now; this._process(now); }
      (this.video.requestVideoFrameCallback ? this.video.requestVideoFrameCallback.bind(this.video) : requestAnimationFrame)(tick);
    };
    tick(performance.now());
  }

  _process(now) {
    const t0 = performance.now();
    const { canvas: c, ctx2d } = this;
    ctx2d.drawImage(this.video, 0, 0, c.width, c.height);
    const ts = Math.max(this.lastTs + 1, Math.round(now)); this.lastTs = ts; // MediaPipe needs strictly increasing timestamps
    let f, p;
    try { f = this.face.detectForVideo(c, ts); p = this.pose.detectForVideo(c, ts); } catch (e) { this.log("vision_error", { error: String(e).slice(0, 80) }); return; }
    const t = performance.now(), W = c.width, H = c.height;

    // --- hand raise from pose ---
    const pl = p.landmarks?.[0];
    let handEvt = null;
    if (pl) {
      const nose = pl[POSE.nose], wrists = [pl[POSE.wristL], pl[POSE.wristR]].map((w) => ({ y: w.y, visibility: w.visibility }));
      handEvt = this.hand.push({ t, wrists, nose: { y: nose.y } });
      this.handUp = wrists.some((w) => (w.visibility ?? 1) >= 0.5 && w.y < nose.y - CFG.HAND_Y_MARGIN);
    } else this.handUp = false;

    // --- nod from face (pixel units, so the 4:3 frame does not skew pitch vs yaw) ---
    const fl = f.faceLandmarks?.[0]; let nodEvt = null, delta = 0, yaw = 0;
    if (fl) {
      const P = (i) => ({ x: fl[i].x * W, y: fl[i].y * H });
      const nose = P(FACE.nose), fh = P(FACE.forehead), ch = P(FACE.chin), eL = P(FACE.eyeL), eR = P(FACE.eyeR);
      const faceH = Math.hypot(fh.x - ch.x, fh.y - ch.y) || 1, eyeW = Math.hypot(eL.x - eR.x, eL.y - eR.y) || 1;
      const pitch = (nose.y - (eL.y + eR.y) / 2) / faceH;
      yaw = (nose.x - (eL.x + eR.x) / 2) / eyeW;
      nodEvt = this.nod.push({ t, pitch, yaw, facePresent: true }); delta = this.nod.lastDelta;
    } else nodEvt = this.nod.push({ t, pitch: 0, yaw: 0, facePresent: false });

    if (handEvt) this.onGesture("hand_raise", { t, onset: this.hand.lastOnset });
    if (nodEvt) this.onGesture(nodEvt, { t, onset: this.nod.lastOnset }); // "nod" (armed) or "nod_unarmed"
    this._adapt(t - t0, t);
    this._draw(pl, fl);
    this.onFrame?.({ delta, yaw, handUp: this.handUp, armed: this.nod.armed, ...this.stats, nodUnarmed: this.nod.unarmedCount });
  }

  // Keep vision at a target share of one core. Skip warm-up frames (model load makes the first ones very slow), cut the frame rate
  // to what fits the target when over the cap, and raise it again after a stretch of headroom.
  _adapt(ms, now) {
    this.frames = (this.frames || 0) + 1; this.total = (this.total || 0) + 1;
    if (!this._fpsT) this._fpsT = now;
    if (now - this._fpsT >= 1000) { this.stats.fps = this.frames; this.frames = 0; this._fpsT = now; }
    if (this.total <= CFG.VISION_WARMUP_FRAMES) return;
    this.msRing.push(ms); if (this.msRing.length > 30) this.msRing.shift();
    const avg = this.msRing.reduce((a, b) => a + b, 0) / this.msRing.length;
    this.stats.ms = Math.round(avg);
    if (this.msRing.length < 30) return;
    const load = (avg * this.fps) / 1000;
    if (load > CFG.VISION_MAX_LOAD && this.fps > CFG.VISION_MIN_FPS) {
      this.fps = Math.max(CFG.VISION_MIN_FPS, Math.min(this.fps - 1, Math.floor((CFG.VISION_TARGET_LOAD * 1000) / avg))); this.gate.setFps(this.fps);
      this.msRing = []; this.headroom = 0; this.log("vision_fps_change", { fps: this.fps, avg_ms: Math.round(avg), dir: "down" });
    } else if (load < CFG.VISION_TARGET_LOAD * 0.7 && this.fps < this.targetFps) {
      if (++this.headroom >= 60) { this.fps = Math.min(this.targetFps, this.fps + 2); this.gate.setFps(this.fps); this.headroom = 0; this.msRing = []; this.log("vision_fps_change", { fps: this.fps, avg_ms: Math.round(avg), dir: "up" }); }
    } else this.headroom = 0;
  }

  _draw(pl, fl) {
    const o = this.overlay; if (!o) return;
    if (o.width !== o.clientWidth) { o.width = o.clientWidth; o.height = o.clientHeight; }
    const g = o.getContext("2d"); g.clearRect(0, 0, o.width, o.height);
    const dot = (l, col) => { g.fillStyle = col; g.beginPath(); g.arc(l.x * o.width, l.y * o.height, 4, 0, 7); g.fill(); };
    if (fl) [FACE.nose, FACE.eyeL, FACE.eyeR, FACE.forehead, FACE.chin].forEach((i) => dot(fl[i], "#3c3"));
    if (pl) [POSE.wristL, POSE.wristR].forEach((i) => dot(pl[i], this.handUp ? "#f33" : "#fa0"));
  }
}
