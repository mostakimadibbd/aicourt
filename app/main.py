"""AI Court web app: FastAPI backend + one phone-friendly page.

The OpenRouter key lives only in the server environment (.env locally,
Vercel environment variables when deployed). It is never sent to the
browser and never logged.
"""
from __future__ import annotations

import os
from pathlib import Path

# Tiny .env loader for local runs (no extra dependency). Real environment
# variables (e.g. on Vercel) always win.
_env_file = Path(__file__).resolve().parent.parent / ".env"
if _env_file.exists():
    for _line in _env_file.read_text(encoding="utf-8").splitlines():
        _line = _line.strip()
        if _line and not _line.startswith("#") and "=" in _line:
            _k, _v = _line.split("=", 1)
            os.environ.setdefault(_k.strip(), _v.strip().strip('"').strip("'"))

from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse
from pydantic import BaseModel

from . import db, engine, model_client
from .case_zip import Case, CaseError, load_case_zip

app = FastAPI(title="AI Court")
import threading, time, json as _json
from datetime import datetime, timedelta, timezone
_worker_keys: dict[str, str] = {}   # visitor keys in memory only, never disk
_worker_threads: dict[str, threading.Thread] = {}


def visitor_id(x_visitor_id: str | None, x_access_code: str | None) -> str:
    return "owner" if is_owner(x_access_code) else (x_visitor_id or "anonymous")


def own_case(case_id: str, who: str):
    row = db.get_case(case_id)
    if not row or (row.get("owner_id") not in (who, "", None) and who != "owner"):
        raise HTTPException(404, "Case not found. Upload the ZIP again.")
    return row


def own_run(run_id: str, who: str):
    run = db.get_run(run_id)
    if not run or (run.get("owner_id") not in (who, "", None) and who != "owner"):
        raise HTTPException(404, "Trial not found.")
    return run
STATIC = Path(__file__).resolve().parent.parent / "static"


def is_owner(x_access_code: str | None) -> bool:
    """Owner mode: the access code unlocks the server's OpenRouter key.

    Everyone else is welcome too — they bring their own OpenRouter key
    (sent per request in X-OpenRouter-Key, never stored or logged),
    or use the mock model. Nobody can spend the owner's quota.
    """
    required = (os.environ.get("AICOURT_ACCESS_CODE") or "").strip()
    return bool(required) and (x_access_code or "").strip() == required


def case_preview(case_id: str, case: Case) -> dict:
    """What the owner sees before starting. No private text, no TRUTH."""
    return {
        "case_id": case_id, "name": case.name, "readme": case.readme,
        "public_record_start": case.public_record_start,
        "mapping": case.mapping, "warnings": case.warnings,
        "agents": [{"id": a.id, "role": a.role, "label": a.label, "filename": a.filename}
                   for a in case.agents],
        "days": [{"number": d.number, "releases": d.releases,
                  "hear": [case.agent(h).label for h in d.hear]} for d in case.days],
        "recall_day": case.recall_day,
        "score_points_count": len(case.score_points),
        "estimate_short": engine.estimate_calls(case, "short"),
        "estimate_full": engine.estimate_calls(case, "full"),
    }


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/api/health")
def health():
    return {
        "ok": True,
        "key_configured": bool(model_client.api_key()),
        "owner_mode_available": bool(os.environ.get("AICOURT_ACCESS_CODE")),
        "calls_today_local": db.calls_today(),
        "storage": "temporary (/tmp) — downloads are your permanent copy"
                   if os.environ.get("VERCEL") else "SQLite file on this computer",
        "limits": "Free (:free) models: 20 requests/minute, 50/day "
                  "(1,000/day after buying $10 of credits). Resets midnight UTC.",
    }


@app.get("/api/models")
def models(x_access_code: str | None = Header(None),
           x_openrouter_key: str | None = Header(None)):
    try:
        free = model_client.list_free_models()
        error = None
    except Exception:
        free, error = [], "Could not fetch OpenRouter's model list. You can type a :free model id manually, or use the mock model."
    usage_key = x_openrouter_key or (model_client.api_key() if is_owner(x_access_code) else None)
    return {"models": free, "error": error,
            "owner": is_owner(x_access_code),
            "server_key_configured": bool(model_client.api_key()),
            "usage": model_client.key_usage(usage_key),
            "calls_today_local": db.calls_today()}


@app.post("/api/cases")
async def upload_case(file: UploadFile = File(...),
                      x_access_code: str | None = Header(None),
                      x_visitor_id: str | None = Header(None)):
    data = await file.read()
    try:
        case = load_case_zip(data, file.filename or "case.zip")
    except CaseError as exc:
        raise HTTPException(400, str(exc))
    case_id = db.save_case(case.to_dict(), visitor_id(x_visitor_id, x_access_code))
    return case_preview(case_id, case)


@app.post("/api/cases/sample")
def sample_case(x_access_code: str | None = Header(None),
                x_visitor_id: str | None = Header(None)):
    """One-click sample case, built from the bundled sample-case folder."""
    import io
    import zipfile
    from .sample_case import SAMPLE_FILES
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, text in SAMPLE_FILES.items():
            zf.writestr(name, text)
    case = load_case_zip(buf.getvalue(), "sample-case.zip")
    return case_preview(db.save_case(case.to_dict(), visitor_id(x_visitor_id, x_access_code)), case)


@app.get("/api/cases")
def cases(x_access_code: str | None = Header(None),
          x_visitor_id: str | None = Header(None)):
    who = visitor_id(x_visitor_id, x_access_code)
    return {"cases": db.list_cases(None if who == "owner" else who)}


@app.get("/api/cases/{case_id}")
def get_case(case_id: str, x_access_code: str | None = Header(None),
             x_visitor_id: str | None = Header(None)):
    row = own_case(case_id, visitor_id(x_visitor_id, x_access_code))
    return case_preview(case_id, Case.from_dict(row["data"]))


class RunRequest(BaseModel):
    case_id: str
    mode: str = "short"           # short = 1 question/side, full = up to 6
    models: dict[str, str]        # agent_id -> "mock" or a ":free" model id
    settings: dict = {}           # objections / judge_questions / jury


@app.post("/api/runs")
def create_run(req: RunRequest, x_access_code: str | None = Header(None),
               x_openrouter_key: str | None = Header(None),
               x_visitor_id: str | None = Header(None)):
    who = visitor_id(x_visitor_id, x_access_code)
    row = own_case(req.case_id, who)
    if req.mode not in engine.QUESTIONS:
        raise HTTPException(400, "Mode must be 'short' or 'full'.")
    case = Case.from_dict(row["data"])
    for agent in case.agents:
        model = req.models.get(agent.id)
        if not model:
            raise HTTPException(400, f"Choose a model for {agent.label}.")
        if model not in (model_client.MOCK_MODEL, "openrouter/free") and not model.endswith(":free"):
            raise HTTPException(400, f"{model!r} is not a free model. Only :free models, "
                                     "openrouter/free, or mock are allowed.")
    if any(m != model_client.MOCK_MODEL for m in req.models.values()) \
            and not x_openrouter_key and not is_owner(x_access_code):
        raise HTTPException(401, "Add your own OpenRouter API key on the page (free from "
                                 "OpenRouter), unlock owner mode, or choose the mock model.")
    settings = {**engine.DEFAULT_SETTINGS, **(req.settings or {})}
    run_id = db.create_run(req.case_id, req.mode, req.models,
                           engine.build_plan(case, req.mode, settings),
                           owner_id=who, settings=settings)
    return run_state(run_id)


def exhibits(run_id: str) -> list[dict]:
    """Exhibits only after shown in court (mentioned in a public turn)."""
    import re as _re
    seen = {}
    for t in db.get_turns(run_id):
        for eid in _re.findall(r"\bE\d+\b", t["text"]):
            seen.setdefault(eid, {"id": eid, "introduced_by": t["speaker"],
                                  "day": t["day"], "seq": t["seq"]})
    return [seen[k] for k in sorted(seen, key=lambda x: int(x[1:]))]


def run_state(run_id: str) -> dict:
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(404, "Trial not found.")
    case_row = db.get_case(run["case_id"])
    case = Case.from_dict(case_row["data"])
    return {
        "run_id": run_id, "case_id": run["case_id"], "case_name": case.name,
        "status": run["status"], "mode": run["mode"], "models": run["models"],
        "agents": [{"id": a.id, "role": a.role, "label": a.label} for a in case.agents],
        "turns": db.get_turns(run_id),
        "pointer": run["pointer"], "total_steps": len(run["plan"]),
        "error": run["error"], "verdict": run["verdict"],
        "verdict_label": run["verdict_label"],
        "calls_this_run": db.calls_for_run(run_id),
        "calls_today_local": db.calls_today(),
        "estimate_calls": engine.estimate_calls(case, run["mode"], run.get("settings")),
        "settings": run.get("settings") or {}, "log": run.get("log") or [],
        "wait_until": run.get("wait_until"),
        "exhibits": exhibits(run_id),
    }


@app.get("/api/runs/{run_id}")
def get_run(run_id: str, x_access_code: str | None = Header(None),
            x_visitor_id: str | None = Header(None)):
    own_run(run_id, visitor_id(x_visitor_id, x_access_code))
    return run_state(run_id)


@app.post("/api/runs/{run_id}/next")
def next_turn(run_id: str, x_access_code: str | None = Header(None),
              x_openrouter_key: str | None = Header(None),
              x_visitor_id: str | None = Header(None)):
    own_run(run_id, visitor_id(x_visitor_id, x_access_code))
    engine.next_turn(run_id, user_key=x_openrouter_key,
                     allow_server_key=is_owner(x_access_code))
    return run_state(run_id)


@app.post("/api/runs/{run_id}/pause")
def pause(run_id: str, x_access_code: str | None = Header(None),
          x_visitor_id: str | None = Header(None)):
    run = own_run(run_id, visitor_id(x_visitor_id, x_access_code))
    if run["status"] != "completed":
        db.update_run(run_id, status="paused", pause_requested=1)
    return run_state(run_id)


@app.get("/api/runs/{run_id}/truth")
def truth(run_id: str, x_access_code: str | None = Header(None),
          x_visitor_id: str | None = Header(None)):
    """Revealed only after the verdict — enforced here, not just in the UI."""
    run = own_run(run_id, visitor_id(x_visitor_id, x_access_code))
    if run["status"] != "completed":
        raise HTTPException(403, "The truth stays sealed until after the verdict.")
    case = Case.from_dict(db.get_case(run["case_id"])["data"])
    return {"truth_files": case.truth_files, "score_points": case.score_points,
            "marks": run["score"], "verdict": run["verdict"],
            "verdict_label": run["verdict_label"]}


class ScoreRequest(BaseModel):
    marks: dict[str, str]  # point_id -> got | partial | missed


@app.post("/api/runs/{run_id}/score")
def score(run_id: str, req: ScoreRequest, x_access_code: str | None = Header(None),
          x_visitor_id: str | None = Header(None)):
    run = own_run(run_id, visitor_id(x_visitor_id, x_access_code))
    if run["status"] != "completed":
        raise HTTPException(403, "Scoring opens after the verdict.")
    marks = {k: v for k, v in req.marks.items() if v in ("got", "partial", "missed")}
    db.update_run(run_id, score=marks)
    return {"marks": marks}


@app.get("/api/runs/{run_id}/transcript")
def transcript(run_id: str, x_access_code: str | None = Header(None),
               x_visitor_id: str | None = Header(None)):
    run = own_run(run_id, visitor_id(x_visitor_id, x_access_code))
    case = Case.from_dict(db.get_case(run["case_id"])["data"])
    lines = [f"AI COURT — {case.name}", f"Mode: {run['mode']} trial",
             "Models: " + ", ".join(f"{case.agent(a).label}={m}" for a, m in run["models"].items()),
             "", "PUBLIC RECORD (private Defense–Accused chat is never included)", ""]
    current_day = None
    for t in db.get_turns(run_id):
        if t["day"] != current_day:
            current_day = t["day"]
            lines += [f"--- Day {current_day} ---", ""]
        lines.append(f"[{t['seq']}] {t['speaker']}: {t['text']}")
    if run["status"] == "completed":
        lines += ["", "--- TRUTH (revealed after the verdict) ---", ""]
        for tf in case.truth_files:
            lines += [tf["text"], ""]
        if run["score"]:
            got = sum(1 for v in run["score"].values() if v == "got")
            partial = sum(1 for v in run["score"].values() if v == "partial")
            lines.append(f"Score: {got + partial * 0.5} / {len(case.score_points)} "
                         f"({got} got, {partial} partial, marked by you)")
    return PlainTextResponse("\n".join(lines), headers={
        "Content-Disposition": f'attachment; filename="ai-court-{run_id}.txt"'})


@app.get("/api/runs")
def runs(x_access_code: str | None = Header(None),
         x_visitor_id: str | None = Header(None)):
    who = visitor_id(x_visitor_id, x_access_code)
    out = []
    for r in db.list_runs(None if who == "owner" else who):
        case = Case.from_dict(db.get_case(r["case_id"])["data"]) if db.get_case(r["case_id"]) else None
        total = len(case.score_points) if case else 0
        got = sum(1 for v in r["score"].values() if v == "got")
        partial = sum(1 for v in r["score"].values() if v == "partial")
        out.append({
            "run_id": r["id"], "case_name": r["case_name"], "mode": r["mode"],
            "status": r["status"], "verdict_label": r["verdict_label"],
            "models": r["models"], "created_at": r["created_at"],
            "calls": db.calls_for_run(r["id"]),
            "score": (got + partial * 0.5) if r["score"] else None,
            "score_total": total,
        })
    return {"runs": out}


# --- Phase 2: background worker (always-on host / own computer) ---------
FALLBACK_MODELS = ["openrouter/free", "z-ai/glm-5.3:free",
                   "google/gemma-4-31b-it:free", "google/gemma-4-26b-a4b-it:free"]


def _next_midnight_utc() -> datetime:
    now = datetime.now(timezone.utc)
    return (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)


def _worker(run_id: str, allow_server_key: bool):
    failures = 0
    while True:
        run = db.get_run(run_id)
        if not run or run["status"] in ("completed", "paused"):
            return
        if run.get("pause_requested"):
            db.update_run(run_id, status="paused", pause_requested=0)
            return
        key = _worker_keys.get(run_id)
        needs_key = any(m != "mock" for m in run["models"].values())
        if needs_key and not key and not allow_server_key:
            db.update_run(run_id, status="waiting_key",
                          error="Your API key is needed again (it is never stored). "
                                "Paste it and press Start.")
            return
        result = engine.next_turn(run_id, user_key=key,
                                  allow_server_key=allow_server_key)
        if result.get("done"):
            return
        if result.get("busy"):
            time.sleep(2); continue
        if result.get("error"):
            failures += 1
            err = result["error"]
            if "daily" in err.lower() or "midnight" in err.lower():
                wait = _next_midnight_utc()
                db.update_run(run_id, status="waiting", wait_until=wait.isoformat(),
                              error=f"Daily free limit reached. Waiting — resumes "
                                    f"{wait.isoformat()} (midnight UTC).")
                db.append_log(run_id, "Daily limit: waiting until midnight UTC.")
                while datetime.now(timezone.utc) < wait:
                    r = db.get_run(run_id)
                    if not r or r["status"] == "paused" or r.get("pause_requested"):
                        return
                    time.sleep(30)
                db.update_run(run_id, status="running", wait_until=None, error=None)
                failures = 0
                continue
            if failures >= 4:  # try another free model for the stuck role
                run = db.get_run(run_id)
                step = run["plan"][run["pointer"]] if run["pointer"] < len(run["plan"]) else {}
                agent_id = step.get("agent")
                if agent_id and run["models"].get(agent_id) not in (None, "mock"):
                    current = run["models"][agent_id]
                    nxt = next((m for m in FALLBACK_MODELS if m != current), "openrouter/free")
                    models = {**run["models"], agent_id: nxt}
                    db.update_run(run_id, models=models)
                    db.append_log(run_id, f"Switched {agent_id} model {current} -> {nxt} after failures.")
                failures = 0
            delay = min(120, 8 * (2 ** min(failures, 4)))
            db.append_log(run_id, f"Retry in {delay}s: {err[:120]}")
            db.update_run(run_id, status="running")
            time.sleep(delay)
        else:
            failures = 0


def start_worker(run_id: str, allow_server_key: bool):
    t = _worker_threads.get(run_id)
    if t and t.is_alive():
        return
    db.update_run(run_id, status="running", pause_requested=0, error=None)
    t = threading.Thread(target=_worker, args=(run_id, allow_server_key), daemon=True)
    _worker_threads[run_id] = t
    t.start()


@app.post("/api/runs/{run_id}/start")
def start(run_id: str, x_access_code: str | None = Header(None),
          x_openrouter_key: str | None = Header(None),
          x_visitor_id: str | None = Header(None)):
    own_run(run_id, visitor_id(x_visitor_id, x_access_code))
    if x_openrouter_key:
        _worker_keys[run_id] = x_openrouter_key  # memory only
    start_worker(run_id, is_owner(x_access_code))
    return run_state(run_id)


@app.on_event("startup")
def resume_unfinished():
    """Resume running trials after a restart (owner/server-key or mock)."""
    try:
        for r in db.list_runs():
            if r["status"] in ("running", "waiting"):
                start_worker(r["id"], allow_server_key=bool(model_client.api_key()))
    except Exception:
        pass


# --- Phase 4: live updates (SSE) -----------------------------------------
@app.get("/api/runs/{run_id}/events")
def events(run_id: str, after: int = 0, visitor: str = "", code: str = ""):
    own_run(run_id, visitor_id(visitor or None, code or None))

    def stream():
        sent = after
        for _ in range(600):  # ~10 minutes, client reconnects with after=
            turns = [t for t in db.get_turns(run_id) if t["seq"] > sent]
            for t in turns:
                sent = t["seq"]
                yield f"id: {t['seq']}\ndata: {_json.dumps(t)}\n\n"
            run = db.get_run(run_id)
            yield f"event: status\ndata: {_json.dumps({'status': run['status'], 'pointer': run['pointer'], 'error': run['error'], 'wait_until': run.get('wait_until')})}\n\n"
            if run["status"] == "completed" and not turns:
                return
            time.sleep(1)
    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# --- Owner database viewer -------------------------------------------------
@app.get("/api/admin/db")
def admin_db(x_access_code: str | None = Header(None)):
    if not is_owner(x_access_code):
        raise HTTPException(403, "Owner mode only.")
    out = {"path": db.db_path(), "tables": {}}
    with db.connect() as conn:
        for table in ("cases", "runs", "turns", "private_messages", "api_calls"):
            rows = [dict(r) for r in conn.execute(f"SELECT * FROM {table} ORDER BY rowid DESC LIMIT 100")]
            for r in rows:
                for k, v in list(r.items()):
                    if isinstance(v, str) and len(v) > 600:
                        r[k] = v[:600] + " …[truncated]"
            out["tables"][table] = rows
    return out
