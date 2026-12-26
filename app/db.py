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
def save_case(case_dict: dict) -> str:
    case_id = uuid.uuid4().hex[:12]
    _exec("INSERT INTO cases VALUES (?,?,?,?)",
          (case_id, case_dict["name"], now(), json.dumps(case_dict)))
    return case_id


def get_case(case_id: str) -> dict | None:
    row = _one("SELECT * FROM cases WHERE id=?", (case_id,))
    if not row:
        return None
    row["data"] = json.loads(row["data"])
    return row


def list_cases() -> list[dict]:
    return _all("SELECT id, name, created_at FROM cases ORDER BY created_at DESC")


# --- runs ----------------------------------------------------------------
def create_run(case_id: str, mode: str, models: dict, plan: list) -> str:
    run_id = uuid.uuid4().hex[:12]
    _exec("INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
          (run_id, case_id, "ready", mode, json.dumps(models), json.dumps(plan),
           0, None, None, None, json.dumps({}), now(), now()))
    return run_id


def get_run(run_id: str) -> dict | None:
    row = _one("SELECT * FROM runs WHERE id=?", (run_id,))
    if not row:
        return None
    for f in ("models", "plan", "score"):
        row[f] = json.loads(row[f])
    return row


def update_run(run_id: str, **fields):
    fields["updated_at"] = now()
    for f in ("models", "plan", "score"):
        if f in fields:
            fields[f] = json.dumps(fields[f])
    cols = ", ".join(f"{k}=?" for k in fields)
    _exec(f"UPDATE runs SET {cols} WHERE id=?", (*fields.values(), run_id))


def list_runs() -> list[dict]:
    rows = _all("""SELECT r.*, c.name AS case_name FROM runs r
                   JOIN cases c ON c.id = r.case_id
                   ORDER BY r.created_at DESC LIMIT 100""")
    for r in rows:
        r["models"] = json.loads(r["models"])
        r["score"] = json.loads(r["score"])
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
