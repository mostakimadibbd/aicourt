import { describe, expect, it, vi } from "vitest";
import { createGroqModel } from "../src/engine/groq";
import {
  HARD_TIMEOUT_MS, SlidingWindowLimiter, createOpenRouterModel,
} from "../src/engine/openrouter";
import type { ModelRequest } from "../src/engine/types";

const reqFor = (kind: string) => ({
  agent: { id: "witness_1", role: "witness", label: "Witness 1",
    filename: null, privateText: null, personName: null, descriptors: [] },
  step: { kind, day: 1, agentId: "witness_1", targetId: null,
    text: null, instruction: "answer", groupId: null, cycleId: null },
  messages: [{ role: "user", content: "record" }],
}) as unknown as ModelRequest;

const ok = (content: string) => new Response(
  JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });

describe("speed: spacing and limits", () => {
  it("sliding window: slow call adds no extra wait; burst capped", () => {
    const lim = new SlidingWindowLimiter(19, 60000, 3050);
    lim.record(0);
    expect(lim.waitMs(1000)).toBe(2050); // spacing only
    expect(lim.waitMs(5000)).toBe(0); // call took 5s: no extra wait
    const burst = new SlidingWindowLimiter(19, 60000, 0);
    for (let i = 0; i < 19; i++) burst.record(i * 100);
    expect(burst.waitMs(2000)).toBe(58000); // 20th waits for window
    expect(burst.waitMs(60001)).toBe(0);
  });

  it("OpenRouter simulated 70 calls never exceed 20/minute", async () => {
    let clock = 0;
    const starts: number[] = [];
    const fetchFn = vi.fn(async () => {
      starts.push(clock);
      clock += 4000; // each call itself takes 4s
      return ok("Answer.");
    });
    const model = createOpenRouterModel({
      apiKey: "k", models: { witness_1: "a/b:free" },
      fetchFn: fetchFn as never, now: () => clock,
      sleep: async (ms: number) => { clock += ms; },
    });
    for (let i = 0; i < 70; i++) await model(reqFor("answer"));
    for (let i = 0; i < starts.length; i++) {
      const inMinute = starts.filter(
        (t) => t >= starts[i]! && t < starts[i]! + 60000).length;
      expect(inMinute).toBeLessThanOrEqual(20);
    }
    // 4s calls > 3.05s spacing, so zero added wait: 70 * 4s total.
    expect(clock).toBe(70 * 4000);
  });

  it("Groq per-model spacing: rotation to another model waits less", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const modelsUsed: string[] = [];
    const fetchFn = vi.fn(async (_u: string, init: { body: string }) => {
      modelsUsed.push(JSON.parse(init.body).model);
      clock += 100; // fast Groq reply
      return ok("Answer.");
    });
    const model = createGroqModel({
      apiKey: "k", models: { witness_1: "groq:auto" },
      fallbacks: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
      fetchFn: fetchFn as never, now: () => clock,
      sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
    });
    await model(reqFor("answer")); // 8b instant (routine)
    await model(reqFor("verdict")); // 70b (strong) — different model
    await model(reqFor("answer")); // 8b again — per-model spacing
    expect(modelsUsed).toEqual([
      "llama-3.1-8b-instant", "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant"]);
    // Only the third call waits, and only the remainder of 700ms.
    expect(sleeps).toEqual([500]);
  });

  it("per-kind Groq model: fast for answers, strong for verdict", async () => {
    const modelsUsed: string[] = [];
    const fetchFn = vi.fn(async (_u: string, init: { body: string }) => {
      modelsUsed.push(JSON.parse(init.body).model);
      return ok("Answer.");
    });
    const model = createGroqModel({
      apiKey: "k", models: { witness_1: "groq:auto" },
      fallbacks: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
      fetchFn: fetchFn as never, sleep: async () => {}, minSpacingMs: 0,
    });
    for (const kind of ["question", "answer", "opening", "closing",
      "evidence_review", "verdict"]) await model(reqFor(kind));
    expect(modelsUsed).toEqual([
      "llama-3.1-8b-instant", "llama-3.1-8b-instant",
      "llama-3.3-70b-versatile", "llama-3.3-70b-versatile",
      "llama-3.3-70b-versatile", "llama-3.3-70b-versatile"]);
  });

  it("retry delay is 2s first; timeout is 35s", async () => {
    expect(HARD_TIMEOUT_MS).toBe(35000);
    const sleeps: number[] = [];
    let n = 0;
    const fetchFn = vi.fn(async () => (++n === 1
      ? new Response(JSON.stringify({ error: { message: "slow" } }),
          { status: 429 })
      : ok("Answer.")));
    const model = createGroqModel({
      apiKey: "k", models: { witness_1: "groq:auto" },
      fetchFn: fetchFn as never, minSpacingMs: 0,
      sleep: async (ms: number) => { sleeps.push(ms); },
    });
    await expect(model(reqFor("answer"))).resolves.toBe("Answer.");
    expect(sleeps).toContain(2000);
    expect(sleeps).not.toContain(3000);
  });
});
