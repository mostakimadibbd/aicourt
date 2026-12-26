// Full trial report: ONE data object, every format rendered from it,
// so PDF/Word/HTML/Markdown/text/JSON can never differ.
//
// Secrecy: truth, score sheet and marks enter the report only after
// the verdict. Private Defense-Accused chat and private files enter
// only when includePrivate is ticked AND the verdict is delivered;
// the engine ignores includePrivate before the verdict. API keys are
// never part of a report (they are not inputs here at all).

import type { CaseData, TrialState } from "./types";
import {
  CLERK_COLOR, agentColor, roleLabel, speakerColor, speakerName,
  type SpeakerColor, type SpeakerRole,
} from "./speakerColors";

export const EXPORT_FORMATS = [
  { id: "pdf", label: "PDF" },
  { id: "docx", label: "Word (.docx)" },
  { id: "html", label: "HTML" },
  { id: "md", label: "Markdown" },
  { id: "txt", label: "Plain text" },
  { id: "json", label: "JSON" },
] as const;
export type ExportFormat = typeof EXPORT_FORMATS[number]["id"];

export interface ReportOptions {
  includePrivate?: boolean;
  marks?: Record<string, boolean>;
  date?: Date;
}

export interface ReportPerson {
  id: string | null; name: string; label: string;
  role: SpeakerRole; roleLabel: string; color: SpeakerColor;
}

export interface ReportTurn {
  seq: number; day: number; kind: string;
  speaker: string; addressee: string | null; text: string;
  /** Who is speaking: name, role and their colour. */
  person: ReportPerson;
  /** Who they are speaking to, where relevant. */
  addresseePerson: ReportPerson | null;
  unsupported?: string[];
}

export interface TrialReport {
  caseName: string;
  date: string;
  inProgress: boolean;
  statusLabel: string;
  cast: (ReportPerson & { file: string | null })[];
  publicRecord: string;
  exhibits: { id: string; description: string; day: number; source: string }[];
  transcriptByDay: { day: number; turns: ReportTurn[] }[];
  verdict: string | null;
  verdictLabel: string | null;
  confidence: string | null;
  /** Only after verdict, else null. */
  truth: { filename: string; text: string }[] | null;
  scoreSheet: { point: string; marked: boolean }[] | null;
  /** Only after verdict AND includePrivate ticked, else null. */
  privateSection: {
    chat: { label: string; text: string; person: ReportPerson }[];
    files: { label: string; filename: string | null; text: string;
      person: ReportPerson }[];
  } | null;
}

export function buildReport(
  caseData: CaseData, state: TrialState, options: ReportOptions = {},
): TrialReport {
  const completed = state.status === "completed" && !!state.verdict;
  const labelOf = (id: string | null) =>
    caseData.agents.find((a) => a.id === id)?.label ?? null;
  const personOf = (id: string | null, fallbackLabel: string,
    fallbackRole: SpeakerRole = "clerk"): ReportPerson => {
    const agent = caseData.agents.find((a) => a.id === id);
    if (agent) return {
      id: agent.id, name: speakerName(agent), label: agent.label,
      role: agent.role, roleLabel: roleLabel(agent.role),
      color: agentColor(agent),
    };
    return {
      id, name: fallbackLabel, label: fallbackLabel, role: fallbackRole,
      roleLabel: roleLabel(fallbackRole),
      color: fallbackRole === "clerk" ? CLERK_COLOR
        : speakerColor(fallbackRole, id),
    };
  };

  // Exhibits come from the case releases (with descriptions), never
  // from an "E<number>" a model typed.
  const exhibits = new Map<string, { id: string; description: string; day: number; source: string }>();
  const scanExhibits = (text: string, day: number, source: string) => {
    for (const sentence of text.split(/(?<=[.!?।…])\s+/))
      for (const m of sentence.matchAll(/\b(E\d+)\b/g))
        if (!exhibits.has(m[1]!))
          exhibits.set(m[1]!, { id: m[1]!, description: sentence.trim(), day, source });
  };
  scanExhibits(caseData.publicRecordStart, 1, "Public record");
  for (const d of caseData.days) d.releases.forEach((r) => scanExhibits(r, d.number, `Day ${d.number} release`));
  const byDay = new Map<number, ReportTurn[]>();
  for (const t of state.turns) {
    const addresseeLabel = t.targetLabel ?? labelOf(t.targetId ?? null);
    const turn: ReportTurn = {
      seq: t.seq, day: t.day, kind: t.kind, speaker: t.label,
      addressee: addresseeLabel,
      text: t.text,
      person: personOf(t.agentId, t.label, t.role),
      addresseePerson: addresseeLabel && addresseeLabel !== t.label
        ? personOf(t.targetId ?? null, addresseeLabel)
        : null,
      ...(t.unsupported?.length ? { unsupported: t.unsupported } : {}),
    };
    byDay.set(t.day, [...(byDay.get(t.day) ?? []), turn]);
  }
  const confidence = state.verdict?.match(/confidence[*_\s]*:\s*(\d+)/i)?.[1] ?? null;

  return {
    caseName: caseData.name,
    date: (options.date ?? new Date()).toISOString().slice(0, 10),
    inProgress: !completed,
    statusLabel: completed ? "Trial complete" : "Trial in progress",
    cast: caseData.agents.map((a) => ({
      ...personOf(a.id, a.label, a.role), file: a.filename,
    })),
    publicRecord: caseData.publicRecordStart,
    exhibits: [...exhibits.values()],
    transcriptByDay: [...byDay.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([day, turns]) => ({ day, turns })),
    verdict: completed ? state.verdict : null,
    verdictLabel: completed ? state.verdictLabel : null,
    confidence: completed ? confidence : null,
    truth: completed ? caseData.truthFiles : null,
    scoreSheet: completed
      ? caseData.scorePoints.map((point, i) => ({
          point, marked: !!(options.marks ?? {})[i],
        }))
      : null,
    privateSection: completed && options.includePrivate
      ? {
          chat: state.privateChat.map((m) => ({
            label: m.label, text: m.text,
            person: personOf(m.fromId, m.label),
          })),
          files: caseData.agents
            .filter((a) => a.privateText)
            .map((a) => ({
              label: a.label, filename: a.filename, text: a.privateText!,
              person: personOf(a.id, a.label, a.role),
            })),
        }
      : null,
  };
}

const personLine = (person: ReportPerson) =>
  person.name === person.roleLabel
    ? person.name
    : `${person.name} (${person.roleLabel})`;
const speakerLine = (t: ReportTurn) =>
  t.addresseePerson
    ? `${personLine(t.person)} → ${personLine(t.addresseePerson)}`
    : personLine(t.person);

export function reportToMarkdown(r: TrialReport): string {
  const out: string[] = [];
  out.push(`# AI Court — ${r.caseName}`);
  if (r.inProgress) out.push(`\n**Trial in progress** — no verdict yet.`);
  out.push(`\nDate: ${r.date}`);
  out.push(`\n## Cast\n`);
  for (const c of r.cast)
    out.push(`- ${personLine(c)}${c.file ? ` — ${c.file}` : ""}`);
  out.push(`\n## Public record\n\n${r.publicRecord}`);
  out.push(`\n## Exhibits\n`);
  if (r.exhibits.length)
    for (const e of r.exhibits)
      out.push(`- ${e.id} — ${e.description} (filed: ${e.source}, Day ${e.day})`);
  else out.push(`None mentioned yet.`);
  out.push(`\n## Transcript`);
  for (const d of r.transcriptByDay) {
    out.push(`\n### Day ${d.day}`);
    for (const t of d.turns)
      out.push(`\n**[Day ${t.day} · No. ${t.seq}] ${speakerLine(t)}** (${t.kind.replace(/_/g, " ")})\n\n${
        t.kind === "verdict" && r.verdict
          ? `Verdict delivered — see the Verdict section below.`
          : t.text}` +
        (t.unsupported?.length
          ? `\n\n[Unsupported: exhibit ${t.unsupported.join(", ")} is not in this case.]` : ""));
  }
  if (r.verdict) {
    out.push(`\n## Verdict\n\n**${r.verdictLabel ?? ""}**` +
      (r.confidence ? ` — confidence ${r.confidence}/100` : "") +
      `\n\n${r.verdict}`);
  }
  if (r.truth) {
    out.push(`\n## The truth (revealed after the verdict)`);
    for (const f of r.truth) out.push(`\n### ${f.filename}\n\n${f.text}`);
  }
  if (r.scoreSheet) {
    const n = r.scoreSheet.filter((s) => s.marked).length;
    out.push(`\n## Score sheet (${n} of ${r.scoreSheet.length})\n`);
    for (const s of r.scoreSheet) out.push(`- [${s.marked ? "x" : " "}] ${s.point}`);
  }
  if (r.privateSection) {
    out.push(`\n## Private material (included at your request)`);
    out.push(`\n### Defense–Accused private consultation`);
    for (const m of r.privateSection.chat)
      out.push(`\n**${personLine(m.person)}:** ${m.text}`);
    out.push(`\n### Private files`);
    for (const f of r.privateSection.files)
      out.push(`\n#### ${personLine(f.person)}${f.filename ? ` (${f.filename})` : ""}\n\n${f.text}`);
  }
  return out.join("\n") + "\n";
}

export function reportToText(r: TrialReport): string {
  return stripMarkdown(reportToMarkdown(r))
    .replace(/^- \[x\]/gm, "- [marked]")
    .replace(/^- \[ \]/gm, "- [not marked]");
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
/** Remove Markdown marks (for text/Word/JSON). */
export function stripMarkdown(s: string): string {
  return s
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(?<!\*)\*([^\n*]+)\*(?!\*)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*/g, "");
}
/** Render simple inline Markdown (bold/italic) safely in HTML. */
const inlineMd = (s: string) => esc(s)
  .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
  .replace(/(?<!\*)\*([^\n*]+)\*(?!\*)/g, "<em>$1</em>")
  .replace(/^#{1,6}\s*/gm, "");
const paras = (s: string) =>
  s.split(/\n{2,}/).map((p) => `<p>${inlineMd(p).replace(/\n/g, "<br>")}</p>`).join("");

/**
 * Standalone HTML with a print stylesheet — this is the PDF route
 * (Print -> Save as PDF, phone and Mac). Court-record design: cover
 * page, contents, day headings, script layout, distinct verdict,
 * appendix. System serif stack keeps Bangla and other non-Latin
 * scripts correct. Contains only case, script and verdict material:
 * no logs, notices, model names, errors or call counts ever enter
 * the report object, so they cannot appear here.
 * Async + chunked so 500+ turns do not freeze the page.
 */
export async function reportToHtml(r: TrialReport): Promise<string> {
  const longDate = (() => {
    const d = new Date(`${r.date}T00:00:00Z`);
    return Number.isNaN(d.getTime()) ? r.date
      : d.toLocaleDateString("en-GB",
          { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  })();
  const toc: [string, string][] = [
    ["cast", "Cast"], ["record", "Public record"], ["exhibits", "Exhibits"],
    ["transcript", "Transcript"],
    ...(r.verdict ? [["verdict", "Verdict"] as [string, string]] : []),
    ...(r.truth ? [["appendix", "Appendix — the truth and score sheet"] as [string, string]] : []),
    ...(r.privateSection ? [["private", "Private material"] as [string, string]] : []),
  ];
  const parts: string[] = [];
  parts.push(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI Court — ${esc(r.caseName)}</title>
<style>
  @page {
    size: A4; margin: 20mm 17mm 19mm;
    @bottom-left { content: string(casename); font-family: Georgia, "Noto Serif", serif;
      font-size: 8.5pt; color: #6b6257; }
    @bottom-right { content: "Page " counter(page) " of " counter(pages);
      font-family: Georgia, "Noto Serif", serif; font-size: 8.5pt; color: #6b6257; }
  }
  :root { --ink: #1a1712; --muted: #6b6257; --accent: #5b1a1a; --rule: #d8cdb8; }
  * { box-sizing: border-box; }
  body { font-family: Georgia, "Times New Roman", "Noto Serif",
      "Noto Serif Bengali", "Hind Siliguri", serif;
    color: var(--ink); background: #f4efe4; margin: 0;
    line-height: 1.62; font-size: 11.5pt; }
  main { max-width: 760px; margin: 0 auto; background: #fdfaf3;
    padding: 40px 44px 56px; box-shadow: 0 1px 14px rgba(60,45,20,.14); }
  p { margin: 0 0 .72em; orphans: 3; widows: 3; }
  a { color: inherit; text-decoration: none; }
  .noprint { max-width: 760px; margin: 18px auto 0; padding: 10px 16px;
    font-family: -apple-system, "Segoe UI", Roboto, sans-serif; font-size: 10pt;
    color: #4c4438; background: #efe7d6; border: 1px solid var(--rule);
    border-radius: 6px; text-align: center; }
  /* Cover */
  .cover { text-align: center; padding: 72px 8px 40px; }
  .cover .court { letter-spacing: .42em; text-transform: uppercase;
    font-size: 10.5pt; color: var(--accent); margin-bottom: 26px; }
  .cover h1 { string-set: casename content(); font-size: 34pt; line-height: 1.16;
    font-weight: normal; margin: 0 0 18px; }
  .cover .rule { width: 72px; border: 0; border-top: 2.5px solid var(--accent);
    margin: 22px auto; }
  .cover .sub { font-style: italic; color: var(--muted); font-size: 12.5pt; }
  .cover .date { margin-top: 34px; letter-spacing: .14em; text-transform: uppercase;
    font-size: 10pt; color: var(--muted); }
  .cover .progress { margin-top: 16px; font-weight: bold; color: var(--accent); }
  .cast-page { margin: 0 auto; max-width: 620px; }
  /* Contents + headings */
  nav.toc { border-top: 1px solid var(--rule); border-bottom: 1px solid var(--rule);
    padding: 16px 4px; margin: 8px 0 6px; }
  nav.toc .toc-title { letter-spacing: .3em; text-transform: uppercase;
    font-size: 9.5pt; color: var(--muted); margin-bottom: 8px; }
  nav.toc ol { margin: 0; padding-left: 1.4em; }
  nav.toc li { margin: 3px 0; }
  h2 { font-size: 15pt; font-weight: normal; letter-spacing: .06em;
    text-transform: uppercase; color: var(--accent);
    border-bottom: 1px solid var(--rule); padding-bottom: 5px;
    margin: 38px 0 16px; break-after: avoid; page-break-after: avoid; }
  h3.day { font-size: 13pt; font-weight: normal; text-align: center;
    letter-spacing: .22em; text-transform: uppercase; margin: 34px 0 18px;
    break-after: avoid; page-break-after: avoid; }
  h3.day::before, h3.day::after { content: " — "; color: var(--rule); }
  h3 { font-size: 12pt; margin: 24px 0 8px;
    break-after: avoid; page-break-after: avoid; }
  section { orphans: 3; widows: 3; }
  /* Tables */
  table { border-collapse: collapse; width: 100%; margin: 6px 0 14px; }
  th { font-variant: small-caps; letter-spacing: .05em; font-weight: bold;
    border-bottom: 1.5px solid var(--accent); }
  td, th { border-bottom: 1px solid var(--rule); padding: 5px 12px 5px 0;
    text-align: left; vertical-align: top; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  .file { font-family: ui-monospace, Menlo, monospace; font-size: 9pt;
    color: var(--muted); }
  /* Script: each person has their role colour (shade per witness /
     complainant). Name + role text always shown — colour is a guide,
     never the only identifier. */
  .chip { display: inline-block; width: .72em; height: .72em;
    border-radius: 2px; background: var(--c, var(--muted));
    margin-right: .45em; vertical-align: baseline;
    print-color-adjust: exact; -webkit-print-color-adjust: exact; }
  .legend-note { color: var(--muted); font-size: 9.5pt; font-style: italic; }
  .cast-table .person-name { font-weight: bold; }
  .cast-table .role-label { font-variant: small-caps; letter-spacing: .05em; }
  .turn { --c: var(--speaker, var(--muted));
    display: grid; grid-template-columns: 188px 1fr; gap: 4px 20px;
    margin: 0 0 15px; border-left: 3px solid var(--c); padding-left: 14px;
    print-color-adjust: exact; -webkit-print-color-adjust: exact; }
  .turn .who { text-align: right; break-after: avoid; page-break-after: avoid; }
  .speaker { font-variant: small-caps; letter-spacing: .04em; font-weight: bold;
    font-size: 10.5pt; color: var(--c); }
  .role-label { display: block; font-variant: small-caps;
    letter-spacing: .09em; font-size: 8.5pt; font-weight: bold; color: var(--c); }
  .addressee { display: block; font-style: italic; color: var(--muted);
    font-size: 9.5pt; }
  .addressee .to-role { font-variant: small-caps; font-style: normal;
    letter-spacing: .05em; }
  .seq { display: block; color: var(--muted); font-size: 8.5pt; }
  .kind { display: block; color: var(--muted); font-size: 8.5pt;
    font-variant: small-caps; letter-spacing: .08em; }
  /* Screen: words carry a subtle tint of the speaker colour. */
  .turn .words { color: color-mix(in srgb, var(--c) 16%, var(--ink)); }
  .turn .words p:last-child { margin-bottom: 0; }
  /* Clerk / day releases: neutral, distinct, quiet. */
  .turn.role-clerk { border-left-style: dashed; }
  .turn.role-clerk .words { color: var(--muted); font-style: italic; }
  @media screen and (prefers-color-scheme: dark) {
    :root { --ink: #ece4d8; --muted: #a89a8a; --accent: #d98a97; --rule: #3a322a; }
    body { background: #100d0b; }
    main { background: #171310; box-shadow: none; }
    .noprint { background: #201a16; color: #cbbfab; }
    .turn { --c: var(--speaker-dark, var(--speaker, var(--muted))); }
  }
  @media (max-width: 560px) {
    main { padding: 26px 20px 40px; }
    .cover { padding-top: 40px; } .cover h1 { font-size: 26pt; }
    .turn { grid-template-columns: 1fr; gap: 2px; }
    .turn .who { text-align: left; }
    .seq, .kind { display: inline; margin-left: 8px; }
    .role-label { display: inline; margin-left: 8px; }
    .addressee { display: inline; margin-left: 6px; }
  }
  /* Verdict + appendix */
  .verdict { border-top: 3px double var(--accent);
    border-bottom: 3px double var(--accent); padding: 26px 10px 18px;
    margin-top: 44px; text-align: center;
    break-inside: auto; page-break-inside: auto; }
  .verdict h2 { border: 0; margin: 0 0 10px; padding: 0; }
  .verdict .label { font-size: 24pt; line-height: 1.2; margin: 6px 0; }
  .verdict .confidence { font-style: italic; color: var(--muted); }
  .verdict .words { text-align: left; margin-top: 16px; }
  .appendix { break-before: page; page-break-before: always; }
  .score { list-style: none; padding: 0; }
  .score li { margin: 6px 0; }
  .endmark { text-align: center; color: var(--accent); margin-top: 44px;
    letter-spacing: .5em; }
  @media print {
    body { background: #fff; font-size: 11pt; }
    .turn { --c: var(--speaker, var(--muted)); }
    .turn .words, .turn.role-clerk .words { color: #1a1712; }
    main { box-shadow: none; max-width: none; padding: 0; }
    .noprint { display: none !important; }
    .cover { padding-top: 96px; break-after: page; page-break-after: always; }
    nav.toc { break-after: avoid; page-break-after: avoid; }
    .cast-page { break-after: page; page-break-after: always; }
    a { color: inherit; }
  }
</style></head><body>
<p class="noprint">To save as PDF: use your browser's Print, then “Save as PDF”.</p>
<main>
<header class="cover">
  <div class="court">AI Court</div>
  <h1>${esc(r.caseName)}</h1>
  <hr class="rule">
  <p class="sub">Transcript of the trial</p>
  ${r.inProgress ? `<p class="progress">Trial in progress — no verdict yet.</p>` : ""}
  <p class="date">${esc(longDate)}</p>
</header>
<nav class="toc"><div class="toc-title">Contents</div><ol>${
  toc.map(([id, label]) => `<li><a href="#${id}">${esc(label)}</a></li>`).join("")}
</ol></nav>
<section class="cast-page"><h2 id="cast">Cast</h2>
    <table class="cast-table"><thead><tr><th>Person</th><th>Role</th></tr></thead><tbody>${
      r.cast.map((c) =>
        `<tr style="--c:${c.color.light};--speaker-dark:${c.color.dark}">` +
        `<td><span class="chip" aria-hidden="true"></span>` +
        `<span class="person-name">${esc(c.name)}</span></td>` +
        `<td><span class="role-label" style="color:var(--c)">${esc(c.roleLabel)}</span></td></tr>`).join("")}
    </tbody></table>
    <p class="legend-note">Each person keeps their colour through the
    transcript. The name and role are always written beside it.</p>
  </section>
<section id="record"><h2>Public record</h2>${paras(r.publicRecord)}</section>
<section id="exhibits"><h2>Exhibits</h2>${r.exhibits.length
  ? `<table><thead><tr><th>Exhibit</th><th>Description</th><th>Released</th></tr></thead>
     <tbody>${r.exhibits.map((e) =>
       `<tr><td>${esc(e.id)}</td><td>${esc(e.description)}</td><td>${esc(e.source)}, Day ${e.day}</td></tr>`).join("")}
     </tbody></table>`
  : "<p>None mentioned yet.</p>"}</section>
<section id="transcript"><h2>Transcript</h2>`);
  let n = 0;
  for (const d of r.transcriptByDay) {
    parts.push(`<h3 class="day">Day ${d.day}</h3>`);
    for (const t of d.turns) {
      parts.push(`<article class="turn role-${t.person.role}" data-role="${t.person.role}"${
        t.person.id ? ` data-speaker-id="${esc(t.person.id)}"` : ""}
        style="--speaker:${t.person.color.light};--speaker-dark:${t.person.color.dark}">
        <header class="who">
        <span class="chip" aria-hidden="true"></span><span class="speaker">${esc(t.person.name)}</span>
        ${t.person.name === t.person.roleLabel ? "" :
          `<span class="role-label">${esc(t.person.roleLabel)}</span>`}${
        t.addresseePerson
          ? `<span class="addressee">→ ${esc(t.addresseePerson.name)} ` +
            `<span class="to-role">(${esc(t.addresseePerson.roleLabel)})</span></span>` : ""}
        <span class="seq">Day ${t.day} · No. ${t.seq}</span>
        <span class="kind">${esc(t.kind.replace(/_/g, " "))}</span></header>
        <div class="words">${paras(t.kind === "verdict" && r.verdict ? "Verdict delivered — see the Verdict section below." : t.text)}${t.unsupported?.length ? `<p class="unsupported">[Unsupported: exhibit ${esc(t.unsupported.join(", "))} is not in this case.]</p>` : ""}</div></article>`);
      if (++n % 100 === 0) await new Promise((res) => setTimeout(res, 0));
    }
  }
  parts.push(`</section>`);
  if (r.verdict)
    parts.push(`<section class="verdict" id="verdict"><h2>Verdict</h2>
      <p class="label">${esc(r.verdictLabel ?? "")}</p>${
      r.confidence ? `<p class="confidence">Confidence ${esc(r.confidence)} of 100</p>` : ""}
      <div class="words">${paras(r.verdict)}</div></section>`);
  if (r.truth || r.scoreSheet) {
    parts.push(`<section class="appendix" id="appendix">
      <h2>Appendix — the truth and score sheet</h2>`);
    if (r.truth)
      parts.push(`<h3>The truth (revealed after the verdict)</h3>${
        r.truth.map((f) => `<h3>${esc(f.filename)}</h3>${paras(f.text)}`).join("")}`);
    if (r.scoreSheet) {
      const marked = r.scoreSheet.filter((x) => x.marked).length;
      parts.push(`<h3>Score sheet (${marked} of ${r.scoreSheet.length})</h3>
        <ul class="score">${
        r.scoreSheet.map((x) => `<li>${x.marked ? "☑" : "☐"} ${esc(x.point)}</li>`).join("")}
        </ul>`);
    }
    parts.push(`</section>`);
  }
  if (r.privateSection) {
    parts.push(`<section class="appendix" id="private">
      <h2>Private material (included at your request)</h2>
      <h3>Defense–Accused private consultation</h3>${
      r.privateSection.chat.map((m) =>
        `<article class="turn role-${m.person.role}" data-role="${m.person.role}"
         style="--speaker:${m.person.color.light};--speaker-dark:${m.person.color.dark}">
         <header class="who"><span class="chip" aria-hidden="true"></span><span class="speaker">${esc(m.person.name)}</span>
         <span class="role-label">${esc(m.person.roleLabel)}</span></header>
         <div class="words">${paras(m.text)}</div></article>`).join("")}
      <h3>Private files</h3>${
      r.privateSection.files.map((f) =>
        `<h3 style="--c:${f.person.color.light}"><span class="chip" aria-hidden="true"></span>${esc(f.person.name)} (${esc(f.person.roleLabel)})${f.filename ? ` <span class="file">(${esc(f.filename)})</span>` : ""}</h3>${paras(f.text)}`).join("")}
      </section>`);
  }
  parts.push(`<p class="endmark">❦</p></main></body></html>`);
  return parts.join("\n");
}

export function reportToJson(r: TrialReport): string {
  const clean = JSON.parse(JSON.stringify(r, (_k, v) =>
    typeof v === "string" ? stripMarkdown(v) : v)) as TrialReport;
  return JSON.stringify({ kind: "aicourt-report", version: 1, report: clean }, null, 2);
}

export async function reportToDocx(r: TrialReport): Promise<Blob> {
  const { Document, Packer, Paragraph, HeadingLevel, TextRun } =
    await import("docx");
  const children: InstanceType<typeof Paragraph>[] = [];
  const h = (text: string, level: typeof HeadingLevel[keyof typeof HeadingLevel]) =>
    children.push(new Paragraph({ text, heading: level, keepNext: true }));
  const p = (text: string, bold = false) =>
    children.push(new Paragraph({ children: [new TextRun({ text, bold })] }));
  const body = (text: string) => {
    for (const para of stripMarkdown(text).split(/\n{2,}/)) p(para.replace(/\n/g, " "));
  };
  h(`AI Court — ${r.caseName}`, HeadingLevel.TITLE);
  if (r.inProgress) p("Trial in progress — no verdict yet.", true);
  p(`Date: ${r.date}`);
  h("Cast", HeadingLevel.HEADING_1);
  for (const c of r.cast)
    children.push(new Paragraph({ children: [
      new TextRun({ text: "■ ", color: c.color.hex.slice(1) }),
      new TextRun({ text: c.name, bold: true, color: c.color.hex.slice(1) }),
      new TextRun({ text: ` — ${c.roleLabel}${c.file ? ` (${c.file})` : ""}` }),
    ] }));
  h("Public record", HeadingLevel.HEADING_1);
  body(r.publicRecord);
  h("Exhibits", HeadingLevel.HEADING_1);
  if (r.exhibits.length)
    for (const e of r.exhibits)
      p(`${e.id} — ${e.description} (filed: ${e.source}, Day ${e.day})`);
  else p("None mentioned yet.");
  h("Transcript", HeadingLevel.HEADING_1);
  let n = 0;
  for (const d of r.transcriptByDay) {
    h(`Day ${d.day}`, HeadingLevel.HEADING_2);
    for (const t of d.turns) {
      children.push(new Paragraph({ keepNext: true, children: [
        new TextRun({ text: "■ ", color: t.person.color.hex.slice(1) }),
        new TextRun({ text: `[Day ${t.day} · No. ${t.seq}] `,
          color: "6B6257" }),
        new TextRun({ text: speakerLine(t), bold: true,
          color: t.person.color.hex.slice(1) }),
        new TextRun({ text: ` (${t.kind.replace(/_/g, " ")})`, color: "6B6257" }),
      ] }));
      body(t.kind === "verdict" && r.verdict
        ? "Verdict delivered — see the Verdict section below." : t.text);
      if (++n % 100 === 0) await new Promise((res) => setTimeout(res, 0));
    }
  }
  if (r.verdict) {
    h("Verdict", HeadingLevel.HEADING_1);
    p(`${r.verdictLabel ?? ""}${r.confidence ? ` — confidence ${r.confidence}/100` : ""}`, true);
    body(r.verdict);
  }
  if (r.truth) {
    h("The truth (revealed after the verdict)", HeadingLevel.HEADING_1);
    for (const f of r.truth) { h(f.filename, HeadingLevel.HEADING_2); body(f.text); }
  }
  if (r.scoreSheet) {
    const marked = r.scoreSheet.filter((x) => x.marked).length;
    h(`Score sheet (${marked} of ${r.scoreSheet.length})`, HeadingLevel.HEADING_1);
    for (const x of r.scoreSheet) p(`${x.marked ? "☑" : "☐"} ${x.point}`);
  }
  if (r.privateSection) {
    h("Private material (included at your request)", HeadingLevel.HEADING_1);
    h("Defense–Accused private consultation", HeadingLevel.HEADING_2);
    for (const m of r.privateSection.chat) {
      children.push(new Paragraph({ keepNext: true, children: [
        new TextRun({ text: "■ ", color: m.person.color.hex.slice(1) }),
        new TextRun({ text: personLine(m.person), bold: true,
          color: m.person.color.hex.slice(1) }),
      ] }));
      body(m.text);
    }
    h("Private files", HeadingLevel.HEADING_2);
    for (const f of r.privateSection.files) {
      h(`${personLine(f.person)}${f.filename ? ` (${f.filename})` : ""}`, HeadingLevel.HEADING_3);
      body(f.text);
    }
  }
  const doc = new Document({ sections: [{ children }] });
  return Packer.toBlob(doc);
}
