import pytest
from app.case_zip import load_case_zip, extract_public_record, CaseError
from app.engine import _verdict_label, build_plan, estimate_calls
from tests.test_zip import sample_files, make_zip
from fastapi.testclient import TestClient
from app.main import app
client = TestClient(app)

def test_hear_inline_after_sentence():
    files = sample_files()
    files["day_releases.txt"] = "Day 1\nPublic: Charge and pen found. Hear police.\nDay 2\nPublic: More.\nHear witness_1_maya\n"
    case = load_case_zip(make_zip(files))
    assert case.days[0].hear == ["police"]
    assert "Hear" not in " ".join(case.days[0].releases)

def test_verdict_label_reads_verdict_line_only():
    assert _verdict_label("Verdict: Guilty\nWeak points: argued not guilty") == "Guilty"
    assert _verdict_label("Verdict: Not guilty\nKey evidence: guilty-looking") == "Not guilty"

def test_public_record_at_start_heading():
    text = extract_public_record("PUBLIC RECORD AT START:\nDaniel is charged.\n\nSECRET: x")
    assert text == "Daniel is charged."

def test_debug_endpoint_removed():
    assert client.post("/api/debug/model").status_code in (404, 405)

def test_ownership_isolation():
    case = client.post("/api/cases/sample", headers={"X-Visitor-Id": "alice"}).json()
    assert client.get("/api/cases", headers={"X-Visitor-Id": "bob"}).json()["cases"] == [] or \
        all(c["id"] != case["case_id"] for c in client.get("/api/cases", headers={"X-Visitor-Id": "bob"}).json()["cases"])
    assert client.get(f"/api/cases/{case['case_id']}", headers={"X-Visitor-Id": "bob"}).status_code == 404
    models = {a["id"]: "mock" for a in case["agents"]}
    run = client.post("/api/runs", json={"case_id": case["case_id"], "mode": "short", "models": models},
                      headers={"X-Visitor-Id": "alice"}).json()
    assert client.get(f"/api/runs/{run['run_id']}", headers={"X-Visitor-Id": "bob"}).status_code == 404
    assert client.get(f"/api/runs/{run['run_id']}/truth", headers={"X-Visitor-Id": "bob"}).status_code == 404

def test_objections_judge_questions_and_estimates():
    case = load_case_zip(make_zip(sample_files()))
    plan = build_plan(case, "short", {"objections": True, "judge_questions": True})
    kinds = [s["type"] for s in plan]
    assert "objection" in kinds and "ruling" in kinds and "judge_question" in kinds
    assert estimate_calls(case, "short", {"objections": False, "judge_questions": False}) < \
           estimate_calls(case, "short", {"objections": True, "judge_questions": True})
    jury_plan = build_plan(case, "short", {"jury": True})
    assert jury_plan[-1]["agent"] == "jury"

def test_worker_completes_mock_trial_and_exhibits():
    case = client.post("/api/cases/sample", headers={"X-Visitor-Id": "carol"}).json()
    models = {a["id"]: "mock" for a in case["agents"]}
    run = client.post("/api/runs", json={"case_id": case["case_id"], "mode": "short", "models": models},
                      headers={"X-Visitor-Id": "carol"}).json()
    rid = run["run_id"]
    client.post(f"/api/runs/{rid}/start", headers={"X-Visitor-Id": "carol"})
    import time
    for _ in range(100):
        state = client.get(f"/api/runs/{rid}", headers={"X-Visitor-Id": "carol"}).json()
        if state["status"] == "completed":
            break
        time.sleep(0.2)
    assert state["status"] == "completed" and state["verdict_label"] == "Not guilty"
    assert state["exhibits"] and state["exhibits"][0]["id"] == "E1"
