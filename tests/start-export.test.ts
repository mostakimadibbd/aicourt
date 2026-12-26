import { describe, expect, it, vi } from "vitest";
import { withTrialLock } from "../src/engine/storage";
import { EXPORT_FORMATS } from "../src/engine/report";
import * as fs from "node:fs";

describe("withTrialLock never hangs silently", () => {
  it("busy lock: onBusy fires, then falls back after timeout", async () => {
    const onBusy = vi.fn();
    const locks = {
      request: vi.fn(async (_n: string, opts: { ifAvailable?: boolean; signal?: AbortSignal },
        cb: (lock: unknown) => Promise<unknown>) => {
        if (opts.ifAvailable) return cb(null); // held by another tab
        return new Promise((_res, rej) => {
          opts.signal?.addEventListener("abort", () =>
            rej(new DOMException("aborted", "AbortError")));
        });
      }),
    };
    const out = await withTrialLock(async () => "ran",
      { timeoutMs: 20, onBusy, locks: locks as never });
    expect(out).toBe("ran");
    expect(onBusy).toHaveBeenCalledOnce();
  });

  it("free lock runs under the lock, no busy notice", async () => {
    const onBusy = vi.fn();
    const locks = {
      request: vi.fn(async (_n: string, _o: unknown,
        cb: (lock: unknown) => Promise<unknown>) => cb({ name: "x" })),
    };
    expect(await withTrialLock(async () => 7,
      { onBusy, locks: locks as never })).toBe(7);
    expect(onBusy).not.toHaveBeenCalled();
  });

  it("no Web Locks: runs directly", async () => {
    expect(await withTrialLock(async () => "ok", { locks: null })).toBe("ok");
  });
});

describe("export chooser", () => {
  it("offers PDF, Word, HTML, Markdown, Text, JSON", () => {
    expect(EXPORT_FORMATS.map((f) => f.id))
      .toEqual(["pdf", "docx", "html", "md", "txt", "json"]);
  });
  it("UI asks which format; private tick post-verdict only", () => {
    const main = fs.readFileSync("src/main.ts", "utf8");
    expect(main).toContain("Export transcript");
    expect(main).toContain("Which format do you want?");
    expect(main).toContain('done ? "" : "disabled"');
  });
});

describe("auto-start wiring", () => {
  it("Begin starts the trial; Start with no runner explains why", () => {
    const main = fs.readFileSync("src/main.ts", "utf8");
    expect(main).toContain("else void runTrial(); // Begin starts");
    expect(main).toContain("No trial is loaded yet");
    expect(main).toContain("The trial could not run:");
  });
});
