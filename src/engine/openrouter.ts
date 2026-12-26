// OpenRouter client. The user's own key is passed in by the UI and
// kept on the device only; it is never stored in code or logged.
// Only free models: ids ending in ":free", plus "openrouter/free".

import type { ModelFn, ModelRequest } from "./types";

export const DEFAULT_MODEL = "openrouter/free";
export const MOCK_MODEL = "mock";
const API = "https://openrouter.ai/api/v1";

export interface FreeModel { id: string; name: string }

type FetchFn = typeof fetch;
const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function isFreeModel(id: string): boolean {
  return id === DEFAULT_MODEL || id.endsWith(":free");
}

/** Current free models from OpenRouter, with openrouter/free and mock first. */
export async function listFreeModels(fetchFn: FetchFn = fetch): Promise<FreeModel[]> {
  const base: FreeModel[] = [
    { id: DEFAULT_MODEL, name: "OpenRouter Free (auto)" },
    { id: MOCK_MODEL, name: "Mock (offline test)" },
  ];
  try {
    const res = await fetchFn(`${API}/models`);
    if (!res.ok) return base;
    const data = (await res.json()) as { data?: { id: string; name?: string }[] };
    const free = (data.data ?? [])
      .filter((m) => m.id.endsWith(":free"))
      .map((m) => ({ id: m.id, name: m.name ?? m.id }))
      .sort((a, b) => a.id.localeCompare(b.id));
    return [...base, ...free];
  } catch {
    return base;
  }
}

export class DailyLimitError extends Error {
  readonly resetAt: Date;
  constructor(message: string, resetAt: Date) {
    super(message);
    this.resetAt = resetAt;
  }
}

/** Next midnight UTC — when the free daily limit resets. */
export function nextResetUtc(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
}

function isDailyLimit(status: number, body: string): boolean {
  return status === 429 && /daily|per day|quota|credits/i.test(body);
}

export function cleanReply(text: string, maxWords = 400): string {
  const stripped = text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "")
    .trim();
  const words = stripped.split(/\s+/);
  return words.length > maxWords ? words.slice(0, maxWords).join(" ") : stripped;
}

export interface OpenRouterOptions {
  apiKey: string;
  /** Model id per agent id; missing agents use openrouter/free. */
  models: Record<string, string>;
  fallbacks?: string[];
  onNotice?: (message: string) => void;
  onWaiting?: (resetAt: Date) => void;
  fetchFn?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  minSpacingMs?: number;
  maxRetries?: number;
  timeoutMs?: number;
}

/**
 * A ModelFn that calls OpenRouter: calls spaced under 20/minute,
 * growing-delay retries on 429/5xx/timeout, then fallback free
 * models (with a notice), daily limit waits for the reset.
 */
export function createOpenRouterModel(opts: OpenRouterOptions): ModelFn {
  const fetchFn = opts.fetchFn ?? fetch;
  const sleep = opts.sleep ?? sleepReal;
  const now = opts.now ?? Date.now;
  const spacing = opts.minSpacingMs ?? 3200;
  const maxRetries = opts.maxRetries ?? 4;
  const fallbacks = opts.fallbacks ?? [DEFAULT_MODEL];
  let lastCallAt = 0;
  let queue: Promise<unknown> = Promise.resolve();

  async function callOnce(model: string, req: ModelRequest): Promise<string> {
    const wait = lastCallAt + spacing - now();
    if (wait > 0) await sleep(wait);
    lastCallAt = now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 60000);
    let res: Response;
    try {
      res = await fetchFn(`${API}/chat/completions`, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: req.messages,
          max_tokens: 2000,
          reasoning: { effort: "low", exclude: true },
          provider: { data_collection: "deny" },
        }),
      });
    } catch (err) {
      throw new Error(
        err instanceof Error && err.name === "AbortError"
          ? "The model took too long to answer (timeout)."
          : `Could not reach OpenRouter: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
    const bodyText = await res.text();
    if (!res.ok) {
      let msg = bodyText.slice(0, 300);
      try {
        msg = (JSON.parse(bodyText) as { error?: { message?: string } }).error?.message ?? msg;
      } catch { /* keep raw */ }
      if (isDailyLimit(res.status, bodyText)) {
        throw new DailyLimitError(
          `Daily free limit reached. ${msg}`, nextResetUtc(new Date(now())));
      }
      const err = new Error(`OpenRouter error ${res.status}: ${msg}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    const data = JSON.parse(bodyText) as {
      choices?: { message?: { content?: string | { text?: string }[] } }[];
    };
    const content = data.choices?.[0]?.message?.content;
    const text = Array.isArray(content)
      ? content.map((p) => p.text ?? "").join("")
      : (content ?? "");
    const cleaned = cleanReply(text);
    if (!cleaned) throw new Error("The model returned an empty reply.");
    return cleaned;
  }

  async function callWithRetry(req: ModelRequest): Promise<string> {
    const chosen = opts.models[req.agent.id] ?? DEFAULT_MODEL;
    const chain = [chosen, ...fallbacks.filter((f) => f !== chosen && isFreeModel(f))];
    let lastError: Error = new Error("No model available.");
    for (let mi = 0; mi < chain.length; mi++) {
      const model = chain[mi]!;
      if (mi > 0) opts.onNotice?.(`Switched ${req.agent.label} to ${model} after errors.`);
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          return await callOnce(model, req);
        } catch (err) {
          lastError = err instanceof Error ? err : new Error(String(err));
          if (err instanceof DailyLimitError) {
            opts.onWaiting?.(err.resetAt);
            opts.onNotice?.(
              `Daily free limit reached. Waiting until ${err.resetAt.toLocaleString()} ` +
              `(your local time), then continuing if this page stays open.`);
            await sleep(Math.max(0, err.resetAt.getTime() - now()) + 5000);
            continue;
          }
          const status = (err as Error & { status?: number }).status;
          const retryable = status === undefined || status === 429 || status >= 500;
          if (!retryable) throw lastError;
          if (attempt < maxRetries) await sleep(Math.min(60000, 4000 * 2 ** attempt));
        }
      }
    }
    throw lastError;
  }

  // Serialise: never two calls at once, spacing holds across roles.
  return (req) => {
    const run = queue.then(() => callWithRetry(req));
    queue = run.catch(() => undefined);
    return run;
  };
}
