"""The ONE place that builds model requests and calls a model.

Secrecy rule: build_messages() is the only function that assembles a
request, and call_model() is the only function that talks to OpenRouter
(or the mock). No other module may call a model — tests enforce this.

A request contains ONLY:
  COMMON RULES + that role's prompt + that role's private file
  + the PUBLIC RECORD + (Defense/Accused only) their private chat
  + the Clerk's short task instruction for this turn (no facts in it).
TRUTH and day_releases text can never enter, because this function
never receives them.
"""
from __future__ import annotations

import os
import re
import threading
import time

import httpx

from .case_zip import Agent
from .prompts import load_prompts

OPENROUTER_BASE = "https://openrouter.ai/api/v1"
MOCK_MODEL = "mock"
# Free models: 20 requests/minute. Space real calls out to stay under it.
MIN_CALL_INTERVAL = float(os.environ.get("AICOURT_MIN_CALL_INTERVAL", "3.2"))

_lock = threading.Lock()          # the queue: one real call at a time
_last_call_at = 0.0
_models_cache: tuple[float, list[dict]] = (0.0, [])


class ModelError(RuntimeError):
    pass


class DailyLimitError(ModelError):
    """Free daily quota used up — pause the trial and resume after midnight UTC."""


def api_key() -> str | None:
    return os.environ.get("OPENROUTER_API_KEY") or None


def build_messages(agent: Agent, public_record: str,
                   private_chat: list[dict] | None, instruction: str,
                   prompts: dict[str, str] | None = None) -> list[dict]:
    """Build the full message list for ONE role. The only request builder."""
    prompts = prompts or load_prompts()
    system_parts = ["COMMON RULES\n" + prompts["common"],
                    "YOUR ROLE\n" + prompts[agent.role]]
    if agent.private_text:
        system_parts.append("YOUR PRIVATE FILE (only you can see this)\n" + agent.private_text)
    else:
        system_parts.append("You have no private file.")
    user_parts = ["PUBLIC RECORD (everything said in open court so far)\n" + public_record]
    if agent.role in ("defense", "accused") and private_chat:
        lines = [f"{m['speaker']}: {m['text']}" for m in private_chat]
        user_parts.append("PRIVATE CHAT WITH YOUR "
                          + ("CLIENT, THE ACCUSED" if agent.role == "defense" else "DEFENSE LAWYER")
                          + " (only the two of you can see this)\n" + "\n".join(lines))
    user_parts.append("YOUR TASK NOW\n" + instruction)
    return [
        {"role": "system", "content": "\n\n".join(system_parts)},
        {"role": "user", "content": "\n\n".join(user_parts)},
    ]


def _clean_reply(text: str) -> str:
    # Never let hidden reasoning into the record.
    text = re.sub(r"(?is)<think>.*?</think>", "", text or "")
    text = re.sub(r"(?is)<reasoning>.*?</reasoning>", "", text)
    text = text.strip()
    words = text.split()
    if len(words) > 400:  # hard cap so one turn cannot flood the record
        text = " ".join(words[:400]) + " …[cut off by the Clerk]"
    return text


def _mock_reply(messages: list[dict]) -> str:
    """Deterministic stand-in model for testing without API calls.

    It deliberately never quotes the private file, so mock transcripts
    cannot leak secrets either.
    """
    system, user = messages[0]["content"], messages[1]["content"]
    task = user.split("YOUR TASK NOW\n")[-1]
    low = task.lower()
    turn_no = user.count("[")
    pick = lambda options: options[turn_no % len(options)]
    if "argument round" in low or "final rebuttal" in low:
        if "innocent" in low or "defense" in system.lower().split("your role")[-1][:80]:
            pass
        if "guilty" in low and "innocent" not in low:
            return pick([
                "The evidence points one way: the timeline, the access, and the contradictions in the account all fit guilt, and no innocent explanation fits all three together.",
                "Look at what the investigation actually proved, item by item — each exhibit removes one innocent possibility until only one account remains standing.",
                "The defense asks you to doubt each fact separately; a court must weigh them together, and together they prove the charge."])
        return pick([
            "Suspicion is not proof: the investigation never closed the gaps in time and access, and a gap that big is reasonable doubt.",
            "Every exhibit the prosecution relies on has an innocent explanation they never excluded — that is exactly what 'not proved' means.",
            "The police work was incomplete, the key moments are unobserved, and my client should not pay for what the investigation failed to establish."])
    if "hard question about the weakest point" in low:
        return pick([
            "Counsel, what is the single weakest link in your case, and why should this court not decide on it?",
            "Counsel, which fact in this record most troubles your argument, and how do you answer it?"])
    if "answer the judge's question" in low:
        return pick([
            "Your Honour, that point is answered by the evidence already in the record when it is read as a whole, not piece by piece.",
            "Your Honour, we accept that gap exists, but it does not change the direction of the proved facts."])
    if "object to the question" in low:
        return "NO OBJECTION"
    if "rule on the objection" in low:
        return "Overruled. The witness will answer."
    if "clarifying question" in low:
        return "To be clear for the record: what exactly did you personally observe?"
    if "recall" in low and "name up to two" in low:
        names = re.findall(r"(?m)^- (.+)$", task)
        return ", ".join(names[:2]) if names else "PASS"
    if "reply with exactly: pass" in low or "reply exactly pass" in low:
        m = re.search(r"question (\d+) of", low)
        if m and int(m.group(1)) > 1:
            return "PASS"
        if "remain silent" in low:
            return "I will speak. I did not do what the charge says, and I ask the court to judge only the evidence in the record."
        return pick([
            "Please tell the court, in your own words, exactly what you personally saw or did.",
            "Walk the court through that moment step by step — where were you, and what happened next?",
            "What did you observe yourself, and what are you only assuming?",
            "How sure are you of that timing, and what makes you sure?"])
    if "answer only the question" in low:
        return pick([
            "I can only confirm what I have already said. I don't know anything beyond that.",
            "That is what I personally saw. Beyond that, I would only be guessing.",
            "I remember the main facts clearly; the small details I cannot swear to."])
    if "read the charge" in low:
        return "This court is now in session. The charge in the public record will be tried on the evidence spoken in open court."
    if "verdict" in low:
        return ("Verdict: Not guilty. Key evidence: the record, as spoken in court, leaves "
                "reasonable doubt. Weak points: gaps and untested claims remain. Confidence: 60.")
    if "private" in low and "defense lawyer" in system.lower().split("your role")[-1][:80]:
        return "Privately: tell me anything in your account that could hurt us if it comes out, so I am not surprised in court."
    if "private" in low:
        return "Privately: I have told you my account. Please do not reveal anything I have not agreed to reveal."
    if "opening" in low:
        return "My opening is simple: judge this case only on the evidence that enters the public record, item by item."
    if "closing" in low:
        return "In closing: weigh what was actually proved in this record, not what was merely claimed."
    return "I have nothing to add beyond the public record."


def call_model(model: str, messages: list[dict], on_attempt=None,
               user_key: str | None = None, allow_server_key: bool = False) -> str:
    """The only model caller. model is 'mock' or an OpenRouter ':free' id.

    Key choice: a visitor's own key (sent per request, never stored)
    wins; the server key is used only when allow_server_key is True
    (owner mode, unlocked with the access code). Strangers can never
    spend the owner's quota.
    """
    if model == MOCK_MODEL:
        return _clean_reply(_mock_reply(messages))
    if not (model.endswith(":free") or model == "openrouter/free"):
        raise ModelError(f"Model {model!r} is not a free model. Only :free models "
                         "or the openrouter/free router are allowed.")
    key = user_key or (api_key() if allow_server_key else None)
    if not key:
        raise ModelError("Add your own OpenRouter API key on the page (free at openrouter.ai/keys), "
                         "unlock owner mode with the access code, or use the mock model.")
    global _last_call_at
    if True:  # no cross-request lock: a timed-out turn must not block the next
        for attempt in range(4):
            wait = MIN_CALL_INTERVAL - (time.time() - _last_call_at)
            if wait > 0:
                time.sleep(wait)
            _last_call_at = time.time()
            if on_attempt:
                on_attempt(model)  # failed attempts count toward the daily cap too
            try:
                resp = httpx.post(
                    f"{OPENROUTER_BASE}/chat/completions",
                    headers={"Authorization": f"Bearer {key}",
                             "Content-Type": "application/json",
                             "X-Title": "AI Court"},
                    json={
                        "model": model,
                        "messages": messages,
                        "temperature": 0.7,
                        "max_tokens": 2000,
                        # Low effort so reasoning models speak instead of
                        # thinking past the budget; never return reasoning.
                        "reasoning": {"effort": "low", "exclude": True},
                        # Only route to providers that do not collect/train on data.
                        "provider": {"data_collection": "deny"},
                    },
                    timeout=40,
                )
            except httpx.HTTPError as exc:
                raise ModelError(f"Could not reach OpenRouter ({type(exc).__name__}). "
                                 "The turn was saved as not done — press Next turn to retry.")
            if resp.status_code == 200:
                try:
                    choice = resp.json()["choices"][0]["message"]
                    content = choice.get("content") or ""
                    if isinstance(content, list):  # some models reply in parts
                        content = "".join(part.get("text", "") for part in content
                                          if isinstance(part, dict))
                    text = _clean_reply(content)
                except Exception:
                    raise ModelError("OpenRouter returned an unexpected reply. Press Next turn to retry.")
                if not text:
                    raise ModelError("The free model replied empty (busy upstream). "
                                     "Press Next turn to retry — nothing was lost.")
                return text
            body = resp.text[:500]
            if resp.status_code == 429:
                if re.search(r"(?i)daily|per day|free-models-per-day", body):
                    raise DailyLimitError(
                        "Today's free OpenRouter limit is used up (50/day, or 1,000/day after "
                        "buying $10 of credits). The trial is saved — resume after midnight UTC.")
                retry_after = resp.headers.get("Retry-After", "")
                wait_s = int(retry_after) if retry_after.isdigit() else 15 * (attempt + 1)
                if wait_s > 10 or attempt >= 1:
                    raise ModelError(f"OpenRouter rate limit (20/minute). Wait about {wait_s} seconds, "
                                     "then press Next turn. Nothing was lost.")
                time.sleep(wait_s)
                continue
            if resp.status_code in (401, 403):
                raise ModelError("OpenRouter rejected the API key (401/403). Check OPENROUTER_API_KEY on the server.")
            if resp.status_code == 404:
                raise ModelError(f"Model {model!r} is not available right now (some free models "
                                 "have no provider that respects the no-data-collection rule). "
                                 "Try openrouter/free, which always routes to an available free model.")
            raise ModelError(f"OpenRouter error {resp.status_code}. Press Next turn to retry.")
    raise ModelError("OpenRouter rate limit. Wait a minute, then press Next turn.")


def list_free_models(force: bool = False) -> list[dict]:
    """Current :free models from OpenRouter's public model list (cached 1h)."""
    global _models_cache
    cached_at, cached = _models_cache
    if cached and not force and time.time() - cached_at < 3600:
        return cached
    resp = httpx.get(f"{OPENROUTER_BASE}/models", timeout=20)
    resp.raise_for_status()
    models = [{"id": m["id"], "name": m.get("name", m["id"])}
              for m in resp.json().get("data", []) if m.get("id", "").endswith(":free")]
    models.sort(key=lambda m: m["name"].lower())
    _models_cache = (time.time(), models)
    return models


def key_usage(key: str | None = None) -> dict | None:
    """Free-model usage for today from OpenRouter for the given key."""
    if not key:
        return None
    try:
        resp = httpx.get(f"{OPENROUTER_BASE}/key",
                         headers={"Authorization": f"Bearer {key}"}, timeout=15)
        if resp.status_code != 200:
            return None
        data = resp.json().get("data", {})
        free = data.get("free_model_daily_requests") or {}
        return {"used": free.get("used"), "limit": free.get("limit"),
                "remaining": free.get("remaining")}
    except httpx.HTTPError:
        return None
