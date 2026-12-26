import { describe, expect, it } from "vitest";
import { budgetForModel, fitRecord } from "../src/engine/messages";
import { listFreeModels } from "../src/engine/openrouter";
import { listGroqModels } from "../src/engine/groq";
import { TrialRunner } from "../src/engine/runner";
import { parseCaseFiles } from "../src/engine/zipLoader";
import { minimalFiles } from "./helpers";
import type { ModelFn, Turn } from "../src/engine/types";

const FACT = "UNIQUE-FACT bag at 3:10 gone by 3:18 before 3:30 robbery";

function fiftyTurns(): Turn[] {
  return Array.from({ length: 50 }, (_, i) => ({
    seq: i + 1, day: 1 + Math.floor(i / 13),
    kind: i === 7 ? "answer" as const
      : i % 3 === 0 ? "opening" as const : "answer" as const,
    agentId: "police", label: "Police Investigator", role: "police" as const,
    text: i === 7 ? FACT : `Testimony ${i} ` + "detail ".repeat(80),
    targetId: "prosecutor", targetLabel: "Prosecutor",
  }));
}

describe("task 1 record budget", () => {
  it("27k record fits default budget; old 8k cap dropped turn 8", () => {
    const turns = fiftyTurns();
    const full = turns.map((t) => t.text).join("\n");
    expect(full.length).toBeGreaterThan(27000);
    const fitted = fitRecord(turns, budgetForModel("openrouter").recordChars, true);
    expect(fitted.text).toContain(FACT);
    const groq = fitRecord(turns, budgetForModel("groq").recordChars, true);
    expect(groq.text).toContain(FACT); // testimony kept, speeches trimmed
    expect(groq.trimmed).toBe(true);
  });

  it("context length read from provider model lists", async () => {
    const orFetch = (async () => ({ ok: true, json: async () => ({
      data: [{ id: "x/model:free", name: "X", context_length: 131072 }],
    }) })) as unknown as typeof fetch;
    const or = await listFreeModels(orFetch);
    expect(or.find((m) => m.id === "x/model:free")?.contextLength).toBe(131072);
    expect(budgetForModel("openrouter", 131072).recordChars)
      .toBeGreaterThan(100000);
    const gFetch = (async () => ({ ok: true, json: async () => ({
      data: [{ id: "llama-3.3-70b-versatile", context_window: 131072 }],
    }) })) as unknown as typeof fetch;
    const g = await listGroqModels("k", gFetch);
    expect(g[0]?.contextLength).toBe(131072);
    expect(budgetForModel("groq", 131072).recordChars)
      .toBeLessThan(budgetForModel("openrouter", 131072).recordChars);
  });

  it("unique fact in turn 8 reaches closing and verdict requests", async () => {
    const caseData = parseCaseFiles(minimalFiles());
    const seen: Record<string, string> = {};
    const model: ModelFn = async (req) => {
      seen[req.step.kind] = JSON.stringify(req.messages);
      if (req.step.kind === "verdict")
        return "Verdict: Not proven\nConfidence: 55";
      if (req.step.kind === "question") return "PASS";
      return "Understood.";
    };
    const runner = new TrialRunner(caseData,
      { mode: "short", objections: false, judgeQuestions: false }, model);
    runner.state.turns.push(...fiftyTurns());
    await runner.run();
    expect(runner.state.status).toBe("completed");
    expect(seen["closing"]).toContain(FACT);
    expect(seen["verdict"]).toContain(FACT);
  });
});

describe("task 2 judge evidence review", () => {
  it("evidence list call before verdict, given to verdict, counted", async () => {
    const { estimateCalls, buildPlan } = await import("../src/engine/plan");
    const caseData = parseCaseFiles(minimalFiles());
    const settings = { mode: "short" as const, objections: false, judgeQuestions: false };
    const kinds = buildPlan(caseData, settings).map((s) => s.kind);
    expect(kinds.indexOf("evidence_review")).toBe(kinds.indexOf("verdict") - 1);
    const seen: Record<string, string> = {};
    const model: ModelFn = async (req) => {
      seen[req.step.kind] = JSON.stringify(req.messages);
      if (req.step.kind === "evidence_review")
        return "[8] Police: bag 3:10, gone 3:18 — weakens charge. Timeline 3:10 < 3:18 < 3:30.";
      if (req.step.kind === "verdict")
        return "Verdict: Not proven\n[8] answered.\nConfidence: 55";
      if (req.step.kind === "question") return "PASS";
      return "At 3:10 the bag was there.";
    };
    const runner = new TrialRunner(caseData, settings, model);
    await runner.run();
    expect(runner.state.status).toBe("completed");
    expect(runner.state.evidenceList).toContain("[8] Police");
    expect(seen["verdict"]).toContain("YOUR EVIDENCE LIST");
    expect(seen["verdict"]).toContain("[8] Police");
    expect(seen["evidence_review"]).toContain("Times stated in the record");
    // estimate includes the evidence-review call (in plan) + recall max
    expect(estimateCalls(caseData, settings))
      .toBeGreaterThan(buildPlan(caseData, settings).filter((s) => s.agentId).length);
  });
});

describe("task 3 invented exhibits", () => {
  it("retry naming bad ID; remains -> unsupported; report from releases", async () => {
    const { buildReport, reportToMarkdown } = await import("../src/engine/report");
    const { COMMON_RULES } = await import("../src/engine/prompts");
    expect(COMMON_RULES).toContain(
      "Never state a time, amount, person or exhibit that is not in your private file or the record.");
    const caseData = parseCaseFiles(minimalFiles()); // only E1 exists
    let openingCalls = 0;
    const model: ModelFn = async (req) => {
      if (req.step.kind === "opening" && req.agent.role === "prosecutor") {
        openingCalls++;
        return "E10 proves it, and E1 too."; // E10 invented, persists
      }
      if (req.step.kind === "verdict") return "Verdict: Not proven\nConfidence: 50";
      if (req.step.kind === "question") return "PASS";
      return "Understood.";
    };
    const runner = new TrialRunner(caseData,
      { mode: "short", objections: false, judgeQuestions: false }, model);
    await runner.run();
    expect(openingCalls).toBe(2); // one retry naming E10
    const bad = runner.state.turns.find((t) => t.unsupported?.includes("E10"));
    expect(bad).toBeTruthy();
    const report = buildReport(caseData, runner.state);
    expect(report.exhibits.map((e) => e.id)).toEqual(["E1"]);
    expect(report.exhibits[0]!.description).toContain("E1");
    expect(reportToMarkdown(report)).toContain("[Unsupported: exhibit E10");
  });
});

describe("task 4 role and language", () => {
  it("no private-file talk, lawyer rule, Bangla script retry", async () => {
    const { COMMON_RULES, ROLE_PROMPTS } = await import("../src/engine/prompts");
    const { buildMessages } = await import("../src/engine/messages");
    expect(COMMON_RULES).toContain('Never mention a "private file"');
    expect(ROLE_PROMPTS.prosecutor).toContain("never testify as a witness");
    expect(ROLE_PROMPTS.defense).toContain("never testify as a witness");
    const caseData = parseCaseFiles(minimalFiles());
    const judge = caseData.agents[0]!;
    const msgs = buildMessages({ agent: judge, publicRecord: "x",
      task: "Verdict.", courtLanguage: "Bangla" });
    expect(JSON.stringify(msgs)).toContain("speak only in Bangla");
    expect(JSON.stringify(msgs)).toContain("Verdict: Not proven");
    let chargeCalls = 0;
    const model: ModelFn = async (req) => {
      if (req.step.kind === "charge") {
        chargeCalls++;
        return chargeCalls === 1 ? "Суд শুরু হলো।" : "আদালত শুরু হলো।";
      }
      if (req.step.kind === "verdict") return "Verdict: Not proven\nConfidence: 50";
      if (req.step.kind === "question") return "PASS";
      return "ঠিক আছে।";
    };
    const runner = new TrialRunner(caseData,
      { mode: "short", objections: false, judgeQuestions: false,
        courtLanguage: "Bangla" }, model);
    await runner.run();
    expect(chargeCalls).toBe(2);
    expect(runner.state.turns.find((t) => t.kind === "charge")?.text)
      .toBe("আদালত শুরু হলো।");
  });
});

describe("task 5 PASS handling", () => {
  it("question + final PASS line recorded without PASS and answered; pure PASS passes", async () => {
    const { stripFinalPass } = await import("../src/engine/runner");
    expect(stripFinalPass("Where were you?\nPASS")).toBe("Where were you?");
    expect(stripFinalPass("PASS")).toBe("");
    expect(stripFinalPass("Closing words.\npass")).toBe("Closing words.");
    const caseData = parseCaseFiles(minimalFiles());
    let q = 0;
    const model: ModelFn = async (req) => {
      if (req.step.kind === "question") {
        q++;
        return q === 1 ? "Where were you at 3:10?\nPASS" : "PASS";
      }
      if (req.step.kind === "closing") return "Final argument.\nPASS";
      if (req.step.kind === "verdict") return "Verdict: Not proven\nConfidence: 50";
      return "Understood.";
    };
    const runner = new TrialRunner(caseData,
      { mode: "standard", objections: false, judgeQuestions: false }, model);
    await runner.run();
    const questions = runner.state.turns.filter((t) => t.kind === "question");
    expect(questions[0]?.text).toBe("Where were you at 3:10?");
    expect(runner.state.turns.some((t) => t.kind === "answer")).toBe(true);
    expect(runner.state.turns.filter((t) => t.kind === "closing")
      .every((t) => !/pass/i.test(t.text))).toBe(true);
  });
});

describe("task 6 standard mode", () => {
  it("2 questions per side; estimates ordered short<standard<full", async () => {
    const { questionsPerSide, estimateCalls } = await import("../src/engine/plan");
    const caseData = parseCaseFiles(minimalFiles());
    const base = { objections: false, judgeQuestions: false };
    expect(questionsPerSide({ ...base, mode: "short" })).toBe(1);
    expect(questionsPerSide({ ...base, mode: "standard" })).toBe(2);
    expect(questionsPerSide({ ...base, mode: "full" })).toBe(6);
    const e = (mode: "short" | "standard" | "full") =>
      estimateCalls(caseData, { ...base, mode });
    expect(e("short")).toBeLessThan(e("standard"));
    expect(e("standard")).toBeLessThan(e("full"));
  });
});

describe("task 7 exports + investigation/filing", () => {
  it("markdown rendered/stripped, verdict once, cast page, no Clerk Clerk", async () => {
    const { buildReport, reportToHtml, reportToText, reportToJson,
      reportToMarkdown } = await import("../src/engine/report");
    const { ROLE_PROMPTS } = await import("../src/engine/prompts");
    expect(ROLE_PROMPTS.police).toContain("chain of custody");
    expect(ROLE_PROMPTS.police).toContain("what you did not check");
    expect(ROLE_PROMPTS.police).toContain("never invent");
    const caseData = parseCaseFiles(minimalFiles());
    const model: ModelFn = async (req) => {
      if (req.step.kind === "verdict")
        return "**Verdict:** Not proven\n**Sentence:** discharged.\nConfidence: 55";
      if (req.step.kind === "question") return "PASS";
      return "**Important** point at 3:10.";
    };
    const runner = new TrialRunner(caseData,
      { mode: "short", objections: false, judgeQuestions: false }, model);
    await runner.run();
    const report = buildReport(caseData, runner.state);
    expect(report.exhibits[0]).toMatchObject({ id: "E1", source: "Public record" });
    const html = await reportToHtml(report);
    expect(html).toContain("<strong>Important</strong>");
    expect(html).not.toContain("**");
    expect(html).toContain('class="cast-page"');
    expect(html).toContain("break-inside: auto");
    expect(html.match(/Sentence:/g)).toHaveLength(1); // verdict not duplicated
    expect(html).toContain("see the Verdict section below");
    expect(html).not.toMatch(/Clerk<\/span>\s*<span class="role-label">Clerk/);
    expect(html).not.toMatch(/Judge<\/span>\s*<span class="role-label">Judge/);
    expect(reportToText(report)).not.toContain("**");
    expect(reportToJson(report)).not.toContain("**");
    expect(reportToMarkdown(report).match(/Sentence:/g)).toHaveLength(1);
  });

  it("summaries are extractive only, citing record numbers", async () => {
    const { summariseTurn } = await import("../src/engine/messages");
    const t = fiftyTurns()[7]!;
    const s = summariseTurn(t);
    expect(s).toContain("[8]");
    expect(s).toContain("3:10");
    for (const word of ["3:10", "3:18", "3:30"])
      expect(t.text).toContain(word);
  });
});
