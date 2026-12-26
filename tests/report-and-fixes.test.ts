import { describe, expect, it, vi } from "vitest";
import { parseCaseFiles } from "../src/engine/zipLoader";
import { TrialRunner, createMockModel, parseVerdictLabel } from "../src/engine/runner";
import {
  buildReport, reportToHtml, reportToJson, reportToMarkdown, reportToText,
} from "../src/engine/report";
import { createFallbackModel, createGroqModel } from "../src/engine/groq";
import { createOpenRouterModel } from "../src/engine/openrouter";
import { DEFAULT_SETTINGS, type ModelFn, type ModelRequest, type TrialState } from "../src/engine/types";
import { minimalFiles } from "./helpers";

const TRUTH_SECRET = "TRUTH-SECRET-XYZ";
const PRIVATE_SECRET = "PRIVATE-SECRET-XYZ";

function secretCase() {
  const files = minimalFiles();
  files["TRUTH_answer.txt"] = `${TRUTH_SECRET} Karim is innocent.\n\nScore points:\n- Verdict is Not guilty`;
  files["accused.txt"] += `\n${PRIVATE_SECRET}`;
  return parseCaseFiles(files);
}

async function completedTrial() {
  const caseData = secretCase();
  const runner = new TrialRunner(caseData, DEFAULT_SETTINGS, createMockModel());
  await runner.run();
  expect(runner.state.status).toBe("completed");
  return { caseData, state: runner.state };
}

describe("export report secrecy", () => {
  it("pre-verdict report: in progress, no truth, no private, even if ticked", async () => {
    const caseData = secretCase();
    const runner = new TrialRunner(caseData, DEFAULT_SETTINGS, createMockModel());
    await runner.stepOnce(); await runner.stepOnce(); await runner.stepOnce();
    const r = buildReport(caseData, runner.state, { includePrivate: true });
    expect(r.inProgress).toBe(true);
    expect(r.truth).toBeNull();
    expect(r.scoreSheet).toBeNull();
    expect(r.privateSection).toBeNull();
    for (const out of [reportToMarkdown(r), reportToText(r), reportToJson(r),
      await reportToHtml(r)]) {
      expect(out).toContain("Trial in progress");
      expect(out).not.toContain(TRUTH_SECRET);
      expect(out).not.toContain(PRIVATE_SECRET);
    }
  });

  it("post-verdict: truth + score; private only when ticked", async () => {
    const { caseData, state } = await completedTrial();
    const plain = buildReport(caseData, state, { marks: { 0: true } });
    expect(plain.inProgress).toBe(false);
    expect(plain.truth?.[0]?.text).toContain(TRUTH_SECRET);
    expect(plain.scoreSheet).toEqual([{ point: "Verdict is Not guilty", marked: true }]);
    expect(plain.privateSection).toBeNull();
    expect(reportToMarkdown(plain)).not.toContain(PRIVATE_SECRET);

    const withPrivate = buildReport(caseData, state, { includePrivate: true });
    expect(withPrivate.privateSection?.chat.length).toBeGreaterThan(0);
    expect(reportToMarkdown(withPrivate)).toContain(PRIVATE_SECRET);
  });

  it("all formats share verdict + transcript core; exhibits + addressee present", async () => {
    const { caseData, state } = await completedTrial();
    state.callsUsed = 99;
    state.errors = ["OpenRouter failed (error 429) attempt 2 llama-3.3-70b-versatile"];
    state.error = "Groq failed attempt 1";
    const r = buildReport(caseData, state);
    expect(r.verdictLabel).toBe("Not guilty");
    expect(r.confidence).toBe("60");
    expect(r.exhibits.some((e) => e.id === "E1")).toBe(true);
    const md = reportToMarkdown(r), txt = reportToText(r),
      html = await reportToHtml(r), json = reportToJson(r);
    for (const out of [md, txt, html, json]) {
      expect(out).toContain("Not guilty");
      expect(out).toContain("E1");
    }
    for (const out of [md, txt, html, json]) {
      expect(out).not.toContain("llama");
      expect(out).not.toContain("429");
      expect(out).not.toContain("Calls used");
      expect(out).not.toContain("Models used");
      expect(out).not.toContain("Errors and failed");
      expect(out).not.toContain("attempt");
    }
    for (const out of [md, txt, html]) expect(out).toContain("→");
    expect(json).toContain('"addressee"');
    expect(html).toContain("@page");
    expect(html).toContain("counter(page)");
    // Nice court-record PDF: cover, contents, days, verdict, appendix.
    expect(html).toContain('class="cover"');
    expect(html).toContain("Transcript of the trial");
    expect(html).toContain('class="toc"');
    expect(html).toContain('<h3 class="day">Day 1</h3>');
    expect(html).toContain('class="verdict"');
    expect(html).toContain('class="appendix"');
    expect(html).toContain("string(casename)"); // case-name footer
    expect(html).toContain("Noto Serif Bengali");
    expect(html).toContain("orphans: 3");
    expect(html).toContain("@media print");
    expect(html).toContain(".noprint { display: none !important; }");
    // No logs / notices / provider material in the PDF HTML.
    for (const bad of ["OpenRouter", "Groq", "notice", "failed",
      "sk-or", "gsk_", "api key", "API key"])
      expect(html).not.toContain(bad);
    expect(JSON.parse(json).report.verdictLabel).toBe("Not guilty");
  });

  it("docx builds a real zip-based blob", async () => {
    const { caseData, state } = await completedTrial();
    const { reportToDocx } = await import("../src/engine/report");
    const blob = await reportToDocx(buildReport(caseData, state));
    expect(blob.size).toBeGreaterThan(1000);
    const head = new Uint8Array(await blob.arrayBuffer());
    expect(String.fromCharCode(head[0]!, head[1]!)).toBe("PK");
  });
});

describe("verdict label markdown", () => {
  it.each([
    "**Verdict:** Not guilty\nConfidence: 50",
    "**Verdict**: Guilty",
    "Verdict: **Not guilty**",
    "## Verdict: Guilty",
    "Verdict: Not guilty",
  ])("parses %s", (text) => {
    expect(parseVerdictLabel(text)).toBe(
      text.toLowerCase().includes("not guilty") ? "Not guilty" : "Guilty");
  });
});

describe("resume rule state", () => {
  it("passed groups, sustained cycles and pending recall persist in TrialState", async () => {
    const caseData = secretCase();
    const settings = { ...DEFAULT_SETTINGS, objections: true };
    // Model: PASS questions, object, sustained, recall a witness.
    const model: ModelFn = async ({ step, agent }) => {
      switch (step.kind) {
        case "question": case "judge_question": return "PASS";
        case "objection": return "Objection: leading";
        case "ruling": return "SUSTAINED. Do not answer.";
        case "recall_choice":
          return agent.id === "prosecutor" ? "witness_1_doctor" : "PASS";
        case "verdict": return "**Verdict:** Not guilty\nConfidence: 55";
        default: return createMockModel()({ step, agent } as ModelRequest);
      }
    };
    const runner = new TrialRunner(caseData, settings, model);
    // Run until first recall_choice has executed (pending recall exists
    // before the second side chooses), checking persistence mid-way.
    let sawPending = false;
    for (let i = 0; i < 200 && runner.state.status !== "completed"; i++) {
      await runner.stepOnce();
      if ((runner.state.pendingRecall?.length ?? 0) > 0) sawPending = true;
      if (runner.state.status === "error") break;
    }
    expect(runner.state.status).toBe("completed");
    expect(runner.state.verdictLabel).toBe("Not guilty");
    expect(runner.state.passedGroups?.length).toBeGreaterThan(0);
    expect(sawPending).toBe(true);

    // Simulate reload: JSON round-trip state into a fresh runner; a
    // sustained cycle's answer must stay cancelled.
    const case2 = secretCase();
    const r2 = new TrialRunner(case2, settings, createMockModel());
    // Hand-craft: pointer at an answer whose cycle is sustained.
    const answerIdx = r2.state.plan.findIndex((s) => s.kind === "answer");
    const cycle = r2.state.plan[answerIdx]!.cycleId!;
    const saved = JSON.parse(JSON.stringify({
      ...r2.state, pointer: answerIdx, sustainedCycles: [cycle],
      passedGroups: [], noObjectionCycles: [], pendingRecall: [],
    })) as TrialState;
    const resumed = new TrialRunner(case2, settings, createMockModel(),
      { state: saved });
    await resumed.stepOnce();
    // The sustained answer was skipped: no answer turn for that cycle
    // as the first new turn.
    expect(resumed.state.turns[0]?.kind).not.toBe("answer");
  });

  it("old saved state without new fields still resumes", async () => {
    const caseData = secretCase();
    const r = new TrialRunner(caseData, DEFAULT_SETTINGS, createMockModel());
    const old = JSON.parse(JSON.stringify(r.state)) as TrialState;
    delete old.passedGroups; delete old.sustainedCycles;
    delete old.noObjectionCycles; delete old.pendingRecall; delete old.errors;
    const resumed = new TrialRunner(caseData, DEFAULT_SETTINGS,
      createMockModel(), { state: old });
    await resumed.run();
    expect(resumed.state.status).toBe("completed");
  });

  it("public record shows who each question is addressed to", async () => {
    const { caseData, state } = await completedTrial();
    const runner = new TrialRunner(caseData, DEFAULT_SETTINGS,
      createMockModel(), { state });
    expect(runner.publicRecordText()).toContain("→");
    const q = state.turns.find((t) => t.kind === "question");
    expect(q?.targetLabel).toBeTruthy();
  });
});

describe("Groq-only rotation", () => {
  it("Groq 429 on model 1 rotates to Groq model 2; OpenRouter never called", async () => {
    const urls: string[] = [];
    const bodies: string[] = [];
    const fetchFn = vi.fn(async (u: string, init?: { body?: string }) => {
      urls.push(u); bodies.push(init?.body ?? "");
      if (u.includes("openrouter")) throw new Error("OpenRouter must not be called");
      const model = JSON.parse(init?.body ?? "{}").model as string;
      return model === "llama-3.3-70b-versatile"
        ? new Response(JSON.stringify({ error: { message: "rate" } }), { status: 429 })
        : new Response(JSON.stringify({
            choices: [{ message: { content: "Groq rotated answer" } }] }),
          { status: 200 });
    });
    const models = { judge: "groq:llama-3.3-70b-versatile" };
    const notices: string[] = [];
    const notice = (m: string) => notices.push(m);
    const model = createFallbackModel({
      providerLock: "groq",
      openRouter: createOpenRouterModel({ apiKey: "or", models,
        fetchFn: fetchFn as never, sleep: async () => {}, minSpacingMs: 0 }),
      groq: createGroqModel({ apiKey: "gq", models,
        fallbacks: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant",
          "gemma2-9b-it"],
        maxModelsPerTurn: 6,
        fetchFn: fetchFn as never, sleep: async () => {}, minSpacingMs: 0,
        onNotice: notice }),
      models, onNotice: notice,
    });
    const req = {
      agent: { id: "judge", role: "judge", label: "Judge", filename: null,
        privateText: null, personName: null, descriptors: [] },
      step: { kind: "charge", day: 1, agentId: "judge", targetId: null,
        text: null, instruction: "open", groupId: null, cycleId: null },
      messages: [{ role: "user", content: "record" }],
    } as unknown as ModelRequest;
    await expect(model(req)).resolves.toBe("Groq rotated answer");
    expect(urls.every((u) => u.includes("groq.com"))).toBe(true);
    expect(bodies.some((b) => b.includes("llama-3.1-8b-instant"))).toBe(true);
    expect(notices.join(" ")).toContain("rotating");
    expect(notices.join(" ")).toContain("Staying on Groq");
  });
});
