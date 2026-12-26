# How to write a case ZIP

Put these `.txt` files in one ZIP (top level, or inside one folder).
File names decide everything — unknown or missing files stop the upload
with a clear error. Nothing is guessed.

| File | Goes to |
|---|---|
| `prosecutor.txt` | Prosecutor — private file |
| `defense.txt` | Defense Lawyer — private file |
| `accused.txt` | Accused — private file |
| `complainant_1.txt` | Complainant / victim — private file (`complainant_*.txt` or `victim_*.txt`, any number) |
| `police.txt` | Police Investigator — private file |
| `witness_1_doctor.txt` | Witness — private file, one separate agent per `witness_*.txt`, any number of witnesses |
| `day_releases.txt` | The program only — never sent to a model as-is |
| `TRUTH_answer.txt` | Scoring only — revealed after the verdict (`TRUTH_*.txt`) |
| `00_README.txt` | Shown to you; only its PUBLIC RECORD paragraph enters court |

The Judge gets **no** private file. Do not add `judge.txt`.

## Private file template (one per role)

```
Case name:
Your name and role:
What you know (facts):
Evidence you hold (ID + description):
Your secret:
Your goal:
```

Write in "Your secret" anything the character may hide or lie about.
The common rules say: *You may lie or hide something only if your
private file says so.*

## 00_README.txt

```
The Missing Bakery Till

Any notes for yourself go here. Only you see this file.

PUBLIC RECORD:
On 3 March, £420 was taken from the till... Daniel Reed is charged
with theft. He pleads not guilty. Evidence IDs: E1 ..., E2 ...
```

Only the paragraph after `PUBLIC RECORD:` enters the court record.
Put the charge, place, date and evidence IDs there — nothing secret.

## day_releases.txt

The number of `Day N` headings is the number of trial days.
`Public:` lines are released into the record at the start of that day.
`Hear ...` lines are instructions for the program (who is questioned
that day) and never become public.

```
Day 1
Public: E1 till log is shown to the court: the drawer opened at 18:42.
Hear police, complainant_1
Day 2
Public: E2 CCTV still is shown: a person in a blue jacket, face hidden.
Hear witness_1_maya, witness_2_tom
Day 3 (recall day)
Public: The court sits for final questions.
```

- Name people in `Hear` lines **any way you like** — by filename
  (`witness_1_doctor`), real name (`Babul`, `Babul Rahman`), description
  (`doctor`, `neighbor` — from the filename or the private file's
  "Your name and role:" line), or role (`victim`, `police`, `witness`,
  `all witnesses`). Example: `Hear doctor, neighbor and Babul`.
  Unknown or ambiguous names stop the upload and list everyone in the
  case, so nobody is silently skipped or guessed.
- Mark the recall day with `(recall day)` or a line like
  `Recall day: Day 3`. Each side may then recall up to two witnesses.
- Trial order is fixed by the program: charge → private
  Defense–Accused consultation → openings → questioning per day →
  accused may speak → private consultation → closings → verdict.

## TRUTH_*.txt (scoring only)

No AI ever reads this. After the verdict it is shown to you, and each
bullet point becomes a score point you can mark Got it / Partial / Missed.

```
Priya took the money herself and forgot to record it. Daniel is innocent.

Score points:
- Verdict is Not guilty
- Maya's evidence about 18:40 is brought out
- The CCTV cannot identify the person
```

## Limits

ZIP ≤ 5 MB, each file ≤ 200 KB, ≤ 50 files, plain UTF-8 text only.
A working example is in `sample-case/` — run `python make_sample_zip.py`
and upload `sample-case.zip`.
