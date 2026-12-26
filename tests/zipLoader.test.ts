import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { loadCaseZip, parseCaseFiles } from "../src/engine/zipLoader";
import { minimalFiles, sampleCase, sampleFiles } from "./helpers";

describe("sample case", () => {
  it("parses with 8 agents, 3 days, recall on day 3", () => {
    const c = sampleCase();
    expect(c.agents).toHaveLength(8);
    expect(c.agents[0]).toMatchObject({ id: "judge", privateText: null, filename: null });
    expect(c.days).toHaveLength(3);
    expect(c.recallDay).toBe(3);
    expect(c.days[0]!.hear).toEqual(["police", "complainant_1"]);
    expect(c.days[1]!.hear).toEqual(["witness_1_maya", "witness_2_tom"]);
    expect(c.scorePoints).toHaveLength(5);
    expect(c.mapping).toHaveLength(10);
  });

  it("only the PUBLIC RECORD paragraph enters court", () => {
    const c = sampleCase();
    expect(c.publicRecordStart).toContain("£420 was taken");
    expect(c.publicRecordStart).not.toContain("Notes for you");
    expect(c.publicRecordStart).not.toContain("sample case for AI Court");
  });
});

describe("hear resolution", () => {
  it("resolves by description, role and real name", () => {
    const c = parseCaseFiles(minimalFiles());
    expect(c.days[0]!.hear).toEqual(["police", "complainant_1"]);
    expect(c.days[1]!.hear).toEqual([
      "witness_1_doctor",
      "witness_2_neighbor",
      "complainant_1",
    ]);
  });

  it("handles Hear after another sentence, keeping the public part", () => {
    const files = minimalFiles();
    files["day_releases.txt"] =
      "Day 1\nPublic: The pen was found. Hear police.\nDay 2\nThe report arrived; hear doctor";
    const c = parseCaseFiles(files);
    expect(c.days[0]!.releases).toEqual(["The pen was found."]);
    expect(c.days[0]!.hear).toEqual(["police"]);
    expect(c.days[1]!.releases).toEqual(["The report arrived;"]);
    expect(c.days[1]!.hear).toEqual(["witness_1_doctor"]);
  });

  it("does not treat the word hear inside a public sentence as an instruction", () => {
    const files = minimalFiles();
    files["day_releases.txt"] =
      "Day 1\nPublic: The guard could hear shouting from the shop.\nHear police";
    const c = parseCaseFiles(files);
    expect(c.days[0]!.releases).toEqual([
      "The guard could hear shouting from the shop.",
    ]);
    expect(c.days[0]!.hear).toEqual(["police"]);
  });

  it("stops on an unknown hear name and lists the cast", () => {
    const files = minimalFiles();
    files["day_releases.txt"] = "Day 1\nHear doctor, neighbor and Nobody";
    expect(() => parseCaseFiles(files)).toThrow(/does not match any person/);
    expect(() => parseCaseFiles(files)).toThrow(/Babul Rahman/);
  });

  it("stops on an ambiguous hear name", () => {
    const files = minimalFiles();
    files["witness_3_doctor.txt"] = "Your name and role: Dr Sen, doctor\nAlso treated.";
    files["day_releases.txt"] = "Day 1\nHear doctor";
    expect(() => parseCaseFiles(files)).toThrow(/ambiguous/);
  });

  it("supports recall marked by a Recall day line", () => {
    const files = minimalFiles();
    files["day_releases.txt"] =
      "Recall day: Day 2\nDay 1\nHear police\nDay 2\nPublic: Final.";
    expect(parseCaseFiles(files).recallDay).toBe(2);
  });
});

describe("strict mapping", () => {
  it("stops on unknown files, with a hint for judge.txt", () => {
    const files = minimalFiles();
    files["notes.txt"] = "hello";
    expect(() => parseCaseFiles(files)).toThrow(/Unknown file: notes\.txt/);
    const withJudge = minimalFiles();
    withJudge["judge.txt"] = "hello";
    expect(() => parseCaseFiles(withJudge)).toThrow(/Judge gets no private file/);
  });

  it("stops on missing, duplicate and empty files", () => {
    const missing = minimalFiles();
    delete missing["defense.txt"];
    expect(() => parseCaseFiles(missing)).toThrow(/Missing required file for: defense/);

    const duplicate = minimalFiles();
    duplicate["defence.txt"] = "Your name and role: Other, defense\nx";
    expect(() => parseCaseFiles(duplicate)).toThrow(/Duplicate defense/);

    const empty = minimalFiles();
    empty["police.txt"] = "   \n";
    expect(() => parseCaseFiles(empty)).toThrow(/Empty file: police\.txt/);
  });

  it("accepts one top folder and victim aliases, any number of people", () => {
    const files: Record<string, string> = {};
    for (const [name, text] of Object.entries(minimalFiles())) {
      files[`my-case/${name}`] = text;
    }
    files["my-case/victim_2.txt"] = "Your name and role: Rina, victim\nMe too.";
    // With two victims, "Hear victim" would be ambiguous; name him.
    files["my-case/day_releases.txt"] = files["my-case/day_releases.txt"]!.replace(
      "Hear police, victim",
      "Hear police, Babul",
    );
    files["my-case/witness_3.txt"] = "Your name and role: Omar, witness\nSaw it.";
    const c = parseCaseFiles(files);
    expect(c.agents.filter((a) => a.role === "complainant")).toHaveLength(2);
    expect(c.agents.filter((a) => a.role === "witness")).toHaveLength(3);
  });

  it("rejects unsafe paths and nested files", () => {
    const unsafe = minimalFiles();
    unsafe["../evil.txt"] = "x";
    expect(() => parseCaseFiles(unsafe)).toThrow(/Unsafe path/);

    const nested = minimalFiles();
    nested["sub/dir/police.txt"] = nested["police.txt"]!;
    expect(() => parseCaseFiles(nested)).toThrow(/nested|Duplicate/);
  });

  it("loads a real ZIP built from the sample case", async () => {
    const zip = new JSZip();
    for (const [name, text] of Object.entries(sampleFiles())) {
      zip.file(`sample-case/${name}`, text);
    }
    const bytes = await zip.generateAsync({ type: "uint8array" });
    const c = await loadCaseZip(bytes);
    expect(c.agents).toHaveLength(8);
    expect(c.recallDay).toBe(3);
  });

  it("rejects a non-ZIP file with a plain error", async () => {
    await expect(loadCaseZip(new Uint8Array([1, 2, 3]))).rejects.toThrow(
      /not a readable ZIP/,
    );
  });
});
