import { describe, expect, it } from "vitest";
import {
  MAX_OUTPUT_TOKENS, cleanReply, createOpenRouterModel,
  joinContinuation, wordLimitForKind,
} from "../src/engine/openrouter";
import { createGroqModel } from "../src/engine/groq";
import { buildPlan } from "../src/engine/plan";
import { COMMON_RULES } from "../src/engine/prompts";
import { buildReport, reportToHtml } from "../src/engine/report";
import { TrialRunner, createMockModel } from "../src/engine/runner";
import { parseCaseFiles } from "../src/engine/zipLoader";
import { DEFAULT_SETTINGS, type ModelRequest } from "../src/engine/types";
import { minimalFiles } from "./helpers";

function req(kind: ModelRequest["step"]["kind"] = "opening"): ModelRequest {
  const caseData = parseCaseFiles(minimalFiles());
  const agent = caseData.agents.find((a) => a.role === "prosecutor")!;
  return {
    agent,
    step: { kind, day: 1, agentId: agent.id, targetId: null,
      text: null, instruction: "Speak.", groupId: null, cycleId: null },
    messages: [{ role: "user", content: "Give your opening." }],
  };
}

function replyFetch(parts: { content: string; finish: string }[],
  bodies: string[] = []) {
  let i = 0;
  return (async (_url: string, init: { body: string }) => {
    bodies.push(init.body);
    const part = parts[Math.min(i++, parts.length - 1)]!;
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { content: part.content },
          finish_reason: part.finish }],
      }),
    };
  }) as unknown as typeof fetch;
}

describe("full speeches, no truncation", () => {
  it("max_tokens is 1200 and word guidance is per kind", () => {
    expect(MAX_OUTPUT_TOKENS).toBe(1200);
    expect(wordLimitForKind("opening")).toBe(350);
    expect(wordLimitForKind("closing")).toBe(350);
    expect(wordLimitForKind("answer")).toBe(200);
    expect(wordLimitForKind("verdict")).toBe(600);
    expect(COMMON_RULES).toContain("350 words");
    expect(COMMON_RULES).toContain("never stop mid-sentence");
  });

  it("OpenRouter finish_reason length auto-continues and appends", async () => {
    const bodies: string[] = [];
    const notices: string[] = [];
    let attempts = 0;
    const model = createOpenRouterModel({
      apiKey: "test-key", models: {}, sleep: async () => {},
      minSpacingMs: 0, onNotice: (m) => notices.push(m),
      fetchFn: replyFetch([
        { content: "প্রিয় আদালত, আমি প্রমাণ করতে চাই যে অভিযুক্ত নিজে", finish: "length" },
        { content: " টাকা তুলেছিলেন এবং তা নিজের কাছে রেখেছিলেন। এটাই আমার বক্তব্য।", finish: "stop" },
      ], bodies),
    });
    const r = req();
    r.onAttempt = () => { attempts++; };
    const out = await model(r);
    expect(out).toContain("নিজে টাকা তুলেছিলেন");
    expect(out).toContain("এটাই আমার বক্তব্য।");
    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[0]!).max_tokens).toBe(1200);
    // Continuation call carries the partial + continue instruction.
    expect(bodies[1]).toContain("Continue exactly where you stopped");
    expect(notices.join(" ")).toMatch(/continuing it now/);
    expect(attempts).toBe(2); // continuation counted
  });

  it("Groq finish_reason length auto-continues, max 2 continuations", async () => {
    const bodies: string[] = [];
    const model = createGroqModel({
      apiKey: "test-key", models: {}, sleep: async () => {},
      minSpacingMs: 0,
      fetchFn: replyFetch([
        { content: "First part of the speech and", finish: "length" },
        { content: " second part and", finish: "length" },
        { content: " final part.", finish: "length" },
        { content: " should not be fetched", finish: "stop" },
      ], bodies),
    });
    const out = await model(req("closing"));
    expect(out).toBe("First part of the speech and second part and final part.");
    expect(bodies).toHaveLength(3); // 1 + 2 continuations, then stops
    expect(JSON.parse(bodies[0]!).max_tokens).toBe(1200);
  });

  it("word cap cuts only at a sentence boundary, never mid-sentence", () => {
    const long = Array.from({ length: 30 }, (_, i) =>
      `Sentence number ${i} has several words in it here.`).join(" ");
    const capped = cleanReply(long, 50);
    expect(capped.endsWith(".")).toBe(true);
    expect(capped.split(/\s+/).length).toBeLessThanOrEqual(50);
    // No sentence end inside the cap: extend to the next full stop
    // instead of cutting the sentence in half.
    const oneLong = `${"word ".repeat(80)}ends here. Next sentence follows.`;
    const extended = cleanReply(oneLong, 50);
    expect(extended.endsWith("ends here.")).toBe(true);
    // Bangla danda is a sentence boundary too.
    const bangla = `${"কথা ".repeat(60)}শেষ। পরের বাক্য।`;
    expect(cleanReply(bangla, 50).endsWith("শেষ।")).toBe(true);
    expect(joinContinuation("He took the", " money.")).toBe("He took the money.");
    expect(joinContinuation("Done.", "Next point.")).toBe("Done. Next point.");
  });

  it("verdict instruction demands a detailed Sentence section", () => {
    const caseData = parseCaseFiles(minimalFiles());
    const verdict = buildPlan(caseData, DEFAULT_SETTINGS)
      .find((s) => s.kind === "verdict")!;
    expect(verdict.instruction).toContain("Sentence:");
    expect(verdict.instruction).toMatch(/punish the convicted person/);
    expect(verdict.instruction).toMatch(/duration or amount/);
    expect(verdict.instruction).toMatch(/acquittal\/release/);
    expect(verdict.instruction).toContain("600 words");
    const opening = buildPlan(caseData, DEFAULT_SETTINGS)
      .find((s) => s.kind === "opening")!;
    expect(opening.instruction).toContain("350 words");
    expect(opening.instruction).toContain("complete every sentence");
  });

  it("PDF HTML: no model/provider/failure/attempt/call/notice data", async () => {
    const caseData = parseCaseFiles(minimalFiles());
    const runner = new TrialRunner(caseData, DEFAULT_SETTINGS, createMockModel());
    await runner.run();
    const state = runner.state;
    // Inject every kind of log material into state.
    state.callsUsed = 123;
    state.errors = [
      "OpenRouter failed (error 429) attempt 2 on llama-3.3-70b-versatile",
      "Groq rotation notice: continuing it now (continuation 1 of 2)",
    ];
    state.error = "Groq attempt 1 failed";
    const html = await reportToHtml(buildReport(caseData, state));
    for (const bad of ["OpenRouter", "Groq", "llama", "429", "attempt",
      "continuation", "continuing it now", "notice", "failed",
      "Calls used", "123 calls", "sk-or", "gsk_"])
      expect(html).not.toContain(bad);
    // The script and verdict themselves are present.
    expect(html).toContain("Transcript of the trial");
    expect(html).toContain("Not guilty");
  });

  it("export verdict section includes the Sentence", async () => {
    const caseData = parseCaseFiles(minimalFiles());
    const runner = new TrialRunner(caseData, DEFAULT_SETTINGS, async (r) =>
      r.step.kind === "verdict"
        ? "Verdict: Guilty\nWho committed the act (from the evidence): Karim Uddin.\n" +
          "Key evidence (by ID): E1.\nWeak points: none.\n" +
          "Sentence: Karim Uddin is sentenced to two years imprisonment and a fine, because E1 proves the taking.\n" +
          "Confidence: 85"
        : r.step.kind === "question" ? "PASS" : "Understood.");
    await runner.run();
    expect(runner.state.verdictLabel).toBe("Guilty");
    const html = await reportToHtml(buildReport(caseData, runner.state));
    expect(html).toContain("Sentence: Karim Uddin is sentenced to two years");
  });
});
