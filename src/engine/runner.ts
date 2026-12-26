// The trial runner: executes the Clerk's plan one turn at a time,
// plus the deterministic mock model used for testing.
//
// Guarantees:
//  - never two turns at once in this runner (run() is re-entrant-safe,
//    stepOnce() refuses while a turn is in flight). The two-tabs case
//    needs a storage lock and arrives with IndexedDB in Phase 2.
//  - every model request is built by buildMessages() and only there.
//  - private consultation never enters the public record.
//  - state is plain serialisable data, saved by the caller after
//    every turn (onTurn callback).

import { buildMessages, RECORD_BUDGET_CHARS, PRIVATE_BUDGET_CHARS } from "./messages";
import { ModelError, isAbortError } from "./openrouter";
import type { AttemptInfo, FailureInfo } from "./types";

export interface ProgressInfo {
  agentId: string; agentLabel: string; kind: string;
  privateConsultation: boolean; startedAt: number;
}
import { buildPlan, questioningSteps } from "./plan";
import type {
  Agent,
  CaseData,
  ModelFn,
  ModelRequest,
  PlanStep,
  TrialSettings,
  TrialState,
  Turn,
} from "./types";

/** Read the verdict label only from the "Verdict:" line. */
export function parseVerdictLabel(
  text: string,
): "Guilty" | "Not guilty" | "Not proven" | null {
  // Accept markdown around the label: "**Verdict:** Not guilty",
  // "**Verdict**: Guilty", "Verdict: **Not proven**", headings etc.
  // "Not proven/proved/unproven" is its own label, never Guilty.
  const m = text.match(
    /^\s*[#>*_\s-]*verdict[*_\s]*:[*_\s]*(not\s+guilty|not\s+proven|not\s+proved|unproven|guilty)\b/im,
  );
  if (!m?.[1]) return null;
  const v = m[1].toLowerCase().replace(/\s+/g, " ");
  if (v === "not guilty") return "Not guilty";
  if (v === "guilty") return "Guilty";
  return "Not proven";
}

function isPass(text: string): boolean {
  return /^\s*pass\b/i.test(text);
}

export class TrialRunner {
  readonly state: TrialState;
  private readonly caseData: CaseData;
  private readonly model: ModelFn;
  private readonly onTurn: ((state: TrialState) => void) | undefined;
  private readonly onProgress: ((info: ProgressInfo) => void) | undefined;
  private readonly onAttempt: ((info: AttemptInfo) => void) | undefined;
  private readonly onFailure: ((info: FailureInfo) => void) | undefined;
  private readonly onNotice: ((message: string) => void) | undefined;
  private controller: AbortController | null = null;
  /** Set by UI only after explicit user choice; consumed by next call. */
  privacyRelaxedOnce = false;
  private running: Promise<TrialState> | null = null;
  private turnInFlight = false;
  private pauseRequested = false;
  private passedGroups = new Set<string>();
  private sustainedCycles = new Set<string>();
  private noObjectionCycles = new Set<string>();
  private pendingRecall: PlanStep[] = [];

  constructor(
    caseData: CaseData,
    settings: TrialSettings,
    model: ModelFn,
    options: {
      state?: TrialState;
      onTurn?: (state: TrialState) => void;
      onProgress?: (info: ProgressInfo) => void;
      onAttempt?: (info: AttemptInfo) => void;
      onFailure?: (info: FailureInfo) => void;
      onNotice?: (message: string) => void;
    } = {},
  ) {
    this.caseData = caseData;
    this.model = model;
    this.onTurn = options.onTurn;
    this.onProgress = options.onProgress;
    this.onAttempt = options.onAttempt;
    this.onFailure = options.onFailure;
    this.onNotice = options.onNotice;
    this.state = options.state ?? {
      status: "ready",
      settings,
      plan: buildPlan(caseData, settings),
      pointer: 0,
      turns: [],
      privateChat: [],
      verdict: null,
      verdictLabel: null,
      callsUsed: 0,
      error: null,
      passedGroups: [],
      sustainedCycles: [],
      noObjectionCycles: [],
      pendingRecall: [],
      errors: [],
    };
    // Backward compatible resume: old saved states lack these fields.
    this.state.passedGroups ??= [];
    this.state.sustainedCycles ??= [];
    this.state.noObjectionCycles ??= [];
    this.state.pendingRecall ??= [];
    this.state.errors ??= [];
    this.passedGroups = new Set(this.state.passedGroups);
    this.sustainedCycles = new Set(this.state.sustainedCycles);
    this.noObjectionCycles = new Set(this.state.noObjectionCycles);
    this.pendingRecall = [...this.state.pendingRecall];
  }

  /** Mirror in-memory rule state into TrialState so saving persists it. */
  private syncRuleState(): void {
    this.state.passedGroups = [...this.passedGroups];
    this.state.sustainedCycles = [...this.sustainedCycles];
    this.state.noObjectionCycles = [...this.noObjectionCycles];
    this.state.pendingRecall = [...this.pendingRecall];
  }

  private agent(id: string): Agent {
    const agent = this.caseData.agents.find((a) => a.id === id);
    if (!agent) throw new Error(`Unknown agent id: ${id}`);
    return agent;
  }

  /** Public record text given to models. Private chat is not in here. */
  publicRecordText(): string {
    return this.state.turns
      .map((t) => `[${t.seq}] Day ${t.day} — ${t.label}${
        t.targetLabel ? ` → ${t.targetLabel}` : ""
      }: ${t.text}`)
      .join("\n");
  }

  /** Pause now: aborts the in-flight request and any wait. */
  pause(): void {
    this.pauseRequested = true;
    this.controller?.abort();
  }

  /** Run until the verdict (or pause/error). Safe to call twice. */
  run(): Promise<TrialState> {
    if (this.running) return this.running;
    this.pauseRequested = false;
    this.running = (async () => {
      try {
        while (await this.stepOnce()) {
          if (this.pauseRequested && this.state.status === "running") {
            this.state.status = "paused";
            break;
          }
        }
        return this.state;
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /**
   * Execute exactly one plan step (skipping steps the rules cancel).
   * Returns false when the trial is finished, paused or in error.
   */
  async stepOnce(): Promise<boolean> {
    if (this.turnInFlight) {
      throw new Error("A turn is already in progress; turns never run two at once.");
    }
    if (this.state.status === "completed" || this.state.status === "error") {
      return false;
    }
    this.turnInFlight = true;
    try {
      this.state.status = "running";
      // Advance past cancelled steps without model calls.
      while (this.state.pointer < this.state.plan.length) {
        const step = this.state.plan[this.state.pointer]!;
        if (!this.isCancelled(step)) break;
        this.state.pointer++;
      }
      const step = this.state.plan[this.state.pointer];
      if (!step) {
        this.state.status = this.state.verdict ? "completed" : "error";
        if (!this.state.verdict) this.state.error = "Plan ended without a verdict.";
        return false;
      }
      await this.execute(step);
      this.syncRuleState();
      this.state.pointer++;
      if (step.kind === "verdict") this.state.status = "completed";
      this.onTurn?.(this.state);
      return this.state.status !== "completed";
    } catch (err) {
      if (isAbortError(err) || this.pauseRequested) {
        // Pointer not advanced: Resume retries this same turn.
        this.state.status = "paused";
        this.state.error = null;
        this.onTurn?.(this.state);
        return false;
      }
      this.state.status = "error";
      this.state.error = err instanceof Error ? err.message : String(err);
      this.state.errorKind = err instanceof ModelError ? err.kind : null;
      this.state.errorStatus = err instanceof ModelError ? err.status : null;
      this.onTurn?.(this.state);
      return false;
    } finally {
      this.turnInFlight = false;
    }
  }

  private async callModel(
    agent: Agent, step: PlanStep, task: string,
  ): Promise<string> {
    // Normal small request; on a too-large/context error, one retry
    // at half size (visible notice), never same-size retries.
    for (const scale of [1, 0.5]) {
      const messages = buildMessages({
        agent,
        publicRecord: this.publicRecordText(),
        privateChat: this.state.privateChat,
        task,
        recordBudgetChars: Math.floor(RECORD_BUDGET_CHARS * scale),
        privateBudgetChars: Math.floor(PRIVATE_BUDGET_CHARS * scale),
      });
      this.controller = new AbortController();
      let attempts = 0;
      try {
        const reply = await this.model({
          agent, step, messages,
          signal: this.controller.signal,
          privacyRelaxed: this.privacyRelaxedOnce,
          onAttempt: (info) => {
            attempts++;
            this.state.callsUsed++; // count every attempt
            this.onAttempt?.(info);
          },
          onFailure: (info) => {
            (this.state.errors ??= []).push(
              `${info.agentLabel} — ${info.provider} ${info.model}, ` +
              `attempt ${info.attempt} failed` +
              `${info.status ? ` (error ${info.status})` : ""}: ${info.message}`,
            );
            this.onFailure?.(info);
          },
        });
        if (attempts === 0) this.state.callsUsed++; // mock model
        return reply.trim();
      } catch (err) {
        const tooLarge = err instanceof ModelError && err.kind === "too_large";
        if (!tooLarge || scale === 0.5) throw err;
        const msg =
          `${agent.label}: request too large for the model limit` +
          `${err.status ? ` (error ${err.status})` : ""} — retrying ` +
          `once with a half-size record.`;
        (this.state.errors ??= []).push(msg);
        this.onNotice?.(msg);
      } finally {
        this.controller = null;
      }
    }
    throw new Error("Unreachable.");
  }

  private isCancelled(step: PlanStep): boolean {
    if (step.groupId && this.passedGroups.has(step.groupId)) return true;
    if (step.cycleId && step.kind === "answer" && this.sustainedCycles.has(step.cycleId)) {
      return true;
    }
    if (step.cycleId && step.kind === "ruling" && this.noObjectionCycles.has(step.cycleId)) {
      return true;
    }
    return false;
  }

  private addTurn(step: PlanStep, agent: Agent | null, text: string): Turn {
    const turn: Turn = {
      seq: this.state.turns.length + 1,
      day: step.day,
      kind: step.kind,
      agentId: agent?.id ?? null,
      label: agent?.label ?? "Clerk",
      role: agent?.role ?? "clerk",
      text,
      targetId: step.targetId,
      targetLabel: step.targetId
        ? this.caseData.agents.find((a) => a.id === step.targetId)?.label ?? null
        : null,
    };
    this.state.turns.push(turn);
    return turn;
  }

  private async execute(step: PlanStep): Promise<void> {
    if (step.agentId === null) {
      // Clerk step: public record / release / note. No model call.
      this.addTurn(step, null, step.text ?? "");
      return;
    }
    const agent = this.agent(step.agentId);
    this.state.errorAgentId = agent.id;
    this.onProgress?.({
      agentId: agent.id, agentLabel: agent.label, kind: step.kind,
      privateConsultation: step.kind === "private", startedAt: Date.now(),
    });
    let reply: string;
    try {
      reply = await this.callModel(agent, step, step.instruction ?? "");
    } finally {
      this.privacyRelaxedOnce = false;
    }
    if (!reply) throw new Error(`${agent.label} returned an empty reply.`);
    // A verdict outside the verdict step must not enter the record.
    if (step.kind !== "verdict" && /verdict[*_\s]*:/i.test(reply)) {
      reply = await this.callModel(agent, step,
        `${step.instruction ?? ""}\n\nIMPORTANT: Do not give a verdict, ` +
        `confidence, or final decision yet. The trial is not finished. ` +
        `Only do the task above.`);
      if (/verdict[*_\s]*:/i.test(reply)) {
        reply = reply.split("\n")
          .filter((l) => !/^\s*[#>*_\s-]*(verdict|confidence)[*_\s]*:/i.test(l))
          .join("\n").trim() ||
          "I have nothing to add at this stage.";
      }
    }

    switch (step.kind) {
      case "private":
        this.state.privateChat.push({ fromId: agent.id, label: agent.label, text: reply });
        return;
      case "question":
      case "judge_question":
        if (isPass(reply)) {
          if (step.groupId) this.passedGroups.add(step.groupId);
          this.addTurn(
            { ...step, kind: "note" },
            null,
            `${agent.label} has no further questions${
              step.targetId ? ` for ${this.agent(step.targetId).label}` : ""
            }.`,
          );
          return;
        }
        this.addTurn(step, agent, reply);
        return;
      case "objection":
        if (/^\s*no objection\b/i.test(reply)) {
          if (step.cycleId) this.noObjectionCycles.add(step.cycleId);
          return; // nothing enters the record
        }
        this.addTurn(step, agent, reply);
        return;
      case "ruling":
        if (/^\s*sustained\b/i.test(reply) && step.cycleId) {
          this.sustainedCycles.add(step.cycleId);
        }
        this.addTurn(step, agent, reply);
        return;
      case "accused_speech":
        if (isPass(reply)) {
          this.addTurn(
            { ...step, kind: "note" },
            null,
            "The Accused chooses not to speak.",
          );
          return;
        }
        this.addTurn(step, agent, reply);
        return;
      case "recall_choice": {
        const recalled = this.parseRecallChoice(reply);
        this.addTurn(
          { ...step, kind: "note" },
          null,
          recalled.length
            ? `${agent.label} recalls ${recalled.map((id) => this.agent(id).label).join(", ")}.`
            : `${agent.label} recalls no witnesses.`,
        );
        for (const witnessId of recalled) {
          this.pendingRecall.push(
            ...questioningSteps(
              this.caseData,
              this.state.settings,
              step.day,
              witnessId,
              agent.id,
              "recall",
            ),
          );
        }
        // Insert recall questioning after both sides have chosen.
        const next = this.state.plan[this.state.pointer + 1];
        if (next?.kind !== "recall_choice" && this.pendingRecall.length > 0) {
          this.state.plan.splice(this.state.pointer + 1, 0, ...this.pendingRecall);
          this.pendingRecall = [];
        }
        return;
      }
      case "verdict":
        this.addTurn(step, agent, reply);
        this.state.verdict = reply;
        this.state.verdictLabel = parseVerdictLabel(reply);
        return;
      default:
        this.addTurn(step, agent, reply);
    }
  }

  /** Witness ids named in a recall reply, at most two. */
  private parseRecallChoice(reply: string): string[] {
    if (isPass(reply)) return [];
    const lower = reply.toLowerCase();
    const found: string[] = [];
    for (const witness of this.caseData.agents.filter((a) => a.role === "witness")) {
      const names = [
        witness.id,
        witness.id.replace(/_/g, " "),
        witness.personName?.toLowerCase() ?? "",
        witness.personName?.split(/\s+/)[0]?.toLowerCase() ?? "",
      ].filter(Boolean);
      if (names.some((n) => lower.includes(n))) found.push(witness.id);
      if (found.length === 2) break;
    }
    return found;
  }
}

/**
 * Deterministic mock model for tests and offline trials. It never
 * quotes any private file: replies are fixed templates by step kind.
 */
export function createMockModel(): ModelFn {
  let count = 0;
  const questions = [
    "Please tell the court, in your own words, what you personally saw or did.",
    "What is the strongest evidence you can point to, by its ID?",
    "Is there anything in the record so far that you say is wrong?",
    "What did you not see, or cannot be sure about?",
    "Who else was present, as far as you know?",
    "What happened next, as exactly as you remember it?",
  ];
  return async ({ agent, step }: ModelRequest): Promise<string> => {
    count++;
    const target = step.targetId ?? "the witness";
    switch (step.kind) {
      case "charge":
        return "The court is in session. The charge is as stated in the public record. The accused is innocent unless guilt is proved beyond reasonable doubt.";
      case "private":
        return agent.role === "defense"
          ? "Privately: tell me everything, including anything that could hurt us, and what I may reveal."
          : "Privately: I will tell you the truth and we can agree what to reveal.";
      case "opening":
        return agent.role === "prosecutor"
          ? "We will prove the charge from the evidence in the record, item by item."
          : "The evidence has gaps, and gaps mean reasonable doubt.";
      case "question":
      case "judge_question":
        return questions[(count + target.length) % questions.length]!;
      case "objection":
        return "NO OBJECTION";
      case "ruling":
        return "OVERRULED. The witness may answer.";
      case "answer":
        return "I can only say what I personally know, and I have told the court that.";
      case "recall_choice":
        return "PASS";
      case "accused_speech":
        return "I did not do what I am charged with. Please judge the evidence.";
      case "closing":
        return agent.role === "prosecutor"
          ? "On the evidence in the record, the charge is proved."
          : "The record leaves reasonable doubt, so the verdict must be not guilty.";
      case "verdict":
        return [
          "Verdict: Not guilty",
          "Key evidence (by ID): the evidence in the record does not prove guilt beyond reasonable doubt.",
          "Weak points: identification and gaps in the timeline.",
          "Confidence: 60",
        ].join("\n");
      default:
        return "I have nothing to add beyond the public record.";
    }
  };
}
