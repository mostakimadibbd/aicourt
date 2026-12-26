// Groq client + provider fallback chain.
//
// Groq is the automatic fallback when OpenRouter models fail, and a
// role can also be set to a "Groq: ..." model to run Groq-first.
// The user's own Groq key is passed in by the UI and kept on the
// device only; it is never stored in code, logged, or shown.
//
// Same protections as OpenRouter: hard 35s timeout covering headers
// AND body, at most 2 tries per model and 2 models per turn, every
// attempt/failure reported at once, Pause aborts fetch and waits,
// plain-word errors with status codes, think-tags stripped, word cap.
//
// Privacy note: Groq has no equivalent of OpenRouter's
// data_collection "deny" rule. Switching provider is therefore
// always announced on screen, never silent.

import {
  CONTINUE_INSTRUCTION, HARD_TIMEOUT_MS, MAX_CONTINUATIONS,
  MAX_MODELS_PER_TURN, MAX_OUTPUT_TOKENS, MAX_TRIES_PER_MODEL,
  ModelError, abortableSleep, cleanReply, isAbortError, isTooLarge,
  joinContinuation, wordLimitForKind,
  type TestResult,
} from "./openrouter";
import type { ModelFn, ModelRequest } from "./types";

const API = "https://api.groq.com/openai/v1";
export const GROQ_PREFIX = "groq:";
/** Sensible defaults; the live list is fetched when a key is saved. */
export const DEFAULT_GROQ_MODELS = [
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant",
];
export const DEFAULT_GROQ_MODEL = DEFAULT_GROQ_MODELS[0]!;
export const GROQ_AUTO_ID = "groq:auto";
export const GROQ_AUTO_NAME = "Groq auto (rotate free models)";
/** Preferred rotation order: strong general models first, niche last. */
export const PREFERRED_GROQ_MODELS = [
  "llama-3.3-70b-versatile", "llama-3.1-8b-instant",
  "qwen/qwen3-32b", "openai/gpt-oss-120b", "openai/gpt-oss-20b",
  "meta-llama/llama-4-scout-17b-16e-instruct",
  "meta-llama/llama-4-maverick-17b-128e-instruct",
  "gemma2-9b-it", "mixtral-8x7b-32768", "allam-2-7b",
];
export function sortGroqModelIds(ids: string[]): string[] {
  const rank = (id: string) => {
    const clean = groqModelId(id);
    if (clean === "allam-2-7b") return 1000;
    const i = PREFERRED_GROQ_MODELS.indexOf(clean);
    return i === -1 ? 500 : i;
  };
  return [...new Set(ids.map(groqModelId).filter((id) => id && id !== "auto"))]
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}
export function groqPickerOptions(models: GroqModel[]): GroqModel[] {
  const ids = sortGroqModelIds(models.map((m) => m.id));
  return [{ id: GROQ_AUTO_ID, name: GROQ_AUTO_NAME },
    ...ids.map((id) => ({ id: groqPickerId(id), name: `Groq: ${id}` }))];
}

type FetchFn = typeof fetch;

export function isGroqModel(id: string): boolean {
  return id.startsWith(GROQ_PREFIX);
}
export function groqModelId(id: string): string {
  return isGroqModel(id) ? id.slice(GROQ_PREFIX.length) : id;
}
export function groqPickerId(id: string): string {
  return isGroqModel(id) ? id : GROQ_PREFIX + id;
}

export interface GroqModel { id: string; name: string; contextLength?: number | null }

/**
 * Current Groq chat models. Needs the user's key (the models endpoint
 * is authenticated); without one, or on any error, returns defaults.
 * Audio/guard models are filtered out — they cannot play a court role.
 */
export async function listGroqModels(
  apiKey: string, fetchFn: FetchFn = fetch,
): Promise<GroqModel[]> {
  const defaults = DEFAULT_GROQ_MODELS.map((id) => ({
    id: groqPickerId(id), name: `Groq: ${id}`,
  }));
  if (!apiKey.trim()) return defaults;
  try {
    const res = await fetchFn(`${API}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) return defaults;
    const data = (await res.json()) as {
      data?: { id: string; active?: boolean; context_window?: number;
        context_length?: number }[];
    };
    const rows = (data.data ?? [])
      .filter((m) => m.active !== false)
      .filter((m) => !/whisper|tts|playai|guard|orpheus/i.test(m.id));
    if (!rows.length) return defaults;
    const ctx = new Map(rows.map((m) => [groqModelId(m.id),
      m.context_window ?? m.context_length ?? null]));
    return sortGroqModelIds([...DEFAULT_GROQ_MODELS, ...rows.map((m) => groqModelId(m.id))])
      .map((id) => ({ id: groqPickerId(id), name: `Groq: ${id}`,
        contextLength: ctx.get(id) ?? null }));
  } catch {
    return defaults;
  }
}

const aborted = () => new ModelError("Paused.", "aborted");

function plainGroqMessage(status: number, serverMsg: string, model: string): ModelError {
  if (isTooLarge(status, serverMsg))
    return new ModelError(
      `Request too large for Groq ${model} (error ${status}): ${serverMsg}. ` +
      `Retrying once with a smaller record.`, "too_large", status);
  if (status === 401 || status === 403)
    return new ModelError(
      `Groq rejected the key (error ${status}): ${serverMsg}. ` +
      `Check the Groq key on the Case screen.`, "auth", status);
  if (status === 404)
    return new ModelError(
      `Groq does not offer the model ${model} (error 404): ${serverMsg}. ` +
      `Pick another Groq model on the Case screen.`, "http", status);
  if (status === 429)
    return new ModelError(
      `Groq rate limited (error 429): ${serverMsg}. The free Groq tier ` +
      `limits requests and tokens per minute/day.`, "rate", status);
  return new ModelError(`Groq error ${status}: ${serverMsg}`, "http", status);
}

export interface GroqOptions {
  apiKey: string;
  models: Record<string, string>;
  /** Fallback model ids (plain, no prefix), first is the main fallback. */
  fallbacks?: string[];
  onNotice?: (message: string) => void;
  fetchFn?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minSpacingMs?: number;
  timeoutMs?: number;
  /** Models to rotate through per turn (Groq-only mode uses more). */
  maxModelsPerTurn?: number;
}

export function createGroqModel(opts: GroqOptions): ModelFn {
  const fetchFn = opts.fetchFn ?? fetch;
  const now = opts.now ?? Date.now;
  // Groq free allows far more requests/min than OpenRouter; limits
  // are per model, so spacing is per model and rotation spreads load.
  const spacing = opts.minSpacingMs ?? 700;
  const timeoutMs = opts.timeoutMs ?? HARD_TIMEOUT_MS;
  const fallbacks = sortGroqModelIds(
    opts.fallbacks?.length ? opts.fallbacks : DEFAULT_GROQ_MODELS);
  const lastCallByModel = new Map<string, number>();
  let queue: Promise<unknown> = Promise.resolve();

  async function rawCall(
    model: string, req: ModelRequest,
    messages: ModelRequest["messages"],
  ): Promise<{ text: string; finishReason: string | null }> {
    if (!opts.apiKey.trim())
      throw new ModelError(
        "No Groq key saved. Paste your Groq key on the Case screen, " +
        "or use OpenRouter / Mock.", "auth");
    const last = lastCallByModel.get(model);
    const wait = last === undefined ? 0 : last + spacing - now();
    if (wait > 0) await abortableSleep(wait, req.signal, opts.sleep);
    if (req.signal?.aborted) throw aborted();
    lastCallByModel.set(model, now());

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
        }),
      });
      const bodyText = await res.text(); // still under the timeout
      if (!res.ok) {
        let msg = bodyText.slice(0, 300);
        try {
          msg = (JSON.parse(bodyText) as { error?: { message?: string } })
            .error?.message ?? msg;
        } catch { /* keep raw */ }
        throw plainGroqMessage(res.status, msg, model);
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
          `Groq model ${model} did not finish within ` +
          `${Math.round(timeoutMs / 1000)} seconds, so the request was stopped.`,
          "timeout");
      throw new ModelError(
        `Could not reach Groq: ${err instanceof Error ? err.message : String(err)}`,
        "network");
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /** One turn; auto-continue a speech cut off by the output limit. */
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
        provider: "Groq", model, attempt: attempt + c,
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
        `Groq model ${model} returned an empty reply. Retrying or ` +
        `changing model usually helps.`, "empty");
    return cleaned;
  }

  async function callWithRetry(req: ModelRequest): Promise<string> {
    const chosen = opts.models[req.agent.id] ?? "";
    const chosenId = groqModelId(chosen);
    const explicit = isGroqModel(chosen) && chosenId !== "auto";
    let ordered = explicit
      ? [chosenId, ...fallbacks.filter((f) => f !== chosenId)]
      : [...fallbacks];
    if (!explicit) {
      // Fast model for short routine turns, strong model for
      // speeches / verdict / evidence review.
      const strong = ["opening", "closing", "argument",
        "accused_speech", "charge", "verdict", "evidence_review"]
        .includes(req.step.kind);
      const want = strong ? "llama-3.3-70b-versatile"
        : "llama-3.1-8b-instant";
      if (ordered.includes(want))
        ordered = [want, ...ordered.filter((f) => f !== want)];
    }
    const chain = ordered
      .slice(0, opts.maxModelsPerTurn ?? MAX_MODELS_PER_TURN);
    let lastError: ModelError = new ModelError("No Groq model available.", "http");
    for (let mi = 0; mi < chain.length; mi++) {
      const model = chain[mi]!;
      if (mi > 0)
        opts.onNotice?.(
          `Groq model limit/failure — rotating ${req.agent.label} to ` +
          `another Groq free model: ${model}. Staying on Groq.`);
      for (let attempt = 1; attempt <= MAX_TRIES_PER_MODEL; attempt++) {
        if (req.signal?.aborted) throw aborted();
        req.onAttempt?.({
          agentId: req.agent.id, agentLabel: req.agent.label,
          provider: "Groq", model, attempt, modelIndex: mi, startedAt: now(),
        });
        try {
          return await callOnce(model, req, attempt, mi);
        } catch (err) {
          lastError = err instanceof ModelError ? err
            : new ModelError(String(err), "network");
          if (lastError.kind === "aborted") throw lastError;
          req.onFailure?.({
            agentId: req.agent.id, agentLabel: req.agent.label,
            provider: "Groq", model, attempt, status: lastError.status,
            kind: lastError.kind, message: lastError.message,
          });
          if (lastError.kind === "auth" || lastError.kind === "too_large") throw lastError;
          const moreTries = attempt < MAX_TRIES_PER_MODEL;
          const moreModels = mi < chain.length - 1;
          if (moreTries || moreModels) {
            const delay = attempt === 1 ? 2000 : 5000;
            opts.onNotice?.(
              `${req.agent.label}: Groq attempt ${attempt} on ${model} failed` +
              `${lastError.status ? ` (error ${lastError.status})` : ""}. ` +
              `${moreTries ? `Retrying in ${Math.round(delay / 1000)}s.` : "Trying another Groq model."}`);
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

/** One tiny request so the user can check the Groq key + model. */
export async function testGroqConnection(
  apiKey: string, model: string,
  opts: { fetchFn?: FetchFn; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<TestResult> {
  const raw = groqModelId(model);
  const id = !raw || raw === "auto" ? DEFAULT_GROQ_MODEL : raw;
  if (!apiKey.trim())
    return { ok: false, model: id, status: null, kind: "auth",
      message: "Paste your Groq key first." };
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
        model: id,
        messages: [{ role: "user", content: "Reply with the single word: ready" }],
        max_tokens: 10,
      }),
    });
    const bodyText = await res.text();
    if (!res.ok) {
      let msg = bodyText.slice(0, 300);
      try {
        msg = (JSON.parse(bodyText) as { error?: { message?: string } })
          .error?.message ?? msg;
      } catch { /* keep raw */ }
      const e = plainGroqMessage(res.status, msg, id);
      return { ok: false, model: id, status: res.status, kind: e.kind, message: e.message };
    }
    const data = JSON.parse(bodyText) as {
      choices?: { message?: { content?: string } }[];
    };
    const reply = cleanReply(data.choices?.[0]?.message?.content ?? "");
    return reply
      ? { ok: true, model: id, status: res.status, kind: "ok",
          message: `Connected. Groq ${id} replied: "${reply.slice(0, 80)}"` }
      : { ok: false, model: id, status: res.status, kind: "empty",
          message: `Groq ${id} answered with an empty reply. Try another model.` };
  } catch (err) {
    return { ok: false, model: id, status: null,
      kind: timedOut ? "timeout" : "network",
      message: timedOut
        ? `Groq ${id} did not finish within ${Math.round((opts.timeoutMs ?? HARD_TIMEOUT_MS) / 1000)} seconds.`
        : `Could not reach Groq: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

export interface FallbackOptions {
  /** OpenRouter model fn, or null when no OpenRouter key is saved. */
  openRouter: ModelFn | null;
  /** Groq model fn, or null when no Groq key is saved. */
  groq: ModelFn | null;
  models: Record<string, string>;
  /** First Groq fallback model id, for the visible switch notice. */
  groqFallbackModel?: string;
  onNotice?: (message: string) => void;
  /**
   * "groq": user chose Groq for all roles — fallback/rotation stays
   * Groq ONLY, OpenRouter is never called. Null = current behaviour.
   */
  providerLock?: "groq" | null;
}

const statusText = (e: ModelError) =>
  e.status ? ` (error ${e.status})` : ` (${e.kind})`;

/**
 * One turn, both providers: the role's chosen provider first
 * (OpenRouter by default, Groq when the role is set to "Groq: ..."),
 * then the other provider automatically if the first fails and its
 * key is saved. Every switch is announced; Pause never falls back.
 */
export function createFallbackModel(opts: FallbackOptions): ModelFn {
  return async (req) => {
    if (opts.providerLock === "groq") {
      if (!opts.groq)
        throw new ModelError(
          "Groq is selected for all roles but no Groq key is saved. " +
          "Paste your Groq key on the Case screen. OpenRouter will not " +
          "be used while Groq-for-all is selected.", "auth");
      // Groq client itself rotates through other Groq free models.
      return opts.groq(req);
    }
    const chosen = opts.models[req.agent.id] ?? "";
    const groqFirst = isGroqModel(chosen);
    const primary = groqFirst
      ? { name: "Groq", fn: opts.groq }
      : { name: "OpenRouter", fn: opts.openRouter };
    const secondary = groqFirst
      ? { name: "OpenRouter", fn: opts.openRouter }
      : { name: "Groq", fn: opts.groq };

    if (!primary.fn && !secondary.fn)
      throw new ModelError(
        "Paste your OpenRouter or Groq key first, or set every role to Mock.",
        "auth");
    if (!primary.fn) {
      opts.onNotice?.(
        `No ${primary.name} key saved — ${req.agent.label} is using ` +
        `${secondary.name} for this turn.`);
      return secondary.fn!(req);
    }
    try {
      return await primary.fn(req);
    } catch (err) {
      if (isAbortError(err) || req.signal?.aborted) throw err;
      if (err instanceof ModelError && err.kind === "too_large") throw err;
      const first = err instanceof ModelError ? err
        : new ModelError(String(err), "network");
      if (!secondary.fn) throw first;
      const target = secondary.name === "Groq"
        ? `Groq ${opts.groqFallbackModel ?? DEFAULT_GROQ_MODEL}`
        : "OpenRouter";
      opts.onNotice?.(
        `${primary.name} failed${statusText(first)} — trying ${target} ` +
        `for ${req.agent.label}. This turn goes to ${secondary.name}, a ` +
        `different provider with its own privacy rules.`);
      try {
        return await secondary.fn(req);
      } catch (err2) {
        if (isAbortError(err2) || req.signal?.aborted) throw err2;
        const second = err2 instanceof ModelError ? err2
          : new ModelError(String(err2), "network");
        throw new ModelError(
          `${primary.name} failed${statusText(first)}: ${first.message} ` +
          `Then ${secondary.name} fallback also failed${statusText(second)}: ` +
          `${second.message}`,
          second.kind, second.status, second.resetAt);
      }
    }
  };
}
