import { describe, expect, it, vi } from "vitest";
import {
  GROQ_AUTO_ID, createFallbackModel, createGroqModel, groqPickerOptions,
  listGroqModels, sortGroqModelIds, testGroqConnection,
} from "../src/engine/groq";
import { ModelError, createOpenRouterModel } from "../src/engine/openrouter";
import type { AttemptInfo, ModelRequest } from "../src/engine/types";

const req = {
  agent: { id: "judge", role: "judge", label: "Judge", filename: null,
    privateText: null, personName: null, descriptors: [] },
  step: { kind: "charge", day: 1, agentId: "judge", targetId: null,
    text: null, instruction: "open", groupId: null, cycleId: null },
  messages: [{ role: "user", content: "record" }],
} as unknown as ModelRequest;

const ok = (content: string) => new Response(
  JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const errRes = (status: number, message: string) => new Response(
  JSON.stringify({ error: { message } }), { status });
const noSleep = async () => {};

function combined(fetchFn: never, opts: {
  models?: Record<string, string>; groqKey?: string | null;
  orTimeoutMs?: number; notices?: string[]; attempts?: AttemptInfo[];
} = {}) {
  const models = opts.models ?? { judge: "a/b:free" };
  const notice = (m: string) => opts.notices?.push(m);
  return createFallbackModel({
    openRouter: createOpenRouterModel({ apiKey: "or-key", models,
      fallbacks: ["c/d:free"], fetchFn, sleep: noSleep, minSpacingMs: 0,
      timeoutMs: opts.orTimeoutMs, onNotice: notice }),
    groq: opts.groqKey === null ? null : createGroqModel({
      apiKey: opts.groqKey ?? "gq-key", models,
      fallbacks: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
      fetchFn, sleep: noSleep, minSpacingMs: 0, onNotice: notice }),
    models, groqFallbackModel: "llama-3.3-70b-versatile", onNotice: notice,
  });
}
const withAttempts = (attempts: AttemptInfo[]) =>
  ({ ...req, onAttempt: (i: AttemptInfo) => attempts.push(i) }) as ModelRequest;

describe("Groq fallback", () => {
  it("OpenRouter 429s (2 tries x 2 models), then Groq succeeds", async () => {
    const urls: string[] = [];
    const fetchFn = vi.fn(async (u: string) => {
      urls.push(u);
      return u.includes("groq.com") ? ok("Groq answer") : errRes(429, "slow down");
    });
    const notices: string[] = []; const attempts: AttemptInfo[] = [];
    const model = combined(fetchFn as never, { notices });
    await expect(model(withAttempts(attempts))).resolves.toBe("Groq answer");
    expect(urls.filter((u) => u.includes("openrouter")).length).toBe(4);
    expect(urls.filter((u) => u.includes("groq")).length).toBe(1);
    expect(attempts.map((a) => a.provider)).toEqual(
      ["OpenRouter", "OpenRouter", "OpenRouter", "OpenRouter", "Groq"]);
    expect(notices.join(" ")).toContain(
      "OpenRouter failed (error 429) — trying Groq llama-3.3-70b-versatile");
    expect(notices.join(" ")).toContain("different provider");
  });

  it("OpenRouter hanging body times out, then Groq succeeds", async () => {
    const fetchFn = vi.fn((u: string, init: RequestInit) => {
      if (u.includes("groq.com")) return Promise.resolve(ok("Groq answer"));
      return Promise.resolve({
        ok: true, status: 200,
        text: () => new Promise<string>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        }),
      } as Response);
    });
    const model = combined(fetchFn as never, { orTimeoutMs: 50 });
    await expect(model(req)).resolves.toBe("Groq answer");
  });

  it("no Groq key: stops after OpenRouter, as before", async () => {
    const fetchFn = vi.fn(async () => errRes(429, "slow down"));
    const model = combined(fetchFn as never, { groqKey: null });
    await expect(model(req)).rejects.toThrow(/429/);
    expect(fetchFn.mock.calls.length).toBe(4);
    expect((fetchFn.mock.calls as unknown[][]).every((c) =>
      String(c[0]).includes("openrouter"))).toBe(true);
  });

  it("Groq-first role model runs Groq only", async () => {
    const urls: string[] = [];
    const fetchFn = vi.fn(async (u: string) => { urls.push(u); return ok("Groq first"); });
    const attempts: AttemptInfo[] = [];
    const model = combined(fetchFn as never,
      { models: { judge: "groq:llama-3.1-8b-instant" } });
    await expect(model(withAttempts(attempts))).resolves.toBe("Groq first");
    expect(urls).toEqual(["https://api.groq.com/openai/v1/chat/completions"]);
    expect(attempts[0]).toMatchObject(
      { provider: "Groq", model: "llama-3.1-8b-instant" });
  });

  it("Groq 401: plain error, stops at once", async () => {
    const fetchFn = vi.fn(async () => errRes(401, "Invalid API Key"));
    const model = createGroqModel({ apiKey: "bad", models: {},
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0 });
    const err = await model(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).kind).toBe("auth");
    expect((err as Error).message).toContain("Groq rejected the key (error 401)");
    expect(fetchFn.mock.calls.length).toBe(1);
  });

  it("both providers fail: error names both statuses", async () => {
    const fetchFn = vi.fn(async (u: string) =>
      u.includes("groq.com") ? errRes(503, "groq down") : errRes(429, "slow down"));
    const model = combined(fetchFn as never);
    const err = await model(req).catch((e: Error) => e);
    expect((err as Error).message).toContain("OpenRouter failed (error 429)");
    expect((err as Error).message).toContain("Groq fallback also failed (error 503)");
  });

  it("never puts either key in errors or notices", async () => {
    const seen: string[] = [];
    const fetchFn = vi.fn(async () => errRes(401, "Invalid API key"));
    const models = { judge: "a/b:free" };
    const notice = (m: string) => seen.push(m);
    const model = createFallbackModel({
      openRouter: createOpenRouterModel({ apiKey: "sk-or-SECRETOR", models,
        fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0, onNotice: notice }),
      groq: createGroqModel({ apiKey: "gsk_SECRETGQ", models,
        fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0, onNotice: notice }),
      models, onNotice: notice,
    });
    const err = await model({ ...req,
      onFailure: (i: { message: string }) => seen.push(i.message),
    } as never).catch((e: Error) => e);
    expect(String(err)).not.toContain("SECRET");
    expect(seen.join(" ")).not.toContain("SECRET");
  });

  it("model list: defaults without key, filtered chat models with key", async () => {
    const noKey = await listGroqModels("");
    expect(noKey.map((m) => m.id)).toEqual(
      ["groq:llama-3.3-70b-versatile", "groq:llama-3.1-8b-instant"]);
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: "llama-3.3-70b-versatile", active: true },
        { id: "whisper-large-v3", active: true },
        { id: "llama-guard-3-8b", active: true },
        { id: "qwen-qwq-32b", active: true },
        { id: "old-model", active: false },
      ],
    }), { status: 200 }));
    const list = await listGroqModels("k", fetchFn as never);
    expect(list.map((m) => m.id)).toEqual(
      ["groq:llama-3.3-70b-versatile", "groq:llama-3.1-8b-instant",
       "groq:qwen-qwq-32b"]);
    expect(list[0]!.name).toContain("Groq:");
  });

  it("test Groq connection reports result; no key asks for key", async () => {
    const good = await testGroqConnection("k", "llama-3.3-70b-versatile",
      { fetchFn: (async () => ok("ready")) as never });
    expect(good.ok).toBe(true);
    expect(good.message).toContain("Groq llama-3.3-70b-versatile replied");
    const bad = await testGroqConnection("k", "nope",
      { fetchFn: (async () => errRes(404, "model not found")) as never });
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe(404);
    const noKey = await testGroqConnection("", "llama-3.3-70b-versatile");
    expect(noKey.ok).toBe(false);
    expect(noKey.message).toContain("Groq key");
  });

  it("Groq auto first; llama before allam in picker/rotation order", () => {
    const opts = groqPickerOptions([
      { id: "groq:allam-2-7b", name: "Groq: allam-2-7b" },
      { id: "groq:llama-3.1-8b-instant", name: "x" },
      { id: "groq:llama-3.3-70b-versatile", name: "x" },
    ]);
    expect(opts[0]).toEqual({ id: GROQ_AUTO_ID,
      name: "Groq auto (rotate free models)" });
    expect(opts.map((o) => o.id)).toEqual([GROQ_AUTO_ID,
      "groq:llama-3.3-70b-versatile", "groq:llama-3.1-8b-instant",
      "groq:allam-2-7b"]);
    expect(opts.some((o) => o.name.includes("OpenRouter"))).toBe(false);
    expect(sortGroqModelIds(["allam-2-7b", "llama-3.3-70b-versatile"])[0])
      .toBe("llama-3.3-70b-versatile");
  });

  it("Groq auto calls llama-3.3 first, never model 'auto'", async () => {
    const seen: string[] = [];
    const fetchFn = vi.fn(async (_u: string, init: { body: string }) => {
      seen.push(JSON.parse(init.body).model);
      return ok("ready");
    });
    const model = createGroqModel({ apiKey: "k",
      models: { judge: GROQ_AUTO_ID },
      fallbacks: ["allam-2-7b", "llama-3.3-70b-versatile"],
      fetchFn: fetchFn as never, sleep: noSleep, minSpacingMs: 0 });
    await expect(model(req)).resolves.toContain("ready");
    expect(seen).toEqual(["llama-3.3-70b-versatile"]);
  });
});
