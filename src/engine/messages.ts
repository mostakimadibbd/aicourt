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

import { COMMON_RULES, ROLE_PROMPTS } from "./prompts";
import type { Agent, ChatMessage, PrivateMessage } from "./types";

export interface BuildMessagesInput {
  agent: Agent;
  /** The public record so far, as plain text. */
  publicRecord: string;
  /** Private Defense-Accused chat. Included for those two roles only. */
  privateChat?: PrivateMessage[];
  /** The clerk's instruction for this turn. */
  task: string;
}

export function buildMessages(input: BuildMessagesInput): ChatMessage[] {
  const { agent, publicRecord, privateChat, task } = input;

  const systemParts = [COMMON_RULES, ROLE_PROMPTS[agent.role]];
  if (agent.privateText !== null) {
    systemParts.push(`YOUR PRIVATE FILE:\n${agent.privateText}`);
  } else {
    systemParts.push("You have no private file.");
  }

  const userParts = [`PUBLIC RECORD:\n${publicRecord || "(nothing yet)"}`];

  // Defence in depth: even if a caller passes the private chat for
  // another role, it is dropped here.
  const maySeePrivateChat = agent.role === "defense" || agent.role === "accused";
  if (maySeePrivateChat && privateChat && privateChat.length > 0) {
    const lines = privateChat.map((m) => `${m.label}: ${m.text}`).join("\n");
    userParts.push(
      `PRIVATE CONVERSATION (only you and your ${
        agent.role === "defense" ? "client, the Accused" : "Defense Lawyer"
      } can see this):\n${lines}`,
    );
  }

  userParts.push(`CLERK INSTRUCTION:\n${task}`);

  return [
    { role: "system", content: systemParts.join("\n\n") },
    { role: "user", content: userParts.join("\n\n") },
  ];
}
