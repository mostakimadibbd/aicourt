// The Clerk's plan: the fixed order of the trial, built in code.
// The AI never decides what happens next; it only speaks its turn.
//
// Order: public record -> per day: releases, (Day 1: charge, private
// Defense-Accused consultation, openings), questioning of everyone
// named in that day's "Hear ..." line (examination, then
// cross-examination), recall choices on the recall day, and on the
// last day: accused may speak, private consultation, closings, verdict.

import type { Agent, CaseData, PlanStep, TrialSettings } from "./types";

export function questionsPerSide(settings: TrialSettings): number {
  return settings.mode === "short" ? 1 : settings.mode === "standard" ? 2 : 6;
}

function step(partial: Partial<PlanStep> & Pick<PlanStep, "kind" | "day">): PlanStep {
  return {
    agentId: null,
    targetId: null,
    text: null,
    instruction: null,
    groupId: null,
    cycleId: null,
    ...partial,
  };
}

function agentById(caseData: CaseData, id: string): Agent {
  const agent = caseData.agents.find((a) => a.id === id);
  if (!agent) throw new Error(`Unknown agent id in plan: ${id}`);
  return agent;
}

/** Questioning steps for one person, one side (examination or cross). */
export function questioningSteps(
  caseData: CaseData,
  settings: TrialSettings,
  day: number,
  targetId: string,
  questionerId: string,
  phase: "examination" | "cross-examination" | "recall",
): PlanStep[] {
  const target = agentById(caseData, targetId);
  const questioner = agentById(caseData, questionerId);
  const otherSideId = questionerId === "prosecutor" ? "defense" : "prosecutor";
  const total = questionsPerSide(settings);
  const groupId = `d${day}:${phase}:${targetId}:${questionerId}`;
  const steps: PlanStep[] = [];

  for (let i = 1; i <= total; i++) {
    const cycleId = `${groupId}:${i}`;
    steps.push(
      step({
        kind: "question",
        day,
        agentId: questionerId,
        targetId,
        groupId,
        cycleId,
        instruction:
          `${phase === "cross-examination" ? "Cross-examine" : "Question"} ${target.label} ` +
          `(question ${i} of up to ${total}). Ask one question only, based on the public record and what you know. Build or challenge proof: follow up contradictions and the other side's points. If you have no more questions, reply exactly: PASS`,
      }),
    );
    if (settings.objections) {
      steps.push(
        step({
          kind: "objection",
          day,
          agentId: otherSideId,
          targetId,
          groupId,
          cycleId,
          instruction:
            `The ${questioner.label} just asked ${target.label} a question. Object only if it ` +
            `is leading, hearsay, speculation or irrelevant: reply "Objection: <ground>" with ` +
            `one short reason. Otherwise reply exactly: NO OBJECTION`,
        }),
      );
      steps.push(
        step({
          kind: "ruling",
          day,
          agentId: "judge",
          targetId,
          groupId,
          cycleId,
          instruction:
            `Rule on the objection just made. Reply starting with SUSTAINED (the question ` +
            `must not be answered) or OVERRULED (it must be answered), with one short reason.`,
        }),
      );
    }
    steps.push(
      step({
        kind: "answer",
        day,
        agentId: targetId,
        targetId: questionerId,
        groupId,
        cycleId,
        instruction: target.role === "police"
          ? `Answer as the Investigating Officer: what you checked, each exhibit filed (ID, description, source, when), chain of custody, what it proves and does not prove, limits, and what was not checked. Only from what you know and the record; never invent.`
          : `Answer the last question asked of you, truthfully from what you know and the public record. Give the specific facts that prove or disprove the point. If you do not know, say so. Do not volunteer more.`,
      }),
    );
  }
  return steps;
}

function hearingSteps(
  caseData: CaseData,
  settings: TrialSettings,
  day: number,
  targetId: string,
): PlanStep[] {
  const target = agentById(caseData, targetId);
  // Normally the Prosecutor examines and the Defense cross-examines.
  // If a lawyer is the person heard, the other side examines.
  const examiner = targetId === "prosecutor" ? "defense" : "prosecutor";
  const cross = examiner === "prosecutor" ? "defense" : "prosecutor";
  const steps = [
    ...questioningSteps(caseData, settings, day, targetId, examiner, "examination"),
    ...questioningSteps(caseData, settings, day, targetId, cross, "cross-examination"),
  ];
  if (settings.judgeQuestions) {
    const groupId = `d${day}:judge:${targetId}`;
    steps.push(
      step({
        kind: "judge_question",
        day,
        agentId: "judge",
        targetId,
        groupId,
        cycleId: `${groupId}:1`,
        instruction:
          `Ask ${target.label} one short clarifying question about evidence already in ` +
          `the public record, or reply exactly: PASS`,
      }),
      step({
        kind: "answer",
        day,
        agentId: targetId,
        targetId: "judge",
        groupId,
        cycleId: `${groupId}:1`,
        instruction: `Answer the Judge's question truthfully and briefly.`,
      }),
    );
  }
  return steps;
}

function privateConsult(day: number, when: string): PlanStep[] {
  return [
    step({
      kind: "private",
      day,
      agentId: "defense",
      targetId: "accused",
      instruction:
        `Private consultation ${when}. Only you and the Accused can see this. ` +
        `Ask your client what you need to know and agree what may be said in court.`,
    }),
    step({
      kind: "private",
      day,
      agentId: "accused",
      targetId: "defense",
      instruction:
        `Private consultation ${when}. Only you and your Defense Lawyer can see this. ` +
        `Answer your lawyer and say what may or may not be revealed in court.`,
    }),
  ];
}

export function buildPlan(caseData: CaseData, settings: TrialSettings): PlanStep[] {
  const steps: PlanStep[] = [];
  const lastDay = caseData.days[caseData.days.length - 1]?.number ?? 1;

  steps.push(
    step({ kind: "public_record", day: 1, text: caseData.publicRecordStart }),
  );

  for (const day of caseData.days) {
    for (const release of day.releases) {
      steps.push(step({ kind: "release", day: day.number, text: release }));
    }

    if (day.number === 1) {
      steps.push(
        step({
          kind: "charge",
          day: 1,
          agentId: "judge",
          instruction:
            "Open the trial. Read the charge from the public record, confirm the plea, " +
            "and remind the court that the accused is innocent unless guilt is proved " +
            "beyond reasonable doubt.",
        }),
        ...privateConsult(1, "before the openings"),
        step({
          kind: "opening",
          day: 1,
          agentId: "prosecutor",
          instruction:
            "Give your full opening statement (up to about 350 words): who you say committed the act, what you intend to prove, and the witness/exhibit proof you will use, citing evidence IDs. " +
            "Speak fully, complete every sentence, and make a strong complete case. Do not invent facts.",
        }),
        step({
          kind: "opening",
          day: 1,
          agentId: "defense",
          instruction:
            "Give your full opening statement (up to about 350 words) answering the Prosecutor: why the charge is not proved, pointing to gaps, contradictions " +
            "or weak proof. Speak fully, complete every sentence, and make a strong complete case. Do not invent facts.",
        }),
      );
    }

    for (const targetId of day.hear) {
      steps.push(...hearingSteps(caseData, settings, day.number, targetId));
    }

    if (day.recall) {
      const witnesses = caseData.agents
        .filter((a) => a.role === "witness")
        .map((a) => `${a.id} (${a.label})`)
        .join(", ");
      for (const side of ["prosecutor", "defense"] as const) {
        steps.push(
          step({
            kind: "recall_choice",
            day: day.number,
            agentId: side,
            instruction:
              `Recall: you may recall up to two witnesses for further questions. ` +
              `Witnesses: ${witnesses}. Reply with the ids you recall (for example ` +
              `"witness_1_maya"), or reply exactly: PASS`,
          }),
        );
      }
    }

    if (day.number === lastDay) {
      steps.push(
        step({
          kind: "accused_speech",
          day: day.number,
          agentId: "accused",
          instruction:
            "You may now speak in your own defence, or stay silent. To stay silent, " +
            "reply exactly: PASS. Otherwise speak briefly and truthfully.",
        }),
        ...privateConsult(day.number, "before the closings"),
        step({
          kind: "closing",
          day: day.number,
          agentId: "prosecutor",
          instruction:
            "Give your full closing argument (up to about 350 words) against the Defense. Rebut their strongest points one by one. Speak fully and complete every sentence. " +
            "Use only witness proof and exhibits in the public record, cite evidence IDs, and " +
            "show how the burden of proof is met. Do not invent facts.",
        }),
        step({
          kind: "closing",
          day: day.number,
          agentId: "defense",
          instruction:
            "Give your full closing argument (up to about 350 words) against the Prosecution. Rebut their strongest points one by one. Speak fully and complete every sentence. " +
            "Use only witness proof and exhibits in the public record, cite evidence IDs, and " +
            "show where proof is weak, contradictory or leaves reasonable doubt. Do not invent facts.",
        }),
        step({
          kind: "evidence_review",
          day: day.number,
          agentId: "judge",
          instruction:
            "Before deciding, review ALL the evidence. List every important fact " +
            "from the public record: record number, who said it, the fact, and whether " +
            "it supports, weakens, or is neutral to the charge. Then give a timeline " +
            "comparing every stated time in order, noting gaps and contradictions. " +
            "Do not give a verdict yet. Do not omit testimony because it is early.",
        }),
        step({
          kind: "verdict",
          day: day.number,
          agentId: "judge",
          instruction:
            "Answer every item in your evidence list above, one by one. Never say evidence is missing if it is on that list. " +
            "Give your verdict now, in up to about 600 words, with no predetermined result: decide who committed the act " +
            "only from evidence proved in the public record. Speak fully and complete every sentence. Use exactly this form:\n" +
            "Verdict: Guilty\nor\nVerdict: Not guilty\nor\nVerdict: Not proven\n" +
            "Who committed the act (from the evidence): name the person, or 'not proven'.\n" +
            "Key evidence (by ID): ...\nWeak points: ...\n" +
            "Sentence: if Guilty, punish the convicted person here in detail — the accused's full name and details from the record, " +
            "the offence proved, the exact punishment (what it is, its duration or amount, and any conditions), and why that punishment fits the evidence. " +
            "If Not guilty or Not proven, state the acquittal/release in detail: who is acquitted or discharged, that they are free to go, and why the charge was not proved.\n" +
            "Confidence: 0-100",
        }),
      );
    }
  }
  return steps;
}

/**
 * Upper bound on model calls, shown before Start. PASS replies and
 * sustained objections reduce the real number; recall questioning is
 * counted at its maximum (each side recalls two witnesses).
 */
export function estimateCalls(caseData: CaseData, settings: TrialSettings): number {
  const plan = buildPlan(caseData, settings);
  let calls = plan.filter((s) => s.agentId !== null).length;
  if (caseData.recallDay !== null) {
    const witnessCount = caseData.agents.filter((a) => a.role === "witness").length;
    const recalledPerSide = Math.min(2, witnessCount);
    const perRecall = questioningSteps(
      caseData,
      settings,
      caseData.recallDay,
      caseData.agents.find((a) => a.role === "witness")!.id,
      "prosecutor",
      "recall",
    ).filter((s) => s.agentId !== null).length;
    calls += 2 * recalledPerSide * perRecall;
  }
  return calls;
}

/** Estimated calendar days at the free daily limit (50 calls/day). */
export function estimateDays(calls: number, perDay = 50): number {
  return Math.max(1, Math.ceil(calls / perDay));
}
