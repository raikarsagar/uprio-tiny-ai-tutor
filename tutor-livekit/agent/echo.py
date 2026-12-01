"""Self-transcript filter: is this text the tutor's own voice coming back through the mic? Port of echo.js."""
import re

from .config import CFG

ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
        "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"]
TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]


def _int_to_words(n: int) -> str:
    if n < 20:
        return ONES[n]
    if n < 100:
        return TENS[n // 10] + (" " + ONES[n % 10] if n % 10 else "")
    if n < 1000:
        return ONES[n // 100] + " hundred" + (" " + _int_to_words(n % 100) if n % 100 else "")
    return str(n)


def to_words(text: str) -> list[str]:
    t = str(text).lower().replace("%", " percent ").replace("-", " ")
    t = re.sub(r"(\d+)\.(\d+)", lambda m: f"{_int_to_words(int(m[1]))} point {' '.join(ONES[int(d)] for d in m[2])}", t)
    t = re.sub(r"\d+", lambda m: _int_to_words(int(m[0])), t)
    t = re.sub(r"[^a-z\s']", " ", t)
    return [w for w in re.sub(r"\s+", " ", t).strip().split(" ") if w]


def _longest_run(a: list[str], b: list[str]) -> int:
    best, prev = 0, [0] * (len(b) + 1)
    for i in range(1, len(a) + 1):
        diag = 0
        for j in range(1, len(b) + 1):
            tmp = prev[j]
            prev[j] = diag + 1 if a[i - 1] == b[j - 1] else 0
            best = max(best, prev[j])
            diag = tmp
    return best


def is_echo(incoming: str, tutor_texts: list[str], cfg=CFG) -> dict:
    inc = to_words(incoming)
    if not inc:
        return {"echo": False, "run": 0, "ratio": 0.0}
    run = max((_longest_run(inc, to_words(t)) for t in tutor_texts if t), default=0)
    ratio = run / len(inc)
    return {"echo": run >= cfg.ECHO_MIN_RUN and ratio >= cfg.ECHO_SIMILARITY, "run": run, "ratio": ratio}
