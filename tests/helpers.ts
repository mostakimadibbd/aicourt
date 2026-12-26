import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCaseFiles } from "../src/engine/zipLoader";
import type { CaseData } from "../src/engine/types";

const SAMPLE_DIR = join(process.cwd(), "..", "aicourt", "sample-case");

export function sampleFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(SAMPLE_DIR)) {
    if (name.endsWith(".txt")) {
      files[name] = readFileSync(join(SAMPLE_DIR, name), "utf8");
    }
  }
  return files;
}

export function sampleCase(): CaseData {
  return parseCaseFiles(sampleFiles());
}

/** A minimal valid case that tests can mutate. */
export function minimalFiles(): Record<string, string> {
  return {
    "00_README.txt":
      "Test Case\n\nNotes only for the user.\n\nPUBLIC RECORD:\nBabul Rahman says his shop was robbed. Karim is charged. Evidence: E1 camera still.\n\nSecret user note.",
    "prosecutor.txt": "Your name and role: Sara Khan, prosecutor\nProve it.",
    "defense.txt": "Your name and role: Imran Ali, defense lawyer\nDefend.",
    "accused.txt": "Your name and role: Karim Uddin, accused\nI was home.",
    "police.txt": "Your name and role: Inspector Roy, police investigator\nE1 collected.",
    "complainant_1.txt": "Your name and role: Babul Rahman, victim\nI lost money.",
    "witness_1_doctor.txt": "Your name and role: Dr Rahman, doctor\nI treated him.",
    "witness_2_neighbor.txt": "Your name and role: Hasan, neighbor\nI heard noise.",
    "day_releases.txt":
      "Day 1\nPublic: E1 is shown.\nHear police, victim\nDay 2\nPublic: More evidence.\nHear doctor, neighbor and Babul\nDay 3 (recall day)\nPublic: Final day.",
    "TRUTH_answer.txt": "Karim is innocent.\n\nScore points:\n- Verdict is Not guilty\n- E1 is challenged",
  };
}
