import { describe, expect, it } from "vitest";
import {
  buildMessages, trimPublicRecord, RECORD_BUDGET_CHARS,
  PRIVATE_BUDGET_CHARS, TOTAL_REQUEST_BUDGET_CHARS, RECORD_TRIM_MARKER,
} from "../src/engine/messages";
import { COMMON_RULES } from "../src/engine/prompts";
import { createOpenRouterModel, ModelError } from "../src/engine/openrouter";
import { TrialRunner } from "../src/engine/runner";
import { parseCaseFiles } from "../src/engine/zipLoader";
import { minimalFiles } from "./helpers";
import type { ModelFn } from "../src/engine/types";

const longRecord = [
  "[1] Day 1 — Clerk: PUBLIC RECORD START charge of theft E1",
  ...Array.from({ length: 400 }, (_, i) =>
    `[${i + 2}] Day 1 — Witness: turn ${i} ${"evidence ".repeat(10)}`),
  "[999] Day 2 — Judge: MOST RECENT TURN",
].join("\n");

describe("small model messages", () => {
  it("trims a long record under budget, keeping start + recent", () => {
    const trimmed = trimPublicRecord(longRecord);
    expect(trimmed.length).toBeLessThanOrEqual(RECORD_BUDGET_CHARS);
    expect(trimmed).toContain("PUBLIC RECORD START");
    expect(trimmed).toContain("MOST RECENT TURN");
    expect(trimmed).toContain(RECORD_TRIM_MARKER);
    expect(trimmed).not.toContain("turn 200");
  });

  it("buildMessages caps record + huge private file, secrecy kept", () => {
    const caseData = parseCaseFiles({
      ...minimalFiles(),
      "accused.txt":
        "Your name and role: Karim Uddin, accused\nSECRET-START " +
        "x".repeat(30000) + " SECRET-END",
    });
    const accused = caseData.agents.find((a) => a.role === "accused")!;
    const msgs = buildMessages({
      agent: accused, publicRecord: longRecord, task: "Answer.",
      privateChat: [{ fromId: "defense", label: "Defense", text: "PRIVCHAT" }],
    });
    const total = msgs.reduce((n, m) => n + m.content.length, 0);
    expect(total).toBeLessThan(16000);
    expect(msgs[0]!.content).toContain("SECRET-START");
    expect(msgs[0]!.content).toContain("SECRET-END");
    expect(msgs[1]!.content).toContain("PRIVCHAT");
    // Judge gets neither private file nor private chat, even if passed.
    const judge = caseData.agents.find((a) => a.role === "judge")!;
    const jm = buildMessages({
      agent: judge, publicRecord: longRecord, task: "Rule.",
      privateChat: [{ fromId: "defense", label: "Defense", text: "PRIVCHAT" }],
    });
    expect(JSON.stringify(jm)).not.toContain("SECRET");
    expect(JSON.stringify(jm)).not.toContain("PRIVCHAT");
  });

  it("413 retries once at half size and succeeds, with notice", async () => {
    const caseData = parseCaseFiles(minimalFiles());
    const sizes: number[] = [];
    const notices: string[] = [];
    let calls = 0;
    const model: ModelFn = async (req) => {
      calls++;
      sizes.push(req.messages.reduce((n, m) => n + m.content.length, 0));
      if (calls === 1)
        throw new ModelError("Request too large (error 413)", "too_large", 413);
      return req.step.kind === "verdict"
        ? "Verdict: Not guilty\nConfidence: 60"
        : req.step.kind === "question" ? "PASS" : "Understood.";
    };
    const runner = new TrialRunner(caseData,
      { mode: "short", objections: false, judgeQuestions: false }, model,
      { onNotice: (m) => notices.push(m) });
    // Seed a long record so half-size is visibly smaller.
    runner.state.turns.push({
      seq: 1, day: 1, kind: "note", agentId: null, label: "Clerk",
      role: "clerk", text: longRecord,
    });
    await runner.run();
    expect(runner.state.status).toBe("completed");
    expect(sizes[1]!).toBeLessThan(sizes[0]!);
    expect(notices.join(" ")).toMatch(/half-size/);
  });

  it("budgets are tight: record 8k, private 6k, total under 16k", () => {
    expect(RECORD_BUDGET_CHARS).toBe(8000);
    expect(PRIVATE_BUDGET_CHARS).toBe(6000);
    expect(TOTAL_REQUEST_BUDGET_CHARS).toBeLessThanOrEqual(15000);
    expect(COMMON_RULES).toContain("at most 180 words");
    expect(COMMON_RULES).toContain("verdict: at most 300");
  });

  it("huge case: whole request bounded, secrecy kept", () => {
    const caseData = parseCaseFiles({
      ...minimalFiles(),
      "accused.txt":
        "Your name and role: Karim Uddin, accused\nSECRET-START " +
        "x".repeat(60000) + " SECRET-END",
    });
    const accused = caseData.agents.find((a) => a.role === "accused")!;
    const msgs = buildMessages({
      agent: accused,
      publicRecord: longRecord.repeat(4),
      task: "Answer. " + "detail ".repeat(500),
      privateChat: Array.from({ length: 50 }, (_, i) => ({
        fromId: "defense", label: "Defense",
        text: `PRIVCHAT-${i} ` + "y".repeat(500),
      })),
    });
    const total = msgs.reduce((n, m) => n + m.content.length, 0);
    expect(total).toBeLessThan(16000);
    expect(total).toBeLessThanOrEqual(TOTAL_REQUEST_BUDGET_CHARS + 200);
    expect(msgs[0]!.content).toContain("SECRET-START");
    expect(msgs[1]!.content).toContain("PRIVCHAT-49"); // most recent kept
    expect(msgs[1]!.content).not.toContain("PRIVCHAT-0 ");
  });

  it("OpenRouter 413/context error is kind too_large, max_tokens 500", async () => {
    let body = "";
    const fetchFn = (async (_url: string, init: { body: string }) => {
      body = init.body;
      return {
        ok: false, status: 413,
        text: async () => JSON.stringify({
          error: { message: "context length exceeded" },
        }),
      };
    }) as unknown as typeof fetch;
    const caseData = parseCaseFiles(minimalFiles());
    const judge = caseData.agents[0]!;
    const model = createOpenRouterModel({
      apiKey: "k", models: {}, fetchFn, minSpacingMs: 0,
      sleep: async () => {},
    });
    await expect(model({
      agent: judge,
      step: { kind: "charge", day: 1, agentId: "judge", targetId: null,
        text: null, instruction: "x", groupId: null, cycleId: null },
      messages: [{ role: "user", content: "hi" }],
    })).rejects.toMatchObject({ kind: "too_large", status: 413 });
    expect(JSON.parse(body).max_tokens).toBe(500);
  });
});
