import { describe, expect, it } from "vitest";
import { parseCaseFiles } from "../src/engine/zipLoader";
import { TrialRunner, createMockModel } from "../src/engine/runner";
import {
  buildReport, reportToHtml, reportToJson, reportToMarkdown, reportToText,
} from "../src/engine/report";
import {
  CLERK_COLOR, ROLE_LABELS, agentColor, roleLabel, speakerColor,
} from "../src/engine/speakerColors";
import { DEFAULT_SETTINGS } from "../src/engine/types";
import { minimalFiles, sampleCase } from "./helpers";

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

describe("speaker colours", () => {
  it("deterministic: same role + id, same colour every time", () => {
    expect(speakerColor("witness", "witness_1_maya"))
      .toEqual(speakerColor("witness", "witness_1_maya"));
    expect(speakerColor("judge", "judge")).toEqual(speakerColor("judge", "judge"));
  });

  it("every role has a distinct colour; Clerk is neutral", () => {
    const roles = Object.keys(ROLE_LABELS) as (keyof typeof ROLE_LABELS)[];
    const lights = roles.map((r) => speakerColor(r, r).light);
    expect(new Set(lights).size).toBe(roles.length);
    expect(CLERK_COLOR.light).toContain("10%"); // low saturation = neutral grey
  });

  it("witnesses and complainants get distinct shades per person", () => {
    const w = ["witness_1_maya", "witness_2_tom", "witness_3_doctor",
      "witness_4_neighbor"].map((id) => speakerColor("witness", id).light);
    expect(new Set(w).size).toBe(w.length);
    const c = ["complainant_1", "complainant_2", "victim_1"]
      .map((id) => speakerColor("complainant", id).light);
    expect(new Set(c).size).toBe(c.length);
  });

  it("sample cast: every person a distinct colour", () => {
    const cast = sampleCase().agents;
    const colours = cast.map((a) => agentColor(a).light);
    expect(new Set(colours).size).toBe(cast.length);
  });

  it("label colours are readable on paper and on dark", () => {
    for (const role of Object.keys(ROLE_LABELS) as (keyof typeof ROLE_LABELS)[]) {
      const colour = speakerColor(role, `${role}_1_x`);
      expect(contrast(colour.hex, "#faf6ef")).toBeGreaterThan(4.5);
      expect(contrast(colour.hexDark, "#171310")).toBeGreaterThan(4.5);
    }
  });

  it("role labels name who is what", () => {
    expect(roleLabel("judge")).toBe("Judge");
    expect(roleLabel("defense")).toBe("Defense Lawyer");
    expect(roleLabel("complainant")).toBe("Complainant / Victim");
    expect(roleLabel("police")).toBe("Police Investigator");
    expect(roleLabel("clerk")).toBe("Clerk");
  });
});

describe("identified, coloured transcript in exports", () => {
  async function report() {
    const caseData = parseCaseFiles(minimalFiles());
    const runner = new TrialRunner(caseData, DEFAULT_SETTINGS, createMockModel());
    await runner.run();
    runner.state.callsUsed = 42;
    runner.state.errors = ["OpenRouter failed (error 429) attempt 2"];
    return buildReport(caseData, runner.state);
  }

  it("report data: name, role and colour for cast and every turn", async () => {
    const r = await report();
    for (const c of r.cast) {
      expect(c.name).toBeTruthy();
      expect(c.roleLabel).toBe(roleLabel(c.role));
      expect(c.color.light).toMatch(/^hsl\(/);
    }
    expect(new Set(r.cast.map((c) => c.color.light)).size).toBe(r.cast.length);
    const turns = r.transcriptByDay.flatMap((d) => d.turns);
    expect(turns.length).toBeGreaterThan(0);
    for (const t of turns) {
      expect(t.person.name).toBeTruthy();
      expect(t.person.roleLabel).toBe(roleLabel(t.person.role));
      expect(t.person.color.light).toMatch(/^hsl\(/);
    }
    // Clerk turns exist and are the neutral clerk identity.
    const clerk = turns.find((t) => t.person.role === "clerk");
    expect(clerk?.person.roleLabel).toBe("Clerk");
    expect(clerk?.person.color).toEqual(CLERK_COLOR);
    // Questions name who they are addressed to, with that role.
    const q = turns.find((t) => t.kind === "question" && t.addresseePerson);
    expect(q?.addresseePerson?.roleLabel).toBeTruthy();
  });

  it("HTML/PDF: semantic articles, chips, role labels, legend, no logs", async () => {
    const r = await report();
    const html = await reportToHtml(r);
    expect(html).toContain('<article class="turn role-judge"');
    expect(html).toContain('data-role="prosecutor"');
    expect(html).toContain('data-role="clerk"');
    expect(html).toContain('class="chip"');
    expect(html).toContain("--speaker:hsl(");
    expect(html).toContain("--speaker-dark:hsl(");
    for (const label of ["Judge", "Prosecutor", "Defense Lawyer", "Accused",
      "Complainant / Victim", "Police Investigator", "Witness", "Clerk"])
      expect(html).toContain(label);
    expect(html).toContain("Day 1 · No. 1"); // day + turn number
    expect(html).toContain("Each person keeps their colour");
    expect(html).toContain("@media print");
    expect(html).toContain(".turn .words"); // print words near-black rule
    // No logs reintroduced by colour work.
    for (const bad of ["OpenRouter", "Groq", "429", "attempt", "Calls used",
      "llama", "sk-or", "gsk_"])
      expect(html).not.toContain(bad);
  });

  it("Markdown/text/JSON identify name + role; JSON carries colour", async () => {
    const r = await report();
    const md = reportToMarkdown(r), txt = reportToText(r), json = reportToJson(r);
    for (const out of [md, txt]) {
      expect(out).toContain("(Prosecutor)");
      expect(out).toContain("(Defense Lawyer)");
      expect(out).toContain("(Complainant / Victim)");
      expect(out).toContain("[Day 1 · No. 1]");
      expect(out).not.toContain("429");
      expect(out).not.toContain("attempt");
    }
    const parsed = JSON.parse(json).report;
    expect(parsed.cast[0].color.light).toMatch(/^hsl\(/);
    expect(parsed.transcriptByDay[0].turns[0].person.role).toBeTruthy();
    expect(json).not.toContain("OpenRouter");
  });
});
