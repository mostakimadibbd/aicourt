import { describe, expect, it } from "vitest";
import { estimateCalls, buildPlan } from "../src/engine/plan";
import { createMockModel, parseVerdictLabel, TrialRunner } from "../src/engine/runner";
import { DEFAULT_SETTINGS, type ModelFn, type TrialSettings } from "../src/engine/types";
import { parseCaseFiles } from "../src/engine/zipLoader";
import { minimalFiles, sampleCase } from "./helpers";

const short: TrialSettings = { ...DEFAULT_SETTINGS };
const full: TrialSettings = { mode: "full", objections: true, judgeQuestions: true };

describe("plan", () => {
  it("objections and judge questions are off by default", () => {
    const plan = buildPlan(sampleCase(), short);
    expect(plan.some((s) => s.kind === "objection")).toBe(false);
    expect(plan.some((s) => s.kind === "judge_question")).toBe(false);
    const withExtras = buildPlan(sampleCase(), full);
    expect(withExtras.some((s) => s.kind === "objection")).toBe(true);
    expect(withExtras.some((s) => s.kind === "judge_question")).toBe(true);
  });

  it("order: charge, openings, questioning, closings, verdict last", () => {
    const kinds = buildPlan(sampleCase(), short).map((s) => s.kind);
    expect(kinds[0]).toBe("public_record");
    expect(kinds.indexOf("charge")).toBeLessThan(kinds.indexOf("opening"));
    expect(kinds.indexOf("opening")).toBeLessThan(kinds.indexOf("question"));
    expect(kinds.indexOf("question")).toBeLessThan(kinds.indexOf("closing"));
    expect(kinds[kinds.length - 1]).toBe("verdict");
  });

  it("estimates calls before start; full costs more than short", () => {
    const c = sampleCase();
    const shortEstimate = estimateCalls(c, short);
    const fullEstimate = estimateCalls(c, full);
    expect(shortEstimate).toBeGreaterThan(0);
    expect(fullEstimate).toBeGreaterThan(shortEstimate);
  });
});

describe("mock trial", () => {
  it("runs the sample case to a verdict by itself", async () => {
    const c = sampleCase();
    const runner = new TrialRunner(c, short, createMockModel());
    const state = await runner.run();
    expect(state.status).toBe("completed");
    expect(state.verdictLabel).toBe("Not guilty");
    expect(state.callsUsed).toBeLessThanOrEqual(estimateCalls(c, short));
    // Turns are numbered, days labelled, releases in the record.
    expect(state.turns[0]!.seq).toBe(1);
    expect(state.turns.some((t) => t.day === 2 && t.text.includes("CCTV"))).toBe(true);
    // "Hear ..." instructions never enter the public record.
    const record = runner.publicRecordText();
    expect(record).not.toMatch(/\bHear (police|witness)/);
    // Private consultation is not public.
    expect(record).not.toContain("Privately:");
    expect(state.privateChat.length).toBeGreaterThan(0);
  });

  it("runs a full trial with objections and judge questions", async () => {
    const runner = new TrialRunner(sampleCase(), full, createMockModel());
    const state = await runner.run();
    expect(state.status).toBe("completed");
    expect(state.verdictLabel).toBe("Not guilty");
    expect(state.turns.some((t) => t.kind === "judge_question")).toBe(true);
  });

  it("pause stops between turns and run() resumes", async () => {
    const runner = new TrialRunner(sampleCase(), short, createMockModel());
    await runner.stepOnce();
    await runner.stepOnce();
    runner.pause();
    const paused = await runner.run();
    // pause() before run() is cleared by run(); pause during run instead:
    expect(["paused", "completed"]).toContain(paused.status);

    let pauseOnce = true;
    const runner2 = new TrialRunner(sampleCase(), short, async (req) => {
      if (pauseOnce) {
        pauseOnce = false;
        runner2.pause();
      }
      return createMockModel()(req);
    });
    const stopped = await runner2.run();
    expect(stopped.status).toBe("paused");
    expect(stopped.turns.length).toBeGreaterThan(0);
    const finished = await runner2.run();
    expect(finished.status).toBe("completed");
  });

  it("never runs two turns at once", async () => {
    let release: (() => void) | null = null;
    const slow: ModelFn = (req) =>
      new Promise((resolve) => {
        release = () => resolve(createMockModel()(req));
      });
    const runner = new TrialRunner(sampleCase(), short, slow);
    const first = runner.run();
    const second = runner.run();
    expect(second).toBe(first);
    await expect(runner.stepOnce()).rejects.toThrow(/already in progress/);
    // Let the trial finish.
    const finish = async () => {
      while (runner.state.status !== "completed" && runner.state.status !== "error") {
        release?.();
        await new Promise((r) => setTimeout(r, 1));
      }
    };
    await Promise.all([first, finish()]);
    expect(runner.state.status).toBe("completed");
  });
});

describe("trial rules", () => {
  it("PASS ends a side's questioning without more calls", async () => {
    const mock = createMockModel();
    let prosecutorQuestions = 0;
    const model: ModelFn = async (req) => {
      if (req.step.kind === "question" && req.agent.id === "prosecutor") {
        prosecutorQuestions++;
        return "PASS";
      }
      return mock(req);
    };
    const c = parseCaseFiles(minimalFiles());
    const runner = new TrialRunner(c, { ...short, mode: "full" }, model);
    const state = await runner.run();
    expect(state.status).toBe("completed");
    // One PASS per person heard by the prosecutor, not 6 questions each.
    const heard = c.days.reduce((n, d) => n + d.hear.length, 0);
    expect(prosecutorQuestions).toBe(heard);
  });

  it("sustained objection skips the answer; no objection skips the ruling", async () => {
    const mock = createMockModel();
    let objections = 0;
    const model: ModelFn = async (req) => {
      if (req.step.kind === "objection") {
        objections++;
        return objections === 1 ? "Objection: leading" : "NO OBJECTION";
      }
      if (req.step.kind === "ruling") return "SUSTAINED. Leading question.";
      return mock(req);
    };
    const runner = new TrialRunner(
      parseCaseFiles(minimalFiles()),
      { mode: "short", objections: true, judgeQuestions: false },
      model,
    );
    const state = await runner.run();
    expect(state.status).toBe("completed");
    expect(state.turns.filter((t) => t.kind === "ruling")).toHaveLength(1);
    // First answer (after the sustained objection) never happened:
    // answers = questions asked - 1 sustained.
    const questions = state.turns.filter((t) => t.kind === "question").length;
    const answers = state.turns.filter((t) => t.kind === "answer").length;
    expect(answers).toBe(questions - 1);
  });

  it("recall choices insert questioning for the recalled witnesses", async () => {
    const mock = createMockModel();
    const model: ModelFn = async (req) => {
      if (req.step.kind === "recall_choice" && req.agent.id === "defense") {
        return "witness_1_doctor";
      }
      return mock(req);
    };
    const runner = new TrialRunner(parseCaseFiles(minimalFiles()), short, model);
    const state = await runner.run();
    expect(state.status).toBe("completed");
    expect(
      state.turns.some((t) => t.kind === "note" && t.text.includes("recalls")),
    ).toBe(true);
    const recallAnswers = state.turns.filter(
      (t) => t.kind === "answer" && t.day === 3,
    );
    expect(recallAnswers.length).toBeGreaterThan(0);
  });

  it("accused may stay silent", async () => {
    const mock = createMockModel();
    const model: ModelFn = async (req) =>
      req.step.kind === "accused_speech" ? "PASS" : mock(req);
    const runner = new TrialRunner(parseCaseFiles(minimalFiles()), short, model);
    const state = await runner.run();
    expect(state.status).toBe("completed");
    expect(
      state.turns.some((t) => t.text.includes("chooses not to speak")),
    ).toBe(true);
  });

  it("verdict label comes only from the Verdict: line", () => {
    expect(parseVerdictLabel("The accused looks guilty.\nVerdict: Not guilty\nConfidence: 70")).toBe("Not guilty");
    expect(parseVerdictLabel("Not guilty was argued.\nVerdict: Guilty")).toBe("Guilty");
    expect(parseVerdictLabel("No verdict line here, guilty or not.")).toBeNull();
  });
});
