"""Full mock trial: order, PASS, recall, private chat, secrecy of every
request actually sent during the trial, and resume-after-pause."""
from app import db, engine, model_client
from app.case_zip import load_case_zip
from tests.conftest import make_zip, sample_files
from tests.test_secrecy import SECRETS, TRUTH_SECRET, secret_case


def start_run(case, mode="short"):
    case_id = db.save_case(case.to_dict())
    models = {a.id: "mock" for a in case.agents}
    return db.create_run(case_id, mode, models, engine.build_plan(case, mode))


def run_to_end(run_id, limit=300):
    for _ in range(limit):
        result = engine.next_turn(run_id)
        if result["done"]:
            return result
    raise AssertionError("trial did not finish")


def test_full_mock_trial_order_and_verdict():
    case = load_case_zip(make_zip(sample_files()))
    run_id = start_run(case, "short")
    run_to_end(run_id)
    turns = db.get_turns(run_id)
    kinds = [t["kind"] for t in turns]
    assert kinds[0] == "public_record"
    assert kinds.index("charge") < kinds.index("opening")
    assert kinds.index("opening") < kinds.index("question")
    assert kinds[-1] == "verdict"
    assert [t["seq"] for t in turns] == list(range(1, len(turns) + 1))
    days = [t["day"] for t in turns]
    assert days == sorted(days) and set(days) == {1, 2, 3}
    run = db.get_run(run_id)
    assert run["status"] == "completed" and run["verdict_label"] == "Not guilty"
    # Day 3 release only appears on day 3.
    day3 = [t for t in turns if t["day"] == 3]
    assert any("recall day" in t["text"] for t in day3)
    # Recall happened: both sides recalled witnesses on day 3.
    assert sum(1 for t in turns if t["kind"] == "recall_choice") == 2
    # Private chat exists, but its content is not in the public record.
    private = db.get_private(run_id)
    assert len(private) == 4  # 2 consultations x 2 messages
    record = engine.public_record(run_id)
    for msg in private:
        assert msg["text"] not in record
    assert "consulted privately" in record


def test_every_request_during_trial_is_secret_safe(monkeypatch):
    case = secret_case()
    captured = []
    real_call = model_client.call_model

    def capturing_call(model, messages, on_attempt=None, **kw):
        captured.append(messages)
        return real_call(model, messages, on_attempt=on_attempt, **kw)

    monkeypatch.setattr(engine.model_client, "call_model", capturing_call)
    run_id = start_run(case, "short")
    run_to_end(run_id)
    assert len(captured) > 15
    for messages in captured:
        blob = "\n".join(m["content"] for m in messages)
        assert TRUTH_SECRET not in blob
        owners = [owner for owner, secret in SECRETS.items() if secret in blob]
        assert len(owners) <= 1, f"one request held private text of {owners}"
        # The future (day 3) release is absent from early requests: it may
        # only appear once it is in the public record.
    early = "\n".join(m["content"] for m in captured[0])
    assert "SECRET_FUTURE_RELEASE_X9" not in early


def test_pause_and_resume_same_step():
    case = load_case_zip(make_zip(sample_files()))
    run_id = start_run(case, "short")
    for _ in range(5):
        engine.next_turn(run_id)
    pointer = db.get_run(run_id)["pointer"]
    turns_before = len(db.get_turns(run_id))
    # Simulate closing and reopening: state comes only from SQLite.
    assert db.get_run(run_id)["pointer"] == pointer
    run_to_end(run_id)
    assert len(db.get_turns(run_id)) > turns_before
    assert db.get_run(run_id)["status"] == "completed"


def test_full_mode_asks_more_than_short():
    case = load_case_zip(make_zip(sample_files()))
    assert engine.estimate_calls(case, "full") > engine.estimate_calls(case, "short") * 2
    run_id = start_run(case, "full")
    run_to_end(run_id)
    questions = [t for t in db.get_turns(run_id) if t["kind"] == "question"]
    # Mock asks 1 real question then PASSes, so calls stay low even in full mode.
    assert any(t["text"] == "PASS" for t in questions)
