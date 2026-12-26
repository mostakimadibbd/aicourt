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
// Size: requests are kept small so free-provider TPM/context limits
// are not crossed. The public record is capped (charge/start + most
// recent turns), the private file is kept intact unless huge, and
// the private chat keeps only its most recent part.

import { COMMON_RULES, ROLE_PROMPTS } from "./prompts";
import type { Agent, ChatMessage, PrivateMessage } from "./types";

/** Default cap for the public record in one request (~3k tokens). */
export const RECORD_BUDGET_CHARS = 12000;
/** Private file kept intact up to this; larger files trim the middle. */
export const PRIVATE_BUDGET_CHARS = 8000;
/** Most recent private-chat text kept in one request. */
export const PRIVATE_CHAT_BUDGET_CHARS = 3000;

export const RECORD_TRIM_MARKER =
  "[earlier record trimmed to stay within model limits]";
export const PRIVATE_TRIM_MARKER =
  "[middle of private file trimmed to stay within model limits]";

export interface BuildMessagesInput {
  agent: Agent;
  /** The public record so far, as plain text. */
  publicRecord: string;
  /** Private Defense-Accused chat. Included for those two roles only. */
  privateChat?: PrivateMessage[];
  /** The clerk's instruction for this turn. */
  task: string;
  /** Record cap override (e.g. half-size retry after a 413). */
  recordBudgetChars?: number;
  /** Private-file cap override (half-size retry). */
  privateBudgetChars?: number;
}

/** Keep head + tail of `text` within `budget`, marker in between. */
export function trimMiddle(text: string, budget: number, marker: string): string {
  if (text.length <= budget) return text;
  const room = Math.max(0, budget - marker.length - 2);
  const head = Math.floor(room * 0.4);
  const tail = room - head;
  return `${text.slice(0, head)}\n${marker}\n${text.slice(text.length - tail)}`;
}

/**
 * Cap the public record: keep the start (public record + charge)
 * and the most recent turns, whole lines where possible.
 */
export function trimPublicRecord(
  record: string, budget: number = RECORD_BUDGET_CHARS,
): string {
  if (record.length <= budget) return record;
  const lines = record.split("\n");
  const headBudget = Math.min(3000, Math.floor(budget * 0.25));
  const head: string[] = [];
  let headLen = 0;
  for (const line of lines) {
    if (headLen + line.length + 1 > headBudget) break;
    head.push(line);
    headLen += line.length + 1;
  }
  const tailBudget = budget - headLen - RECORD_TRIM_MARKER.length - 2;
  const tail: string[] = [];
  let tailLen = 0;
  for (let i = lines.length - 1; i >= head.length; i--) {
    const line = lines[i]!;
    if (tailLen + line.length + 1 > tailBudget) break;
    tail.unshift(line);
    tailLen += line.length + 1;
  }
  // One huge line (no usable line breaks): fall back to char trim.
  if (!head.length && !tail.length)
    return trimMiddle(record, budget, RECORD_TRIM_MARKER);
  return [...head, RECORD_TRIM_MARKER, ...tail].join("\n");
}

export function buildMessages(input: BuildMessagesInput): ChatMessage[] {
  const { agent, publicRecord, privateChat, task } = input;
  const recordBudget = input.recordBudgetChars ?? RECORD_BUDGET_CHARS;
  const privateBudget = input.privateBudgetChars ?? PRIVATE_BUDGET_CHARS;

  const systemParts = [COMMON_RULES, ROLE_PROMPTS[agent.role]];
  if (agent.privateText !== null) {
    systemParts.push(
      `YOUR PRIVATE FILE:\n${trimMiddle(agent.privateText, privateBudget, PRIVATE_TRIM_MARKER)}`,
    );
  } else {
    systemParts.push("You have no private file.");
  }

  const record = trimPublicRecord(publicRecord, recordBudget);
  const userParts = [`PUBLIC RECORD:\n${record || "(nothing yet)"}`];

  // Defence in depth: even if a caller passes the private chat for
  // another role, it is dropped here.
  const maySeePrivateChat = agent.role === "defense" || agent.role === "accused";
  if (maySeePrivateChat && privateChat && privateChat.length > 0) {
    const lines = privateChat.map((m) => `${m.label}: ${m.text}`).join("\n");
    const chatBudget = Math.min(
      PRIVATE_CHAT_BUDGET_CHARS, Math.max(500, Math.floor(recordBudget / 4)),
    );
    const kept = lines.length <= chatBudget
      ? lines
      : `${RECORD_TRIM_MARKER}\n${lines.slice(lines.length - chatBudget)}`;
    userParts.push(
      `PRIVATE CONVERSATION (only you and your ${
        agent.role === "defense" ? "client, the Accused" : "Defense Lawyer"
      } can see this):\n${kept}`,
    );
  }

  userParts.push(`CLERK INSTRUCTION:\n${task}`);

  return [
    { role: "system", content: systemParts.join("\n\n") },
    { role: "user", content: userParts.join("\n\n") },
  ];
}
