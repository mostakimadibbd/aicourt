import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPlan } from "../src/engine/plan";
import { COMMON_RULES, ROLE_PROMPTS } from "../src/engine/prompts";
import { parseVerdictLabel } from "../src/engine/runner";
import { DEFAULT_SETTINGS } from "../src/engine/types";
import { sampleCase } from "./helpers";

describe("trial is not scripted", () => {
  it("no prompt predetermines a verdict", () => {
    const all = [COMMON_RULES, ...Object.values(ROLE_PROMPTS)].join("\n");
    expect(all).toContain("no predetermined");
    // No prompt tells any role the outcome in advance.
    expect(all).not.toMatch(/verdict\s*:\s*(not\s+)?guilty/i);
    expect(all).not.toMatch(/must (find|be found|convict|acquit)/i);
    expect(ROLE_PROMPTS.judge).toContain("burden of proof");
    expect(ROLE_PROMPTS.judge).toContain("witness proof");
    expect(ROLE_PROMPTS.judge).toContain("contradictions");
  });

  it("lawyers argue against each other from witness proof", () => {
    expect(ROLE_PROMPTS.prosecutor).toMatch(/argue against the defense/i);
    expect(ROLE_PROMPTS.defense).toMatch(/argue against the prosecutor/i);
    expect(ROLE_PROMPTS.prosecutor).toMatch(/latest points/i);
    expect(ROLE_PROMPTS.defense).toMatch(/latest points/i);
    expect(ROLE_PROMPTS.witness).toMatch(/prove or disprove/i);

    const plan = buildPlan(sampleCase(), DEFAULT_SETTINGS);
    const closings = plan.filter((s) => s.kind === "closing");
    expect(closings).toHaveLength(2);
    for (const c of closings) {
      expect(c.instruction).toMatch(/rebut/i);
      expect(c.instruction).toMatch(/witness proof/i);
    }
    const verdict = plan.find((s) => s.kind === "verdict")!;
    expect(verdict.instruction).toContain("no predetermined result");
    expect(verdict.instruction).toContain("Who committed the act");
    expect(verdict.instruction).toContain("Verdict: Not proven");
  });

  it("verdict label accepts guilty / not guilty / not proven variants", () => {
    expect(parseVerdictLabel("Verdict: Guilty")).toBe("Guilty");
    expect(parseVerdictLabel("**Verdict:** Not guilty")).toBe("Not guilty");
    expect(parseVerdictLabel("Verdict: **Not proven**")).toBe("Not proven");
    expect(parseVerdictLabel("## Verdict: not proved")).toBe("Not proven");
    expect(parseVerdictLabel("Verdict: Unproven")).toBe("Not proven");
    expect(parseVerdictLabel("He looks guilty but no label.")).toBeNull();
  });

  it("mock is labelled testing only in the UI", () => {
    const main = readFileSync(join(process.cwd(), "src", "main.ts"), "utf8");
    expect(main).toContain("Mock (testing only — scripted, not AI)");
    expect(main).toContain("does not decide the case");
  });
});
