// Full trial report: ONE data object, every format rendered from it,
// so PDF/Word/HTML/Markdown/text/JSON can never differ.
//
// Secrecy: truth, score sheet and marks enter the report only after
// the verdict. Private Defense-Accused chat and private files enter
// only when includePrivate is ticked AND the verdict is delivered;
// the engine ignores includePrivate before the verdict. API keys are
// never part of a report (they are not inputs here at all).

import type { CaseData, TrialState } from "./types";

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
  models?: Record<string, string>;
  marks?: Record<string, boolean>;
  /** Extra plain-word error notices (e.g. UI notices). */
  errors?: string[];
  date?: Date;
}

export interface ReportTurn {
  seq: number; day: number; kind: string;
  speaker: string; addressee: string | null; text: string;
}

export interface TrialReport {
  caseName: string;
  date: string;
  inProgress: boolean;
  statusLabel: string;
  modelsPerRole: { role: string; model: string }[];
  cast: { label: string; role: string; file: string | null }[];
  publicRecord: string;
  exhibits: { id: string; firstMentionedBy: string; day: number }[];
  transcriptByDay: { day: number; turns: ReportTurn[] }[];
  verdict: string | null;
  verdictLabel: string | null;
  confidence: string | null;
  callsUsed: number;
  errors: string[];
  /** Only after verdict, else null. */
  truth: { filename: string; text: string }[] | null;
  scoreSheet: { point: string; marked: boolean }[] | null;
  /** Only after verdict AND includePrivate ticked, else null. */
  privateSection: {
    chat: { label: string; text: string }[];
    files: { label: string; filename: string | null; text: string }[];
  } | null;
}

export function buildReport(
  caseData: CaseData, state: TrialState, options: ReportOptions = {},
): TrialReport {
  const completed = state.status === "completed" && !!state.verdict;
  const models = options.models ?? {};
  const labelOf = (id: string | null) =>
    caseData.agents.find((a) => a.id === id)?.label ?? null;

  const exhibits = new Map<string, { id: string; firstMentionedBy: string; day: number }>();
  for (const t of state.turns) {
    for (const m of t.text.matchAll(/\b(E\d+)\b/g)) {
      if (!exhibits.has(m[1]!))
        exhibits.set(m[1]!, { id: m[1]!, firstMentionedBy: t.label, day: t.day });
    }
  }
  const byDay = new Map<number, ReportTurn[]>();
  for (const t of state.turns) {
    const turn: ReportTurn = {
      seq: t.seq, day: t.day, kind: t.kind, speaker: t.label,
      addressee: t.targetLabel ?? labelOf(t.targetId ?? null),
      text: t.text,
    };
    byDay.set(t.day, [...(byDay.get(t.day) ?? []), turn]);
  }
  const confidence = state.verdict?.match(/confidence[*_\s]*:\s*(\d+)/i)?.[1] ?? null;
  const errors = [...(state.errors ?? []), ...(options.errors ?? [])];
  if (state.error) errors.push(state.error);

  return {
    caseName: caseData.name,
    date: (options.date ?? new Date()).toISOString().slice(0, 10),
    inProgress: !completed,
    statusLabel: completed ? "Trial complete" : "Trial in progress",
    modelsPerRole: caseData.agents.map((a) => ({
      role: a.label, model: models[a.id] ?? "—",
    })),
    cast: caseData.agents.map((a) => ({
      label: a.label, role: a.role, file: a.filename,
    })),
    publicRecord: caseData.publicRecordStart,
    exhibits: [...exhibits.values()],
    transcriptByDay: [...byDay.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([day, turns]) => ({ day, turns })),
    verdict: completed ? state.verdict : null,
    verdictLabel: completed ? state.verdictLabel : null,
    confidence: completed ? confidence : null,
    callsUsed: state.callsUsed,
    errors,
    truth: completed ? caseData.truthFiles : null,
    scoreSheet: completed
      ? caseData.scorePoints.map((point, i) => ({
          point, marked: !!(options.marks ?? {})[i],
        }))
      : null,
    privateSection: completed && options.includePrivate
      ? {
          chat: state.privateChat.map((m) => ({ label: m.label, text: m.text })),
          files: caseData.agents
            .filter((a) => a.privateText)
            .map((a) => ({ label: a.label, filename: a.filename, text: a.privateText! })),
        }
      : null,
  };
}

const speakerLine = (t: ReportTurn) =>
  t.addressee && t.addressee !== t.speaker
    ? `${t.speaker} → ${t.addressee}`
    : t.speaker;

export function reportToMarkdown(r: TrialReport): string {
  const out: string[] = [];
  out.push(`# AI Court — ${r.caseName}`);
  if (r.inProgress) out.push(`\n**Trial in progress** — no verdict yet.`);
  out.push(`\nDate: ${r.date}  \nCalls used: ${r.callsUsed}`);
  out.push(`\n## Models used\n`);
  for (const m of r.modelsPerRole) out.push(`- ${m.role}: ${m.model}`);
  out.push(`\n## Cast\n`);
  for (const c of r.cast) out.push(`- ${c.label} (${c.role})${c.file ? ` — ${c.file}` : ""}`);
  out.push(`\n## Public record\n\n${r.publicRecord}`);
  out.push(`\n## Exhibits\n`);
  if (r.exhibits.length)
    for (const e of r.exhibits)
      out.push(`- ${e.id} — first mentioned by ${e.firstMentionedBy}, Day ${e.day}`);
  else out.push(`None mentioned yet.`);
  out.push(`\n## Transcript`);
  for (const d of r.transcriptByDay) {
    out.push(`\n### Day ${d.day}`);
    for (const t of d.turns)
      out.push(`\n**[${t.seq}] ${speakerLine(t)}** (${t.kind.replace(/_/g, " ")})\n\n${t.text}`);
  }
  if (r.verdict) {
    out.push(`\n## Verdict\n\n**${r.verdictLabel ?? ""}**` +
      (r.confidence ? ` — confidence ${r.confidence}/100` : "") +
      `\n\n${r.verdict}`);
  }
  if (r.errors.length) {
    out.push(`\n## Errors and failed attempts\n`);
    for (const e of r.errors) out.push(`- ${e}`);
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
    for (const m of r.privateSection.chat) out.push(`\n**${m.label}:** ${m.text}`);
    out.push(`\n### Private files`);
    for (const f of r.privateSection.files)
      out.push(`\n#### ${f.label}${f.filename ? ` (${f.filename})` : ""}\n\n${f.text}`);
  }
  return out.join("\n") + "\n";
}

export function reportToText(r: TrialReport): string {
  return reportToMarkdown(r)
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\*\*/g, "")
    .replace(/^- \[x\]/gm, "- [marked]")
    .replace(/^- \[ \]/gm, "- [not marked]");
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const paras = (s: string) =>
  s.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("");

/**
 * Standalone HTML with a print stylesheet. PDF route: open it and
 * use Print → Save as PDF (phone and Mac). System fonts keep Bangla
 * and other non-Latin scripts correct; @page adds page numbers.
 * Async + chunked so 500+ turns do not freeze the page.
 */
export async function reportToHtml(r: TrialReport): Promise<string> {
  const parts: string[] = [];
  parts.push(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI Court — ${esc(r.caseName)}</title>
<style>
  @page { margin: 18mm 16mm; @bottom-center { content: "AI Court — page " counter(page) " of " counter(pages); font-size: 9pt; color: #555; } }
  body { font-family: Georgia, "Times New Roman", "Noto Serif", "Noto Serif Bengali", serif;
    color: #171512; background: #fbf8f1; max-width: 760px; margin: 0 auto; padding: 24px 18px 48px; line-height: 1.55; }
  h1 { font-size: 26px; border-bottom: 2px solid #5b1a1a; padding-bottom: 8px; }
  h2 { font-size: 19px; color: #5b1a1a; margin-top: 28px; break-after: avoid; page-break-after: avoid; }
  h3 { font-size: 16px; margin-top: 22px; break-after: avoid; page-break-after: avoid; }
  .turn { break-inside: avoid; page-break-inside: avoid; margin: 14px 0; }
  .speaker { font-weight: bold; } .kind { color: #666; font-size: 12px; text-transform: capitalize; }
  table { border-collapse: collapse; } td, th { border-bottom: 1px solid #ddd2c2; padding: 4px 10px 4px 0; text-align: left; }
  .progress { font-weight: bold; color: #5b1a1a; }
  @media print { body { background: #fff; padding: 0; } .noprint { display: none; } }
</style></head><body>
<p class="noprint">To save as PDF: use your browser's Print, then “Save as PDF”.</p>
<h1>AI Court — ${esc(r.caseName)}</h1>
${r.inProgress ? `<p class="progress">Trial in progress — no verdict yet.</p>` : ""}
<p>Date: ${esc(r.date)} · Calls used: ${r.callsUsed}</p>
<h2>Models used</h2><table>${r.modelsPerRole.map((m) =>
  `<tr><td>${esc(m.role)}</td><td>${esc(m.model)}</td></tr>`).join("")}</table>
<h2>Cast</h2><table>${r.cast.map((c) =>
  `<tr><td>${esc(c.label)}</td><td>${esc(c.role)}</td><td>${esc(c.file ?? "no file")}</td></tr>`).join("")}</table>
<h2>Public record</h2>${paras(r.publicRecord)}
<h2>Exhibits</h2>${r.exhibits.length
  ? `<table><tr><th>ID</th><th>First mentioned by</th><th>Day</th></tr>${r.exhibits.map((e) =>
    `<tr><td>${esc(e.id)}</td><td>${esc(e.firstMentionedBy)}</td><td>${e.day}</td></tr>`).join("")}</table>`
  : "<p>None mentioned yet.</p>"}
<h2>Transcript</h2>`);
  let n = 0;
  for (const d of r.transcriptByDay) {
    parts.push(`<h3>Day ${d.day}</h3>`);
    for (const t of d.turns) {
      parts.push(`<div class="turn"><span class="speaker">[${t.seq}] ${esc(speakerLine(t))}</span>
        <span class="kind">${esc(t.kind.replace(/_/g, " "))}</span>${paras(t.text)}</div>`);
      if (++n % 100 === 0) await new Promise((res) => setTimeout(res, 0));
    }
  }
  if (r.verdict)
    parts.push(`<h2>Verdict</h2><p><b>${esc(r.verdictLabel ?? "")}</b>${
      r.confidence ? ` — confidence ${esc(r.confidence)}/100` : ""}</p>${paras(r.verdict)}`);
  if (r.errors.length)
    parts.push(`<h2>Errors and failed attempts</h2><ul>${
      r.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`);
  if (r.truth)
    parts.push(`<h2>The truth (revealed after the verdict)</h2>${
      r.truth.map((f) => `<h3>${esc(f.filename)}</h3>${paras(f.text)}`).join("")}`);
  if (r.scoreSheet) {
    const marked = r.scoreSheet.filter((s) => s.marked).length;
    parts.push(`<h2>Score sheet (${marked} of ${r.scoreSheet.length})</h2><ul>${
      r.scoreSheet.map((s) => `<li>${s.marked ? "☑" : "☐"} ${esc(s.point)}</li>`).join("")}</ul>`);
  }
  if (r.privateSection) {
    parts.push(`<h2>Private material (included at your request)</h2>
      <h3>Defense–Accused private consultation</h3>${
      r.privateSection.chat.map((m) =>
        `<div class="turn"><span class="speaker">${esc(m.label)}</span>${paras(m.text)}</div>`).join("")}
      <h3>Private files</h3>${
      r.privateSection.files.map((f) =>
        `<h3>${esc(f.label)}${f.filename ? ` (${esc(f.filename)})` : ""}</h3>${paras(f.text)}`).join("")}`);
  }
  parts.push(`</body></html>`);
  return parts.join("\n");
}

export function reportToJson(r: TrialReport): string {
  return JSON.stringify({ kind: "aicourt-report", version: 1, report: r }, null, 2);
}

/** Word .docx. The docx library is loaded only when this is called. */
export async function reportToDocx(r: TrialReport): Promise<Blob> {
  const { Document, Packer, Paragraph, HeadingLevel, TextRun } =
    await import("docx");
  const children: InstanceType<typeof Paragraph>[] = [];
  const h = (text: string, level: typeof HeadingLevel[keyof typeof HeadingLevel]) =>
    children.push(new Paragraph({ text, heading: level, keepNext: true }));
  const p = (text: string, bold = false) =>
    children.push(new Paragraph({ children: [new TextRun({ text, bold })] }));
  const body = (text: string) => {
    for (const para of text.split(/\n{2,}/)) p(para.replace(/\n/g, " "));
  };

  h(`AI Court — ${r.caseName}`, HeadingLevel.TITLE);
  if (r.inProgress) p("Trial in progress — no verdict yet.", true);
  p(`Date: ${r.date} · Calls used: ${r.callsUsed}`);
  h("Models used", HeadingLevel.HEADING_1);
  for (const m of r.modelsPerRole) p(`${m.role}: ${m.model}`);
  h("Cast", HeadingLevel.HEADING_1);
  for (const c of r.cast) p(`${c.label} (${c.role})${c.file ? ` — ${c.file}` : ""}`);
  h("Public record", HeadingLevel.HEADING_1);
  body(r.publicRecord);
  h("Exhibits", HeadingLevel.HEADING_1);
  if (r.exhibits.length)
    for (const e of r.exhibits)
      p(`${e.id} — first mentioned by ${e.firstMentionedBy}, Day ${e.day}`);
  else p("None mentioned yet.");
  h("Transcript", HeadingLevel.HEADING_1);
  let n = 0;
  for (const d of r.transcriptByDay) {
    h(`Day ${d.day}`, HeadingLevel.HEADING_2);
    for (const t of d.turns) {
      children.push(new Paragraph({
        keepNext: true,
        children: [new TextRun({
          text: `[${t.seq}] ${speakerLine(t)} (${t.kind.replace(/_/g, " ")})`,
          bold: true,
        })],
      }));
      body(t.text);
      if (++n % 100 === 0) await new Promise((res) => setTimeout(res, 0));
    }
  }
  if (r.verdict) {
    h("Verdict", HeadingLevel.HEADING_1);
    p(`${r.verdictLabel ?? ""}${r.confidence ? ` — confidence ${r.confidence}/100` : ""}`, true);
    body(r.verdict);
  }
  if (r.errors.length) {
    h("Errors and failed attempts", HeadingLevel.HEADING_1);
    for (const e of r.errors) p(e);
  }
  if (r.truth) {
    h("The truth (revealed after the verdict)", HeadingLevel.HEADING_1);
    for (const f of r.truth) { h(f.filename, HeadingLevel.HEADING_2); body(f.text); }
  }
  if (r.scoreSheet) {
    const marked = r.scoreSheet.filter((s) => s.marked).length;
    h(`Score sheet (${marked} of ${r.scoreSheet.length})`, HeadingLevel.HEADING_1);
    for (const s of r.scoreSheet) p(`${s.marked ? "☑" : "☐"} ${s.point}`);
  }
  if (r.privateSection) {
    h("Private material (included at your request)", HeadingLevel.HEADING_1);
    h("Defense–Accused private consultation", HeadingLevel.HEADING_2);
    for (const m of r.privateSection.chat) { p(m.label, true); body(m.text); }
    h("Private files", HeadingLevel.HEADING_2);
    for (const f of r.privateSection.files) {
      h(`${f.label}${f.filename ? ` (${f.filename})` : ""}`, HeadingLevel.HEADING_3);
      body(f.text);
    }
  }
  const doc = new Document({ sections: [{ children }] });
  return Packer.toBlob(doc);
}
