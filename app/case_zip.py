"""ZIP loading for AI Court cases.

Strict by design: files are mapped by name only, unknown or missing files
stop the upload with a clear error, and nothing is ever guessed.
"""
from __future__ import annotations

import io
import re
import zipfile
from dataclasses import dataclass, field

MAX_ZIP_BYTES = 5 * 1024 * 1024          # whole upload
MAX_FILE_BYTES = 200 * 1024              # each .txt inside
MAX_TOTAL_BYTES = 2 * 1024 * 1024        # uncompressed total
MAX_FILES = 50

SINGLE_FILES = {
    "prosecutor.txt": ("prosecutor", "Prosecutor"),
    "defense.txt": ("defense", "Defense Lawyer"),
    "accused.txt": ("accused", "Accused"),
    "police.txt": ("police", "Police Investigator"),
}
REQUIRED_SINGLES = list(SINGLE_FILES) + ["day_releases.txt", "00_readme.txt"]


class CaseError(ValueError):
    """A clear, user-facing problem with the case ZIP."""


@dataclass
class Agent:
    id: str                 # e.g. "prosecutor", "witness_1_maya"
    role: str               # prosecutor/defense/accused/complainant/police/witness/judge
    label: str              # shown in court, e.g. "Witness 1 (Maya)"
    filename: str | None    # None for the Judge (no private file)
    private_text: str | None


@dataclass
class Day:
    number: int
    releases: list[str] = field(default_factory=list)   # becomes public
    hear: list[str] = field(default_factory=list)       # agent ids, program only
    hear_raw: list[str] = field(default_factory=list)


@dataclass
class Case:
    name: str
    readme: str
    public_record_start: str
    agents: list[Agent]                 # includes the Judge (no private file)
    days: list[Day]
    recall_day: int | None
    truth_files: list[dict]             # [{filename, text}] — scoring only
    score_points: list[dict]            # [{id, text}]
    mapping: list[dict]                 # [{filename, goes_to}] for preview
    warnings: list[str] = field(default_factory=list)

    def agent(self, agent_id: str) -> Agent:
        for a in self.agents:
            if a.id == agent_id:
                return a
        raise KeyError(agent_id)

    def to_dict(self) -> dict:
        return {
            "name": self.name, "readme": self.readme,
            "public_record_start": self.public_record_start,
            "agents": [vars(a) for a in self.agents],
            "days": [vars(d) for d in self.days],
            "recall_day": self.recall_day,
            "truth_files": self.truth_files,
            "score_points": self.score_points,
            "mapping": self.mapping, "warnings": self.warnings,
        }

    @classmethod
    def from_dict(cls, d: dict) -> "Case":
        return cls(
            name=d["name"], readme=d["readme"],
            public_record_start=d["public_record_start"],
            agents=[Agent(**a) for a in d["agents"]],
            days=[Day(**x) for x in d["days"]],
            recall_day=d["recall_day"], truth_files=d["truth_files"],
            score_points=d["score_points"], mapping=d["mapping"],
            warnings=d.get("warnings", []),
        )


def _read_zip(data: bytes) -> dict[str, str]:
    if len(data) > MAX_ZIP_BYTES:
        raise CaseError(f"ZIP is too large ({len(data)//1024} KB). Limit is {MAX_ZIP_BYTES//1024//1024} MB.")
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise CaseError("That file is not a valid ZIP.")
    files: dict[str, str] = {}
    total = 0
    for info in zf.infolist():
        raw_name = info.filename
        if raw_name.endswith("/"):
            continue
        # Ignore macOS zip noise only; everything else must map by name.
        parts = raw_name.replace("\\", "/").split("/")
        if "__MACOSX" in parts or parts[-1] == ".DS_Store":
            continue
        if raw_name.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", raw_name) or ".." in parts:
            raise CaseError(f"Unsafe path in ZIP: {raw_name!r}. Paths must stay inside the ZIP.")
        if len(parts) > 2:
            raise CaseError(f"File is nested too deeply: {raw_name!r}. Put files at the top level (one folder is OK).")
        base = parts[-1]
        key = base.lower()
        if key in files:
            raise CaseError(f"Two files have the same name: {base}. Rename one of them.")
        if info.file_size > MAX_FILE_BYTES:
            raise CaseError(f"{base} is too large ({info.file_size//1024} KB). Limit per file is {MAX_FILE_BYTES//1024} KB.")
        total += info.file_size
        if total > MAX_TOTAL_BYTES:
            raise CaseError("The uncompressed case is too large (limit 2 MB of text).")
        if len(files) >= MAX_FILES:
            raise CaseError(f"Too many files (limit {MAX_FILES}).")
        try:
            text = zf.read(info).decode("utf-8-sig")
        except UnicodeDecodeError:
            raise CaseError(f"{base} is not UTF-8 text. Save it as a plain .txt file.")
        if not text.strip():
            raise CaseError(f"{base} is empty.")
        files[key] = text
    if not files:
        raise CaseError("The ZIP contains no files.")
    return files


def _person_name(private_text: str) -> str | None:
    m = re.search(r"(?im)^\s*(?:your\s+)?name(?:\s+and\s+role)?\s*:\s*(.+)$", private_text)
    if not m:
        return None
    name = re.split(r"[,(\-—]", m.group(1).strip())[0].strip()
    return name[:40] or None


def _label(role: str, suffix: str, private_text: str) -> str:
    pretty = suffix.replace("_", " ").strip().title()
    base = {"complainant": "Complainant", "witness": "Witness"}.get(role, role.title())
    label = f"{base} {pretty}".strip() if pretty else base
    name = _person_name(private_text)
    if name and name.lower() not in label.lower():
        label = f"{label} ({name})"
    return label


def extract_public_record(readme: str) -> str:
    """Only the PUBLIC RECORD paragraph of 00_README.txt enters the record."""
    lines = readme.splitlines()
    for i, line in enumerate(lines):
        if re.match(r"(?i)^\s*#*\s*public\s+record\s*:?\s*(.*)$", line):
            rest = re.match(r"(?i)^\s*#*\s*public\s+record\s*:?\s*(.*)$", line).group(1).strip()
            para = [rest] if rest else []
            for nxt in lines[i + 1:]:
                if not nxt.strip():
                    if para:
                        break
                    continue
                if re.match(r"^\s*#", nxt) or re.match(r"(?i)^\s*[A-Z][A-Z ]{3,}:\s*$", nxt):
                    break
                para.append(nxt.strip())
            text = " ".join(p for p in para if p).strip()
            if text:
                return text
            break
    raise CaseError(
        "00_README.txt has no PUBLIC RECORD paragraph. Add a line 'PUBLIC RECORD:' "
        "followed by the paragraph everyone in court may know (the charge, place, date)."
    )


def _hear_matches(text: str, agents: list[Agent]) -> list[str]:
    """Find who a 'Hear ...' instruction names, in the order named."""
    low = " " + text.lower().replace("-", "_") + " "
    hits: list[tuple[int, str]] = []

    def add(pos: int, agent_id: str):
        if agent_id not in [h[1] for h in hits]:
            hits.append((pos, agent_id))

    if re.search(r"\ball\s+witnesses\b|\bwitnesses\b", low):
        pos = re.search(r"\bwitnesses\b", low).start()
        for a in agents:
            if a.role == "witness":
                add(pos, a.id)
    for a in agents:
        if a.role == "judge":
            continue
        needles = {a.id, a.id.replace("_", " ")}
        if a.filename:
            needles.add(a.filename.lower().replace(".txt", ""))
            needles.add(a.filename.lower().replace(".txt", "").replace("_", " "))
        if a.role in ("police", "complainant", "accused", "prosecutor", "defense"):
            needles.add(a.role)
            if a.role == "police":
                needles.update({"police investigator", "investigating officer", "officer"})
            if a.role == "defense":
                needles.update({"defense lawyer", "defence", "defence lawyer"})
        if a.role == "witness":
            suffix = a.id[len("witness_"):]
            first = suffix.split("_")[0]
            if first.isdigit():
                needles.add(f"witness {first}")
            name = _person_name(a.private_text or "")
            if name:
                needles.add(name.lower())
        best = None
        for n in needles:
            if not n:
                continue
            m = re.search(r"(?<![a-z0-9_])" + re.escape(n) + r"(?![a-z0-9_])", low)
            if m and (best is None or m.start() < best):
                best = m.start()
        if best is not None:
            add(best, a.id)
    return [agent_id for _, agent_id in sorted(hits)]


def parse_day_releases(text: str, agents: list[Agent]) -> tuple[list[Day], int | None, list[str]]:
    days: dict[int, Day] = {}
    recall_day: int | None = None
    warnings: list[str] = []
    current: Day | None = None

    def note_recall(fragment: str):
        nonlocal recall_day
        m = re.search(r"(?i)recall[^0-9]{0,20}day\s*(\d+)", fragment) or \
            re.search(r"(?i)day\s*(\d+)[^\n]{0,20}recall", fragment)
        if m:
            recall_day = int(m.group(1))

    for raw in text.splitlines():
        line = raw.strip().lstrip("-•* ").strip()
        if not line:
            continue
        note_recall(line)
        head = re.match(r"(?i)^#*\s*day\s+(\d+)\b[:.\-]?\s*(.*)$", line)
        if head and not re.match(r"(?i)^(hear|public|release)\b", line):
            num = int(head.group(1))
            if num in days:
                raise CaseError(f"day_releases.txt lists Day {num} twice.")
            current = Day(number=num)
            days[num] = current
            rest = head.group(2).strip(" ()")
            if rest and "recall" not in rest.lower():
                line = rest  # text after "Day 2:" is treated as a release line
            else:
                continue
        if current is None:
            continue  # preamble is program-only, never public
        # Split "Hear ..." instructions out of the line; the rest is public.
        hear_part = None
        m = re.search(r"(?i)\b(hear|hearing|call)\b[:\s]+(.+)$", line)
        public_part = line
        if m and (m.start() == 0 or line[m.start() - 1] in ".;"):
            hear_part = m.group(2).strip().rstrip(".")
            public_part = line[:m.start()].strip(" .;")
        public_part = re.sub(r"(?i)^(public|release|released|exhibit|announcement)\s*:\s*", "", public_part).strip()
        if hear_part:
            current.hear_raw.append(hear_part)
            for agent_id in _hear_matches(hear_part, agents):
                if agent_id not in current.hear:
                    current.hear.append(agent_id)
            if not _hear_matches(hear_part, agents):
                raise CaseError(
                    f"day_releases.txt Day {current.number}: 'Hear {hear_part}' does not match "
                    "any person in the case. Name them exactly, e.g. 'Hear police, complainant, witness_1'."
                )
        if public_part and not re.match(r"(?i)^recall\b", public_part):
            current.releases.append(public_part)

    if not days:
        raise CaseError("day_releases.txt has no 'Day 1', 'Day 2', ... headings, so the trial length is unknown.")
    ordered = [days[n] for n in sorted(days)]
    if [d.number for d in ordered] != list(range(1, len(ordered) + 1)):
        raise CaseError(f"day_releases.txt days must run 1, 2, 3... with no gaps. Found: {[d.number for d in ordered]}.")
    if recall_day is not None and recall_day not in days:
        raise CaseError(f"day_releases.txt names Day {recall_day} as the recall day, but there is no Day {recall_day}.")
    heard = {aid for d in ordered for aid in d.hear}
    if not heard:
        # No hearing instructions anywhere: use the standard turn order on Day 1
        # and say so in the preview instead of silently guessing.
        standard = [a.id for a in agents if a.role in ("police", "complainant", "witness")]
        ordered[0].hear = standard
        warnings.append("day_releases.txt names nobody to hear, so Police, Complainant and all Witnesses "
                        "will be heard on Day 1 (standard order). Add 'Hear ...' lines to control this.")
    else:
        for a in agents:
            if a.role in ("police", "complainant", "witness") and a.id not in heard:
                warnings.append(f"{a.label} ({a.filename}) is never named in a 'Hear ...' line, so they will not be questioned.")
    return ordered, recall_day, warnings


def _score_points(truth_files: list[dict]) -> list[dict]:
    points: list[str] = []
    for tf in truth_files:
        for line in tf["text"].splitlines():
            s = line.strip()
            m = re.match(r"^(?:[-•*]|\[\s*\]|\d+[.)])\s+(.+)$", s)
            if m and len(m.group(1)) > 3:
                points.append(m.group(1).strip())
    if not points:  # fall back to paragraphs
        for tf in truth_files:
            for para in re.split(r"\n\s*\n", tf["text"]):
                p = " ".join(para.split())
                if len(p) > 10 and not p.startswith("#"):
                    points.append(p)
    return [{"id": f"p{i+1}", "text": p} for i, p in enumerate(points)]


def load_case_zip(data: bytes, zip_name: str = "case.zip") -> Case:
    files = _read_zip(data)
    agents: list[Agent] = [Agent("judge", "judge", "Judge", None, None)]
    mapping: list[dict] = []
    truth_files: list[dict] = []
    unknown: list[str] = []

    for key in sorted(files):
        text = files[key]
        if key in SINGLE_FILES:
            role, label = SINGLE_FILES[key]
            name = _person_name(text)
            if name and role in ("accused", "police"):
                label = f"{label} ({name})"
            agents.append(Agent(role, role, label, key, text))
            mapping.append({"filename": key, "goes_to": label + " — private file"})
        elif re.match(r"^complainant_.+\.txt$", key):
            suffix = key[len("complainant_"):-4]
            label = _label("complainant", suffix, text)
            agents.append(Agent(f"complainant_{suffix}", "complainant", label, key, text))
            mapping.append({"filename": key, "goes_to": label + " — private file"})
        elif re.match(r"^witness_.+\.txt$", key):
            suffix = key[len("witness_"):-4]
            label = _label("witness", suffix, text)
            agents.append(Agent(f"witness_{suffix}", "witness", label, key, text))
            mapping.append({"filename": key, "goes_to": label + " — private file (separate agent)"})
        elif key == "day_releases.txt":
            mapping.append({"filename": key, "goes_to": "The program only (Clerk) — never sent to a model as-is"})
        elif re.match(r"^truth_.+\.txt$", key):
            truth_files.append({"filename": key, "text": text})
            mapping.append({"filename": key, "goes_to": "Scoring only — revealed after the verdict"})
        elif key == "00_readme.txt":
            mapping.append({"filename": key, "goes_to": "Shown to you; only its PUBLIC RECORD paragraph enters the court record"})
        else:
            unknown.append(key)

    if unknown:
        hint = ""
        if "judge.txt" in unknown:
            hint = " The Judge gets no private file, so remove judge.txt."
        raise CaseError(
            "Unknown file(s) in ZIP: " + ", ".join(sorted(unknown)) + ". "
            "Allowed names: prosecutor.txt, defense.txt, accused.txt, complainant_*.txt, "
            "police.txt, witness_*.txt, day_releases.txt, TRUTH_*.txt, 00_README.txt." + hint
        )
    missing = [f for f in REQUIRED_SINGLES if f not in files]
    if not any(a.role == "complainant" for a in agents):
        missing.append("complainant_*.txt (at least one)")
    if not any(a.role == "witness" for a in agents):
        missing.append("witness_*.txt (at least one)")
    if not truth_files:
        missing.append("TRUTH_*.txt (at least one, for scoring)")
    if missing:
        raise CaseError("Missing required file(s): " + ", ".join(missing) + ".")

    # Stable court order: judge, prosecutor, defense, accused, police,
    # complainants, witnesses.
    order = {"judge": 0, "prosecutor": 1, "defense": 2, "accused": 3, "police": 4, "complainant": 5, "witness": 6}
    agents.sort(key=lambda a: (order[a.role], a.id))

    readme = files["00_readme.txt"]
    public_start = extract_public_record(readme)
    days, recall_day, warnings = parse_day_releases(files["day_releases.txt"], agents)
    first_line = next((ln.strip("# ").strip() for ln in readme.splitlines() if ln.strip()), "")
    name = first_line[:80] if first_line and "public record" not in first_line.lower() else zip_name.rsplit(".", 1)[0]
    return Case(
        name=name, readme=readme, public_record_start=public_start,
        agents=agents, days=days, recall_day=recall_day,
        truth_files=truth_files, score_points=_score_points(truth_files),
        mapping=mapping, warnings=warnings,
    )
