// Self-transcript filter: is this text the tutor's own voice coming back through the mic?
// Real echo is a contiguous fragment of the tutor's line; a student question that reuses a few of its words is not.
import { CFG } from "./config.js";

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function intToWords(n) {
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? " " + ONES[n % 10] : "");
  if (n < 1000) return ONES[Math.floor(n / 100)] + " hundred" + (n % 100 ? " " + intToWords(n % 100) : "");
  return String(n);
}

export function toWords(text) {
  let t = String(text).toLowerCase().replace(/%/g, " percent ").replace(/-/g, " ");
  t = t.replace(/(\d+)\.(\d+)/g, (_, a, b) => `${intToWords(+a)} point ${[...b].map((d) => ONES[+d]).join(" ")}`);
  t = t.replace(/\d+/g, (m) => intToWords(+m));
  return t.replace(/[^a-z\s']/g, " ").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
}

function longestRun(a, b) {
  let best = 0;
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diagPrev = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = a[i - 1] === b[j - 1] ? diagPrev + 1 : 0;
      if (prev[j] > best) best = prev[j];
      diagPrev = tmp;
    }
  }
  return best;
}

// tutorTexts: the current utterance and the previous one.
export function isEcho(incoming, tutorTexts, cfg = CFG) {
  const inc = toWords(incoming);
  if (!inc.length) return { echo: false, run: 0, ratio: 0 };
  let run = 0;
  for (const t of tutorTexts) if (t) run = Math.max(run, longestRun(inc, toWords(t)));
  const ratio = run / inc.length;
  return { echo: run >= cfg.ECHO_MIN_RUN && ratio >= cfg.ECHO_SIMILARITY, run, ratio };
}
