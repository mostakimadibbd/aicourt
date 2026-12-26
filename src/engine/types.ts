// Shared types for the AI Court trial engine.
// Plain data only: everything here must stay serialisable so a trial
// can be saved (IndexedDB, Phase 2) and resumed exactly.

export type Role =
  | "judge"
  | "prosecutor"
  | "defense"
  | "accused"
  | "complainant"
  | "police"
  | "witness";

export interface Agent {
  /** Stable id, e.g. "judge", "prosecutor", "witness_1_maya". */
  id: string;
  role: Role;
  /** Display label, e.g. "Witness 1 maya (Maya Chen)". Public info. */
  label: string;
  /** Source file in the ZIP, null for the Judge (no private file). */
  filename: string | null;
  /** Private file text. Null for the Judge. Never leaves this agent. */
  privateText: string | null;
  /** Real name from "Your name and role:", if given. */
  personName: string | null;
  /** Words that may name this person in a "Hear ..." line. */
  descriptors: string[];
}

export interface TrialDay {
  number: number;
  /** Public information released at the start of the day. */
  releases: string[];
  /** Agent ids to be questioned that day, in order. */
  hear: string[];
  recall: boolean;
}

export interface FileMapping {
  filename: string;
  goesTo: string;
}

export interface CaseData {
  name: string;
  /** Full 00_README.txt, shown to the user only. */
  readme: string;
  /** Only the PUBLIC RECORD paragraph enters court. */
  publicRecordStart: string;
  agents: Agent[];
  mapping: FileMapping[];
  days: TrialDay[];
  recallDay: number | null;
  /** Sealed until the verdict. Never sent to a model. */
  truthFiles: { filename: string; text: string }[];
  scorePoints: string[];
}

export type TrialMode = "short" | "standard" | "full";

export interface TrialSettings {
  mode: TrialMode;
  /** Objections + Judge rulings. Off by default. */
  objections: boolean;
  /** One clarifying Judge question per person heard. Off by default. */
  judgeQuestions: boolean;
  /** Court language: "auto", "English", "Bangla", or custom text. */
  courtLanguage?: string;
}

export const DEFAULT_SETTINGS: TrialSettings = {
  mode: "short",
  objections: false,
  judgeQuestions: false,
};

export type StepKind =
  | "public_record" // clerk, no model call
  | "release" // clerk, no model call
  | "note" // clerk, no model call
  | "charge"
  | "private" // Defense <-> Accused only, never public
  | "opening"
  | "question"
  | "objection"
  | "ruling"
  | "answer"
  | "judge_question"
  | "recall_choice"
  | "accused_speech"
  | "closing"
  | "evidence_review"
  | "verdict";

export interface PlanStep {
  kind: StepKind;
  day: number;
  /** Speaking agent; null for clerk steps. */
  agentId: string | null;
  /** Person being questioned, where relevant. */
  targetId: string | null;
  /** Clerk text for public_record / release / note steps. */
  text: string | null;
  /** Clerk instruction to the speaking agent. Public info only. */
  instruction: string | null;
  /**
   * Questioning group, e.g. "d1:witness_1_maya:prosecutor".
   * A PASS ends the whole group.
   */
  groupId: string | null;
  /**
   * One question cycle (question/objection/ruling/answer share it).
   * A sustained objection skips that cycle's answer.
   */
  cycleId: string | null;
}

export interface Turn {
  seq: number;
  day: number;
  kind: StepKind;
  agentId: string | null;
  label: string;
  role: Role | "clerk";
  text: string;
  /** Who this turn was addressed to (question/answer/objection...). */
  targetId?: string | null;
  targetLabel?: string | null;
  /** Exhibit IDs cited that are not in the case/releases. */
  unsupported?: string[];
}

export interface PrivateMessage {
  fromId: string;
  label: string;
  text: string;
}

export type TrialStatus = "ready" | "running" | "paused" | "completed" | "error";

export interface TrialState {
  status: TrialStatus;
  settings: TrialSettings;
  plan: PlanStep[];
  pointer: number;
  turns: Turn[];
  privateChat: PrivateMessage[];
  verdict: string | null;
  verdictLabel: "Guilty" | "Not guilty" | "Not proven" | null;
  callsUsed: number;
  error: string | null;
  errorKind?: string | null;
  errorStatus?: number | null;
  errorAgentId?: string | null;
  /** Questioning groups ended by PASS. Persisted for resume. */
  passedGroups?: string[];
  /** Cycles whose answer a sustained objection cancels. Persisted. */
  sustainedCycles?: string[];
  /** Cycles whose ruling NO OBJECTION cancels. Persisted. */
  noObjectionCycles?: string[];
  /** Recall questioning chosen but not yet inserted. Persisted. */
  pendingRecall?: PlanStep[];
  /** Plain-word failure notices during the trial, for the report. */
  errors?: string[];
  /** Record-trimming / half-size notices. UI only, never exported. */
  trimNotices?: string[];
  /** Judge evidence list before verdict (public record only). */
  evidenceList?: string | null;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface AttemptInfo {
  agentId: string; agentLabel: string; provider: string; model: string;
  attempt: number; modelIndex: number; startedAt: number;
}
export interface FailureInfo {
  agentId: string; agentLabel: string; provider: string; model: string; attempt: number;
  status: number | null; kind: string; message: string;
}
export interface ModelRequest {
  agent: Agent;
  step: PlanStep;
  messages: ChatMessage[];
  signal?: AbortSignal;
  /** Only true after the user explicitly chose to relax privacy for one turn. */
  privacyRelaxed?: boolean;
  onAttempt?: (info: AttemptInfo) => void;
  onFailure?: (info: FailureInfo) => void;
}

/** Anything that can answer one model request (mock now, OpenRouter later). */
export type ModelFn = (request: ModelRequest) => Promise<string>;
