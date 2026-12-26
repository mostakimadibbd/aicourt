# ⚖️ AI Court

AI models play every role in a fictional trial — Judge, Prosecutor,
Defense Lawyer, Accused, Complainant, Police Investigator and Witnesses.
You upload **one case ZIP** and the app sets up everything automatically.

**Secrecy is the core design:** each role gets its own API call containing
only the common rules + its role prompt + its own private file + the
public record. The Defense and Accused also share a private chat only
they can see. The TRUTH file is never sent to any model; it is revealed
to you only after the verdict, for scoring. Automated tests prove no
agent receives another agent's private text.

Stack: Python (FastAPI) backend, one HTML/JS page that works on a phone,
SQLite storage.

## Run it on your computer (beginner steps)

1. Install Python 3.11+ from https://www.python.org/downloads/
   (on Windows, tick "Add Python to PATH").
2. Download this project (green **Code** button → **Download ZIP** on
   GitHub) and unzip it. Open a terminal in the folder.
3. Create a virtual environment and install the packages:

   **Windows (PowerShell):**
   ```powershell
   py -m venv .venv
   .venv\Scripts\Activate.ps1
   pip install -r requirements.txt
   ```
   **Mac / Linux:**
   ```bash
   python3 -m venv .venv
   source .venv/bin/activate
   pip install -r requirements.txt
   ```
4. Get a free OpenRouter key at https://openrouter.ai/keys, copy
   `.env.example` to `.env`, and put your key in it:
   ```
   OPENROUTER_API_KEY=sk-or-...
   ```
   (You can skip this and use the built-in **mock model** to test.)
5. Start the app:
   ```bash
   uvicorn app.main:app --port 8000
   ```
6. Open http://localhost:8000 in your browser.
   To use it on your phone on the same Wi-Fi, start with
   `uvicorn app.main:app --host 0.0.0.0 --port 8000` and open
   `http://<your-computer-IP>:8000` on the phone. Only do this on a
   network you trust — see the safety notes below.
7. Try the sample case: run `python make_sample_zip.py`, then upload
   `sample-case.zip` on the page. Choose the mock model for a free,
   instant test trial, or pick real `:free` models.

## Deploy to Vercel

This repo is Vercel-ready (`vercel.json`; Vercel's FastAPI preset finds
`app/main.py` and routes everything to it — do not add rewrites).

1. Import the GitHub repo in Vercel (Framework Preset: **Other**).
2. In **Settings → Environment Variables**, add:
   - `OPENROUTER_API_KEY` — your key (server-side only, never in the browser)
   - `AICOURT_ACCESS_CODE` — your owner code. Visitors don't need it:
     they bring their own OpenRouter key (kept in their browser tab,
     never stored on the server) or use the mock model. Entering the
     owner code unlocks your server key so you don't paste yours.
     Nobody can spend your quota without the code.
3. Deploy. Open the URL, enter your access code, upload a case ZIP.

**Honest Vercel limits:** Vercel has no permanent disk, so SQLite lives
in temporary storage (`/tmp`) and can reset on redeploy or after idle
time. Trials save after every turn and can be resumed while the
instance lives, but **download the transcript** as your permanent copy.
For permanent repeat-trial history, run the app on your own computer.
**Start** runs turn-by-turn from the page (each turn is one short
request), so keep the tab open while it runs; **Pause**/**Next turn**
and resuming later work the same everywhere.

## How a trial works

1. **Upload** the case ZIP → the app shows the file mapping. Unknown or
   missing files stop with a clear error; nothing is guessed.
   Case format: see [CASE_FORMAT.md](CASE_FORMAT.md).
2. **Choose a model per role.** Default is `openrouter/free` (always
   routes to an available free model); specific `:free` models and the
   mock model are also available. One API key, shared by all roles,
   kept on the server in `.env` / Vercel env vars — never in the
   browser or logs.
3. **Short trial** (1 question per side per witness) or **Full trial**
   (up to 6). The page estimates the model calls before you start.
4. **Start / Pause / Next turn.** The trial shows as a chat with day
   labels. Order: charge → openings → witness questioning (per
   `day_releases.txt`) → recall day → accused (optional) → closings →
   verdict. Lawyers may say PASS.
5. **After the verdict only**, the truth and score sheet open. Mark each
   point Got it / Partial / Missed, and download the full transcript.
6. **Run the same case again** with different models — the Past trials
   table compares verdicts and scores.

Role prompts are editable text files in `prompts/` (`common.txt`,
`judge.txt`, `prosecutor.txt`, …). Restart the app after editing.

## Free limits (checked against OpenRouter's docs, Dec 2026)

Free (`:free`) models: **20 requests/minute** and **50 requests/day**,
rising to **1,000/day** after buying $10 of credits in total. The daily
count resets at midnight UTC, and failed attempts count too. The app
queues calls one at a time, spaces them out, waits on rate limits,
saves after every turn, and shows calls used today. A short trial
usually fits in one day; a full trial may take two days on the free
limit — just press Resume tomorrow.

Privacy: requests ask OpenRouter to route only to providers that do
not collect/train on data (`provider.data_collection: "deny"`), hidden
model reasoning is excluded and never enters the record, and no option
that logs or trains on prompts is enabled. Also check your OpenRouter
account privacy settings. Still: use fictional cases, not real secrets.

## Safety notes

- The SQLite database (`data/aicourt.db` locally) contains private
  files and the TRUTH in plain text. Never share or commit it
  (`.gitignore` already excludes it and `.env`).
- There is no user account system. On a public deployment set
  `AICOURT_ACCESS_CODE` so only you can use the server key; visitors
  use their own keys. Visitor keys pass through the server to
  OpenRouter per request and are never stored or logged — still,
  only enter your key on a deployment you trust.
- This is a fictional simulation for research, not legal advice.

## Tests

```bash
pip install pytest
python -m pytest tests/ -q
```

Tests cover ZIP mapping/errors, secrecy (including capturing every
request in a full mock trial), trial order/PASS/recall/private chat,
resume, sealed truth, scoring and transcript download.

## Automatic trials, hosting, and the database

Pressing **Start** runs the trial in a server-side background worker:
it retries rate limits/timeouts/empty replies with growing delays,
switches a stuck role to another free model (noted in the trial log),
waits through the daily free limit (resets midnight UTC) and resumes
by itself, and resumes unfinished trials after a server restart.
Visitor API keys are kept in server memory only — never written to
disk; after a restart the page asks for the key again.

**Hosting options (choose before relying on auto-trials):**
- **Your own computer (free):** `uvicorn app.main:app --host 0.0.0.0 --port 8000`.
  Permanent database, worker runs while the computer is on.
- **Always-on host (small cost):** e.g. a $4–6/month VPS or a paid
  always-on web service. Permanent disk + worker. Set `AICOURT_DB_PATH`
  to a persistent path, `OPENROUTER_API_KEY`, `AICOURT_ACCESS_CODE`.
- **Vercel (current, free):** serverless — the worker only runs while
  requests keep arriving and `/tmp` storage is temporary, so trials can
  vanish between visits. Fine for demos, not for unattended trials.

**Database:** SQLite. Locally `data/aicourt.db`; on Vercel
`/tmp/aicourt.db` (temporary). Tables: `cases`, `runs`, `turns`,
`private_messages`, `api_calls`. View it with DB Browser for SQLite,
`sqlite3 data/aicourt.db ".tables"`, or the owner-only
**🗄️ View database** button on the Cases page. It contains private
files and the TRUTH — never share or commit it.

Each visitor only sees their own cases/trials (browser visitor ID);
the owner code sees everything. Screens: Cases · Setup · Courtroom ·
Result, with live transcript (SSE), search/filter, exhibits, optional
objections/Judge questions/jury in Setup.
