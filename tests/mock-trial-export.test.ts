import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { TrialRunner, createMockModel } from "../src/engine/runner";
import { buildReport, reportToHtml } from "../src/engine/report";
import { sampleCase } from "./helpers";

describe("finish: mock trial + PDF inspection", () => {
  it("runs sample case to verdict and exports inspectable PDF HTML", async () => {
    const caseData = sampleCase();
    const runner = new TrialRunner(caseData,
      { mode: "standard", objections: true, judgeQuestions: true,
        courtLanguage: "English" },
      createMockModel());
    await runner.run();
    expect(runner.state.status).toBe("completed");
    expect(runner.state.verdictLabel).toBeTruthy();
    expect(runner.state.evidenceList).toBeTruthy();
    const report = buildReport(caseData, runner.state, { marks: { 0: true } });
    const html = await reportToHtml(report);
    writeFileSync("/tmp/aicourt-mock-report.html", html);
    for (const section of ["cover", "Contents", 'id="cast"', 'id="record"',
      'id="exhibits"', 'id="transcript"', 'id="verdict"', 'id="appendix"',
      "Day 1", "Day 2", "Day 3", "see the Verdict section below",
      "Score sheet"])
      expect(html, section).toContain(section);
    expect(html).not.toContain("**");
    expect(html).not.toMatch(/OpenRouter|Groq|attempt|429/);
    // Page structure: cover break, cast page break, appendix break.
    expect(html).toContain("break-after: page");
    console.log(`mock trial: ${runner.state.turns.length} turns, ` +
      `${runner.state.callsUsed} calls, verdict ${runner.state.verdictLabel}, ` +
      `html ${html.length} chars -> /tmp/aicourt-mock-report.html`);
  });
});
