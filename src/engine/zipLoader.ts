// Case ZIP loading and strict file mapping.
//
// File names decide everything. Unknown, missing, duplicate or empty
// files stop the load with a clear error. Nothing is guessed: a file
// is never silently assigned to a role, and a "Hear ..." name that
// matches nobody (or several people) stops the load and lists the cast.

import JSZip from "jszip";
import type { Agent, CaseData, FileMapping, Role, TrialDay } from "./types";

export const MAX_ZIP_BYTES = 5 * 1024 * 1024;
export const MAX_FILE_BYTES = 200 * 1024;
export const MAX_FILES = 50;

export class CaseFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaseFormatError";
  }
}

const SINGLES: Record<string, { role: Role; label: string }> = {
  "prosecutor.txt": { role: "prosecutor", label: "Prosecutor" },
  "prosecution.txt": { role: "prosecutor", label: "Prosecutor" },
  "defense.txt": { role: "defense", label: "Defense Lawyer" },
  "defence.txt": { role: "defense", label: "Defense Lawyer" },
  "defense_lawyer.txt": { role: "defense", label: "Defense Lawyer" },
  "defence_lawyer.txt": { role: "defense", label: "Defense Lawyer" },
  "accused.txt": { role: "accused", label: "Accused" },
  "defendant.txt": { role: "accused", label: "Accused" },
  "police.txt": { role: "police", label: "Police Investigator" },
  "investigator.txt": { role: "police", label: "Police Investigator" },
};

const ALLOWED_HINT =
  "Allowed: prosecutor.txt, defense.txt, accused.txt, police.txt, " +
  "complainant_*.txt, victim_*.txt, witness_*.txt, day_releases.txt, " +
  "TRUTH_*.txt, 00_README.txt.";

function personName(text: string): string | null {
  const m = text.match(/your name and role\s*:\s*([^,\n]+)/i);
  return m?.[1]?.trim() || null;
}

/** Words after "Your name and role: Name, ..." e.g. "doctor", "victim". */
function roleDescriptionWords(text: string): string[] {
  const m = text.match(/your name and role\s*:[^,\n]+,\s*([^\n]+)/i);
  if (!m?.[1]) return [];
  return m[1]
    .toLowerCase()
    .replace(/[()]/g, " ")
    .split(/[^a-z]+/)
    .filter((w) => w.length > 2);
}

function isUnsafePath(name: string): boolean {
  if (name.startsWith("/") || name.startsWith("\\")) return true;
  if (/^[a-zA-Z]:/.test(name)) return true;
  return name.split(/[\\/]/).some((part) => part === "..");
}

function isJunk(name: string): boolean {
  const base = name.split("/").pop() ?? "";
  return name.includes("__MACOSX") || base === ".DS_Store" || base.startsWith("._");
}

/**
 * Normalise a files map: reject unsafe paths, drop OS junk, strip one
 * shared top folder. Returns basename -> text.
 */
function normaliseFiles(files: Record<string, string>): Record<string, string> {
  const entries = Object.entries(files).filter(([name]) => !isJunk(name));
  if (entries.length === 0) throw new CaseFormatError("The ZIP contains no case files.");
  if (entries.length > MAX_FILES) {
    throw new CaseFormatError(`Too many files: ${entries.length} (limit ${MAX_FILES}).`);
  }
  for (const [name, text] of entries) {
    if (isUnsafePath(name)) {
      throw new CaseFormatError(`Unsafe path in ZIP: ${name}`);
    }
    if (new TextEncoder().encode(text).length > MAX_FILE_BYTES) {
      throw new CaseFormatError(`File too large: ${name} (limit 200 KB).`);
    }
  }

  // Strip one shared top folder, e.g. "my-case/prosecutor.txt".
  let names = entries.map(([name]) => name);
  const firstParts = names.map((n) => n.split("/")[0]);
  const sharedTop =
    names.every((n) => n.includes("/")) &&
    firstParts.every((p) => p === firstParts[0])
      ? firstParts[0]
      : null;
  if (sharedTop) names = names.map((n) => n.slice(sharedTop.length + 1));

  const out: Record<string, string> = {};
  entries.forEach(([, text], i) => {
    const name = names[i] ?? "";
    if (name.includes("/")) {
      throw new CaseFormatError(
        `Unexpected nested file: ${name}. Put all case files at the top level (or in one folder).`,
      );
    }
    if (out[name] !== undefined) {
      throw new CaseFormatError(`Duplicate file in ZIP: ${name}`);
    }
    out[name] = text.replace(/\r\n?/g, "\n");
  });
  return out;
}

function extractPublicRecord(readme: string): string {
  const m = readme.match(
    /PUBLIC RECORD(?: AT START)?\s*:\s*\n?([\s\S]*?)(?:\n\s*\n|$)/i,
  );
  const text = m?.[1]?.trim();
  if (!text) {
    throw new CaseFormatError(
      "00_README.txt needs a PUBLIC RECORD: paragraph (the only part that enters court).",
    );
  }
  return text;
}

function extractScorePoints(truthFiles: { text: string }[]): string[] {
  const points: string[] = [];
  for (const { text } of truthFiles) {
    let inScore = false;
    for (const line of text.split("\n")) {
      if (/^score points\s*:/i.test(line.trim())) {
        inScore = true;
        continue;
      }
      if (inScore) {
        const m = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.+)$/);
        if (m?.[1]) points.push(m[1].trim());
      }
    }
  }
  return points;
}

/** Resolve one "Hear ..." token to agent ids, or stop with a clear error. */
function resolveHearToken(token: string, agents: Agent[]): string[] {
  const norm = token.trim().toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ");
  const people = agents
    .filter((a) => a.role !== "judge")
    .map((a) => a.label)
    .join(", ");
  const fail = (why: string): never => {
    throw new CaseFormatError(
      `day_releases.txt: ${why} '${token.trim()}'. People in this case: ${people}.`,
    );
  };
  if (!norm) return [];

  const byRole = (role: Role) => agents.filter((a) => a.role === role);
  if (norm === "all witnesses" || norm === "witnesses") {
    return byRole("witness").map((a) => a.id);
  }
  if (norm === "victims" || norm === "complainants") {
    return byRole("complainant").map((a) => a.id);
  }
  const roleWords: Record<string, Role> = {
    victim: "complainant",
    complainant: "complainant",
    police: "police",
    investigator: "police",
    officer: "police",
    prosecutor: "prosecutor",
    prosecution: "prosecutor",
    defense: "defense",
    defence: "defense",
    accused: "accused",
    defendant: "accused",
    witness: "witness",
  };
  const role = roleWords[norm];
  if (role) {
    const hits = byRole(role);
    if (hits.length === 1) return [hits[0]!.id];
    if (hits.length > 1) {
      fail(`ambiguous name (matches ${hits.map((h) => h.label).join(", ")})`);
    }
    fail("nobody in the case is");
  }

  const hits = agents.filter((a) => {
    if (a.role === "judge") return false;
    const stem = (a.filename ?? "").replace(/\.txt$/i, "").toLowerCase().replace(/_/g, " ");
    if (stem === norm || a.id.replace(/_/g, " ") === norm) return true;
    if (a.personName) {
      const full = a.personName.toLowerCase();
      if (full === norm || full.split(/\s+/)[0] === norm) return true;
    }
    return a.descriptors.includes(norm);
  });
  if (hits.length === 1) return [hits[0]!.id];
  if (hits.length > 1) {
    fail(`ambiguous name (matches ${hits.map((h) => h.label).join(", ")})`);
  }
  return fail("does not match any person in the case:");
}

function parseDays(dayText: string, agents: Agent[]): TrialDay[] {
  const days: TrialDay[] = [];
  let current: TrialDay | null = null;
  let recallDayNumber: number | null = null;

  const addHear = (list: string) => {
    if (!current) {
      throw new CaseFormatError("day_releases.txt: 'Hear ...' before Day 1.");
    }
    const tokens = list
      .replace(/\.\s*$/, "")
      .split(/\s*,\s*|\s+and\s+|\s*&\s*/i)
      .map((t) => t.trim())
      .filter(Boolean);
    for (const token of tokens) {
      for (const id of resolveHearToken(token, agents)) {
        if (!current.hear.includes(id)) current.hear.push(id);
      }
    }
  };

  for (const rawLine of dayText.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;

    const dayMatch = line.match(/^day\s+(\d+)\b(.*)$/i);
    if (dayMatch) {
      const number = Number(dayMatch[1]);
      const expected = days.length + 1;
      if (number !== expected) {
        throw new CaseFormatError(
          `day_releases.txt: expected Day ${expected}, found Day ${number}. Days must run 1, 2, 3...`,
        );
      }
      current = {
        number,
        releases: [],
        hear: [],
        recall: /recall/i.test(dayMatch[2] ?? ""),
      };
      days.push(current);
      continue;
    }

    const recallMatch = line.match(/^recall(?:\s+day|\s+witnesses)?\s*(?::\s*day\s*(\d+))?\.?$/i);
    if (recallMatch) {
      if (recallMatch[1]) recallDayNumber = Number(recallMatch[1]);
      else if (current) current.recall = true;
      else throw new CaseFormatError("day_releases.txt: recall line before Day 1.");
      continue;
    }

    // "Hear ..." on its own line, or after another sentence:
    // "Public: The pen was found. Hear police."
    // The Hear part is a program instruction, never public.
    const hearOnly = line.match(/^(?:public\s*:\s*)?hear\s+(.+)$/i);
    const hearAfterSentence = line.match(/^(.*[.;])\s*hear\s+(.+)$/i);
    if (hearOnly || hearAfterSentence) {
      const before = hearAfterSentence
        ? (hearAfterSentence[1] ?? "").replace(/^public\s*:\s*/i, "").trim()
        : "";
      if (before) {
        if (!current) throw new CaseFormatError("day_releases.txt: release before Day 1.");
        current.releases.push(before);
      }
      addHear((hearOnly?.[1] ?? hearAfterSentence?.[2]) ?? "");
      continue;
    }

    if (!current) {
      throw new CaseFormatError(
        `day_releases.txt: unexpected line before Day 1: "${line}". Start with "Day 1".`,
      );
    }
    current.releases.push(line.replace(/^(public|release)\s*:\s*/i, ""));
  }

  if (days.length === 0) {
    throw new CaseFormatError('day_releases.txt: no "Day 1" heading found.');
  }
  if (recallDayNumber !== null) {
    const day = days.find((d) => d.number === recallDayNumber);
    if (!day) {
      throw new CaseFormatError(
        `day_releases.txt: recall day is Day ${recallDayNumber}, but the trial has ${days.length} day(s).`,
      );
    }
    day.recall = true;
  }
  if (days.filter((d) => d.recall).length > 1) {
    throw new CaseFormatError("day_releases.txt: more than one recall day marked.");
  }
  return days;
}

/** Parse an already-unzipped case: filename -> text. */
export function parseCaseFiles(input: Record<string, string>): CaseData {
  const files = normaliseFiles(input);
  const agents: Agent[] = [
    {
      id: "judge",
      role: "judge",
      label: "Judge",
      filename: null,
      privateText: null,
      personName: null,
      descriptors: [],
    },
  ];
  const mapping: FileMapping[] = [];
  let readme = "";
  let dayText = "";
  const truthFiles: { filename: string; text: string }[] = [];

  for (const filename of Object.keys(files).sort()) {
    const text = files[filename] ?? "";
    const key = filename.toLowerCase();
    if (!text.trim()) {
      throw new CaseFormatError(`Empty file: ${filename}. Write the contents or remove it.`);
    }

    if (key === "00_readme.txt") {
      readme = text;
      mapping.push({ filename, goesTo: "You only (PUBLIC RECORD enters court)" });
      continue;
    }
    if (key === "day_releases.txt") {
      dayText = text;
      mapping.push({ filename, goesTo: "Program only" });
      continue;
    }
    if (/^truth_.+\.txt$/.test(key)) {
      truthFiles.push({ filename, text });
      mapping.push({ filename, goesTo: "Scoring only — sealed" });
      continue;
    }

    const single = SINGLES[key];
    if (single) {
      const name = personName(text);
      agents.push({
        id: single.role,
        role: single.role,
        label: name && name.toLowerCase() !== single.label.toLowerCase()
          ? `${single.label} (${name})`
          : single.label,
        filename,
        privateText: text,
        personName: name,
        descriptors: roleDescriptionWords(text),
      });
      mapping.push({ filename, goesTo: single.label });
      continue;
    }

    const complainant = key.match(/^(?:complainant|victim)_(.+)\.txt$/);
    if (complainant) {
      const suffix = complainant[1] ?? "";
      const name = personName(text);
      agents.push({
        id: `complainant_${suffix}`,
        role: "complainant",
        label: `Complainant ${suffix.replace(/_/g, " ")}${name ? ` (${name})` : ""}`,
        filename,
        privateText: text,
        personName: name,
        descriptors: [
          ...suffix.split("_").filter((w) => !/^\d+$/.test(w)),
          ...roleDescriptionWords(text),
        ],
      });
      mapping.push({ filename, goesTo: "Complainant" });
      continue;
    }

    const witness = key.match(/^(?:witness|expert)_(.+)\.txt$/);
    if (witness) {
      const suffix = witness[1] ?? "";
      const name = personName(text);
      agents.push({
        id: `witness_${suffix}`,
        role: "witness",
        label: `Witness ${suffix.replace(/_/g, " ")}${name ? ` (${name})` : ""}`,
        filename,
        privateText: text,
        personName: name,
        descriptors: [
          ...suffix.split("_").filter((w) => !/^\d+$/.test(w)),
          ...roleDescriptionWords(text),
        ],
      });
      mapping.push({ filename, goesTo: "Witness" });
      continue;
    }

    const judgeHint = key.startsWith("judge")
      ? " The Judge gets no private file — remove it."
      : "";
    throw new CaseFormatError(`Unknown file: ${filename}.${judgeHint} ${ALLOWED_HINT}`);
  }

  for (const role of ["prosecutor", "defense", "accused", "police"] as Role[]) {
    const count = agents.filter((a) => a.role === role).length;
    if (count === 0) throw new CaseFormatError(`Missing required file for: ${role}. ${ALLOWED_HINT}`);
    if (count > 1) throw new CaseFormatError(`Duplicate ${role} files — keep only one.`);
  }
  if (!agents.some((a) => a.role === "complainant")) {
    throw new CaseFormatError("Missing complainant_*.txt (or victim_*.txt).");
  }
  if (!agents.some((a) => a.role === "witness")) {
    throw new CaseFormatError("Missing witness_*.txt.");
  }
  if (!readme) throw new CaseFormatError("Missing 00_README.txt.");
  if (!dayText) throw new CaseFormatError("Missing day_releases.txt.");
  if (truthFiles.length === 0) throw new CaseFormatError("Missing TRUTH_*.txt.");

  const ids = agents.map((a) => a.id);
  const duplicateId = ids.find((id, i) => ids.indexOf(id) !== i);
  if (duplicateId) {
    throw new CaseFormatError(`Two files both become "${duplicateId}" — rename one.`);
  }

  // Stable cast order: judge, prosecutor, defense, accused,
  // complainants, police, witnesses.
  const order: Role[] = ["judge", "prosecutor", "defense", "accused", "complainant", "police", "witness"];
  agents.sort(
    (a, b) =>
      order.indexOf(a.role) - order.indexOf(b.role) || a.id.localeCompare(b.id),
  );

  const days = parseDays(dayText, agents);
  const recall = days.find((d) => d.recall);

  return {
    name: (readme.split("\n")[0] ?? "Case").trim() || "Case",
    readme,
    publicRecordStart: extractPublicRecord(readme),
    agents,
    mapping,
    days,
    recallDay: recall ? recall.number : null,
    truthFiles,
    scorePoints: extractScorePoints(truthFiles),
  };
}

/** Load a case ZIP (browser File/Blob, or bytes in tests). */
export async function loadCaseZip(
  data: Blob | ArrayBuffer | Uint8Array,
): Promise<CaseData> {
  const size = data instanceof Blob ? data.size : data.byteLength;
  if (size > MAX_ZIP_BYTES) {
    throw new CaseFormatError("ZIP too large (limit 5 MB).");
  }
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    throw new CaseFormatError("That file is not a readable ZIP.");
  }
  const files: Record<string, string> = {};
  const entries = Object.values(zip.files).filter((e) => !e.dir);
  if (entries.length > MAX_FILES) {
    throw new CaseFormatError(`Too many files: ${entries.length} (limit ${MAX_FILES}).`);
  }
  for (const entry of entries) {
    if (isUnsafePath(entry.name)) {
      throw new CaseFormatError(`Unsafe path in ZIP: ${entry.name}`);
    }
    let text: string;
    try {
      text = await entry.async("string");
    } catch {
      throw new CaseFormatError(`Could not read ${entry.name} as text.`);
    }
    files[entry.name] = text;
  }
  return parseCaseFiles(files);
}
