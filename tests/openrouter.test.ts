import { describe, expect, it, vi } from "vitest";
import {
  cleanReply, createOpenRouterModel, isFreeModel, listFreeModels, nextResetUtc,
} from "../src/engine/openrouter";
import { estimateDays } from "../src/engine/plan";
import { exportTrialJson, importTrialJson, type SavedTrial } from "../src/engine/storage";
import type { ModelRequest } from "../src/engine/types";

const req = {
  agent: { id: "judge", role: "judge", label: "Judge", filename: null,
    privateText: null, personName: null, descriptors: [] },
  step: { kind: "verdict", day: 1, agentId: "judge", targetId: null,
    text: null, instruction: "decide", groupId: null, cycleId: null },
  messages: [{ role: "user", content: "record" }],
} as unknown as ModelRequest;

const ok = (content: string) => new Response(
  JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const noSleep = async () => {};

describe("openrouter", () => {
  it("only free models", () => {
    expect(isFreeModel("openrouter/free")).toBe(true);
    expect(isFreeModel("z-ai/glm-5.3:free")).toBe(true);
    expect(isFreeModel("openai/gpt-5")).toBe(false);
  });
  it("lists free models with defaults first", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ data: [
      { id: "a/b:free", name: "B" }, { id: "a/paid" }] }), { status: 200 }));
    const list = await listFreeModels(fetchFn as never);
    expect(list.map((m) => m.id)).toEqual(["openrouter/free", "mock", "a/b:free"]);
  });
  it("sends deny data collection, strips think tags", async () => {
    let body = "";
    const fetchFn = vi.fn(async (_u: string, init: RequestInit) => {
      body = String(init.body); return ok("<think>secret</think>Verdict: Guilty");
    });
    const model = createOpenRouterModel({ apiKey: "k", models: {},
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0 });
    expect(await model(req)).toBe("Verdict: Guilty");
    expect(body).toContain('"data_collection":"deny"');
    expect(cleanReply("<reasoning>x</reasoning>hi")).toBe("hi");
  });
  it("retries 429 then succeeds, counting attempts", async () => {
    let n = 0; const attempts: number[] = []; const failures: string[] = [];
    const fetchFn = vi.fn(async () => (++n < 2
      ? new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429 })
      : ok("done")));
    const model = createOpenRouterModel({ apiKey: "k", models: {},
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0 });
    const r = { ...req,
      onAttempt: (i: { attempt: number }) => attempts.push(i.attempt),
      onFailure: (i: { message: string }) => failures.push(i.message) };
    expect(await model(r as never)).toBe("done");
    expect(n).toBe(2);
    expect(attempts).toEqual([1, 2]);
    expect(failures[0]).toContain("429");
  });
  it("switches to fallback model with notice", async () => {
    const notices: string[] = [];
    const fetchFn = vi.fn(async (_u: string, init: RequestInit) =>
      String(init.body).includes("bad/model:free")
        ? new Response(JSON.stringify({ error: { message: "down" } }), { status: 500 })
        : ok("fallback answer"));
    const model = createOpenRouterModel({ apiKey: "k",
      models: { judge: "bad/model:free" }, fallbacks: ["openrouter/free"],
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0,
      onNotice: (m) => notices.push(m) });
    expect(await model(req)).toBe("fallback answer");
    expect(notices.join(" ")).toContain("Switched");
  });
  it("shows the real error in plain words", async () => {
    const fetchFn = vi.fn(async () => new Response(
      JSON.stringify({ error: { message: "Invalid API key" } }), { status: 401 }));
    const model = createOpenRouterModel({ apiKey: "k", models: {},
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0 });
    await expect(model(req)).rejects.toThrow("Invalid API key");
  });
  it("daily limit stops at once with reset time, no silent waiting", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "daily limit" } }), { status: 429 }));
    const model = createOpenRouterModel({ apiKey: "k", models: {},
      fetchFn: fetchFn as never, minSpacingMs: 0, sleep: noSleep });
    await expect(model(req)).rejects.toThrow("Daily free limit");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(nextResetUtc(new Date("2026-12-26T10:00:00Z")).toISOString())
      .toBe("2026-12-27T00:00:00.000Z");
  });
});

describe("estimate and export", () => {
  it("estimates days at 50/day", () => {
    expect(estimateDays(1)).toBe(1);
    expect(estimateDays(50)).toBe(1);
    expect(estimateDays(51)).toBe(2);
    expect(estimateDays(178)).toBe(4);
  });
  it("export/import roundtrip", () => {
    const t = { id: "t1", savedAt: 1, caseData: { name: "C" }, settings: {},
      models: {}, state: { status: "paused" }, marks: {} } as unknown as SavedTrial;
    expect(importTrialJson(exportTrialJson(t)).id).toBe("t1");
    expect(() => importTrialJson("{}")).toThrow("not an AI Court trial");
    expect(() => importTrialJson("nope")).toThrow("not valid JSON");
  });
});
