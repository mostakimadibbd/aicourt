// OpenRouter client. The user's own key is passed in by the UI and
// kept on the device only; it is never stored in code or logged.
// Only free models: ids ending in ":free", plus "openrouter/free".
//
// Failure behaviour (fixed 2026-12-26): the hard timeout covers the
// WHOLE request including reading the body; at most 2 tries per
// model and 2 models per turn, then it stops and the UI offers
// Retry / Change model. Every attempt and every failure is reported
// through callbacks at once. Pause aborts fetch and waits.

import type { ModelFn, ModelRequest } from "./types";

export const DEFAULT_MODEL = "openrouter/free";
export const MOCK_MODEL = "mock";
const API = "https://openrouter.ai/api/v1";
export const HARD_TIMEOUT_MS = 35000;
export const MAX_TRIES_PER_MODEL = 2;
export const MAX_MODELS_PER_TURN = 2;
/** Output budget: Bangla/non-Latin scripts use far more tokens per
 * word, so 500 truncated speeches mid-sentence. The request prompt
 * stays short/bounded; this is only the reply allowance. */
export const MAX_OUTPUT_TOKENS = 1200;
/** Extra calls to finish a speech cut off by the output limit. */
export const MAX_CONTINUATIONS = 2;
export const CONTINUE_INSTRUCTION =
  "Continue exactly where you stopped and finish your speech " +
  "completely. Do not repeat anything you already said. Complete " +
  "every sentence; never stop mid-sentence.";

/** Word guidance per turn kind: speeches full, answers focused. */
export function wordLimitForKind(kind: string): number {
  if (kind === "verdict") return 600;
  if (kind === "evidence_review") return 800;
  if (["opening", "closing", "argument", "accused_speech", "charge"]
    .includes(kind)) return 350;
  return 200;
}

/** Join a continuation onto a cut-off speech without losing words. */
export function joinContinuation(partial: string, next: string): string {
  if (!partial) return next;
  if (!next) return partial;
  if (/\s$/.test(partial) || /^\s/.test(next)) return partial + next;
  // Cut between sentences: needs a space. Cut mid-word: join directly.
  if (/[.!?।…]["'”’)]?$/.test(partial) && /^[\p{L}\p{N}"“‘(]/u.test(next))
    return partial + " " + next;
  return partial + next;
}

export interface FreeModel { id: string; name: string; contextLength?: number | null }
type FetchFn = typeof fetch;

export function isFreeModel(id: string): boolean {
  return id === DEFAULT_MODEL || id.endsWith(":free");
}

export async function listFreeModels(fetchFn: FetchFn = fetch): Promise<FreeModel[]> {
  const base: FreeModel[] = [
    { id: DEFAULT_MODEL, name: "OpenRouter Free (auto)" },
    { id: MOCK_MODEL, name: "Mock (offline test)" },
  ];
  try {
    const res = await fetchFn(`${API}/models`);
    if (!res.ok) return base;
    const data = (await res.json()) as { data?: { id: string; name?: string;
      context_length?: number; top_provider?: { context_length?: number } }[] };
    const free = (data.data ?? [])
      .filter((m) => m.id.endsWith(":free"))
      .map((m) => ({ id: m.id, name: m.name ?? m.id,
        contextLength: m.context_length ?? m.top_provider?.context_length ?? null }))
      .sort((a, b) => a.id.localeCompare(b.id));
    return [...base, ...free];
  } catch {
    return base;
  }
}

export type ModelErrorKind =
  | "daily" | "privacy" | "auth" | "rate" | "empty" | "too_large"
  | "timeout" | "http" | "network" | "aborted";

/** 413 / context-length / request-too-large: retry smaller, not same. */
export function isTooLarge(status: number, serverMsg: string): boolean {
  return status === 413 ||
    /context.{0,30}(length|limit|window)|maximum context|too (large|long)|request too large|payload too large|exceeds?.{0,30}(token|context)|token limit exceeded/i
      .test(serverMsg);
}

export class ModelError extends Error {
  readonly status: number | null;
  readonly kind: ModelErrorKind;
  readonly resetAt: Date | null;
  constructor(message: string, kind: ModelErrorKind,
    status: number | null = null, resetAt: Date | null = null) {
    super(message);
    this.kind = kind; this.status = status; this.resetAt = resetAt;
  }
}
export class DailyLimitError extends ModelError {
  constructor(message: string, resetAt: Date) {
    super(message, "daily", 429, resetAt);
  }
}

export function nextResetUtc(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

export function cleanReply(text: string, maxWords = 200): string {
  const stripped = text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "")
    .trim();
  if (!stripped) return "";
  const words = stripped.split(/\s+/);
  if (words.length <= maxWords) return stripped;
  // Over the guidance: cut ONLY at a sentence boundary, never
  // mid-sentence (the old hard word cut truncated Bangla speeches).
  const head = words.slice(0, maxWords).join(" ");
  const ends = [...head.matchAll(/[.!?।…]+["'”’)]?(?=\s|$)/g)];
  const last = ends[ends.length - 1];
  if (last && last.index !== undefined && last.index > head.length * 0.4)
    return head.slice(0, last.index + last[0].length).trim();
  // No sentence end inside the cap: extend to the next sentence end
  // rather than cutting a sentence in half.
  const rest = stripped.slice(head.length);
  const nextEnd = rest.match(/[.!?।…]+["'”’)]?(?=\s|$)/);
  if (nextEnd && nextEnd.index !== undefined)
    return stripped.slice(0, head.length + nextEnd.index + nextEnd[0].length).trim();
  return stripped;
}

const aborted = () => new ModelError("Paused.", "aborted");
export function isAbortError(err: unknown): boolean {
  return err instanceof ModelError && err.kind === "aborted";
}

/** Sleep that Pause can cancel immediately. */
export function abortableSleep(
  ms: number, signal?: AbortSignal,
  sleepFn: (ms: number) => Promise<void> =
    (m) => new Promise<void>((r) => setTimeout(r, m)),
): Promise<void> {
  if (signal?.aborted) return Promise.reject(aborted());
  if (!signal) return sleepFn(ms);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    sleepFn(ms).then(
      () => { signal.removeEventListener("abort", onAbort); resolve(); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

function plainHttpMessage(status: number, serverMsg: string, model: string): ModelError {
  if (isTooLarge(status, serverMsg))
    return new ModelError(
      `Request too large for ${model} (error ${status}): ${serverMsg}. ` +
      `Retrying once with a smaller record.`, "too_large", status);
  if (status === 401 || status === 403)
    return new ModelError(
      `OpenRouter rejected the key (error ${status}): ${serverMsg}. ` +
      `Check the key on the Case screen.`, "auth", status);
  if (status === 404)
    return new ModelError(
      `No provider can serve ${model} under the privacy rule ` +
      `(error 404): ${serverMsg}. The rule asks providers not to ` +
      `collect your prompts, and some free models have no provider ` +
      `that accepts it. You can change model, or explicitly retry ` +
      `this turn without the privacy rule.`, "privacy", status);
  if (status === 429)
    return new ModelError(
      `Rate limited (error 429): ${serverMsg}. Free models allow ` +
      `about 20 requests a minute.`, "rate", status);
  return new ModelError(`OpenRouter error ${status}: ${serverMsg}`, "http", status);
}

/** Sliding-window rate limiter: at most maxPerWindow call starts in
 * any windowMs, plus a minimum start-to-start spacing. If the last
 * call took longer than the spacing, no extra wait is added. */
export class SlidingWindowLimiter {
  private starts: number[] = [];
  constructor(private maxPerWindow: number, private windowMs: number,
    private minSpacingMs: number) {}
  /** Milliseconds to wait before a call may start at time `now`. */
  waitMs(now: number): number {
    this.starts = this.starts.filter((t) => now - t < this.windowMs);
    let wait = 0;
    const last = this.starts[this.starts.length - 1];
    if (last !== undefined) wait = Math.max(wait, last + this.minSpacingMs - now);
    if (this.starts.length >= this.maxPerWindow)
      wait = Math.max(wait, this.starts[0]! + this.windowMs - now);
    return Math.max(0, wait);
  }
  record(now: number): void { this.starts.push(now); }
  get count(): number { return this.starts.length; }
}

export interface OpenRouterOptions {
  apiKey: string;
  models: Record<string, string>;
  fallbacks?: string[];
  onNotice?: (message: string) => void;
  fetchFn?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minSpacingMs?: number;
  timeoutMs?: number;
}

export function createOpenRouterModel(opts: OpenRouterOptions): ModelFn {
  const fetchFn = opts.fetchFn ?? fetch;
  const now = opts.now ?? Date.now;
  const spacing = opts.minSpacingMs ?? 3050;
  const timeoutMs = opts.timeoutMs ?? HARD_TIMEOUT_MS;
  const fallbacks = opts.fallbacks ?? [DEFAULT_MODEL];
  // OpenRouter free: ~20 requests/minute. 19/window + 3.05s spacing
  // keeps us safely under it; slow calls add no extra wait.
  const limiter = new SlidingWindowLimiter(19, 60000, spacing);
  let queue: Promise<unknown> = Promise.resolve();

  async function rawCall(
    model: string, req: ModelRequest,
    messages: ModelRequest["messages"],
  ): Promise<{ text: string; finishReason: string | null }> {
    const wait = limiter.waitMs(now());
    if (wait > 0) await abortableSleep(wait, req.signal, opts.sleep);
    if (req.signal?.aborted) throw aborted();
    limiter.record(now());

    // One controller for the whole request: headers AND body.
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
    const onExternalAbort = () => ctrl.abort();
    req.signal?.addEventListener("abort", onExternalAbort, { once: true });
    try {
      const res = await fetchFn(`${API}/chat/completions`, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: MAX_OUTPUT_TOKENS,
          reasoning: { effort: "low", exclude: true },
          // Privacy rule stays on unless the user explicitly relaxed
          // it for this one turn.
          ...(req.privacyRelaxed ? {} : { provider: { data_collection: "deny" } }),
        }),
      });
      const bodyText = await res.text(); // still under the timeout
      if (!res.ok) {
        let msg = bodyText.slice(0, 300);
        try {
          msg = (JSON.parse(bodyText) as { error?: { message?: string } })
            .error?.message ?? msg;
        } catch { /* keep raw */ }
        if (res.status === 429 && /daily|per day|quota|credits/i.test(bodyText)) {
          const resetAt = nextResetUtc(new Date(now()));
          throw new DailyLimitError(
            `Daily free limit reached (error 429): ${msg}. It resets at ` +
            `${resetAt.toLocaleString()} (your local time). Press Retry after that.`,
            resetAt);
        }
        throw plainHttpMessage(res.status, msg, model);
      }
      const data = JSON.parse(bodyText) as {
        choices?: {
          message?: { content?: string | { text?: string }[] };
          finish_reason?: string | null;
        }[];
      };
      const content = data.choices?.[0]?.message?.content;
      const text = Array.isArray(content)
        ? content.map((p) => p.text ?? "").join("")
        : (content ?? "");
      return { text, finishReason: data.choices?.[0]?.finish_reason ?? null };
    } catch (err) {
      if (err instanceof ModelError) throw err;
      if (req.signal?.aborted) throw aborted();
      if (timedOut)
        throw new ModelError(
          `${model} did not finish within ${Math.round(timeoutMs / 1000)} ` +
          `seconds, so the request was stopped.`, "timeout");
      throw new ModelError(
        `Could not reach OpenRouter: ${err instanceof Error ? err.message : String(err)}`,
        "network");
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /** One turn; if the output limit cuts the speech off
   * (finish_reason "length"), continue it automatically. */
  async function callOnce(
    model: string, req: ModelRequest, attempt: number, modelIndex: number,
  ): Promise<string> {
    let { text, finishReason } = await rawCall(model, req, req.messages);
    let full = text;
    for (let c = 1; finishReason === "length" && c <= MAX_CONTINUATIONS; c++) {
      opts.onNotice?.(
        `${req.agent.label}'s speech was cut off by the model's reply ` +
        `limit — continuing it now (continuation ${c} of ${MAX_CONTINUATIONS}).`);
      req.onAttempt?.({
        agentId: req.agent.id, agentLabel: req.agent.label,
        provider: "OpenRouter", model, attempt: attempt + c,
        modelIndex, startedAt: now(),
      });
      const next = await rawCall(model, req, [
        ...req.messages,
        { role: "assistant", content: full },
        { role: "user", content: CONTINUE_INSTRUCTION },
      ]);
      full = joinContinuation(full, next.text);
      finishReason = next.finishReason;
    }
    const cleaned = cleanReply(full, wordLimitForKind(req.step.kind));
    if (!cleaned)
      throw new ModelError(
        `${model} returned an empty reply. This happens with some ` +
        `free models; retrying or changing model usually helps.`, "empty");
    return cleaned;
  }

  async function callWithRetry(req: ModelRequest): Promise<string> {
    const chosen = opts.models[req.agent.id] ?? DEFAULT_MODEL;
    const chain = [chosen,
      ...fallbacks.filter((f) => f !== chosen && isFreeModel(f)),
    ].slice(0, MAX_MODELS_PER_TURN);
    let lastError: ModelError = new ModelError("No model available.", "http");
    for (let mi = 0; mi < chain.length; mi++) {
      const model = chain[mi]!;
      if (mi > 0)
        opts.onNotice?.(`Switched ${req.agent.label} to ${model} after errors.`);
      for (let attempt = 1; attempt <= MAX_TRIES_PER_MODEL; attempt++) {
        if (req.signal?.aborted) throw aborted();
        req.onAttempt?.({
          agentId: req.agent.id, agentLabel: req.agent.label,
          provider: "OpenRouter", model, attempt, modelIndex: mi, startedAt: now(),
        });
        try {
          return await callOnce(model, req, attempt, mi);
        } catch (err) {
          lastError = err instanceof ModelError ? err
            : new ModelError(String(err), "network");
          if (lastError.kind === "aborted") throw lastError;
          req.onFailure?.({
            agentId: req.agent.id, agentLabel: req.agent.label,
            provider: "OpenRouter", model, attempt, status: lastError.status,
            kind: lastError.kind, message: lastError.message,
          });
          // These will not fix themselves by retrying the same way.
          if (["auth", "privacy", "daily", "too_large"].includes(lastError.kind)) throw lastError;
          const moreTries = attempt < MAX_TRIES_PER_MODEL;
          const moreModels = mi < chain.length - 1;
          if (moreTries || moreModels) {
            const delay = attempt === 1 ? 2000 : 5000;
            opts.onNotice?.(
              `${req.agent.label}: attempt ${attempt} on ${model} failed` +
              `${lastError.status ? ` (error ${lastError.status})` : ""}. ` +
              `${moreTries ? `Retrying in ${Math.round(delay / 1000)}s.` : "Trying another model."}`);
            if (moreTries) await abortableSleep(delay, req.signal, opts.sleep);
          }
        }
      }
    }
    throw lastError;
  }

  return (req) => {
    const run = queue.then(() => callWithRetry(req));
    queue = run.catch(() => undefined);
    return run;
  };
}

export interface TestResult {
  ok: boolean; model: string; status: number | null;
  message: string; kind: string;
}

/** One tiny request so the user can check key + model before a trial. */
export async function testConnection(
  apiKey: string, model: string,
  opts: { fetchFn?: FetchFn; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<TestResult> {
  if (model === MOCK_MODEL)
    return { ok: true, model, status: null, kind: "mock",
      message: "Mock model: works offline, no key needed." };
  if (!apiKey.trim())
    return { ok: false, model, status: null, kind: "auth",
      message: "Paste your OpenRouter key first." };
  const fetchFn = opts.fetchFn ?? fetch;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true; ctrl.abort();
  }, opts.timeoutMs ?? HARD_TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetchFn(`${API}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with the single word: ready" }],
        max_tokens: 10,
        reasoning: { effort: "low", exclude: true },
        provider: { data_collection: "deny" },
      }),
    });
    const bodyText = await res.text();
    if (!res.ok) {
      let msg = bodyText.slice(0, 300);
      try {
        msg = (JSON.parse(bodyText) as { error?: { message?: string } })
          .error?.message ?? msg;
      } catch { /* keep raw */ }
      const e = plainHttpMessage(res.status, msg, model);
      return { ok: false, model, status: res.status, kind: e.kind, message: e.message };
    }
    const data = JSON.parse(bodyText) as {
      choices?: { message?: { content?: string } }[];
    };
    const reply = cleanReply(data.choices?.[0]?.message?.content ?? "");
    return reply
      ? { ok: true, model, status: res.status, kind: "ok",
          message: `Connected. ${model} replied: "${reply.slice(0, 80)}"` }
      : { ok: false, model, status: res.status, kind: "empty",
          message: `${model} answered with an empty reply. Try another model.` };
  } catch (err) {
    return { ok: false, model, status: null,
      kind: timedOut ? "timeout" : "network",
      message: timedOut
        ? `${model} did not finish within ${Math.round((opts.timeoutMs ?? HARD_TIMEOUT_MS) / 1000)} seconds.`
        : `Could not reach OpenRouter: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
