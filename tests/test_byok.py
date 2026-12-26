"""Visitors bring their own key; only the owner code unlocks the server key."""
import os

from fastapi.testclient import TestClient

from app import model_client
from app.main import app
from tests.conftest import make_zip, sample_files

client = TestClient(app)
os.environ["AICOURT_ACCESS_CODE"] = "owner-test-code"
os.environ["OPENROUTER_API_KEY"] = "server-key-must-not-leak"


def _case():
    return client.post("/api/cases", files={
        "file": ("case.zip", make_zip(sample_files()), "application/zip")}).json()


def test_stranger_needs_own_key_for_real_models():
    case = _case()
    models = {a["id"]: "vendor/model:free" for a in case["agents"]}
    r = client.post("/api/runs", json={"case_id": case["case_id"], "mode": "short", "models": models})
    assert r.status_code == 401 and "your own OpenRouter" in r.json()["detail"]
    # With their own key header it is accepted.
    r = client.post("/api/runs", json={"case_id": case["case_id"], "mode": "short", "models": models},
                    headers={"X-OpenRouter-Key": "visitor-key"})
    assert r.status_code == 200
    # Mock needs no key at all.
    models = {a["id"]: "mock" for a in case["agents"]}
    r = client.post("/api/runs", json={"case_id": case["case_id"], "mode": "short", "models": models})
    assert r.status_code == 200


def test_owner_code_unlocks_server_key():
    case = _case()
    models = {a["id"]: "vendor/model:free" for a in case["agents"]}
    r = client.post("/api/runs", json={"case_id": case["case_id"], "mode": "short", "models": models},
                    headers={"X-Access-Code": "owner-test-code"})
    assert r.status_code == 200
    r = client.post("/api/runs", json={"case_id": case["case_id"], "mode": "short", "models": models},
                    headers={"X-Access-Code": "wrong-code"})
    assert r.status_code == 401


def test_server_key_never_used_for_strangers(monkeypatch):
    seen = {}

    class FakeResp:
        status_code = 200
        text = ""
        headers = {}
        def json(self):
            return {"choices": [{"message": {"content": "hello"}}]}

    def fake_post(url, headers=None, json=None, timeout=None):
        seen["auth"] = headers["Authorization"]
        return FakeResp()

    monkeypatch.setattr(model_client.httpx, "post", fake_post)
    msgs = [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}]
    # Stranger with own key: their key is used, not the server's.
    model_client.call_model("vendor/model:free", msgs, user_key="visitor-key")
    assert seen["auth"] == "Bearer visitor-key"
    # Owner mode: server key is used.
    model_client.call_model("vendor/model:free", msgs, allow_server_key=True)
    assert seen["auth"] == "Bearer server-key-must-not-leak"
    # Stranger with no key: refused before any call.
    try:
        model_client.call_model("vendor/model:free", msgs)
        raise AssertionError("should have refused")
    except model_client.ModelError as exc:
        assert "your own OpenRouter" in str(exc)


def test_openrouter_free_router_is_allowed_default():
    case = _case()
    models = {a["id"]: "openrouter/free" for a in case["agents"]}
    r = client.post("/api/runs", json={"case_id": case["case_id"], "mode": "short", "models": models},
                    headers={"X-Access-Code": "owner-test-code"})
    assert r.status_code == 200


def test_sample_case_one_click():
    r = client.post("/api/cases/sample")
    assert r.status_code == 200
    assert "Bakery" in r.json()["name"] and len(r.json()["agents"]) == 8
