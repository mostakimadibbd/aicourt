import { describe, expect, it, vi } from "vitest";
import {
  ModelError, createOpenRouterModel, isAbortError, testConnection,
} from "../src/engine/openrouter";
import { TrialRunner } from "../src/engine/runner";
import { ROLE_PROMPTS } from "../src/engine/prompts";
import type { ModelFn, ModelRequest } from "../src/engine/types";
import { minimalFiles, sampleCase } from "./helpers";
import { parseCaseFiles } from "../src/engine/zipLoader";

const req = {
  agent: { id: "judge", role: "judge", label: "Judge", filename: null,
    privateText: null, personName: null, descriptors: [] },
  step: { kind: "charge", day: 1, agentId: "judge", targetId: null,
    text: null, instruction: "open", groupId: null, cycleId: null },
  messages: [{ role: "user", content: "record" }],
} as unknown as ModelRequest;

const ok = (content: string) => new Response(
  JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const noSleep = async () => {};
const errRes = (status: number, message: string) => new Response(
  JSON.stringify({ error: { message } }), { status });

describe("failure handling", () => {
  it("hanging body: timeout covers reading the body, not just headers", async () => {
    // Headers arrive at once; the body never finishes unless aborted.
    const fetchFn = vi.fn((_u: string, init: RequestInit) =>
      Promise.resolve({
        ok: true, status: 200,
        text: () => new Promise<string>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        }),
      } as Response));
    const model = createOpenRouterModel({ apiKey: "k", models: {},
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0,
      timeoutMs: 60 });
    const started = Date.now();
    await expect(model(req)).rejects.toThrow(/did not finish/);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(fetchFn.mock.calls.length).toBe(2); // max 2 tries, then stop
  });

  it("429: at most 2 tries per model and 2 models, then stops", async () => {
    const fetchFn = vi.fn(async () => errRes(429, "slow down"));
    const failures: (number | null)[] = [];
    const model = createOpenRouterModel({ apiKey: "k",
      models: { judge: "a/b:free" }, fallbacks: ["c/d:free", "e/f:free"],
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0 });
    const r = { ...req, onFailure: (i: { status: number | null }) =>
      failures.push(i.status) };
    await expect(model(r as never)).rejects.toThrow(/429/);
    expect(fetchFn.mock.calls.length).toBe(4); // 2 tries x 2 models
    expect(failures).toEqual([429, 429, 429, 429]);
  });

  it("404 privacy block: stops at once, explains, never relaxes silently", async () => {
    let body = "";
    const fetchFn = vi.fn(async (_u: string, init: RequestInit) => {
      body = String(init.body);
      return errRes(404, "No endpoints found that support data collection deny");
    });
    const model = createOpenRouterModel({ apiKey: "k", models: {},
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0 });
    const err = await model(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).kind).toBe("privacy");
    expect((err as Error).message).toContain("privacy rule");
    expect(fetchFn.mock.calls.length).toBe(1);
    expect(body).toContain('"data_collection":"deny"');
    // Explicit user choice: privacyRelaxed removes the restriction.
    const okFetch = vi.fn(async (_u: string, init: RequestInit) => {
      body = String(init.body); return ok("answer");
    });
    const model2 = createOpenRouterModel({ apiKey: "k", models: {},
      fetchFn: okFetch as never, sleep: noSleep, minSpacingMs: 0 });
    await model2({ ...req, privacyRelaxed: true });
    expect(body).not.toContain("data_collection");
  });

  it("401: stops at once with plain words", async () => {
    const fetchFn = vi.fn(async () => errRes(401, "Invalid API key"));
    const model = createOpenRouterModel({ apiKey: "bad", models: {},
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0 });
    const err = await model(req).catch((e: unknown) => e);
    expect((err as ModelError).kind).toBe("auth");
    expect(fetchFn.mock.calls.length).toBe(1);
  });

  it("empty reply: retried, then plain error", async () => {
    const fetchFn = vi.fn(async () => ok("   "));
    const model = createOpenRouterModel({ apiKey: "k", models: {},
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0 });
    await expect(model(req)).rejects.toThrow(/empty reply/);
    expect(fetchFn.mock.calls.length).toBe(2);
  });

  it("Pause during a retry wait aborts immediately", async () => {
    const ctrl = new AbortController();
    const fetchFn = vi.fn(async () => errRes(429, "slow down"));
    const model = createOpenRouterModel({ apiKey: "k", models: {},
      fetchFn: fetchFn as never, minSpacingMs: 0,
      sleep: () => new Promise<void>(() => {}), // wait never ends
    });
    const pending = model({ ...req, signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 30));
    ctrl.abort();
    const err = await pending.catch((e: unknown) => e);
    expect(isAbortError(err)).toBe(true);
  });

  it("Pause during the request aborts it", async () => {
    const ctrl = new AbortController();
    const fetchFn = vi.fn((_u: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      }));
    const model = createOpenRouterModel({ apiKey: "k", models: {},
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0 });
    const pending = model({ ...req, signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 30));
    ctrl.abort();
    expect(isAbortError(await pending.catch((e: unknown) => e))).toBe(true);
  });

  it("test connection reports status and plain reason", async () => {
    const good = await testConnection("k", "a/b:free",
      { fetchFn: (async () => ok("ready")) as never });
    expect(good.ok).toBe(true);
    expect(good.message).toContain("ready");
    const bad = await testConnection("k", "a/b:free",
      { fetchFn: (async () => errRes(404, "no provider")) as never });
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe(404);
    expect(bad.kind).toBe("privacy");
    const noKey = await testConnection("", "a/b:free");
    expect(noKey.ok).toBe(false);
  });

  it("never puts the API key in errors or notices", async () => {
    const secret = "sk-or-SECRETVALUE123";
    const seen: string[] = [];
    const fetchFn = vi.fn(async () => errRes(401, "Invalid API key"));
    const model = createOpenRouterModel({ apiKey: secret, models: {},
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0,
      onNotice: (m) => seen.push(m) });
    const err = await model({ ...req,
      onFailure: (i: { message: string }) => seen.push(i.message),
    } as never).catch((e: Error) => e);
    expect(String(err)).not.toContain(secret);
    expect(seen.join(" ")).not.toContain(secret);
  });
});

describe("verdict guard and judge prompt", () => {
  it("judge role prompt has no verdict format", () => {
    expect(ROLE_PROMPTS.judge).not.toMatch(/verdict/i);
  });

  it("verdict in the opening charge is re-asked and kept out of the record", async () => {
    let judgeCalls = 0;
    const model: ModelFn = async ({ step }) => {
      if (step.kind === "charge") {
        judgeCalls++;
        return judgeCalls === 1
          ? "The court sits. Verdict: not proven. Confidence: 50"
          : "The court is in session. The charge is as stated.";
      }
      if (step.kind === "verdict")
        return "Verdict: Not guilty\nConfidence: 60";
      if (step.kind === "question") return "PASS";
      if (step.kind === "recall_choice") return "PASS";
      return "I have nothing to add.";
    };
    const runner = new TrialRunner(sampleCase(),
      { mode: "short", objections: false, judgeQuestions: false }, model);
    await runner.run();
    expect(judgeCalls).toBe(2);
    const charge = runner.state.turns.find((t) => t.kind === "charge");
    expect(charge?.text).not.toMatch(/verdict\s*:/i);
    expect(runner.state.status).toBe("completed");
    expect(runner.state.verdictLabel).toBe("Not guilty");
  });

  it("verdict lines are stripped if the re-ask also contains one", async () => {
    const model: ModelFn = async ({ step }) => {
      if (step.kind === "charge")
        return "The court sits.\nVerdict: Guilty\nConfidence: 90";
      if (step.kind === "verdict") return "Verdict: Guilty\nConfidence: 70";
      if (step.kind === "question" || step.kind === "recall_choice") return "PASS";
      return "Nothing to add.";
    };
    const runner = new TrialRunner(parseCaseFiles(minimalFiles()),
      { mode: "short", objections: false, judgeQuestions: false }, model);
    await runner.run();
    const charge = runner.state.turns.find((t) => t.kind === "charge");
    expect(charge?.text).toBe("The court sits.");
  });

  it("private consultation progress is reported without its text", async () => {
    const progress: { privateConsultation: boolean }[] = [];
    const model: ModelFn = async ({ step }) => {
      if (step.kind === "private") return "SECRET PRIVATE WORDS";
      if (step.kind === "verdict") return "Verdict: Not guilty\nConfidence: 60";
      if (step.kind === "question" || step.kind === "recall_choice") return "PASS";
      return "Nothing to add.";
    };
    const runner = new TrialRunner(sampleCase(),
      { mode: "short", objections: false, judgeQuestions: false }, model,
      { onProgress: (i) => progress.push(i) });
    await runner.run();
    expect(progress.some((p) => p.privateConsultation)).toBe(true);
    expect(JSON.stringify(runner.state.turns)).not.toContain("SECRET PRIVATE");
    expect(runner.state.privateChat.length).toBeGreaterThan(0);
  });

  it("pause during a turn leaves the pointer on that turn for retry", async () => {
    let calls = 0;
    const model: ModelFn = async ({ step, signal }) => {
      calls++;
      if (calls === 3) {
        await new Promise<void>((_r, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new ModelError("Paused.", "aborted")));
        });
      }
      if (step.kind === "verdict") return "Verdict: Not guilty\nConfidence: 60";
      if (step.kind === "question" || step.kind === "recall_choice") return "PASS";
      return "Nothing to add.";
    };
    const runner = new TrialRunner(sampleCase(),
      { mode: "short", objections: false, judgeQuestions: false }, model);
    const running = runner.run();
    await new Promise((r) => setTimeout(r, 50));
    runner.pause();
    await running;
    expect(runner.state.status).toBe("paused");
    expect(runner.state.error).toBeNull();
    const pointerAtPause = runner.state.pointer;
    await runner.run(); // retry same turn, runs to verdict
    expect(runner.state.pointer).toBeGreaterThan(pointerAtPause);
    expect(runner.state.status).toBe("completed");
  });
});
