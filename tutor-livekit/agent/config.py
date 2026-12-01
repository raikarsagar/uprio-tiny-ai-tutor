"""All tunables. Values must match tutor-browser/public/js/config.js so Setup A and Setup C behave the same."""
from types import SimpleNamespace

CFG = SimpleNamespace(
    # turn taking
    BARGE_MIN_WORDS=2,
    TRAIL_GRACE_MS=2500,
    SILENCE_AFTER_HINT_MS=8000,
    LISTEN_TIMEOUT_MS=8000,
    RESUME_DELAY_MS=1500,
    CHECKIN_REVISIT_MS=15000,
    PAUSE_GUARD_MS=4000,
    LLM_TIMEOUT_MS=6000,
    # echo guard
    ECHO_SIMILARITY=0.7,
    ECHO_MIN_RUN=3,
    ECHO_WINDOW_MS=1500,
    SPEECH_START_ECHO_MS=400,  # a "speech started" this soon after the tutor stops may be its own echo tail
    # hand raise
    HAND_Y_MARGIN=0.05,
    HAND_HOLD_MS=500,
    HAND_DOWN_MS=1000,
    # nod
    NOD_DOWN=0.022,
    NOD_RETURN_RATIO=0.5,
    NOD_MIN_MS=150,
    NOD_MAX_MS=1200,
    NOD_MAX_YAW=0.18,
    NOD_REFRACTORY_MS=1500,
    NOD_WINDOW_MS=1500,
    NOD_BASELINE_MS=2000,
    NOD_BASELINE_ALPHA=0.02,
    # vision
    VISION_FPS=12,
    VISION_MIN_FPS=5,
    VISION_WARMUP_FRAMES=30,
    VISION_MAX_LOAD=0.4,
    VISION_TARGET_LOAD=0.35,
    VISION_WIDTH=320,
    FIXED=dict(
        yesGoAhead="Yes? Go ahead.",
        takeYourTime="Take your time. What were you thinking?",
        noWorries="No worries, let's carry on.",
        firstSlide="We're already on the first slide.",
        sameSlide="We're on that slide right now.",
        llmFail="Hmm, let me think about that another way.",
    ),
)
