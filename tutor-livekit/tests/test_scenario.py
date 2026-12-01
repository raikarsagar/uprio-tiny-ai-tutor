"""The 8 video moments (shared/scenario.json) plus negative cases, through the Python controller."""
from agent.config import CFG
from .helpers import LESSON, Harness, read_json

S1, S2, S3 = (s["steps"] for s in LESSON["slides"])
QUESTION = next(s for s in S3 if s["type"] == "question")


def test_scenario_ids():
    assert [s["id"] for s in read_json("shared/scenario.json")] == ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "n1", "n2"]


def test_m1_silent_slide_one_then_timeout_moves_on():
    h = Harness(); h.ctl.start()
    assert h.run_until(lambda: h.ctl.state == "AWAITING_YESNO", 60000)
    assert h.texts() == [s["say"] for s in S1]
    assert h.nod_armed
    h.advance(S1[-1]["silenceMs"] + 100)
    assert h.speaking_now() == S1[-1]["onSilence"]["say"]
    assert h.run_until(lambda: h.speaking_now() == S2[0]["say"], 30000)
    assert any(s["i"] == 1 for s in h.shows)


def test_m2_interrupt_answers_then_resumes_interrupted_line():
    h = Harness(); h.ctl.start()
    assert h.play_to(S2[2]["say"]); h.advance(400)
    h.ctl.on_interim("wait why do we")
    assert h.stopped == 1 and h.active is None and h.ctl.state == "LISTENING"
    h.ctl.on_final_turn("Wait, why do we multiply by 25?")
    assert len(h.llm_calls) == 1 and "Trick 1" in h.llm_calls[0]["context"]
    assert h.run_until(lambda: h.texts().count(S2[2]["say"]) == 2, 20000)
    assert "latency_ms" in h.metrics[-1]


def test_m3_say_that_again_replays_answer_without_llm():
    h = Harness(); h.ctl.start(); h.play_to(S2[2]["say"]); h.advance(400)
    h.ctl.on_interim("wait why do we"); h.ctl.on_final_turn("Wait, why do we multiply by 25?")
    assert h.run_until(lambda: h.ctl.state == "LISTENING" and h.ctl.grace_resume, 20000)
    before = len(h.spoken)
    h.ctl.on_final_turn("Sorry, say that again.")
    assert len(h.llm_calls) == 1
    assert h.run_until(lambda: len(h.spoken) >= before + 2, 10000)
    assert h.texts()[before:before + 2] == ["Because four times twenty-five is one hundred.", "So we do the same to the top."]


def test_m4_off_topic_goes_to_llm_then_resumes():
    h = Harness(llm_answer=("I like stories about maths!", "Now back to our percentages.")); h.ctl.start()
    h.play_to(S2[1]["say"]); h.advance(300)
    h.ctl.on_interim("what's your favourite"); h.ctl.on_final_turn("What's your favourite movie?")
    assert len(h.llm_calls) == 1
    assert h.run_until(lambda: h.texts().count(S2[1]["say"]) == 2, 20000)


def _go_back(h):
    h.ctl.start(); h.play_to(S2[3]["say"]); h.advance(500)
    h.ctl.on_gesture("hand_raise")
    h.run_until(lambda: h.ctl.state == "LISTENING" and h.active is None, 5000)
    h.ctl.on_final_turn("Go back to the last slide.")


def test_m5_hand_raise_then_go_back():
    h = Harness(); h.ctl.start(); h.play_to(S2[3]["say"]); h.advance(500)
    h.ctl.on_gesture("hand_raise")
    assert h.stopped == 1 and h.speaking_now() == CFG.FIXED["yesGoAhead"]
    h.run_until(lambda: h.ctl.state == "LISTENING" and h.active is None, 5000)
    h.ctl.on_gesture("hand_raise")
    assert h.count("hand_raise") == 1  # a second raise while they have the turn is ignored
    h.ctl.on_final_turn("Go back to the last slide.")
    assert h.shows[-1]["i"] == 0 and h.shows[-1]["reveal_all"]
    assert h.run_until(lambda: h.ctl.state == "AWAITING_YESNO", 20000)
    assert LESSON["slides"][0]["recap"] in h.texts() and h.texts()[-1] == S1[-1]["say"] and h.nod_armed


def test_m6_nod_returns_to_saved_slide_two_position():
    h = Harness(); _go_back(h)
    assert h.run_until(lambda: h.ctl.state == "AWAITING_YESNO", 20000)
    h.ctl.on_gesture("nod")
    assert not h.nod_armed
    assert h.run_until(lambda: h.shows[-1]["i"] == 1, 10000)
    assert S2[0]["reveal"] in h.shows[-1]["reveal"] and S2[2]["reveal"] in h.shows[-1]["reveal"]
    assert h.run_until(lambda: h.speaking_now() == S2[3]["say"], 20000)


def test_m7_ten_seconds_silence_after_question():
    h = Harness(); h.ctl.start(); assert h.play_to(QUESTION["say"])
    assert h.run_until(lambda: h.ctl.state == "AWAITING_ANSWER", 20000)
    h.advance(QUESTION["silenceMs"] - 100); assert h.speaking_now() != QUESTION["hint"]
    h.advance(200); assert h.speaking_now() == QUESTION["hint"]
    assert h.run_until(lambda: h.ctl.state == "AWAITING_ANSWER" and h.active is None, 20000)
    h.advance(CFG.SILENCE_AFTER_HINT_MS + 100)
    assert h.speaking_now() == QUESTION["onGiveUp"] and "s3-answer" in h.revealed


def test_m8_trail_off_at_final_checkin_does_not_end_lesson():
    h = Harness(); h.ctl.start()
    assert h.play_to(S3[-1]["say"]) and h.run_until(lambda: h.ctl.state == "AWAITING_YESNO", 20000)
    h.advance(3000); h.ctl.on_interim("um wait"); h.ctl.on_final_turn("Um, wait, I think...")
    assert not h.llm_calls
    h.advance(2700)
    assert h.speaking_now() == CFG.FIXED["takeYourTime"] and h.ctl.state == "LISTENING"
    h.advance(3000)
    assert h.ctl.state != "ENDED" and not h.llm_calls


def test_n1_echo_of_tutor_does_not_barge_in():
    h = Harness(); h.ctl.start(); h.play_to(S2[2]["say"]); h.advance(400)
    h.ctl.on_interim("four times 25 is one hundred")
    assert h.stopped == 0 and h.ctl.stats["echoDropped"] == 1 and h.active
    h2 = Harness(); h2.ctl.start(); h2.play_to(S2[2]["say"]); h2.advance(400)
    h2.ctl.on_interim("Wait, why do we multiply by 25?")
    assert h2.stopped == 1 and h2.ctl.stats["echoDropped"] == 0


def test_n2_nod_when_unarmed_is_counted():
    h = Harness(); h.ctl.start(); h.play_to(S2[1]["say"]); h.advance(300)
    h.ctl.on_gesture("nod")
    assert h.ctl.stats["nodUnarmed"] == 1 and h.ctl.state == "PRESENTING" and h.stopped == 0


def test_pause_resume():
    h = Harness(); h.ctl.start(); h.play_to(S2[2]["say"]); h.advance(400)
    h.ctl.pause(); before = len(h.spoken)
    h.ctl.on_interim("wait why do we"); h.ctl.on_final_turn("Wait, why do we?"); h.ctl.on_gesture("hand_raise")
    h.advance(30000)
    assert h.ctl.state == "PAUSED" and len(h.spoken) == before and not h.llm_calls
    h.ctl.unpause()
    assert h.speaking_now() == S2[2]["say"]


def test_revisited_checkin_waits_long_enough_for_a_nod():
    h = Harness(); _go_back(h)
    assert h.run_until(lambda: h.ctl.state == "AWAITING_YESNO", 20000)
    h.advance(CFG.CHECKIN_REVISIT_MS - 1500)
    assert h.ctl.state == "AWAITING_YESNO"
    h.ctl.on_gesture("nod")
    assert h.run_until(lambda: h.shows[-1]["i"] == 1, 10000)


def test_stalled_llm_falls_back():
    h = Harness()
    h.llm_answer = lambda req, **kw: (h.llm_calls.append(req), type("H", (), {"abort": lambda s: None})())[1]
    h.ctl.start(); h.play_to(S2[1]["say"]); h.advance(300)
    h.ctl.on_interim("what is a quarter"); h.ctl.on_final_turn("what is a quarter")
    h.advance(CFG.LLM_TIMEOUT_MS + 50)
    assert h.speaking_now() == CFG.FIXED["llmFail"]
    assert h.run_until(lambda: h.texts().count(S2[1]["say"]) == 2, 20000)


def _jump_to_first(h):
    h.ctl.start()
    assert h.play_to(S3[2]["say"])
    h.advance(400)
    h.ctl.on_interim("go back to the first")
    h.ctl.on_final_turn("Go back to the first slide.")


def test_go_back_to_first_slide_from_slide_three():
    h = Harness(); _jump_to_first(h)
    assert h.shows[-1]["i"] == 0 and h.shows[-1]["reveal_all"]
    assert h.run_until(lambda: h.ctl.state == "AWAITING_YESNO", 20000)
    assert h.texts()[-1] == S1[-1]["say"]


def test_last_slide_after_go_back_returns_where_the_student_was():
    h = Harness(); _jump_to_first(h)
    assert h.run_until(lambda: h.ctl.state == "AWAITING_YESNO", 20000)
    h.ctl.on_final_turn("Let's go back to the last slide.")
    assert h.run_until(lambda: h.shows[-1]["i"] == 2, 10000)
    assert S3[0]["reveal"] in h.shows[-1]["reveal"]
    assert h.run_until(lambda: h.speaking_now() == S3[2]["say"], 20000)
    assert CFG.FIXED["firstSlide"] not in h.texts()


def test_yes_walks_forward_by_recaps():
    h = Harness(); _jump_to_first(h)
    assert h.run_until(lambda: h.ctl.state == "AWAITING_YESNO", 20000)
    h.ctl.on_final_turn("Yes.")
    assert h.run_until(lambda: LESSON["slides"][1]["recap"] in h.texts(), 20000)
    assert h.run_until(lambda: h.ctl.state == "AWAITING_YESNO", 20000)
    h.ctl.on_final_turn("Yes.")
    assert h.run_until(lambda: h.speaking_now() == S3[2]["say"], 20000)


def test_slide_two_target_and_nowhere_to_go():
    h = Harness(); h.ctl.start(); assert h.play_to(S3[1]["say"]); h.advance(300)
    h.ctl.on_interim("take me to slide"); h.ctl.on_final_turn("Take me to slide two.")
    assert h.shows[-1]["i"] == 1
    h2 = Harness(); h2.ctl.start(); assert h2.play_to(S1[2]["say"]); h2.advance(300)
    h2.ctl.on_interim("go back please"); h2.ctl.on_final_turn("Go back please.")
    assert h2.speaking_now() == CFG.FIXED["firstSlide"]


def test_speech_started_holds_the_resume_after_an_answer():
    h = Harness(); h.ctl.start(); h.play_to(S2[2]["say"]); h.advance(400)
    h.ctl.on_interim("wait why do we"); h.ctl.on_final_turn("Wait, why do we multiply by 25?")
    assert h.run_until(lambda: h.ctl.state == "LISTENING" and h.ctl.grace_resume and h.active is None, 20000)
    h.advance(700); h.ctl.on_speech_started(); h.advance(1300)
    assert h.speaking_now() != S2[2]["say"]
    h.ctl.on_final_turn("Sorry, say that again.")
    assert h.speaking_now() == "Because four times twenty-five is one hundred."


def test_speech_started_ignored_while_tutor_talks():
    h = Harness(); h.ctl.start(); h.play_to(S2[1]["say"]); h.advance(300)
    h.ctl.on_speech_started()
    assert h.stopped == 0 and h.ctl.state == "PRESENTING"


def test_no_during_the_final_checkin_question_ends_the_lesson():
    h = Harness(); h.ctl.start(); assert h.play_to(S3[-1]["say"]); h.advance(800)
    h.ctl.on_interim("nope that's all"); h.ctl.on_final_turn("Nope. That's all. Thanks.")
    assert not h.llm_calls
    assert h.run_until(lambda: h.ctl.state == "ENDED", 20000)


def test_quiz_answer_during_the_question_counts():
    h = Harness(); h.ctl.start(); assert h.play_to(QUESTION["say"]); h.advance(600)
    h.ctl.on_interim("forty percent"); h.ctl.on_final_turn("Forty percent.")
    assert not h.llm_calls and h.speaking_now() == QUESTION["onCorrect"]
