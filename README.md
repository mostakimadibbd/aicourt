# AI Court

AI models play every role in a fictional trial — Judge, Prosecutor,
Defense, Accused, victim, police and witnesses. You upload one case
ZIP, press Start, and watch the trial until the verdict. Then the
sealed truth is revealed and you mark the score sheet.

**No server. No database. No account.** The whole trial runs in your
browser window. Saving is on-device browser storage only, so a trial
resumes after you close the page. It runs free as a static site
(for example on Vercel) and works on a phone. The trial only moves
while the page is open.

## Use it

1. Open the site.
2. **Case** screen: drop your case ZIP (or use the sample case, or
   download the template ZIP and fill it in).
3. Paste your own free OpenRouter key (from openrouter.ai/keys)
   and/or your Groq key (from console.groq.com/keys), or set every
   role to **Mock** to test offline with no key. OpenRouter is tried
   first; if its models fail and a Groq key is saved, Groq is used
   automatically and the switch is announced on screen. A role can
   also be set to a "Groq: ..." model to run Groq-first. Use the
   **Test connection** buttons to check each key before a trial.
4. Choose a free model per role (default `openrouter/free`), Short or
   Full trial, and read the estimate: model calls, and about how many
   days at the free limit.
5. **Begin the trial**, then **Start**. It runs by itself to the
   verdict. Pause any time; closing the page is safe — resume from
   "Saved on this device".
6. **Verdict** screen: verdict, the truth, score marking, past trials,
   export the trial as a file, run the case again with other models.
7. **Export report** (Courtroom and Verdict screens): PDF via
   Print → Save as PDF, Word (.docx), HTML, Markdown, plain text or
   JSON — all from one report. Before the verdict it is marked
   "Trial in progress" and contains no truth. Private chat/files are
   included only if you tick the box after the verdict.

## Make a case ZIP

```
my-case.zip
  00_README.txt        PUBLIC RECORD: paragraph
  prosecutor.txt
  defense.txt
  accused.txt
  police.txt
  complainant_1.txt    victim (add _2, _3... any number)
  witness_1_doctor.txt (add more witnesses, any number)
  day_releases.txt
  TRUTH_answer.txt     sealed until the verdict
```

- First line of each person file:
  `Your name and role: Babul Rahman, victim` — then write only what
  that person knows, their secret and their goal.
- The Judge gets no file. Only the `PUBLIC RECORD:` paragraph of
  `00_README.txt` enters court; the rest is shown only to you.
- `day_releases.txt` controls the days:

```
Day 1
Public: The charge is read.
Hear police
Day 2
Public: A new report is shown.
Hear doctor, neighbor and Babul
Day 3
Public: Final day.
Recall witnesses
```

  `Hear ...` names people by name, description (doctor, neighbor) or
  role (victim, police, witness). It may sit on its own line or after
  a sentence. It is a program instruction and never enters the record.
- In `TRUTH_answer.txt`, end with `Score points:` and a numbered list
  to mark after the verdict.
- Unknown, missing, duplicate or empty files stop the load with a
  clear error. Nothing is guessed.

## Secrecy

Each role is a separate model call with its own history. One function
builds every request: common rules + that role's prompt + that role's
private file + the public record. The Defense-Accused private chat is
seen only by those two. `TRUTH_*.txt` and `day_releases.txt` never
enter any request; the truth shows only after the verdict. Automated
tests prove this with a unique secret per person. Requests ask
OpenRouter providers not to collect data (`data_collection: deny`).

## Free-model limits

OpenRouter free (`:free`) models: about 20 requests/minute and 50/day
(1,000/day after buying $10 of credits), resetting at midnight UTC.
Groq's free tier has its own per-minute and per-day request/token
limits, which vary by model. Calls are spaced out automatically;
each turn tries at most 2 times per model and 2 models per provider,
then falls back to the other provider if its key is saved, and tells
you at every step. If a daily limit is hit, the app shows the reset
time in your local time. The estimate before Start shows calls and
days. Note: Groq has no equivalent of OpenRouter's
`data_collection: deny` privacy rule, so a turn that falls back to
Groq goes to Groq under Groq's own privacy rules — the app announces
every such switch, never hides it.

## Your keys

Your OpenRouter and Groq keys are kept only on your device (browser
storage), each sent only to its own provider, and can be removed
with **Forget key**. Never put a key in code or commit one.

**Do not put keys in environment variables.** This is a static site:
anything in an env var is baked into the public JavaScript bundle
where anyone can read it. There is no server to keep a secret, so
keys must live only on each user's device, as above.

## Run locally (beginner)

You need Node.js 18 or newer.

```bash
npm install
npm run dev     # open the printed http://localhost address
npm test        # automated tests (mock model, secrecy, ZIP rules)
npm run build   # static site in dist/
```

## Deploy to Vercel (free, static)

1. Push this folder to a new GitHub repository.
2. In Vercel: **Add New, Project**, import that repository.
3. Framework preset: **Vite** (already set in `vercel.json`).
4. No environment variables — and never add API keys as env vars:
   on a static site they would be public in the bundle. Users paste
   their own keys in the app; keys stay on their device. Deploy.

Do not commit `.env` files or the `.vercel` folder; `.gitignore`
already excludes them.

## Layout

- `src/engine/` — the one trial engine, separate from the UI:
  ZIP loader, plan builder, message builder, OpenRouter + Groq
  clients with automatic fallback, runner, on-device saving.
- `src/main.ts`, `src/style.css` — the three screens:
  Case, Courtroom, Verdict.
- `tests/` — secrecy, ZIP, runner and OpenRouter tests.

If you choose **Groq free models for all roles**, fallback stays on
Groq only: when a Groq model hits its limit, other Groq free models
are tried automatically (announced on screen) and OpenRouter is
never called.
