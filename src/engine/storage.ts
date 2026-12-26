// Saving on the device only: IndexedDB for cases and trials,
// export/import a trial as a JSON file, Web Locks so two tabs
// never run turns at once. Nothing leaves the browser.

import type { CaseData, TrialSettings, TrialState } from "./types";

export interface SavedTrial {
  id: string;
  savedAt: number;
  caseData: CaseData;
  settings: TrialSettings;
  models: Record<string, string>;
  state: TrialState;
  marks: Record<string, boolean>;
}

const DB_NAME = "aicourt-v2";
const STORE = "trials";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = fn(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const saveTrial = (t: SavedTrial) =>
  tx("readwrite", (s) => s.put({ ...t, savedAt: Date.now() }));
export const loadTrial = (id: string) =>
  tx<SavedTrial | undefined>("readonly", (s) => s.get(id));
export const deleteTrial = (id: string) => tx("readwrite", (s) => s.delete(id));
export async function listTrials(): Promise<SavedTrial[]> {
  const all = await tx<SavedTrial[]>("readonly", (s) => s.getAll());
  return all.sort((a, b) => b.savedAt - a.savedAt);
}

/** Export one trial (case + state) as a JSON file the user keeps. */
export function exportTrialJson(t: SavedTrial): string {
  return JSON.stringify({ kind: "aicourt-trial", version: 1, trial: t }, null, 2);
}

export function importTrialJson(json: string): SavedTrial {
  let data: unknown;
  try { data = JSON.parse(json); } catch { throw new Error("That file is not valid JSON."); }
  const d = data as { kind?: string; trial?: SavedTrial };
  if (d.kind !== "aicourt-trial" || !d.trial?.caseData || !d.trial?.state) {
    throw new Error("That file is not an AI Court trial export.");
  }
  return d.trial;
}

/**
 * Run fn holding a cross-tab lock, so two tabs never take turns at
 * once. Falls back to running directly where Web Locks is missing.
 */
export async function withTrialLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks) return fn();
  return locks.request("aicourt-trial-run", fn);
}
