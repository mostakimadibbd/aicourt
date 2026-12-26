"""End-to-end API: upload -> mapping -> mock trial -> sealed truth -> score."""
from fastapi.testclient import TestClient

from app.main import app
from tests.conftest import make_zip, sample_files

client = TestClient(app)


def test_full_flow_and_truth_sealed_until_verdict():
    r = client.post("/api/cases", files={"file": ("case.zip", make_zip(sample_files()), "application/zip")})
    assert r.status_code == 200, r.text
    case = r.json()
    assert case["mapping"] and case["estimate_short"] > 0
    # Preview must not contain private text or the truth.
    assert "January" not in r.text and "flour supplier and forgot" not in r.text

    models = {a["id"]: "mock" for a in case["agents"]}
    r = client.post("/api/runs", json={"case_id": case["case_id"], "mode": "short", "models": models})
    assert r.status_code == 200, r.text
    run_id = r.json()["run_id"]

    assert client.get(f"/api/runs/{run_id}/truth").status_code == 403

    for _ in range(200):
        r = client.post(f"/api/runs/{run_id}/next")
        assert r.status_code == 200, r.text
        if r.json()["status"] == "completed":
            break
    state = r.json()
    assert state["verdict_label"] == "Not guilty"
    assert state["calls_this_run"] == 0  # mock makes no API calls

    truth = client.get(f"/api/runs/{run_id}/truth")
    assert truth.status_code == 200
    points = truth.json()["score_points"]
    assert len(points) == 5
    marks = {points[0]["id"]: "got", points[1]["id"]: "partial"}
    assert client.post(f"/api/runs/{run_id}/score", json={"marks": marks}).status_code == 200

    transcript = client.get(f"/api/runs/{run_id}/transcript")
    assert transcript.status_code == 200
    assert "DAY" not in transcript.text or "Day 1" in transcript.text
    assert "Score: 1.5 / 5" in transcript.text
    # Private chat content never reaches the transcript.
    assert "Privately:" not in transcript.text

    runs = client.get("/api/runs").json()["runs"]
    assert any(x["run_id"] == run_id and x["score"] == 1.5 for x in runs)


def test_bad_zip_and_paid_model_rejected():
    r = client.post("/api/cases", files={"file": ("x.zip", b"not a zip", "application/zip")})
    assert r.status_code == 400
    case = client.post("/api/cases", files={
        "file": ("case.zip", make_zip(sample_files()), "application/zip")}).json()
    models = {a["id"]: "openai/gpt-5" for a in case["agents"]}  # not :free
    r = client.post("/api/runs", json={"case_id": case["case_id"], "mode": "short", "models": models})
    assert r.status_code == 400 and ":free" in r.json()["detail"]


def test_health_and_page():
    assert client.get("/api/health").json()["ok"] is True
    page = client.get("/")
    assert page.status_code == 200 and "AI" in page.text and "Court" in page.text
    # The API key must never be in the page.
    assert "OPENROUTER_API_KEY" not in page.text or "not set" in page.text
