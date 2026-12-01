// Rule-based intent routing (plan/00-overview.md section 4). The LLM is only used for `ask`.
export function normalize(t) {
  return String(t).toLowerCase().replace(/[^a-z0-9'\s]/g, " ").replace(/\s+/g, " ").trim();
}

export function createRouter(cfg) {
  const re = (k) => new RegExp(cfg[k], "i");
  const R = {
    filler: re("filler_only"), repeat: re("repeat"), goBack: re("go_back"), next: re("next"), yes: re("yes"), no: re("no"),
    giveup: re("giveup"), slideFirst: re("slide_first"), slideNum: re("slide_number"), slideLast: re("slide_last"), trailEnd: re("trailing_end"), trailRaw: re("trailing_raw"), qword: re("question_words"), number: re("number"),
  };
  const inState = (k, state) => cfg.states[k].includes(state);

  function isTrailing(raw) {
    return R.trailRaw.test(raw) || R.trailEnd.test(normalize(raw));
  }

  // -> { intent } where intent is one of:
  // empty | filler_only | repeat | go_back | next | yes | no | answer_correct | answer_giveup | trailing | answer_wrong | ask | unknown
  function route(raw, state, step) {
    const n = normalize(raw);
    if (!n) return { intent: "empty" };
    if (R.filler.test(n)) return { intent: "filler_only" };
    if (R.repeat.test(n)) return { intent: "repeat" };
    if (R.goBack.test(n)) return { intent: "go_back" };
    if (inState("next", state) && R.next.test(n)) return { intent: "next" };
    if (state === "AWAITING_YESNO") {
      // "No. Wait. I think..." trails off: a hesitation, not an answer, unless the yes/no phrase ends it ("I think so")
      const endsWith = (re) => { const all = [...n.matchAll(new RegExp(re.source, "gi"))]; const m = all.at(-1); return !!m && m.index + m[0].length === n.length; };
      if (isTrailing(raw) && !endsWith(R.yes) && !endsWith(R.no)) return { intent: "trailing" };
      if (R.no.test(n)) return { intent: "no" }; // "no, not yet" must not read as yes
      if (R.yes.test(n)) return { intent: "yes" };
    }
    if (state === "AWAITING_ANSWER") {
      const acc = step?.accept ? new RegExp(step.accept, step.acceptFlags || "i") : null;
      if (acc && acc.test(n)) return { intent: "answer_correct" };
      if (R.giveup.test(n)) return { intent: "answer_giveup" };
    }
    if (isTrailing(raw)) return { intent: "trailing" };
    if (state === "AWAITING_ANSWER" && R.number.test(n)) return { intent: "answer_wrong" };
    if (n.split(" ").length >= 2 || R.qword.test(n)) return { intent: "ask" };
    return { intent: "unknown" };
  }

  // Which slide a go-back asks for: {to: index} | {last: true} ("the last slide", ambiguous) | {previous: true}
  const NUM = { one: 1, two: 2, three: 3, 1: 1, 2: 2, 3: 3 };
  function slideTarget(raw) {
    const n = normalize(raw);
    if (R.slideFirst.test(n)) return { to: 0 };
    const m = R.slideNum.exec(n);
    if (m) return { to: NUM[m[1]] - 1 };
    if (R.slideLast.test(n)) return { last: true };
    return { previous: true };
  }

  return { route, isTrailing, slideTarget };
}

export async function loadRouter(url = "/shared/intents.json") {
  return createRouter(await (await fetch(url)).json());
}
