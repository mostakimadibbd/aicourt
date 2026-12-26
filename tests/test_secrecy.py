"""Secrecy proofs: no agent ever receives another agent's private text,
the TRUTH, or unreleased day_releases text."""
import re
from pathlib import Path

from app import model_client
from app.case_zip import load_case_zip
from tests.conftest import make_zip, sample_files

SECRETS = {
    "prosecutor": "SECRET_PROSECUTOR_X1",
    "defense": "SECRET_DEFENSE_X2",
    "accused": "SECRET_ACCUSED_X3",
    "complainant_1": "SECRET_COMPLAINANT_X4",
    "police": "SECRET_POLICE_X5",
    "witness_1_maya": "SECRET_WITNESS1_X6",
    "witness_2_tom": "SECRET_WITNESS2_X7",
}
TRUTH_SECRET = "SECRET_TRUTH_X8"
FUTURE_SECRET = "SECRET_FUTURE_RELEASE_X9"
PRIVATE_CHAT_SECRET = "SECRET_PRIVATE_CHAT_X10"


def secret_case():
    files = sample_files()
    name_to_id = {"prosecutor.txt": "prosecutor", "defense.txt": "defense",
                  "accused.txt": "accused", "complainant_1.txt": "complainant_1",
                  "police.txt": "police", "witness_1_maya.txt": "witness_1_maya",
                  "witness_2_tom.txt": "witness_2_tom"}
    for fname, agent_id in name_to_id.items():
        files[fname] += f"\n{SECRETS[agent_id]}\n"
    files["TRUTH_answer.txt"] += f"\n{TRUTH_SECRET}\n- {TRUTH_SECRET} point\n"
    files["day_releases.txt"] = files["day_releases.txt"].replace(
        "Public: The court sits for final questions.",
        f"Public: {FUTURE_SECRET} is released on day 3.")
    return load_case_zip(make_zip(files))


def test_each_agent_gets_only_its_own_private_text():
    case = secret_case()
    private_chat = [{"speaker": "Defense Lawyer", "role": "defense", "text": PRIVATE_CHAT_SECRET}]
    for agent in case.agents:
        msgs = model_client.build_messages(agent, "[1] Clerk: charge", private_chat, "Speak.")
        blob = "\n".join(m["content"] for m in msgs)
        # common rules + the added lie rule are in every request
        assert "You may lie or hide something only if your private file says so." in blob
        for owner, secret in SECRETS.items():
            if owner == agent.id:
                assert secret in blob, f"{agent.id} should see its own file"
            else:
                assert secret not in blob, f"{agent.id} received {owner}'s private text!"
        assert TRUTH_SECRET not in blob
        assert FUTURE_SECRET not in blob  # not yet released into the record
        if agent.role in ("defense", "accused"):
            assert PRIVATE_CHAT_SECRET in blob
        else:
            assert PRIVATE_CHAT_SECRET not in blob, f"{agent.id} saw the private chat!"


def test_judge_has_no_private_file():
    case = secret_case()
    judge = case.agent("judge")
    msgs = model_client.build_messages(judge, "[1] Clerk: charge", None, "Verdict.")
    assert "You have no private file." in msgs[0]["content"]


def test_only_model_client_calls_a_model():
    """One function builds every request; no other code may call a model."""
    app_dir = Path(__file__).resolve().parent.parent / "app"
    for path in app_dir.glob("*.py"):
        src = path.read_text(encoding="utf-8")
        if path.name == "model_client.py":
            continue
        assert "openrouter.ai" not in src, f"{path.name} talks to OpenRouter directly"
        assert "chat/completions" not in src, f"{path.name} calls a model directly"
        assert not re.search(r"httpx\.(post|get)", src), f"{path.name} makes HTTP calls"
    src = (app_dir / "model_client.py").read_text(encoding="utf-8")
    assert src.count("def build_messages") == 1
    assert src.count("def call_model") == 1
    # Privacy: never enable prompt logging/training routing.
    assert '"data_collection": "deny"' in src
    assert '"reasoning": {"exclude": True}' in src


def test_mock_never_quotes_private_file():
    case = secret_case()
    for agent in case.agents:
        msgs = model_client.build_messages(agent, "[1] Clerk: charge", None, "Give your opening statement now.")
        reply = model_client.call_model("mock", msgs)
        for secret in list(SECRETS.values()) + [TRUTH_SECRET]:
            assert secret not in reply
