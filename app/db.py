"""SQLite storage. Saved after every turn, so a trial can resume later.

Locally the database is data/aicourt.db. On Vercel the filesystem is
temporary, so it defaults to /tmp/aicourt.db (set AICOURT_DB_PATH to
change it). WARNING: the database holds private files and the TRUTH —
never share it or commit it to git.
"""
from __future__ import annotations

import json
import os
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path

_lock = threading.Lock()


def db_path() -> str:
    env = os.environ.get("AICOURT_DB_PATH")
    if env:
        return env
    if os.environ.get("VERCEL"):
        return "/tmp/aicourt.db"
    return str(Path(__file__).resolve().parent.parent / "data" / "aicourt.db")


def connect() -> sqlite3.Connection:
    path = db_path()
    if path != ":memory:":
        Path(path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.executescript("""
    CREATE TABLE IF NOT EXISTS cases (
        id TEXT PRIMARY KEY, name TEXT, created_at TEXT, data TEXT);
    CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, case_id TEXT, status TEXT, mode TEXT,
        models TEXT, plan TEXT, pointer INTEGER, verdict TEXT,
        verdict_label TEXT, error TEXT, score TEXT,
        created_at TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, seq INTEGER,
        day INTEGER, speaker TEXT, role TEXT, kind TEXT, text TEXT);
    CREATE TABLE IF NOT EXISTS private_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT,
        speaker TEXT, role TEXT, text TEXT, created_at TEXT);
    CREATE TABLE IF NOT EXISTS api_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, model TEXT,
        day_utc TEXT, created_at TEXT);
    """)
    for table, col, typ in [("cases","owner_id","TEXT"),("runs","owner_id","TEXT"),
                            ("runs","settings","TEXT"),("runs","lock_owner","TEXT"),
                            ("runs","lock_at","REAL"),("runs","pause_requested","INTEGER"),
                            ("runs","wait_until","TEXT"),("runs","log","TEXT")]:
        cols = [r[1] for r in conn.execute(f"PRAGMA table_info({table})")]
        if col not in cols:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {typ}")
    conn.commit()
    return conn


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _exec(sql: str, params=()):
    with _lock, connect() as conn:
        cur = conn.execute(sql, params)
        conn.commit()
        return cur


def _one(sql: str, params=()):
    with connect() as conn:
        row = conn.execute(sql, params).fetchone()
        return dict(row) if row else None


def _all(sql: str, params=()):
    with connect() as conn:
        return [dict(r) for r in conn.execute(sql, params).fetchall()]


# --- cases ---------------------------------------------------------------
def save_case(case_dict: dict, owner_id: str = "") -> str:
    case_id = uuid.uuid4().hex[:12]
    _exec("INSERT INTO cases (id,name,created_at,data,owner_id) VALUES (?,?,?,?,?)",
          (case_id, case_dict["name"], now(), json.dumps(case_dict), owner_id))
    return case_id


def get_case(case_id: str) -> dict | None:
    row = _one("SELECT * FROM cases WHERE id=?", (case_id,))
    if not row:
        return None
    row["data"] = json.loads(row["data"])
    return row


def list_cases(owner_id: str | None = None) -> list[dict]:
    if owner_id is None:
        return _all("SELECT id, name, created_at FROM cases ORDER BY created_at DESC")
    return _all("SELECT id, name, created_at FROM cases WHERE owner_id=? ORDER BY created_at DESC",
                (owner_id,))


# --- runs ----------------------------------------------------------------
def create_run(case_id: str, mode: str, models: dict, plan: list,
               owner_id: str = "", settings: dict | None = None) -> str:
    run_id = uuid.uuid4().hex[:12]
    _exec("""INSERT INTO runs (id,case_id,status,mode,models,plan,pointer,verdict,
             verdict_label,error,score,created_at,updated_at,owner_id,settings,log)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
          (run_id, case_id, "ready", mode, json.dumps(models), json.dumps(plan),
           0, None, None, None, json.dumps({}), now(), now(), owner_id,
           json.dumps(settings or {}), json.dumps([])))
    return run_id


def acquire_lock(run_id: str, token: str, stale_after: float = 180) -> bool:
    import time as _time
    cur = _exec("""UPDATE runs SET lock_owner=?, lock_at=? WHERE id=?
                   AND (lock_owner IS NULL OR lock_at < ?)""",
                (token, _time.time(), run_id, _time.time() - stale_after))
    return cur.rowcount == 1


def release_lock(run_id: str, token: str):
    _exec("UPDATE runs SET lock_owner=NULL WHERE id=? AND lock_owner=?", (run_id, token))


def append_log(run_id: str, message: str):
    row = _one("SELECT log FROM runs WHERE id=?", (run_id,))
    log = json.loads(row["log"] or "[]") if row else []
    log.append({"at": now(), "message": message})
    _exec("UPDATE runs SET log=? WHERE id=?", (json.dumps(log[-50:]), run_id))


def get_run(run_id: str) -> dict | None:
    row = _one("SELECT * FROM runs WHERE id=?", (run_id,))
    if not row:
        return None
    for f in ("models", "plan", "score", "settings", "log"):
        row[f] = json.loads(row.get(f) or ("{}" if f in ("models","score","settings") else "[]"))
    return row


def update_run(run_id: str, **fields):
    fields["updated_at"] = now()
    for f in ("models", "plan", "score", "settings", "log"):
        if f in fields:
            fields[f] = json.dumps(fields[f])
    cols = ", ".join(f"{k}=?" for k in fields)
    _exec(f"UPDATE runs SET {cols} WHERE id=?", (*fields.values(), run_id))


def list_runs(owner_id: str | None = None) -> list[dict]:
    where = "" if owner_id is None else "WHERE r.owner_id=?"
    params = () if owner_id is None else (owner_id,)
    rows = _all(f"""SELECT r.*, c.name AS case_name FROM runs r
                   JOIN cases c ON c.id = r.case_id {where}
                   ORDER BY r.created_at DESC LIMIT 100""", params)
    for r in rows:
        r["models"] = json.loads(r["models"])
        r["score"] = json.loads(r["score"])
        r.pop("settings", None); r.pop("log", None)
        r.pop("plan", None)
    return rows


# --- turns / private chat / usage ---------------------------------------
def add_turn(run_id: str, day: int, speaker: str, role: str, kind: str, text: str) -> int:
    seq = (_one("SELECT COALESCE(MAX(seq),0)+1 AS n FROM turns WHERE run_id=?", (run_id,)) or {"n": 1})["n"]
    _exec("INSERT INTO turns (run_id, seq, day, speaker, role, kind, text) VALUES (?,?,?,?,?,?,?)",
          (run_id, seq, day, speaker, role, kind, text))
    return seq


def get_turns(run_id: str) -> list[dict]:
    return _all("SELECT seq, day, speaker, role, kind, text FROM turns WHERE run_id=? ORDER BY seq", (run_id,))


def add_private(run_id: str, speaker: str, role: str, text: str):
    _exec("INSERT INTO private_messages (run_id, speaker, role, text, created_at) VALUES (?,?,?,?,?)",
          (run_id, speaker, role, text, now()))


def get_private(run_id: str) -> list[dict]:
    return _all("SELECT speaker, role, text FROM private_messages WHERE run_id=? ORDER BY id", (run_id,))


def record_api_call(run_id: str, model: str):
    _exec("INSERT INTO api_calls (run_id, model, day_utc, created_at) VALUES (?,?,?,?)",
          (run_id, model, datetime.now(timezone.utc).date().isoformat(), now()))


def calls_today() -> int:
    row = _one("SELECT COUNT(*) AS n FROM api_calls WHERE day_utc=?",
               (datetime.now(timezone.utc).date().isoformat(),))
    return row["n"] if row else 0


def calls_for_run(run_id: str) -> int:
    row = _one("SELECT COUNT(*) AS n FROM api_calls WHERE run_id=?", (run_id,))
    return row["n"] if row else 0
