// AI Court — static, on-device only. No server, no account.
// The trial runs in this page; saving is browser storage on this device.
import "./style.css";
import JSZip from "jszip";
import { loadCaseZip, parseCaseFiles } from "./engine/zipLoader";
import { estimateCalls, estimateDays } from "./engine/plan";
import { TrialRunner, createMockModel } from "./engine/runner";
import { budgetForModel } from "./engine/messages";
import {
  DEFAULT_MODEL, MOCK_MODEL, createOpenRouterModel, listFreeModels,
  testConnection, type FreeModel,
} from "./engine/openrouter";
import {
  DEFAULT_GROQ_MODEL, GROQ_AUTO_ID, GROQ_AUTO_NAME, createFallbackModel,
  createGroqModel, groqModelId, groqPickerId, isGroqModel, listGroqModels, sortGroqModelIds,
  testGroqConnection, type GroqModel,
} from "./engine/groq";
import type { AttemptInfo, FailureInfo } from "./engine/types";
import type { ProgressInfo } from "./engine/runner";
import {
  deleteTrial, exportTrialJson, importTrialJson, listTrials, saveTrial,
  withTrialLock, type SavedTrial,
} from "./engine/storage";
import { SAMPLE_FILES } from "./sampleCase";
import {
  EXPORT_FORMATS, buildReport, reportToDocx, reportToHtml, reportToJson,
  reportToMarkdown, reportToText,
} from "./engine/report";
import type { CaseData, ModelFn, TrialSettings, TrialState } from "./engine/types";
import {
  CLERK_COLOR, agentColor, roleLabel, speakerName,
} from "./engine/speakerColors";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const KEY_STORE = "aicourt-key";
const GROQ_KEY_STORE = "aicourt-groq-key";
const GROQ_MODEL_STORE = "aicourt-groq-model";
const PROVIDER_STORE = "aicourt-provider";

let caseData: CaseData | null = null;
let models: Record<string, string> = {};
let freeModels: FreeModel[] = [{ id: DEFAULT_MODEL, name: "OpenRouter Free (auto)" },
  { id: MOCK_MODEL, name: "Mock (testing only — scripted, not AI)" }];
let groqModels: GroqModel[] = [];
const selectedProvider = (): "groq" | "openrouter" =>
  localStorage.getItem(PROVIDER_STORE) === "groq" ? "groq" : "openrouter";
const pickerModels = (provider = selectedProvider()): FreeModel[] =>
  provider === "groq"
    ? [{ id: GROQ_AUTO_ID, name: GROQ_AUTO_NAME }]
    : freeModels.filter((m) => !isGroqModel(m.id));
let runner: TrialRunner | null = null;
let trialId = "";
let marks: Record<string, boolean> = {};
let notices: string[] = [];
let running = false;
let activity: { label: string; provider: string; model: string; attempt: number;
  startedAt: number; privateConsultation: boolean } | null = null;
let activityTimer: number | undefined;
let renderedTurns = 0;
let renderedDay = 0;
let renderedCase = "";

document.body.innerHTML = `
<main>
  <div class="row"><h1 style="flex:1">AI Court</h1>
    <button class="quiet" id="theme" style="flex:0 0 auto">Dark</button></div>
  <p class="muted">A fictional trial, run entirely in this browser.</p>
  <nav class="screens" aria-label="Screens">
    <button data-screen="case" aria-current="page">Case</button>
    <button data-screen="court">Courtroom</button>
    <button data-screen="verdict">Verdict</button>
  </nav>
  <section id="screen-case">
    <h2>Case file</h2>
    <div class="drop" id="drop" tabindex="0" role="button" aria-label="Upload case ZIP">
      <p><b>Drop the case .zip here</b></p><p class="muted small">or</p>
      <button id="pick">Choose ZIP file</button>
      <input type="file" id="file" accept=".zip,application/zip" hidden>
    </div>
    <div class="row" style="margin-top:12px">
      <button class="quiet" id="sample">Use the sample case</button>
      <button class="quiet" id="template">Download template ZIP</button>
    </div>
    <details><summary>How to make the case ZIP</summary>
      <pre>my-case.zip
  00_README.txt        PUBLIC RECORD: paragraph
  prosecutor.txt
  defense.txt
  accused.txt
  police.txt
  complainant_1.txt    victim (add _2, _3...)
  witness_1_doctor.txt (add more witnesses...)
  day_releases.txt
  TRUTH_answer.txt     sealed until the verdict</pre>
      <p class="small">First line of each person file:
      <code>Your name and role: Babul Rahman, victim</code>, then only what
      that person knows. The Judge gets no file.</p>
      <pre>Day 1
Public: The charge is read.
Hear police
Day 2
Public: A new report is shown.
Hear doctor, neighbor and Babul
Day 3
Public: Final day.
Recall witnesses</pre>
    </details>
    <div id="caseMsg" role="status"></div>
    <div id="caseInfo"></div>
    <h2>Keys</h2>
    <p class="small muted">Your own keys stay on this device only and are sent
    only to their own provider. OpenRouter is tried first; if its models
    fail and a Groq key is saved, Groq is used automatically (announced on
    screen). Mock needs no key and is <b>testing only</b>: it is
    scripted, not AI, and does not decide the case. Use a real model
    for a real trial, where the AI argues from the evidence and the
    Judge decides who committed the act.</p>
    <h3>OpenRouter</h3>
    <div class="row">
      <input type="password" id="key" placeholder="sk-or-..." autocomplete="off"
        aria-label="OpenRouter API key">
      <button class="quiet" id="saveKey">Save key</button>
      <button class="quiet" id="forgetKey">Forget key</button>
    </div>
    <div class="row">
      <button class="quiet" id="testConn">Test OpenRouter connection</button>
    </div>
    <p class="small" id="keyMsg" role="status"></p>
    <h3>Groq (fallback)</h3>
    <div class="row">
      <input type="password" id="groqKey" placeholder="gsk_..." autocomplete="off"
        aria-label="Groq API key">
      <button class="quiet" id="saveGroqKey">Save key</button>
      <button class="quiet" id="forgetGroqKey">Forget key</button>
    </div>
    <label>Groq fallback model
      <select id="groqModel"></select></label>
    <label>Or type a Groq model id
      <input type="text" id="groqCustom" placeholder="llama-3.3-70b-versatile"
        aria-label="Custom Groq model id"></label>
    <div class="row">
      <button class="quiet" id="testGroqConn">Test Groq connection</button>
    </div>
    <p class="small" id="groqMsg" role="status"></p>
    <h2>Trial setup</h2>
    <div id="setup"><p class="muted">Load a case first.</p></div>
    <div id="saved"></div>
  </section>
  <section id="screen-court" hidden>
    <div class="topbar" id="topbar"><span>No trial yet.</span></div>
    <div id="activity" role="status" aria-live="polite"></div>
    <div id="courtMsg" role="status"></div>
    <div id="errorPanel"></div>
    <div id="exportCourt"></div>
    <section class="transcript" id="transcript" aria-live="polite" aria-label="Trial transcript"></section>
    <button class="quiet jump" id="jump" hidden>Jump to latest</button>
    <div class="controls"><div class="inner">
      <button id="startPause">Start</button>
      <button class="quiet" id="sheetBtn">Cast &amp; exhibits</button>
      <button class="quiet" id="download">Transcript</button>
    </div></div>
  </section>
  <section id="screen-verdict" hidden><div id="verdictBody">
    <p class="muted">No verdict yet.</p></div>
  </section>
</main>
<div class="scrim" id="scrim" hidden></div>
<aside class="sheet" id="sheet" hidden aria-label="Cast and exhibits">
  <div class="row"><h2 style="flex:1;margin:0">Cast &amp; exhibits</h2>
  <button class="quiet" id="sheetClose">Close</button></div>
  <div id="sheetBody"></div>
</aside>`;

function showScreen(name: string) {
  for (const s of ["case", "court", "verdict"]) {
    $(`screen-${s}`).hidden = s !== name;
    document.querySelector(`[data-screen="${s}"]`)
      ?.setAttribute("aria-current", s === name ? "page" : "false");
  }
  window.scrollTo(0, 0);
}
document.querySelectorAll("[data-screen]").forEach((b) =>
  b.addEventListener("click", () => showScreen((b as HTMLElement).dataset.screen!)));

$("theme").onclick = () => {
  const dark = document.documentElement.dataset.theme !== "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "";
  $("theme").textContent = dark ? "Light" : "Dark";
  localStorage.setItem("aicourt-theme", dark ? "dark" : "");
};
if (localStorage.getItem("aicourt-theme") === "dark") $("theme").click();

function download(url: string, name: string) {
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function setCase(c: CaseData) {
  caseData = c;
  const provider = selectedProvider();
  models = Object.fromEntries(c.agents.map((a) => [a.id,
    provider === "groq" ? GROQ_AUTO_ID : DEFAULT_MODEL]));
  $("caseMsg").innerHTML = `<p class="notice">Case loaded: <b>${esc(c.name)}</b></p>`;
  $("caseInfo").innerHTML = `
    <h3>Cast</h3>
    <table class="cast-table"><thead><tr><th>Person</th><th>Role</th><th>File</th></tr></thead>
    <tbody>${c.agents.map((a) => {
      const color = agentColor(a);
      return `<tr style="--speaker:${color.light};--speaker-dark:${color.dark}">` +
        `<td><span class="chip" aria-hidden="true"></span>` +
        `<span class="person-name">${esc(speakerName(a))}</span></td>` +
        `<td><span class="role-label">${esc(roleLabel(a.role))}</span></td>` +
        `<td class="muted">${esc(a.filename ?? "no file")}</td></tr>`;
    }).join("")}</tbody></table>
    <p class="small muted">Each person keeps their colour in the courtroom
    and in exports. Name and role are always written beside it.</p>
    <h3>File mapping</h3>
    <table>${c.mapping.map((m) => `<tr><td>${esc(m.filename)}</td>
      <td>${esc(m.goesTo)}</td></tr>`).join("")}</table>
    <h3>Days</h3>
    <table>${c.days.map((d) => `<tr><td>Day ${d.number}${d.recall ? " (recall)" : ""}</td>
      <td>${d.hear.length} to be heard</td></tr>`).join("")}</table>
    <details><summary>README (only you see this)</summary>
      <pre>${esc(c.readme)}</pre></details>
    <p class="small muted">The truth stays sealed until the verdict.</p>`;
  renderSetup();
}

async function loadFile(file: File) {
  try { setCase(await loadCaseZip(file)); }
  catch (e) {
    $("caseMsg").innerHTML =
      `<p class="error">${esc(e instanceof Error ? e.message : String(e))}</p>`;
  }
}
$("pick").onclick = () => $("file").click();
$("file").onchange = () => { const f = ($("file") as HTMLInputElement).files?.[0]; if (f) void loadFile(f); };
const drop = $("drop");
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
drop.ondragleave = () => drop.classList.remove("over");
drop.ondrop = (e) => {
  e.preventDefault(); drop.classList.remove("over");
  const f = e.dataTransfer?.files[0]; if (f) void loadFile(f);
};
drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") $("file").click(); };
$("sample").onclick = () => { try { setCase(parseCaseFiles(SAMPLE_FILES)); }
  catch (e) { $("caseMsg").innerHTML = `<p class="error">${esc(String(e))}</p>`; } };

$("template").onclick = async () => {
  const zip = new JSZip();
  const files: Record<string, string> = {
    "00_README.txt": "PUBLIC RECORD: A short public summary everyone may know.\n\nNotes for you only, after a blank line.",
    "prosecutor.txt": "Your name and role: Sara Khan, prosecutor\nYour goal and what you know...",
    "defense.txt": "Your name and role: Imran Ali, defense lawyer\nYour goal and what you know...",
    "accused.txt": "Your name and role: Daniel Rahman, accused\nWhat really happened to you...",
    "police.txt": "Your name and role: Inspector Roy, police investigator\nWhat you found...",
    "complainant_1.txt": "Your name and role: Babul Rahman, victim\nWhat happened to you...",
    "witness_1_doctor.txt": "Your name and role: Dr Rahman, doctor\nWhat you saw...",
    "witness_2_neighbor.txt": "Your name and role: Karim, neighbor\nWhat you heard...",
    "day_releases.txt": "Day 1\nPublic: The charge is read.\nHear police\nDay 2\nPublic: A new report is shown.\nHear doctor, neighbor and Babul\nDay 3\nPublic: Final day.\nRecall witnesses",
    "TRUTH_answer.txt": "The real truth...\nScore points:\n1. First point to mark\n2. Second point",
  };
  for (const [n, t] of Object.entries(files)) zip.file(n, t);
  download(URL.createObjectURL(await zip.generateAsync({ type: "blob" })),
    "ai-court-case-template.zip");
};

const keyInput = $<HTMLInputElement>("key");
keyInput.value = localStorage.getItem(KEY_STORE) ?? "";
$("keyMsg").textContent = keyInput.value ? "A key is saved on this device." : "";
$("saveKey").onclick = () => {
  localStorage.setItem(KEY_STORE, keyInput.value.trim());
  $("keyMsg").textContent = "Key saved on this device.";
};
$("forgetKey").onclick = () => {
  localStorage.removeItem(KEY_STORE); keyInput.value = "";
  $("keyMsg").textContent = "Key forgotten on this device.";
};

const groqKeyInput = $<HTMLInputElement>("groqKey");
groqKeyInput.value = localStorage.getItem(GROQ_KEY_STORE) ?? "";
$("groqMsg").textContent = groqKeyInput.value
  ? "A Groq key is saved on this device. Groq fallback is on." : "";
function groqFallbackId(): string {
  const custom = ($("groqCustom") as HTMLInputElement).value.trim();
  if (custom) return groqModelId(custom);
  const sel = $("groqModel") as HTMLSelectElement;
  const v = groqModelId(sel.value || "auto");
  return !v || v === "auto" ? DEFAULT_GROQ_MODEL : v;
}
function renderGroqModels() {
  const sel = $("groqModel") as HTMLSelectElement;
  const saved = localStorage.getItem(GROQ_MODEL_STORE) ?? "auto";
  sel.innerHTML = `<option value="${GROQ_AUTO_ID}" selected>${GROQ_AUTO_NAME}</option>`;
}
async function refreshGroqModels() {
  groqModels = await listGroqModels(
    localStorage.getItem(GROQ_KEY_STORE) ?? groqKeyInput.value.trim()
  ).catch(() => groqModels);
  renderGroqModels();
  if (caseData) renderSetup();
}
$("groqModel").onchange = () => {
  localStorage.setItem(GROQ_MODEL_STORE, groqFallbackId());
};
$("groqCustom").onchange = () => {
  const v = groqFallbackId();
  localStorage.setItem(GROQ_MODEL_STORE, v);
  if (v && !groqModels.some((m) => groqModelId(m.id) === v)) {
    groqModels = [...groqModels, { id: groqPickerId(v), name: `Groq: ${v}` }];
    renderGroqModels();
    if (caseData) renderSetup();
  }
};
$("saveGroqKey").onclick = () => {
  localStorage.setItem(GROQ_KEY_STORE, groqKeyInput.value.trim());
  $("groqMsg").textContent =
    "Groq key saved on this device. Groq fallback is on.";
  void refreshGroqModels();
};
$("forgetGroqKey").onclick = () => {
  localStorage.removeItem(GROQ_KEY_STORE); groqKeyInput.value = "";
  $("groqMsg").textContent = "Groq key forgotten. Groq fallback is off.";
  void refreshGroqModels();
};

function settings(): TrialSettings {
  const langSel = ($("courtLanguage") as HTMLSelectElement)?.value ?? "auto";
  const custom = ($("courtLanguageCustom") as HTMLInputElement)?.value.trim();
  return {
    mode: ($("mode") as HTMLSelectElement)?.value === "full" ? "full"
      : ($("mode") as HTMLSelectElement)?.value === "standard" ? "standard" : "short",
    objections: ($("optObjections") as HTMLInputElement)?.checked ?? false,
    judgeQuestions: ($("optJudgeQ") as HTMLInputElement)?.checked ?? false,
    courtLanguage: langSel === "custom" ? (custom || "auto") : langSel,
  };
}
function renderSetup() {
  if (!caseData) return;
  const provider = selectedProvider();
  const opts = (sel: string) => pickerModels(provider).map((m) =>
    `<option value="${esc(m.id)}" ${m.id === sel ? "selected" : ""}>${esc(m.name)}</option>`).join("");
  const allGroq = caseData.agents.every((a) => isGroqModel(models[a.id] ?? ""));
  const allOr = caseData.agents.every((a) => !isGroqModel(models[a.id] ?? "")
    && models[a.id] !== MOCK_MODEL);
  $("setup").innerHTML = `
    <h3>Provider for all roles</h3>
    <div class="row" role="radiogroup" aria-label="Provider for all roles">
      <button id="providerOr" aria-checked="${allOr}"
        class="${allOr ? "" : "quiet"}">Use OpenRouter free models for all roles</button>
      <button id="providerGroq" aria-checked="${allGroq}"
        class="${allGroq ? "" : "quiet"}">Use Groq free models for all roles</button>
    </div>
    <p class="small muted">If Groq is chosen for all roles, fallback stays
    Groq only: other Groq free models are tried automatically on limits,
    and OpenRouter is never called. If OpenRouter is chosen for all roles,
    Groq is the automatic fallback if its key is saved. You can still
    override any single role below.</p>
    <p class="small" id="roleProviders"></p>
    <label>Model for all roles
      <select id="allModels">${opts(provider === "groq" ? GROQ_AUTO_ID : DEFAULT_MODEL)}</select></label>
    ${caseData.agents.map((a) => `<label>${esc(a.label)}
      <select data-agent="${esc(a.id)}">${opts(models[a.id] ?? (provider === "groq" ? GROQ_AUTO_ID : DEFAULT_MODEL))}</select></label>`).join("")}
    <label>Trial length
      <select id="mode">
        <option value="short">Short — 1 question per side per person</option>
        <option value="standard" selected>Standard — 2 questions per side (follow-up)</option>
        <option value="full">Full — up to 6 questions per side</option>
      </select></label>
    <label>Court language
      <select id="courtLanguage">
        <option value="auto">Auto (match the case)</option>
        <option value="English">English</option>
        <option value="Bangla">Bangla</option>
        <option value="custom">Other…</option>
      </select></label>
    <label>Other language
      <input type="text" id="courtLanguageCustom" placeholder="e.g. Hindi"></label>
    <label class="check"><input type="checkbox" id="optObjections">
      <span>Objections and Judge rulings</span></label>
    <label class="check"><input type="checkbox" id="optJudgeQ">
      <span>Judge clarifying questions</span></label>
    <p class="notice" id="estimate"></p>
    <button id="begin">Begin the trial</button>`;
  const update = () => {
    const base = settings();
    const lines = (["short", "standard", "full"] as const).map((mode) => {
      const calls = estimateCalls(caseData!, { ...base, mode });
      const days = estimateDays(calls);
      return `${mode[0]!.toUpperCase() + mode.slice(1)}: about ${calls} calls, ` +
        `about ${days} day${days > 1 ? "s" : ""} at 50/day`;
    });
    $("estimate").textContent = lines.join(" · ") +
      `. Failed calls may also try Groq if its key is saved. Mock (testing only, scripted) is free and instant.`;
  };
  const roleSummary = () => {
    if (provider === "groq") {
      $("roleProviders").innerHTML =
        `All roles: <b>${GROQ_AUTO_NAME}</b>`;
      return;
    }
    $("roleProviders").innerHTML = caseData!.agents.map((a) => {
      const m = models[a.id] ?? DEFAULT_MODEL;
      const who = m === MOCK_MODEL ? "Mock (testing only)"
        : m === GROQ_AUTO_ID ? GROQ_AUTO_NAME
        : isGroqModel(m) ? `Groq ${groqModelId(m)}` : `OpenRouter ${m}`;
      return `${esc(a.label)}: <b>${esc(who)}</b>`;
    }).join(" · ");
  };
  const applyProvider = (provider: "openrouter" | "groq") => {
    localStorage.setItem(PROVIDER_STORE, provider);
    const value = provider === "groq" ? GROQ_AUTO_ID : DEFAULT_MODEL;
    for (const a of caseData!.agents) models[a.id] = value;
    renderSetup();
  };
  $("providerOr").onclick = () => applyProvider("openrouter");
  $("providerGroq").onclick = () => applyProvider("groq");
  roleSummary();
  $("allModels").onchange = () => {
    const v = ($("allModels") as HTMLSelectElement).value;
    document.querySelectorAll<HTMLSelectElement>("[data-agent]").forEach((s) => {
      s.value = v; models[s.dataset.agent!] = v;
    });
    roleSummary();
  };
  document.querySelectorAll<HTMLSelectElement>("[data-agent]").forEach((s) =>
    s.onchange = () => { models[s.dataset.agent!] = s.value; roleSummary(); });
  for (const id of ["mode", "optObjections", "optJudgeQ"]) $(id).onchange = update;
  update();
  $("begin").onclick = () => void begin();
}

function modelFn(): ModelFn {
  const mock = createMockModel();
  let real: ModelFn | null = null;
  let realSignature = "";
  return (req) => {
    if (models[req.agent.id] === MOCK_MODEL) return mock(req);
    const orKey = localStorage.getItem(KEY_STORE) ?? keyInput.value.trim();
    const groqKey = localStorage.getItem(GROQ_KEY_STORE) ?? groqKeyInput.value.trim();
    const groqFallback = groqFallbackId();
    const allGroq = !!caseData && caseData.agents.every((a) =>
      models[a.id] === MOCK_MODEL || isGroqModel(models[a.id] ?? ""));
    const signature = `${orKey ? "or" : "-"}|${groqKey ? "gq" : "-"}|${groqFallback}|${allGroq ? "lock" : "-"}`;
    if (!real || signature !== realSignature) {
      realSignature = signature;
      const notice = (m: string) => { notices.push(m); renderCourt(); };
      const groqFallbacks = sortGroqModelIds(
        [groqFallback, ...groqModels.map((m) => m.id)]);
      real = createFallbackModel({
        openRouter: orKey ? createOpenRouterModel({
          apiKey: orKey, models,
          fallbacks: [DEFAULT_MODEL,
            ...freeModels.map((m) => m.id).filter((id) => id.endsWith(":free"))],
          onNotice: notice,
        }) : null,
        groq: groqKey ? createGroqModel({
          apiKey: groqKey, models, fallbacks: groqFallbacks, onNotice: notice,
          // Groq-for-all: rotate through other Groq free models on limits.
          maxModelsPerTurn: allGroq ? 6 : undefined,
        }) : null,
        models, groqFallbackModel: groqFallback, onNotice: notice,
        // Groq-for-all: never call OpenRouter.
        providerLock: allGroq ? "groq" : null,
      });
    }
    return real(req);
  };
}

function renderActivity() {
  const el = document.getElementById("activity");
  if (!el) return;
  if (!activity || !running) { el.innerHTML = ""; return; }
  const secs = Math.max(0, Math.floor((Date.now() - activity.startedAt) / 1000));
  el.innerHTML = activity.privateConsultation
    ? `<p class="notice">Private consultation in progress — ${esc(activity.label)} ` +
      `(${esc(activity.provider)} ${esc(activity.model)}, attempt ${activity.attempt}) · ${secs}s waiting. ` +
      `Its text is never shown.</p>`
    : `<p class="notice">Working: ${esc(activity.label)} is speaking via ` +
      `${esc(activity.provider)} ${esc(activity.model)}, attempt ${activity.attempt} · ${secs}s waiting…</p>`;
}
function startActivityTimer() {
  window.clearInterval(activityTimer);
  activityTimer = window.setInterval(renderActivity, 500);
}
const budgetForAgent = (agent: { id: string }) => {
  const chosen = models[agent.id] ?? DEFAULT_MODEL;
  if (chosen === MOCK_MODEL) return budgetForModel("mock");
  if (isGroqModel(chosen)) {
    const ctx = groqModels.find((m) => groqModelId(m.id) === groqModelId(chosen))?.contextLength;
    return budgetForModel("groq", ctx);
  }
  const ctx = freeModels.find((m) => m.id === chosen)?.contextLength;
  return budgetForModel("openrouter", ctx);
};
const runnerCallbacks = {
  budgetForAgent,
  onProgress: (info: ProgressInfo) => {
    const chosen = models[info.agentId] ?? DEFAULT_MODEL;
    activity = { label: info.agentLabel,
      provider: isGroqModel(chosen) ? "Groq" : "OpenRouter",
      model: groqModelId(chosen),
      attempt: 1, startedAt: info.startedAt,
      privateConsultation: info.privateConsultation };
    renderActivity(); renderCourt();
  },
  onAttempt: (info: AttemptInfo) => {
    activity = { label: info.agentLabel, provider: info.provider, model: info.model,
      attempt: info.attempt, startedAt: info.startedAt,
      privateConsultation: activity?.privateConsultation ?? false };
    renderActivity(); renderCourt();
  },
  onNotice: (message: string) => { notices.push(message); renderCourt(); },
  onFailure: (info: FailureInfo) => {
    notices.push(`${info.agentLabel} — ${info.provider} ${info.model}, attempt ${info.attempt} failed` +
      `${info.status ? ` (error ${info.status})` : ""}: ${info.message}`);
    renderCourt();
  },
};

async function persist() {
  if (!caseData || !runner) return;
  await saveTrial({ id: trialId, savedAt: Date.now(), caseData,
    settings: runner.state.settings, models, state: runner.state, marks });
}

async function begin(saved?: SavedTrial) {
  try {
    if (saved) {
      caseData = saved.caseData; marks = saved.marks ?? {};
      trialId = saved.id;
      setCase(caseData); models = saved.models;
      runner = new TrialRunner(caseData, saved.settings, modelFn(),
        { state: saved.state, ...runnerCallbacks,
          onTurn: () => { void persist(); renderCourt(); } });
    } else {
      if (!caseData) return;
      trialId = `trial-${Date.now()}`;
      marks = {}; notices = [];
      runner = new TrialRunner(caseData, settings(), modelFn(),
        { ...runnerCallbacks,
          onTurn: () => { void persist(); renderCourt(); } });
      await persist();
    }
    showScreen("court");
    renderCourt();
    if (runner.state.status === "completed") { renderVerdict(); showScreen("verdict"); }
    else void runTrial(); // Begin starts the courtroom at once
  } catch (e) {
    $("caseMsg").innerHTML =
      `<p class="error">${esc(e instanceof Error ? e.message : String(e))}</p>`;
  }
}

async function runTrial() {
  if (!runner) {
    notices.push("No trial is loaded yet. Load a case and press Begin the trial.");
    renderCourt(); return;
  }
  if (running) return;
  if (runner.state.status === "error") runner.state.status = "paused";
  running = true; startActivityTimer(); renderCourt(); renderActivity();
  try {
    await withTrialLock(async () => { await runner!.run(); }, {
      onBusy: () => {
        notices.push("Another tab is running this trial. Waiting a moment; " +
          "if it does not free up, this tab will continue on its own.");
        renderCourt();
      },
    });
  } catch (e) {
    notices.push(`The trial could not run: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    running = false; activity = null;
    window.clearInterval(activityTimer);
    try { await persist(); } catch { /* saving must not hide the trial */ }
    renderCourt(); renderActivity(); void renderSaved();
    if (runner.state.status === "completed") { renderVerdict(); showScreen("verdict"); }
  }
}
$("startPause").onclick = () => {
  if (!runner) {
    $("courtMsg").innerHTML =
      `<p class="error">No trial is loaded yet. Go to Case, load a case, ` +
      `then press Begin the trial.</p>`;
    return;
  }
  if (running) { runner.pause(); return; } // aborts request/waits now
  void runTrial();
};
$("testConn").onclick = async () => {
  const sel = document.getElementById("allModels") as HTMLSelectElement | null;
  const picked = sel?.value ?? DEFAULT_MODEL;
  const model = isGroqModel(picked) ? DEFAULT_MODEL : picked;
  const key = localStorage.getItem(KEY_STORE) ?? keyInput.value.trim();
  $("keyMsg").textContent = `Testing OpenRouter ${model}…`;
  const r = await testConnection(key, model);
  $("keyMsg").textContent =
    `${r.ok ? "OK" : "Failed"}${r.status ? ` (error ${r.status})` : ""}: ${r.message}`;
};
$("testGroqConn").onclick = async () => {
  const model = groqFallbackId();
  const key = localStorage.getItem(GROQ_KEY_STORE) ?? groqKeyInput.value.trim();
  $("groqMsg").textContent = `Testing Groq ${model}…`;
  const r = await testGroqConnection(key, model);
  $("groqMsg").textContent =
    `${r.ok ? "OK" : "Failed"}${r.status ? ` (error ${r.status})` : ""}: ${r.message}`;
};

function nearBottom() {
  return window.innerHeight + window.scrollY > document.body.scrollHeight - 240;
}
function renderCourt() {
  const st: TrialState | undefined = runner?.state;
  $("startPause").textContent = running ? "Pause"
    : st?.status === "completed" ? "Verdict delivered"
    : st && st.turns.length ? "Resume" : "Start";
  ($("startPause") as HTMLButtonElement).disabled = !st || st.status === "completed";
  if (!st || !caseData) return;
  const last = st.turns[st.turns.length - 1];
  $("topbar").innerHTML =
    `<span><b>${esc(caseData.name)}</b></span>
     <span>Day ${last?.day ?? 1} of ${caseData.days.length}</span>
     <span>${running && activity ? "Speaking: " + esc(activity.label) : esc(st.status)}</span>
     <span>${st.turns.length} turns · ${st.callsUsed} calls</span>`;
  $("courtMsg").innerHTML =
    notices.slice(-6).map((n) => `<p class="notice">${esc(n)}</p>`).join("");
  const panel = $("errorPanel");
  if (st.error && !running) {
    const agentId = st.errorAgentId ?? "";
    const agent = caseData.agents.find((a) => a.id === agentId);
    panel.innerHTML = `
      <p class="error">${esc(st.error)}</p>
      <div class="row">
        <button id="retryTurn">Retry this turn</button>
        ${st.errorKind === "privacy"
          ? `<button class="quiet" id="privacyRetry">Retry without privacy rule (this turn only)</button>` : ""}
      </div>
      <label>Change model${agent ? ` for ${esc(agent.label)}` : ""}
        <select id="changeModel">${pickerModels().map((m) =>
          `<option value="${esc(m.id)}" ${m.id === models[agentId] ? "selected" : ""}>${esc(m.name)}</option>`).join("")}
        </select></label>
      <button class="quiet" id="applyModel">Use this model and retry</button>`;
    $("retryTurn").onclick = () => void runTrial();
    const pr = document.getElementById("privacyRetry");
    if (pr) pr.onclick = () => {
      if (runner) runner.privacyRelaxedOnce = true;
      notices.push("You chose to retry this one turn without the privacy rule. It stays on for every other turn.");
      void runTrial();
    };
    $("applyModel").onclick = () => {
      const v = ($("changeModel") as HTMLSelectElement).value;
      if (agentId) models[agentId] = v;
      notices.push(`Model changed to ${v}. Retrying this turn.`);
      void runTrial();
    };
  } else panel.innerHTML = "";
  const exportEl = $("exportCourt");
  const exportKey = st.status === "completed" ? "done" : "live";
  if (exportEl.dataset.key !== exportKey) {
    exportEl.dataset.key = exportKey;
    exportEl.innerHTML = exportPanelHtml("court");
    wireExport("court");
  }
  const stick = nearBottom();
  const transcriptEl = $("transcript");
  const turnHtml = (t: (typeof st.turns)[number], prevDay: number) => {
    const head = t.day !== prevDay ? `<h3 class="dayhead">Day ${t.day}</h3>` : "";
    const agent = caseData!.agents.find((a) => a.id === t.agentId);
    const target = caseData!.agents.find((a) => a.id === t.targetId);
    const color = agent ? agentColor(agent) : CLERK_COLOR;
    const name = agent ? speakerName(agent) : t.label;
    const to = target && target.id !== t.agentId
      ? `<span class="addressee">\u2192 ${esc(speakerName(target))} ` +
        `<span class="to-role">(${esc(roleLabel(target.role))})</span></span>`
      : t.targetLabel && t.targetLabel !== t.label
        ? `<span class="addressee">\u2192 ${esc(t.targetLabel)}</span>` : "";
    return `${head}<article class="turn role-${t.role}${t.kind === "verdict" ? " verdict" : ""}"
      data-role="${t.role}"${t.agentId ? ` data-speaker-id="${esc(t.agentId)}"` : ""}
      style="--speaker:${color.light};--speaker-dark:${color.dark}">
      <header class="who">
        <span class="chip" aria-hidden="true"></span><span class="speaker">${esc(name)}</span>
        ${name === roleLabel(t.role) ? "" : `<span class="role-label">${esc(roleLabel(t.role))}</span>`}${to}
        <span class="seq">Day ${t.day} \u00b7 No. ${t.seq}</span>
        <span class="kind">${esc(t.kind.replace(/_/g, " "))}</span>
      </header>
      <div class="words"><p>${esc(t.text)}</p>${t.unsupported?.length ? `<p class="unsupported">[Unsupported: exhibit ${esc(t.unsupported.join(", "))} is not in this case.]</p>` : ""}</div></article>`;
  };
  // Append-only: re-rendering 500 turns each turn janks the phone.
  if (renderedCase !== caseData.name || st.turns.length < renderedTurns) {
    renderedCase = caseData.name; renderedTurns = 0; renderedDay = 0;
    transcriptEl.innerHTML = "";
  }
  if (!st.turns.length) {
    if (renderedTurns !== -1) {
      transcriptEl.innerHTML = `<p class="muted">Press Start. The court will sit.</p>`;
      renderedTurns = -1;
    }
  } else {
    if (renderedTurns === -1) { transcriptEl.innerHTML = ""; renderedTurns = 0; }
    if (st.turns.length > renderedTurns) {
      let html = "";
      for (let i = renderedTurns; i < st.turns.length; i++) {
        html += turnHtml(st.turns[i]!, renderedDay);
        renderedDay = st.turns[i]!.day;
      }
      transcriptEl.insertAdjacentHTML("beforeend", html);
      renderedTurns = st.turns.length;
    }
  }
  if (stick) window.scrollTo(0, document.body.scrollHeight);
  $("jump").hidden = stick;
  const exhibits = new Map<string, string>();
  const scanEx = (text: string, day: number) => {
    for (const sentence of text.split(/(?<=[.!?।…])\s+/))
      for (const m of sentence.matchAll(/\b(E\d+)\b/g))
        if (!exhibits.has(m[1]!)) exhibits.set(m[1]!, `${sentence.trim()} (Day ${day})`);
  };
  scanEx(caseData.publicRecordStart, 1);
  for (const d of caseData.days) d.releases.forEach((r) => scanEx(r, d.number));
  $("sheetBody").innerHTML = `
    <h3>Cast</h3>
    <table class="cast-table"><thead><tr><th>Person</th><th>Role</th></tr></thead>
    <tbody>${caseData.agents.map((a) => {
      const color = agentColor(a);
      return `<tr style="--speaker:${color.light};--speaker-dark:${color.dark}">` +
        `<td><span class="chip" aria-hidden="true"></span>` +
        `<span class="person-name">${esc(speakerName(a))}</span></td>` +
        `<td><span class="role-label">${esc(roleLabel(a.role))}</span></td></tr>`;
    }).join("")}</tbody></table>
    <p class="small muted">Colours match the transcript and exports.</p>
    <h3>Exhibits in the record</h3>
    ${exhibits.size ? `<table>${[...exhibits].map(([id, when]) =>
      `<tr><td>${id}</td><td>${esc(when)}</td></tr>`).join("")}</table>`
      : `<p class="muted">None yet.</p>`}`;
}
window.addEventListener("scroll", () => { $("jump").hidden = nearBottom(); });
$("jump").onclick = () => window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
$("sheetBtn").onclick = () => { $("sheet").hidden = false; $("scrim").hidden = false; };
const closeSheet = () => { $("sheet").hidden = true; $("scrim").hidden = true; };
$("sheetClose").onclick = closeSheet;
$("scrim").onclick = closeSheet;

$("download").onclick = () => {
  if (!runner || !caseData) {
    $("courtMsg").innerHTML =
      `<p class="error">No trial yet — nothing to export.</p>`;
    return;
  }
  const chooser = document.getElementById("courtChooser");
  const btn = document.getElementById("courtExportBtn");
  if (chooser) { chooser.hidden = false; btn?.setAttribute("aria-expanded", "true"); }
  document.getElementById("exportCourt")?.scrollIntoView({ behavior: "smooth" });
};


function exportPanelHtml(idPrefix: string): string {
  const done = runner?.state.status === "completed";
  return `<div class="export-box">
    <button id="${idPrefix}ExportBtn" aria-expanded="false">Export transcript</button>
    <div id="${idPrefix}Chooser" hidden>
      <p class="small"><b>Which format do you want?</b></p>
      <div class="row">
        ${EXPORT_FORMATS.map((f) =>
          `<button class="quiet" data-export="${idPrefix}:${f.id}">${f.label}</button>`).join("")}
      </div>
      <label class="check"><input type="checkbox" id="${idPrefix}Private" ${done ? "" : "disabled"}>
        <span>Include private Defense–Accused chat and private files
        ${done ? "(off by default)" : "— available only after the verdict"}</span></label>
      ${done ? "" : `<p class="small muted">A report made now is marked
        “Trial in progress” and contains no truth.</p>`}
    </div>
    <p class="small" id="${idPrefix}ExportMsg" role="status"></p>
  </div>`;
}
function wireExport(idPrefix: string) {
  const btn = document.getElementById(`${idPrefix}ExportBtn`);
  const chooser = document.getElementById(`${idPrefix}Chooser`);
  if (btn && chooser) btn.onclick = () => {
    chooser.hidden = !chooser.hidden;
    btn.setAttribute("aria-expanded", String(!chooser.hidden));
  };
  document.querySelectorAll<HTMLButtonElement>(`[data-export^="${idPrefix}:"]`)
    .forEach((b) => b.onclick = () => void doExport(idPrefix, b.dataset.export!.split(":")[1]!));
}
async function doExport(idPrefix: string, format: string) {
  if (!runner || !caseData) return;
  const msg = document.getElementById(`${idPrefix}ExportMsg`);
  const includePrivate =
    (document.getElementById(`${idPrefix}Private`) as HTMLInputElement | null)?.checked ?? false;
  const report = buildReport(caseData, runner.state,
    { includePrivate, marks });
  const base = `ai-court-${caseData.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-report`;
  try {
    if (msg) msg.textContent = "Building report…";
    if (format === "md")
      download(URL.createObjectURL(new Blob([reportToMarkdown(report)],
        { type: "text/markdown" })), `${base}.md`);
    else if (format === "txt")
      download(URL.createObjectURL(new Blob([reportToText(report)],
        { type: "text/plain" })), `${base}.txt`);
    else if (format === "json")
      download(URL.createObjectURL(new Blob([reportToJson(report)],
        { type: "application/json" })), `${base}.json`);
    else if (format === "docx")
      download(URL.createObjectURL(await reportToDocx(report)), `${base}.docx`);
    else { // html + pdf (print / Save as PDF)
      const html = await reportToHtml(report);
      if (format === "html") {
        download(URL.createObjectURL(new Blob([html], { type: "text/html" })),
          `${base}.html`);
      } else {
        const w = window.open("", "_blank");
        if (!w) {
          download(URL.createObjectURL(new Blob([html], { type: "text/html" })),
            `${base}.html`);
          if (msg) msg.textContent =
            "Popup blocked — HTML report downloaded instead. Open it and Print → Save as PDF.";
          return;
        }
        w.document.write(html); w.document.close();
        w.focus();
        setTimeout(() => w.print(), 400);
      }
    }
    if (msg) msg.textContent = "Report ready.";
  } catch (e) {
    if (msg) msg.textContent =
      `Export failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

function renderVerdict() {
  if (!runner || !caseData) return;
  const st = runner.state;
  const conf = st.verdict?.match(/confidence\s*:\s*(\d+)/i)?.[1];
  $("verdictBody").innerHTML = `
    <h2>Verdict</h2>
    <p class="verdict-big">${esc(st.verdictLabel ?? "—")}</p>
    ${conf ? `<p class="muted">Judge's confidence: ${esc(conf)} / 100</p>` : ""}
    <div class="transcript">${(() => {
      const judge = caseData.agents.find((a) => a.role === "judge");
      const color = judge ? agentColor(judge) : CLERK_COLOR;
      return `<article class="turn role-judge verdict" data-role="judge"
        style="--speaker:${color.light};--speaker-dark:${color.dark}">
        <header class="who"><span class="chip" aria-hidden="true"></span>` +
        `<span class="speaker">${esc(judge ? speakerName(judge) : "Judge")}</span> ` +
        `${judge && speakerName(judge) !== "Judge" ? `<span class="role-label">Judge</span> ` : ""}<span class="kind">verdict</span></header>
        <div class="words"><p>${esc(st.verdict ?? "")}</p></div></article>`;
    })()}</div>
    <h2>The truth</h2>
    ${caseData.truthFiles.map((f) => `<pre>${esc(f.text)}</pre>`).join("")}
    <h2>Score sheet</h2>
    <div class="score">${caseData.scorePoints.map((p, i) => `
      <label class="check"><input type="checkbox" data-mark="${i}" ${marks[i] ? "checked" : ""}>
      <span>${esc(p)}</span></label>`).join("") ||
      `<p class="muted">No score points in the truth file.</p>`}</div>
    <p id="scoreTotal"></p>
    ${exportPanelHtml("verdict")}
    <div class="row">
      <button class="quiet" id="again">Run this case again</button>
      <button class="quiet" id="exportTrial">Export trial file</button>
    </div>
    <div id="past"></div>`;
  const total = () => {
    const n = caseData!.scorePoints.filter((_, i) => marks[i]).length;
    $("scoreTotal").textContent = `Score: ${n} of ${caseData!.scorePoints.length}`;
  };
  document.querySelectorAll<HTMLInputElement>("[data-mark]").forEach((c) =>
    c.onchange = () => { marks[c.dataset.mark!] = c.checked; total(); void persist(); });
  total();
  wireExport("verdict");
  $("again").onclick = () => { showScreen("case"); renderSetup(); };
  $("exportTrial").onclick = async () => {
    await persist();
    const saved = (await listTrials()).find((t) => t.id === trialId);
    if (saved) download(URL.createObjectURL(
      new Blob([exportTrialJson(saved)], { type: "application/json" })), "ai-court-trial.json");
  };
  void renderPast();
}

async function renderPast() {
  const el = document.getElementById("past");
  if (!el) return;
  const trials = await listTrials().catch(() => []);
  el.innerHTML = `<h2>Past trials on this device</h2>` +
    (trials.length ? `<table><tr><th>Case</th><th>Verdict</th><th>Score</th><th>When</th></tr>
      ${trials.map((t) => `<tr><td>${esc(t.caseData.name)}</td>
        <td>${esc(t.state.verdictLabel ?? t.state.status)}</td>
        <td>${Object.values(t.marks ?? {}).filter(Boolean).length}/${t.caseData.scorePoints.length}</td>
        <td>${new Date(t.savedAt).toLocaleDateString()}</td></tr>`).join("")}</table>`
      : `<p class="muted">None yet.</p>`);
}

async function renderSaved() {
  const trials = await listTrials().catch(() => [] as SavedTrial[]);
  $("saved").innerHTML = `
    <h2>Saved on this device</h2>
    ${trials.length ? trials.map((t) => `
      <div class="row" style="border-bottom:1px solid var(--line);padding:8px 0">
      <span><b>${esc(t.caseData.name)}</b><br>
      <span class="muted small">${esc(t.state.status)} · ${t.state.turns.length} turns ·
      ${new Date(t.savedAt).toLocaleString()}</span></span>
      <button class="quiet" data-resume="${esc(t.id)}">Resume</button>
      <button class="quiet" data-delete="${esc(t.id)}">Delete</button></div>`).join("")
      : `<p class="muted">No saved trials yet.</p>`}
    <label>Import a trial file
      <input type="file" id="importFile" accept=".json,application/json"></label>`;
  document.querySelectorAll<HTMLButtonElement>("[data-resume]").forEach((b) =>
    b.onclick = () => { const t = trials.find((x) => x.id === b.dataset.resume); if (t) void begin(t); });
  document.querySelectorAll<HTMLButtonElement>("[data-delete]").forEach((b) =>
    b.onclick = async () => { await deleteTrial(b.dataset.delete!); void renderSaved(); });
  const imp = $("importFile") as HTMLInputElement;
  imp.onchange = async () => {
    const f = imp.files?.[0]; if (!f) return;
    try {
      const t = importTrialJson(await f.text());
      await saveTrial(t); void renderSaved();
      $("caseMsg").innerHTML = `<p class="notice">Trial imported: ${esc(t.caseData.name)}</p>`;
    } catch (e) {
      $("caseMsg").innerHTML =
        `<p class="error">${esc(e instanceof Error ? e.message : String(e))}</p>`;
    }
  };
}

void (async () => {
  freeModels = await listFreeModels().catch(() => freeModels);
  await refreshGroqModels();
  if (caseData) renderSetup();
  await renderSaved();
})();
