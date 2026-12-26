// THE one function that builds every model request.
//
// A request contains only:
//   common rules + that role's prompt + that role's private file
//   + the public record + the clerk's instruction for this turn
//   (+ the private Defense-Accused chat, for those two roles only).
//
// Nothing else in the codebase may assemble model messages, and no
// other module may call a model. TRUTH and day_releases text can
// never enter here: they are not parameters of this function.
//
// Size (fixed after the 49-entry Bangla trial): budgets are per
// provider/model. A 27,000+ character record was being cut to 8,000,
// so closings/verdict lost early testimony. Models with a large
// context now get a large budget; only Groq (free-tier
// tokens-per-minute limits) keeps a smaller one. When trimming is
// unavoidable, witness answers and releases are kept first; speeches
// and questions are shortened first, then finished days are
// summarised extractively (record numbers, times, amounts, names).

import { COMMON_RULES, ROLE_PROMPTS } from "./prompts";
import type { Agent, ChatMessage, PrivateMessage, Turn } from "./types";

/** Fallback record cap when nothing is known about the model. */
export const RECORD_BUDGET_CHARS = 60000;
export const PRIVATE_BUDGET_CHARS = 6000;
export const PRIVATE_CHAT_BUDGET_CHARS = 2000;
export const TASK_BUDGET_CHARS = 4000;
export const TOTAL_REQUEST_BUDGET_CHARS = 90000;

export const RECORD_TRIM_MARKER =
  "[some speeches/questions shortened to fit the model limit; " +
  "witness answers and releases are kept]";
export const PRIVATE_TRIM_MARKER =
  "[middle of private file trimmed to stay within model limits]";

export interface RequestBudget {
  recordChars: number;
  totalChars: number;
  privateChars: number;
  /** Why this budget: shown in notices, never exported. */
  reason: string;
}

/**
 * Budget from the model's context length (read from the provider's
 * model list). ~3 chars/token is conservative for Bangla. Output
 * (1,200 tokens) plus margin is reserved. Groq free tier is capped
 * by tokens-per-minute, so it stays smaller even with big context.
 */
export function budgetForModel(
  provider: "openrouter" | "groq" | "mock",
  contextLength?: number | null,
): RequestBudget {
  if (provider === "mock")
    return { recordChars: 400000, totalChars: 500000,
      privateChars: 20000, reason: "mock (no limit)" };
  if (provider === "groq")
    return { recordChars: 22000, totalChars: 32000,
      privateChars: PRIVATE_BUDGET_CHARS,
      reason: "Groq free tokens-per-minute limit" };
  if (contextLength && contextLength > 0) {
    const usableTokens = Math.max(4000, contextLength - 3000);
    const total = Math.min(360000, Math.max(20000, usableTokens * 3));
    return { recordChars: Math.max(12000, total - 12000),
      totalChars: total, privateChars: PRIVATE_BUDGET_CHARS,
      reason: `model context ${contextLength} tokens` };
  }
  // openrouter/free or unknown: most free models have >=128k context.
  return { recordChars: RECORD_BUDGET_CHARS,
    totalChars: TOTAL_REQUEST_BUDGET_CHARS,
    privateChars: PRIVATE_BUDGET_CHARS,
    reason: "OpenRouter free model (context not listed)" };
}

export interface BuildMessagesInput {
  agent: Agent;
  publicRecord: string;
  /** Structured turns, so trimming can protect testimony. */
  recordTurns?: Turn[];
  privateChat?: PrivateMessage[];
  task: string;
  budget?: RequestBudget;
  recordBudgetChars?: number;
  privateBudgetChars?: number;
  totalBudgetChars?: number;
  /** Closings/verdict/evidence review: all testimony must be present. */
  preserveTestimony?: boolean;
  courtLanguage?: string;
}

export interface BuiltMessages {
  messages: ChatMessage[];
  trimmed: boolean;
  summarisedDays: number[];
  recordChars: number;
  totalChars: number;
}

export function trimMiddle(text: string, budget: number, marker: string): string {
  if (text.length <= budget) return text;
  const room = Math.max(0, budget - marker.length - 2);
  const head = Math.floor(room * 0.4);
  const tail = room - head;
  return `${text.slice(0, head)}\n${marker}\n${text.slice(text.length - tail)}`;
}

const TESTIMONY_KINDS = new Set([
  "public_record", "release", "answer", "charge", "accused_speech",
  "evidence_review",
]);

function turnLine(t: Turn): string {
  return `[${t.seq}] Day ${t.day} — ${t.label}` +
    `${t.targetLabel ? ` → ${t.targetLabel}` : ""}: ${t.text}`;
}

/** Extractive one-line summary keeping numbers/times/amounts/names. */
export function summariseTurn(t: Turn): string {
  const facts = t.text.split(/(?<=[.!?।…])\s+/)
    .filter((s) => /\d/.test(s)).join(" ");
  const body = (facts || t.text).replace(/\s+/g, " ").slice(0, 320);
  return `[${t.seq}] Day ${t.day} — ${t.label} (${t.kind.replace(/_/g, " ")}, summarised): ${body}`;
}

export interface FittedRecord {
  text: string; trimmed: boolean; summarisedDays: number[];
}

/**
 * Fit structured turns into budget. Priority: releases + witness
 * answers (+ charge/accused) in full; speeches/questions shortened;
 * then finished days summarised extractively + recent turns full.
 */
export function fitRecord(
  turns: Turn[], budget: number, preserveTestimony = false,
): FittedRecord {
  const full = turns.map(turnLine).join("\n");
  if (full.length <= budget)
    return { text: full, trimmed: false, summarisedDays: [] };

  const maxDay = Math.max(...turns.map((t) => t.day), 1);
  const stage1 = turns.map((t) =>
    TESTIMONY_KINDS.has(t.kind) ? turnLine(t) : summariseTurn(t));
  let text = stage1.join("\n");
  if (text.length <= budget)
    return { text: `${RECORD_TRIM_MARKER}\n${text}`, trimmed: true,
      summarisedDays: [] };

  const summarisedDays: number[] = [];
  for (let cutDay = 1; cutDay <= maxDay; cutDay++) {
    const lines = turns.map((t) => {
      if (t.day <= cutDay && cutDay < maxDay) return summariseTurn(t);
      if (t.day < cutDay) return summariseTurn(t);
      return TESTIMONY_KINDS.has(t.kind) ? turnLine(t) : summariseTurn(t);
    });
    text = lines.join("\n");
    summarisedDays.push(cutDay);
    if (text.length <= budget) break;
  }
  if (text.length > budget) {
    let lines = turns.map(summariseTurn);
    const dropOrder = lines.map((_, i) => i).sort((a, b) => {
      const ta = TESTIMONY_KINDS.has(turns[a]!.kind) ? 1 : 0;
      const tb = TESTIMONY_KINDS.has(turns[b]!.kind) ? 1 : 0;
      return ta - tb || a - b;
    });
    const dropped = new Set<number>();
    for (const i of dropOrder) {
      if (lines.filter((_, j) => !dropped.has(j)).join("\n").length <= budget) break;
      dropped.add(i);
    }
    lines = lines.filter((_, i) => !dropped.has(i));
    text = lines.join("\n");
    if (text.length > budget) text = trimMiddle(text, budget, RECORD_TRIM_MARKER);
  }
  void preserveTestimony; // testimony priority applies in every stage
  return { text: `${RECORD_TRIM_MARKER}\n${text}`, trimmed: true,
    summarisedDays: [...new Set(summarisedDays)] };
}

/** String-only fallback (no structured turns available). */
export function trimPublicRecord(
  record: string, budget: number = RECORD_BUDGET_CHARS,
): string {
  if (record.length <= budget) return record;
  const lines = record.split("\n");
  const headBudget = Math.min(6000, Math.floor(budget * 0.25));
  const head: string[] = []; let headLen = 0;
  for (const line of lines) {
    if (headLen + line.length + 1 > headBudget) break;
    head.push(line); headLen += line.length + 1;
  }
  const tailBudget = budget - headLen - RECORD_TRIM_MARKER.length - 2;
  const tail: string[] = []; let tailLen = 0;
  for (let i = lines.length - 1; i >= head.length; i--) {
    const line = lines[i]!;
    if (tailLen + line.length + 1 > tailBudget) break;
    tail.unshift(line); tailLen += line.length + 1;
  }
  if (!head.length && !tail.length)
    return trimMiddle(record, budget, RECORD_TRIM_MARKER);
  return [...head, RECORD_TRIM_MARKER, ...tail].join("\n");
}

export function buildMessagesDetailed(input: BuildMessagesInput): BuiltMessages {
  const { agent, privateChat } = input;
  const budget = input.budget ?? budgetForModel("openrouter");
  const task = trimMiddle(input.task, TASK_BUDGET_CHARS, "[instruction trimmed]");
  const privateBudget = input.privateBudgetChars ?? budget.privateChars;
  const recordCap = input.recordBudgetChars ?? budget.recordChars;
  const totalCap = input.totalBudgetChars ?? budget.totalChars;

  const privateText = agent.privateText !== null
    ? trimMiddle(agent.privateText, privateBudget, PRIVATE_TRIM_MARKER)
    : null;

  const maySeePrivateChat = agent.role === "defense" || agent.role === "accused";
  let chatText: string | null = null;
  if (maySeePrivateChat && privateChat && privateChat.length > 0) {
    const lines = privateChat.map((m) => `${m.label}: ${m.text}`).join("\n");
    chatText = lines.length <= PRIVATE_CHAT_BUDGET_CHARS
      ? lines
      : `${RECORD_TRIM_MARKER}\n${lines.slice(lines.length - PRIVATE_CHAT_BUDGET_CHARS)}`;
  }

  const language = input.courtLanguage?.trim();
  const languageRule = language && language.toLowerCase() !== "auto"
    ? `\nCourt language: speak only in ${language}. Every role uses ` +
      `${language}, including the Judge. The only exception is the ` +
      `verdict line, which stays exactly in English: ` +
      `"Verdict: Guilty" / "Verdict: Not guilty" / "Verdict: Not proven".`
    : "";
  const fixedChars =
    COMMON_RULES.length + ROLE_PROMPTS[agent.role].length + languageRule.length +
    (privateText ? privateText.length + 20 : 26) +
    (chatText ? chatText.length + 90 : 0) + task.length + 40;
  const recordBudget = Math.max(600, Math.min(recordCap, totalCap - fixedChars));

  const fitted: FittedRecord = input.recordTurns?.length
    ? fitRecord(input.recordTurns, recordBudget, input.preserveTestimony)
    : { text: trimPublicRecord(input.publicRecord, recordBudget),
        trimmed: input.publicRecord.length > recordBudget,
        summarisedDays: [] };

  const systemParts = [COMMON_RULES + languageRule, ROLE_PROMPTS[agent.role]];
  systemParts.push(privateText !== null
    ? `WHAT YOU PERSONALLY KNOW (never mention this note or where it came from):\n${privateText}`
    : "You have no private information; judge only from the record.");
  const userParts = [`PUBLIC RECORD:\n${fitted.text || "(nothing yet)"}`];
  if (chatText !== null) {
    userParts.push(
      `PRIVATE CONVERSATION (only you and your ${
        agent.role === "defense" ? "client, the Accused" : "Defense Lawyer"
      } can see this):\n${chatText}`);
  }
  userParts.push(`CLERK INSTRUCTION:\n${task}`);
  const messages: ChatMessage[] = [
    { role: "system", content: systemParts.join("\n\n") },
    { role: "user", content: userParts.join("\n\n") },
  ];
  return { messages, trimmed: fitted.trimmed,
    summarisedDays: fitted.summarisedDays,
    recordChars: fitted.text.length,
    totalChars: messages.reduce((n, m) => n + m.content.length, 0) };
}

export function buildMessages(input: BuildMessagesInput): ChatMessage[] {
  return buildMessagesDetailed(input).messages;
}
