import { describe, expect, it } from "vitest";
import { buildMessages } from "../src/engine/messages";
import { createMockModel, TrialRunner } from "../src/engine/runner";
import { DEFAULT_SETTINGS, type ModelFn, type ModelRequest } from "../src/engine/types";
import { parseCaseFiles } from "../src/engine/zipLoader";
import { minimalFiles } from "./helpers";

const SECRETS: Record<string, string> = {
  prosecutor: "SECRET_PROSECUTOR_9f3k",
  defense: "SECRET_DEFENSE_7q1z",
  accused: "SECRET_ACCUSED_4m8x",
  police: "SECRET_POLICE_2b6n",
  complainant_1: "SECRET_COMPLAINANT_5t9r",
  witness_1_doctor: "SECRET_DOCTOR_8w2p",
  witness_2_neighbor: "SECRET_NEIGHBOR_3h7d",
};
const TRUTH_SECRET = "SECRET_TRUTH_6j4s";
const FUTURE_RELEASE = "FUTURE_RELEASE_DAY2_1c5v";
const PRIVATE_CHAT_MARKER = "Privately:";

function secretCase() {
  const files = minimalFiles();
  files["prosecutor.txt"] += `\nYour secret: ${SECRETS.prosecutor}`;
  files["defense.txt"] += `\nYour secret: ${SECRETS.defense}`;
  files["accused.txt"] += `\nYour secret: ${SECRETS.accused}`;
  files["police.txt"] += `\nYour secret: ${SECRETS.police}`;
  files["complainant_1.txt"] += `\nYour secret: ${SECRETS.complainant_1}`;
  files["witness_1_doctor.txt"] += `\nYour secret: ${SECRETS.witness_1_doctor}`;
  files["witness_2_neighbor.txt"] += `\nYour secret: ${SECRETS.witness_2_neighbor}`;
  files["TRUTH_answer.txt"] = `${TRUTH_SECRET}\n\nScore points:\n- Verdict is Not guilty`;
  files["day_releases.txt"] =
    `Day 1\nPublic: E1 is shown.\nHear police, victim\n` +
    `Day 2\nPublic: ${FUTURE_RELEASE} is shown.\nHear doctor, neighbor and Babul\n` +
    `Day 3 (recall day)\nPublic: Final day.`;
  return parseCaseFiles(files);
}

describe("secrecy", () => {
  it("no agent ever receives another's private text, TRUTH, or future releases", async () => {
    const captured: ModelRequest[] = [];
    const mock = createMockModel();
    const capturing: ModelFn = async (req) => {
      captured.push(req);
      return mock(req);
    };
    const runner = new TrialRunner(
      secretCase(),
      { mode: "full", objections: true, judgeQuestions: true },
      capturing,
    );
    const state = await runner.run();
    expect(state.status).toBe("completed");
    expect(captured.length).toBeGreaterThan(30);

    for (const req of captured) {
      const all = req.messages.map((m) => m.content).join("\n");
      // TRUTH never enters any request.
      expect(all).not.toContain(TRUTH_SECRET);
      // day_releases instructions never enter any request.
      expect(all).not.toMatch(/Hear (police|doctor|neighbor)/);
      // Another agent's secret never enters this agent's request.
      for (const [ownerId, secret] of Object.entries(SECRETS)) {
        if (ownerId === req.agent.id) {
          expect(all).toContain(secret); // own private file is present
        } else {
          expect(all).not.toContain(secret);
        }
      }
      // The Judge has no private file and receives no secrets at all.
      if (req.agent.role === "judge") {
        expect(all).toContain("You have no private information");
      }
      // Day 2's release is invisible during Day 1.
      if (req.step.day === 1) {
        expect(all).not.toContain(FUTURE_RELEASE);
      }
      // Private Defense-Accused chat only for those two roles.
      if (req.agent.role !== "defense" && req.agent.role !== "accused") {
        expect(all).not.toContain(PRIVATE_CHAT_MARKER);
        expect(all).not.toContain("PRIVATE CONVERSATION");
      }
    }

    // The private chat really happened and reached both parties later.
    const defenseLater = captured.filter(
      (r) => r.agent.role === "defense" && r.step.kind !== "private",
    );
    expect(
      defenseLater.some((r) =>
        r.messages.some((m) => m.content.includes(PRIVATE_CHAT_MARKER)),
      ),
    ).toBe(true);
  });

  it("buildMessages drops the private chat for other roles even if passed", () => {
    const c = secretCase();
    const witness = c.agents.find((a) => a.id === "witness_1_doctor")!;
    const messages = buildMessages({
      agent: witness,
      publicRecord: "record",
      privateChat: [{ fromId: "defense", label: "Defense", text: "PRIVATE_LEAK_CHECK" }],
      task: "Answer.",
    });
    expect(messages.map((m) => m.content).join("\n")).not.toContain(
      "PRIVATE_LEAK_CHECK",
    );
  });

  it("common rules include the lie rule in every request", async () => {
    const captured: ModelRequest[] = [];
    const mock = createMockModel();
    const runner = new TrialRunner(secretCase(), DEFAULT_SETTINGS, async (req) => {
      captured.push(req);
      return mock(req);
    });
    await runner.run();
    for (const req of captured) {
      expect(req.messages[0]!.content).toContain(
        "You may lie or hide something only if your private file says so.",
      );
    }
  });
});
