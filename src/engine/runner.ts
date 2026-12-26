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

import { buildMessagesDetailed, budgetForModel, type RequestBudget } from "./messages";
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

/** Cyrillic/Greek/Hebrew etc. in a Bangla reply = wrong script. */
export function hasUnrelatedScript(text: string, language?: string): boolean {
  if (!language || !/bangla|bengali|বাংলা/i.test(language)) return false;
  return /[\u0400-\u04FF\u0370-\u03FF\u0590-\u05FF\u0600-\u06FF\u3040-\u30FF\u4E00-\u9FFF]/.test(text);
}

/** Remove a final line that is only PASS. Returns remaining text. */
export function stripFinalPass(text: string): string {
  const lines = text.trimEnd().split("\n");
  while (lines.length && /^\s*pass\s*[.!]?\s*$/i.test(lines[lines.length - 1]!))
    lines.pop();
  return lines.join("\n").trim();
}
function isPass(text: string): boolean {
  return stripFinalPass(text) === "";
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
  private readonly budgetForAgent: ((agent: Agent) => RequestBudget) | undefined;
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
      budgetForAgent?: (agent: Agent) => RequestBudget;
    } = {},
  ) {
    this.caseData = caseData;
    this.model = model;
    this.onTurn = options.onTurn;
    this.onProgress = options.onProgress;
    this.onAttempt = options.onAttempt;
    this.onFailure = options.onFailure;
    this.onNotice = options.onNotice;
    this.budgetForAgent = options.budgetForAgent;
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
    this.state.trimNotices ??= [];
    this.state.evidenceList ??= null;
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
    const baseBudget = this.budgetForAgent?.(agent) ?? budgetForModel("openrouter");
    for (const scale of [1, 0.5]) {
      const budget: RequestBudget = {
        recordChars: Math.floor(baseBudget.recordChars * scale),
        totalChars: Math.floor(baseBudget.totalChars * scale),
        privateChars: Math.floor(baseBudget.privateChars * scale),
        reason: baseBudget.reason,
      };
      const built = buildMessagesDetailed({
        agent,
        publicRecord: this.publicRecordText(),
        recordTurns: this.state.turns,
        privateChat: this.state.privateChat,
        task, budget,
        preserveTestimony: ["closing", "verdict", "evidence_review"].includes(step.kind),
        courtLanguage: this.state.settings.courtLanguage,
      });
      const messages = built.messages;
      if (built.trimmed) {
        const msg = `Record shortened for ${agent.label} (${budget.reason}): ` +
          `speeches/questions summarised first, witness answers and releases kept` +
          (built.summarisedDays.length
            ? `; day(s) ${built.summarisedDays.join(", ")} summarised.` : ".");
        if (!(this.state.trimNotices ??= []).includes(msg)) {
          this.state.trimNotices.push(msg);
          this.onNotice?.(msg);
        }
      }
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
        (this.state.trimNotices ??= []).push(msg);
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

  /** Exhibit IDs actually in the case: public record + releases up to today. */
  knownExhibits(day: number): Set<string> {
    const ids = new Set<string>();
    const scan = (text: string) => {
      for (const m of text.matchAll(/\bE\d+\b/g)) ids.add(m[0]);
    };
    scan(this.caseData.publicRecordStart);
    for (const d of this.caseData.days)
      if (d.number <= day) d.releases.forEach(scan);
    return ids;
  }
  badExhibits(text: string, day: number): string[] {
    const known = this.knownExhibits(day);
    return [...new Set([...text.matchAll(/\bE\d+\b/g)].map((m) => m[0]))]
      .filter((id) => !known.has(id));
  }

  private addTurn(step: PlanStep, agent: Agent | null, text: string,
    unsupported?: string[]): Turn {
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
      ...(unsupported?.length ? { unsupported } : {}),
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
    let task = step.instruction ?? "";
    if (step.kind === "evidence_review") {
      const times: string[] = [];
      for (const t of this.state.turns)
        for (const m of t.text.matchAll(/\b(?:[01]?\d|2[0-3])[:.][0-5]\d\s*(?:am|pm)?\b/gi))
          times.push(`[${t.seq}] ${t.label}: ${m[0]}`);
      if (times.length)
        task += `\n\nTimes stated in the record (compare every one):\n${times.join("\n")}`;
    }
    if (step.kind === "verdict" && this.state.evidenceList)
      task += `\n\nYOUR EVIDENCE LIST (answer each item; do not say any of it is missing):\n${this.state.evidenceList}`;
    let reply: string;
    try {
      reply = await this.callModel(agent, step, task);
    } finally {
      this.privacyRelaxedOnce = false;
    }
    if (!reply) throw new Error(`${agent.label} returned an empty reply.`);
    if (hasUnrelatedScript(reply, this.state.settings.courtLanguage)) {
      reply = await this.callModel(agent, step,
        `${task}\n\nIMPORTANT: Reply only in ${this.state.settings.courtLanguage}. ` +
        `Your last reply contained another script. Rewrite it fully in ` +
        `${this.state.settings.courtLanguage} (the verdict line alone stays English).`);
    }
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

    // Invented exhibits: retry once naming the bad ID; if it remains,
    // the turn is marked unsupported.
    let unsupported = this.badExhibits(reply, step.day);
    if (unsupported.length && step.kind !== "private") {
      reply = await this.callModel(agent, step,
        `${task}\n\nIMPORTANT: Exhibit ${unsupported.join(", ")} does not exist ` +
        `in this case or its releases. Do not cite it. Say the same thing ` +
        `using only exhibits and facts in the record.`);
      unsupported = this.badExhibits(reply, step.day);
      if (unsupported.length)
        this.onNotice?.(`${agent.label} cited non-existent exhibit ` +
          `${unsupported.join(", ")} — that turn is marked unsupported.`);
    }
    reply = stripFinalPass(reply);
    const add = (st: PlanStep, ag: Agent | null, tx: string) =>
      this.addTurn(st, ag, tx, ag ? unsupported : undefined);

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
        add(step, agent, reply);
        return;
      case "objection":
        if (/^\s*no objection\b/i.test(reply)) {
          if (step.cycleId) this.noObjectionCycles.add(step.cycleId);
          return; // nothing enters the record
        }
        add(step, agent, reply);
        return;
      case "ruling":
        if (/^\s*sustained\b/i.test(reply) && step.cycleId) {
          this.sustainedCycles.add(step.cycleId);
        }
        add(step, agent, reply);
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
        add(step, agent, reply);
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
      case "evidence_review":
        this.state.evidenceList = reply;
        add(step, agent, reply);
        return;
      case "verdict":
        add(step, agent, reply);
        this.state.verdict = reply;
        this.state.verdictLabel = parseVerdictLabel(reply);
        return;
      default:
        add(step, agent, reply);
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
      case "evidence_review":
        return "Evidence list: [1] Public record — neutral. Timeline: every stated time compared in order; gaps noted.";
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
