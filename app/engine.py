"""The Clerk: trial order is code, not AI.

Plan of steps is built when a run is created and stored in SQLite with a
pointer, saved after every turn — pause, close the page, resume later.
Only this module adds text to the PUBLIC RECORD.
"""
from __future__ import annotations

import re

from . import db, model_client
from .case_zip import Case
from .prompts import load_prompts

QUESTIONS = {"short": 1, "full": 6}


def _hearing_steps(day: int, witness_id: str, limit: int, recall: bool = False) -> list[dict]:
    steps = []
    for side in ("prosecutor", "defense"):
        for q in range(1, limit + 1):
            steps.append({"type": "question", "day": day, "agent": side,
                          "witness": witness_id, "side": side, "q": q, "limit": limit,
                          "recall": recall})
            steps.append({"type": "answer", "day": day, "agent": witness_id,
                          "witness": witness_id, "side": side, "q": q, "limit": limit,
                          "recall": recall})
    return steps


def build_plan(case: Case, mode: str) -> list[dict]:
    limit = QUESTIONS[mode]
    plan: list[dict] = []
    last_day = case.days[-1].number
    for day in case.days:
        plan.append({"type": "day_start", "day": day.number, "agent": None})
        if day.number == 1:
            plan.append({"type": "charge", "day": 1, "agent": "judge"})
            plan.append({"type": "private", "day": 1, "agent": "defense", "phase": "before opening"})
            plan.append({"type": "private", "day": 1, "agent": "accused", "phase": "before opening"})
            plan.append({"type": "opening", "day": 1, "agent": "prosecutor"})
            plan.append({"type": "opening", "day": 1, "agent": "defense"})
        for witness_id in day.hear:
            plan += _hearing_steps(day.number, witness_id, limit)
        if case.recall_day == day.number:
            plan.append({"type": "recall_choice", "day": day.number, "agent": "prosecutor"})
            plan.append({"type": "recall_choice", "day": day.number, "agent": "defense"})
        if day.number == last_day:
            plan.append({"type": "accused_speech", "day": day.number, "agent": "accused"})
            plan.append({"type": "private", "day": day.number, "agent": "defense", "phase": "before closing"})
            plan.append({"type": "private", "day": day.number, "agent": "accused", "phase": "before closing"})
            plan.append({"type": "closing", "day": day.number, "agent": "prosecutor"})
            plan.append({"type": "closing", "day": day.number, "agent": "defense"})
            plan.append({"type": "verdict", "day": day.number, "agent": "judge"})
    return plan


def estimate_calls(case: Case, mode: str) -> int:
    """Upper-bound model calls (PASS replies and empty recalls use fewer)."""
    plan = build_plan(case, mode)
    calls = sum(1 for s in plan if s["agent"])
    if case.recall_day:  # each side may recall 2 witnesses, questioned by both sides
        calls += 2 * 2 * 2 * QUESTIONS[mode] * 2
    return calls


def public_record(run_id: str) -> str:
    turns = db.get_turns(run_id)
    return "\n".join(f"[{t['seq']}] {t['speaker']}: {t['text']}" for t in turns)


def _instruction(case: Case, step: dict) -> str:
    kind = step["type"]
    if kind == "charge":
        return "Read the charge from the public record and open the trial. Output only what you say in court."
    if kind == "opening":
        return ("Give your opening statement now. Set the scene, name the evidence IDs you will "
                "rely on, and tell the court the one question this trial must answer.")
    if kind == "closing":
        return ("Give your closing statement now. Walk the court through the strongest evidence "
                "by ID, answer the other side's best point, and end with the verdict you ask for.")
    if kind == "verdict":
        return ("Give your verdict now, deciding only from the public record. Use exactly this shape:\n"
                "Verdict: Guilty / Not guilty\nKey evidence (by ID): ...\nWeak points: ...\nConfidence: 0-100")
    if kind == "question":
        w = case.agent(step["witness"])
        recall = " (recalled witness)" if step.get("recall") else ""
        return (f"You are questioning {w.label}{recall}. This is question {step['q']} of {step['limit']} "
                f"for your side. Ask ONE short, sharp question. Follow up on contradictions, gaps "
                f"in time, and evidence IDs already in the record. Or reply with exactly: PASS")
    if kind == "answer":
        return "Answer only the question just asked to you in the public record. If you do not know, say \"I don't know.\""
    if kind == "accused_speech":
        return ("You may now speak in your own defence, or remain silent. "
                "To remain silent reply with exactly: PASS")
    if kind == "recall_choice":
        names = "\n".join(f"- {a.label}" for a in case.agents if a.role == "witness")
        return ("Recall stage. Name up to two witnesses you want recalled for more questions, "
                "using their names exactly as listed, or reply with exactly: PASS\n" + names)
    if kind == "private":
        if step["agent"] == "defense":
            return (f"PRIVATE consultation with the accused ({step.get('phase','')}). This is not said in court. "
                    "Ask your client what you need to know to defend them. Output only your private message.")
        return (f"PRIVATE consultation with your defense lawyer ({step.get('phase','')}). This is not said in court. "
                "Reply to your lawyer's last private message. Output only your private message.")
    raise ValueError(kind)


def _is_pass(text: str) -> bool:
    return text.strip().strip(".!").upper() == "PASS"


def _verdict_label(text: str) -> str:
    low = text.lower()
    if "not guilty" in low:
        return "Not guilty"
    if "guilty" in low:
        return "Guilty"
    return "Unclear — read the verdict"


def _parse_recall(case: Case, text: str) -> list[str]:
    if _is_pass(text):
        return []
    low = text.lower()
    chosen = []
    for a in case.agents:
        if a.role != "witness":
            continue
        needles = {a.label.lower(), a.id, a.id.replace("_", " ")}
        name = re.search(r"\(([^)]+)\)", a.label)
        if name:
            needles.add(name.group(1).lower())
        suffix = a.id[len("witness_"):].split("_")[0]
        if suffix.isdigit():
            needles.add(f"witness {suffix}")
        if any(n in low for n in needles):
            chosen.append(a.id)
    return chosen[:2]


def next_turn(run_id: str, user_key: str | None = None,
              allow_server_key: bool = False) -> dict:
    """Execute exactly one step. Returns the run state summary."""
    run = db.get_run(run_id)
    if not run:
        raise KeyError("run not found")
    if run["status"] == "completed":
        return {"status": "completed", "done": True}
    case_row = db.get_case(run["case_id"])
    case = Case.from_dict(case_row["data"])
    plan, pointer = run["plan"], run["pointer"]

    # Skip answers/questions after a PASS, without spending a model call.
    turns = db.get_turns(run_id)
    while pointer < len(plan):
        step = plan[pointer]
        if step["type"] == "answer" or (step["type"] == "question" and step["q"] > 1):
            # A PASS ends this side's questioning of this witness: skip the
            # answer and any remaining questions, spending no model call.
            # The PASS must be the latest turn (skips add no turns), so a
            # PASS from an earlier hearing can never skip a later one.
            recent = [t for t in turns if t["kind"] == "question" and t["role"] == step["side"]
                      and f"→ {case.agent(step['witness']).label}" in t["speaker"]]
            if recent and turns and _is_pass(recent[-1]["text"]) \
                    and recent[-1]["seq"] == turns[-1]["seq"]:
                pointer += 1
                continue
        break

    if pointer >= len(plan):
        db.update_run(run_id, status="completed", pointer=pointer, error=None)
        return {"status": "completed", "done": True}

    step = plan[pointer]
    try:
        if step["type"] == "day_start":
            day = next(d for d in case.days if d.number == step["day"])
            if pointer == 0:
                db.add_turn(run_id, 1, "Clerk", "clerk", "public_record", case.public_record_start)
            releases = day.releases or ["No new public information is released today."]
            for rel in releases:
                db.add_turn(run_id, day.number, "Clerk", "clerk", "release", rel)
            if case.recall_day == day.number:
                db.add_turn(run_id, day.number, "Clerk", "clerk", "release",
                            "Today is the recall day: each side may recall up to two witnesses.")
        else:
            agent = case.agent(step["agent"])
            model = run["models"][agent.id]
            private_chat = db.get_private(run_id) if agent.role in ("defense", "accused") else None
            messages = model_client.build_messages(
                agent, public_record(run_id), private_chat,
                _instruction(case, step), prompts=load_prompts())
            reply = model_client.call_model(
                model, messages,
                on_attempt=lambda m: db.record_api_call(run_id, m),
                user_key=user_key, allow_server_key=allow_server_key)
            if step["type"] == "private":
                db.add_private(run_id, agent.label, agent.role, reply)
                if agent.role == "accused":
                    db.add_turn(run_id, step["day"], "Clerk", "clerk", "note",
                                "The Defense Lawyer and the Accused consulted privately.")
            elif step["type"] == "recall_choice":
                chosen = _parse_recall(case, reply)
                labels = ", ".join(case.agent(c).label for c in chosen) or "no witnesses"
                db.add_turn(run_id, step["day"], agent.label, agent.role, "recall_choice",
                            f"I recall: {labels}." if chosen else "PASS — I recall no witnesses.")
                insert_at = pointer + 1
                # Question recalled witnesses after both sides have chosen:
                # insert after the other side's recall_choice if it follows.
                if insert_at < len(plan) and plan[insert_at]["type"] == "recall_choice":
                    insert_at += 1
                new_steps: list[dict] = []
                for witness_id in chosen:
                    new_steps += _hearing_steps(step["day"], witness_id,
                                                QUESTIONS[run["mode"]], recall=True)
                plan[insert_at:insert_at] = new_steps
            elif step["type"] == "accused_speech" and _is_pass(reply):
                db.add_turn(run_id, step["day"], "Clerk", "clerk", "note",
                            "The Accused chose to remain silent.")
            elif step["type"] == "question":
                w = case.agent(step["witness"])
                db.add_turn(run_id, step["day"], f"{agent.label} → {w.label}",
                            agent.role, "question", reply)
            else:
                db.add_turn(run_id, step["day"], agent.label, agent.role, step["type"], reply)
                if step["type"] == "verdict":
                    db.update_run(run_id, verdict=reply, verdict_label=_verdict_label(reply))
    except model_client.ModelError as exc:
        # Save where we stopped; the same step is retried on resume.
        db.update_run(run_id, status="paused", pointer=pointer, plan=plan, error=str(exc))
        return {"status": "paused", "done": False, "error": str(exc)}

    pointer += 1
    done = pointer >= len(plan)
    db.update_run(run_id, status="completed" if done else "running",
                  pointer=pointer, plan=plan, error=None)
    return {"status": "completed" if done else "running", "done": done,
            "pointer": pointer, "total_steps": len(plan)}
