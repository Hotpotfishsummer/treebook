#!/usr/bin/env node
// harness-worker: the "active" wake adapter for 树书.
//
// The scaffold never calls a model. This runner watches the job queue and,
// when a book has queued jobs, spawns your existing agent harness (dsh
// headless by default) with a minimal glue prompt telling it to loop
// task_next -> write -> node_commit for that book. All writing intelligence
// stays in the harness.
//
// Workspace layout (so generation is visible inside dsh):
//
// $TREEBOOK_WORKSPACE_ROOT/ 树书大工作区 (default
// AGENTS.md ~/dsh-workspace/projects/treebook)
// books/
// <书名slug>-<id后6位>/ 每本书一个小文件夹
// AGENTS.md 本书约定（bookId/模型/流程）
// notes/ harness 可自由使用的草稿区
//
// The harness is spawned with cwd = the book folder, so dsh records the
// session under that workspace; the runner also registers the big workspace
// and the book folder in dsh's workspace registry (storages/workspace.json)
// and attaches the new session id, so both show up in the dsh sidebar.
// Set TREEBOOK_WORKSPACE_ROOT="" to disable all of this.
//
// Model selection, in order:
// 1. Per book: writerModel set in the reader's 设定 tab. The runner turns
// it into a dsh --patch overlay overriding agent-default-model.
// 2. Env defaults: TREEBOOK_MODEL_PROVIDER / TREEBOOK_MODEL /
// TREEBOOK_MODEL_REASONING.
// 3. Neither: the harness profile's own default model.
//
// Env:
// TREEBOOK_URL default http://127.0.0.1:8787
// TREEBOOK_HARNESS_CMD shell command template; $TREEBOOK_PROMPT is set.
// TREEBOOK_POLL_MS default 5000
// TREEBOOK_WORKER_ID default dsh-worker
// TREEBOOK_WORKSPACE_ROOT default ~/dsh-workspace/projects/treebook
// DSH_HOME default ~/dsh/dsh-home (registry + sessions)
//
// Usage: node examples/harness-worker.mjs [--once]

import { spawn} from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync} from "node:fs";
import { homedir, tmpdir} from "node:os";
import { join} from "node:path";
import { randomUUID} from "node:crypto";

const BASE = (process.env.TREEBOOK_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const POLL_MS = Number(process.env.TREEBOOK_POLL_MS || 5000);
const WORKER_ID = process.env.TREEBOOK_WORKER_ID || "dsh-worker";
const ONCE = process.argv.includes("--once");
const WS_ROOT =
process.env.TREEBOOK_WORKSPACE_ROOT === ""
? ""
: process.env.TREEBOOK_WORKSPACE_ROOT || join(homedir(), "dsh-workspace", "projects", "treebook");
const DSH_HOME = process.env.DSH_HOME || join(homedir(), "dsh", "dsh-home");

const promptFilesNote = (book) =>
(book.promptFiles || []).length
? `本书携带提示词文件/技能：${book.promptFiles.map((f) => `${f.name}（${f.path}）`).join("、")}。` +
`开始写作前必须先完整读取并遵循这些文件，本书的每一个会话都必须携带它们生成；` +
`如果技能要求先加载技能，照做。`
: "";

const promptFor = (book) =>
`《${book.title}》\n` +
`你是树书（treebook）的写作 worker。循环执行：调用 mcp__treebook__task_next` +
`（workerId=${WORKER_ID}，waitSeconds=0，bookId=${book.id}）领取一个任务；` +
`如果返回没有任务就结束并汇报写了几节。领到任务后，严格按返回的 context` +
`（设定/文风/规则/作者注/词条/前情/状态）和 intent 写正文，然后调用 ` +
`mcp__treebook__node_commit 交稿，字段齐全：title、body、summary、` +
`stateAfter（完整状态快照）、hooks（3 个走向）、loreUpdates。` +
`如果任务带 guidance（用户修改意见），只按意见改指出的部分，其余尽量保留。交稿后继续领下一个。` +
`分支隔离（硬性）：context 只含本条链的祖先，禁止用 tree_get/search/node_get ` +
`查看其他分支或兄弟节点，禁止读取 notes/ 里其他会话的草稿；其他分支发生的事` +
`在本条链里不存在。不要做与树书无关的任何事。不要改 AGENTS.md。` +
promptFilesNote(book);

const analysisPromptFor = (book) =>
`《${book.title}》设定分析\n` +
`你是树书（treebook）的设定分析 worker。先调用 mcp__treebook__book_get（bookId=${book.id}）` +
`读取用户提供的原始素材 sourceMaterial（可能只有世界观、残缺章节或片段）。` +
`你的任务是分析并补全完善这本书的设定，而不是写正文章节：` +
`1) 用 mcp__treebook__book_settings_update 填好 settingSections 六个分节` +
`（synopsis 梗概 / world 世界 / characters 人物 / places 地点 / style 文风 / outline 大纲），` +
`保留素材里已有的事实与语气，缺口处合理补全并保持自洽；` +
`2) 同时填 styleProfile（genre/pov/tense/tone/pace/dialogue/chapterLength）、` +
`rules（must/never）和 authorNote；` +
`3) 把关键人物/地点/规则用 mcp__treebook__lore_upsert 建成词条（带触发关键词）；` +
`4) 最后调用 mcp__treebook__analysis_complete（bookId=${book.id}，summary=一句话说明你补全了什么）。` +
`不要调用 task_next 写章节，不要做与树书无关的事。` +
promptFilesNote(book);

const rewritePromptFor = (book) =>
`《${book.title}》按意见改写\n` +
`这是你之前写过的一节的改写会话，保留你对原文的全部上下文。循环执行：` +
`调用 mcp__treebook__task_next（workerId=${WORKER_ID}，waitSeconds=0，bookId=${book.id}）领取任务；` +
`没有任务就结束。领到的任务里 guidance 是用户对原文的修改意见：只按意见修改指出的部分，` +
`其余满意的内容尽量保留原样（措辞、节奏、细节），不要整节推倒重写。` +
`写完调用 mcp__treebook__node_commit 交稿（title/body/summary/stateAfter/hooks/loreUpdates 齐全），` +
`然后继续领下一个。分支隔离（硬性）：禁止用 tree_get/search/node_get 查看其他分支。` +
`不要做与树书无关的任何事。` +
promptFilesNote(book);

async function getJson(path) {
const res = await fetch(BASE + path);
if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
return res.json();
}

async function heartbeat() {
try {
await fetch(`${BASE}/api/workers/${encodeURIComponent(WORKER_ID)}/heartbeat`, { method: "POST"});
} catch {}
}

function modelFor(book) {
const wm = book.writerModel || {};
const provider = wm.provider || process.env.TREEBOOK_MODEL_PROVIDER || "";
const model = wm.model || process.env.TREEBOOK_MODEL || "";
const reasoningEffort = wm.reasoningEffort || process.env.TREEBOOK_MODEL_REASONING || "";
return model? { provider, model, reasoningEffort}: null;
}

function commandFor(book, resumeSessionId = null) {
if (process.env.TREEBOOK_HARNESS_CMD) return process.env.TREEBOOK_HARNESS_CMD;
const m = modelFor(book);
let patch = "";
if (m) {
const file = join(tmpdir(), `treebook-model-${book.id}.yml`);
writeFileSync(
file,
[
"- id: agent-default-model",
"  config:",
...(m.provider? [`    provider: ${JSON.stringify(m.provider)}`]: []),
`    model: ${JSON.stringify(m.model)}`,
...(m.reasoningEffort? [`    reasoningEffort: ${JSON.stringify(m.reasoningEffort)}`]: []),
"",
].join("\n"),
);
patch = ` --patch ${JSON.stringify(file)}`;
}
const resume = resumeSessionId ? ` --session-id ${resumeSessionId.replace(/^session-/, "")}` : "";
return `dsh headless${patch}${resume} --approval-policy never "$TREEBOOK_PROMPT"`;
}

// ---- workspace layout -------------------------------------------------

function bookDir(book) {
const slug = book.title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "book";
return join(WS_ROOT, "books", `${slug}-${book.id.slice(-6)}`);
}

function ensureFile(path, content) {
if (!existsSync(path)) writeFileSync(path, content);
}

function ensureWorkspace(book) {
if (!WS_ROOT) return undefined;
const dir = bookDir(book);
mkdirSync(join(dir, "notes"), { recursive: true});
ensureFile(
join(WS_ROOT, "AGENTS.md"),
`# 树书 treebook\n\n` +
`这是「树书」的大工作区：treebook 分支写作脚手架 + dsh 写作 worker。\n` +
`每本书在 \`books/<书名>-<id>/\` 下有自己的文件夹，生成会话在对应书的\n` +
`文件夹里展开，可以在 dsh 侧栏按书查看生成过程。\n\n` +
`- 设定/文风/规则/词条的真源在 treebook 阅读器里，不在本目录；\n` +
` 本目录的 AGENTS.md 只是给 harness 的约定说明。\n` +
`- 写作闭环：mcp__treebook__task_next 领任务 → 按 context 写正文 →\n` +
` mcp__treebook__node_commit 交稿。\n`,
);
const m = modelFor(book);
writeFileSync(
join(dir, "AGENTS.md"),
`# 《${book.title}》\n\n` +
`- treebook bookId: \`${book.id}\`\n` +
`- 写作模型: ${m? `${m.provider}/${m.model}`: "harness 默认"}\n` +
`- 阅读器: ${BASE}/\n\n` +
`本文件夹是这本书在 dsh 里的生成工作区。设定、文风、规则、词条、\n` +
`作者注都在 treebook 里维护，写作时以 task_next 返回的 context 为准；\n` +
`这里的 notes/ 可以放草稿和备忘。不要改本文件。\n` +
((book.promptFiles || []).length
? `\n## 本书携带的提示词文件/技能（每个会话必须先加载遵循）\n\n` +
book.promptFiles.map((f) => `- ${f.name}: \`${f.path}\``).join("\n") + "\n"
: ""),
);
return dir;
}

// dsh stores sessions under sessions/<cwd with / replaced by ->/session-<uuid>
function sessionIdsFor(dir) {
// dsh encodes cwd with a trailing slash: /a/b -> --a-b--
const encoded = "-" + [...(dir + "/")].map((c) => (c === "/" ? "-" : /[A-Za-z0-9_-]/.test(c) ? c : "~" + c.codePointAt(0).toString(16).toUpperCase())).join("") + "-";
const base = join(DSH_HOME, "sessions", encoded);
if (!existsSync(base)) return [];
// Headless sessions are session-<uuid>; web-host-created ones are bare <uuid>.
return readdirSync(base).filter((n) => n.startsWith("session-") || /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(n));
}

// Register workspaces + attach sessions in dsh's registry so they appear in
// the sidebar. Best-effort: never let registry trouble block writing.
async function registerWorkspaces(book, dir, newSessionIds) {
if (!WS_ROOT) return;
// Preferred path: the dsh-treebook host plugin registers through the
// authoritative in-memory registry, so workspaces appear in the native
// sidebar immediately. Directly editing workspace.json does not (the host
// overwrites it on its next registry write); that stays only as fallback.
const dshUrl = (process.env.TREEBOOK_DSH_URL || "http://127.0.0.1:3085").replace(/\/$/, "");
try {
for (const [path, title, sessionIds] of [[WS_ROOT, "树书 treebook", []], [dir, `树书·《${book.title}》`, newSessionIds]]) {
const tokenFile = process.env.TREEBOOK_DSH_TOKEN_FILE || join(DSH_HOME, "plugins", "dsh-treebook", "token");
let token = "";
try { token = readFileSync(tokenFile, "utf8").trim(); } catch {}
const res = await fetch(`${dshUrl}/treebook-api/register`, {
method: "POST",
headers: { "content-type": "application/json", "x-treebook-token": token },
body: JSON.stringify({ path, title, sessionIds }),
});
const data = await res.json().catch(() => ({}));
if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
console.log(`[worker] dsh workspace ${data.created ? "created" : "ok"}: ${title} sessions=${data.workspace.sessionIds.length}`);
}
return;
} catch (err) {
console.error(`[worker] dsh-treebook plugin register failed (${err.message}); falling back to registry file`);
}
const registryPath = join(DSH_HOME, "storages", "workspace.json");
try {
const reg = JSON.parse(readFileSync(registryPath, "utf8"));
const table = reg.tables.workspaces;
const now = new Date().toISOString();
let changed = false;
const ensure = (path, title, sessionIds) => {
let entry = Object.values(table).find((w) => w.path === path);
if (!entry) {
const id = randomUUID();
entry = { path, title, sessionIds: [], createdAt: now, updatedAt: now};
table[id] = entry;
reg.global.workspaceIds.push(id);
changed = true;
console.log(`[worker] registered dsh workspace: ${title} (${path})`);
}
for (const sid of sessionIds) {
if (!entry.sessionIds.includes(sid)) {
entry.sessionIds.push(sid);
changed = true;
}
}
if (changed) entry.updatedAt = now;
};
ensure(WS_ROOT, "树书 treebook", []);
ensure(dir, `树书·《${book.title}》`, newSessionIds);
if (changed) {
const tmp = registryPath + ".treebook-tmp";
writeFileSync(tmp, JSON.stringify(reg, null, 2));
renameSync(tmp, registryPath);
}
} catch (err) {
console.error(`[worker] workspace registry update failed: ${err.message}`);
}
}

// ---- run ---------------------------------------------------------------

async function doneNodeIds(book) {
try {
const tree = await getJson(`/api/books/${book.id}/tree`);
return new Set(tree.nodes.filter((n) => n.status === "done").map((n) => n.id));
} catch { return new Set(); }
}

function runHarness(book, opts = {}) {
return new Promise(async (resolve) => {
const cmd = commandFor(book, opts.resumeSessionId || null);
const doneBefore = await doneNodeIds(book);
const m = modelFor(book);
const dir = ensureWorkspace(book);
const before = dir? new Set(sessionIdsFor(dir)): new Set();
const attachedLive = new Set();
console.log(
`[worker] book=${book.title} queued=${book.queuedJobs} model=${m? `${m.provider}/${m.model}`: "(harness default)"}` +
(dir? ` cwd=${dir}`: ""),
);
console.log(`[worker] $ ${cmd}`);
const beat = setInterval(heartbeat, 30000);
let attachTimer = null;
function spawnHeadless() {
// Attach the new session to the book workspace while it is still running,
// so it shows in the dsh sidebar during generation, not only after exit.
attachTimer = dir ? setInterval(async () => {
const fresh = sessionIdsFor(dir).filter((id) => !before.has(id) && !attachedLive.has(id));
if (fresh.length) {
fresh.forEach((id) => attachedLive.add(id));
await registerWorkspaces(book, dir, fresh);
}
}, 8000) : null;
// dsh headless does not resolve apiKeyEnv refs from .credentials.yaml
// (only the web host does), so inject them into the spawn env ourselves.
const spawnEnv = { ...process.env, TREEBOOK_PROMPT: opts.prompt || promptFor(book) };
try {
const cred = readFileSync(join(DSH_HOME, ".credentials.yaml"), "utf8");
const refs = cred.split(/^refs:/m)[1] || "";
for (const m of refs.matchAll(/^\s{2}([A-Z0-9_]+):\s*(\S+)\s*$/gm)) {
if (!spawnEnv[m[1]]) spawnEnv[m[1]] = m[2];
}
} catch {}
const child = spawn("sh", ["-c", cmd], {
cwd: dir,
env: spawnEnv,
stdio: ["ignore", "pipe", "pipe"],
});
let outputTail = "";
for (const stream of [child.stdout, child.stderr]) {
stream.on("data", (chunk) => {
process.stdout.write(chunk);
outputTail = (outputTail + chunk.toString()).slice(-4000);
});
}
child.on("error", (err) => {
console.error(`[worker] spawn failed: ${err.message}`);
resolve();
});
child.on("close", (code) => finish(code, outputTail, null));
}
async function finish(code, outputTail, knownSessionId) {
clearInterval(beat);
if (attachTimer) clearInterval(attachTimer);
console.log(`[worker] harness exited code=${code}`);
if (code !== 0) {
const line = outputTail.split("\n").filter((l) => /error|401|AUTH|failed/i.test(l)).pop()
|| outputTail.trim().split("\n").pop() || `harness exited code=${code}`;
await fetch(`${BASE}/api/workers/${encodeURIComponent(WORKER_ID)}/error`, {
method: "POST", headers: { "content-type": "application/json" },
body: JSON.stringify({ message: line.trim() }),
}).catch(() => {});
} else {
await fetch(`${BASE}/api/workers/${encodeURIComponent(WORKER_ID)}/error`, {
method: "POST", headers: { "content-type": "application/json" },
body: JSON.stringify({ message: "" }),
}).catch(() => {});
}
const fresh = dir ? sessionIdsFor(dir).filter((id) =>!before.has(id)) : [];
const sessionId = knownSessionId || opts.resumeSessionId || fresh[fresh.length - 1] || null;
if (dir) {
if (fresh.length) console.log(`[worker] dsh session(s): ${fresh.join(", ")}`);
// Attach every session dir, not just fresh ones: self-heals any attach
// that was missed while parallel sessions were starting/finishing.
await registerWorkspaces(book, dir, sessionIdsFor(dir));
}
// Record which session wrote each newly-done node, so guided rewrites
// can resume that exact conversation later.
if (sessionId) {
const doneAfter = await doneNodeIds(book);
for (const nodeId of doneAfter) {
if (!doneBefore.has(nodeId)) {
await fetch(`${BASE}/api/nodes/${nodeId}/session`, {
method: "POST",
headers: { "content-type": "application/json" },
body: JSON.stringify({ sessionId }),
}).catch(() => {});
}
}
}
// Regression guard: prove the finished web-host session reloads cleanly
// (resume+rename+dispose). A log-format break once made every session
// unloadable while live turns looked fine; catch that class immediately.
if (knownSessionId && code === 0) {
try {
const dshUrl = (process.env.TREEBOOK_DSH_URL || "http://127.0.0.1:3085").replace(/\/$/, "");
const token = readFileSync(join(DSH_HOME, "plugins", "dsh-treebook", "token"), "utf8").trim();
let ok = false, lastErr = "";
for (let i = 0; i < 5 && !ok; i++) {
await new Promise((r) => setTimeout(r, 2000));
const res = await fetch(`${dshUrl}/treebook-api/rename`, {
method: "POST",
headers: { "content-type": "application/json", "x-treebook-token": token },
body: JSON.stringify({ sessionId: knownSessionId, title: opts.sessionTitle || `《${book.title}》写作任务` }),
}).catch((e) => ({ ok: false, json: async () => ({ error: e.message }) }));
const data = await res.json().catch(() => ({}));
ok = !!data.ok; lastErr = data.error || "";
}
if (ok) console.log(`[worker] session reload check ok: ${knownSessionId}`);
else {
console.error(`[worker] session reload check FAILED: ${knownSessionId} ${lastErr}`);
await fetch(`${BASE}/api/workers/${encodeURIComponent(WORKER_ID)}/error`, {
method: "POST", headers: { "content-type": "application/json" },
body: JSON.stringify({ message: `会话日志校验失败 ${knownSessionId}: ${lastErr}` }),
}).catch(() => {});
}
} catch {}
}
try {
const res = await fetch(`${BASE}/api/workers/${encodeURIComponent(WORKER_ID)}/release`, { method: "POST"});
const { released} = await res.json();
if (released) console.log(`[worker] released ${released} stranded claimed job(s)`);
} catch {}
await heartbeat();
if (opts.onExit) await opts.onExit().catch(() => {});
resolve();
}

// Preferred path: run the session inside the dsh web host via the
// dsh-treebook plugin, so it is a native web session (live in the sidebar,
// no "occupied"/false-"stopped" display). Falls back to headless spawn.
if (!process.env.TREEBOOK_HARNESS_CMD && process.env.TREEBOOK_NO_WEB !== "1" && dir) {
try {
const dshUrl = (process.env.TREEBOOK_DSH_URL || "http://127.0.0.1:3085").replace(/\/$/, "");
const tokenFile = process.env.TREEBOOK_DSH_TOKEN_FILE || join(DSH_HOME, "plugins", "dsh-treebook", "token");
const token = readFileSync(tokenFile, "utf8").trim();
const res = await fetch(`${dshUrl}/treebook-api/run`, {
method: "POST",
headers: { "content-type": "application/json", "x-treebook-token": token },
body: JSON.stringify({
cwd: dir,
title: `树书·《${book.title}》`,
prompt: opts.prompt || promptFor(book),
provider: m?.provider || "",
model: m?.model || "",
reasoningEffort: m?.reasoningEffort || "",
resumeSessionId: opts.resumeSessionId || "",
sessionTitle: opts.sessionTitle || `《${book.title}》写作任务`,
}),
});
const data = await res.json().catch(() => ({}));
if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
console.log(`[worker] web-host session ${data.sessionId} run=${data.runId}`);
for (;;) {
await new Promise((r) => setTimeout(r, 5000));
const st = await fetch(`${dshUrl}/treebook-api/run/${data.runId}`, {
headers: { "x-treebook-token": token },
}).then((r) => r.json()).catch(() => null);
if (!st?.ok) throw new Error("run status lost");
if (st.status === "done") return finish(0, "", data.sessionId);
if (st.status === "error") return finish(1, st.error || "web run error", data.sessionId);
}
} catch (err) {
console.error(`[worker] web-host run unavailable (${err.message}); falling back to headless`);
}
}
spawnHeadless();
});
}

// Parallel generation: up to `concurrency` harness sessions at once
// (reader header setting, default 3). Dependency safety lives in the
// scaffold's claim: a job whose parent node is not done yet is never
// handed out, and guided rewrites resuming the same session never overlap,
// so parallel sessions only ever write independent branches.
const running = new Map(); // key -> { bookId, started }
const cooldownUntil = new Map(); // bookId -> timestamp
let spawnSeq = 0;

async function eligibleCount(book) {
try {
const tree = await getJson(`/api/books/${book.id}/tree`);
const done = new Set(tree.nodes.filter((n) => n.status === "done").map((n) => n.id));
return tree.jobs.filter((j) =>
j.status === "queued" && (j.parentNodeId === null || done.has(j.parentNodeId))).length;
} catch { return book.queuedJobs; }
}

function launch(book, opts, kind) {
const key = `${book.id}:${kind}:${spawnSeq++}`;
const started = Date.now();
running.set(key, { bookId: book.id, started });
runHarness(book, opts)
.catch((err) => console.error(`[worker] ${err.message}`))
.finally(async () => {
running.delete(key);
if (Date.now() - started < 30000) {
const after = await getJson("/api/books").catch(() => []);
const b = after.find((x) => x.id === book.id);
if (b && (b.queuedJobs > 0 || b.analysisStatus === "pending")) {
cooldownUntil.set(book.id, Date.now() + 60000);
console.log(`[worker] ${book.title} exited fast with work remaining; cooling down 60s`);
}
}
});
}

async function tick() {
await heartbeat();
const settings = await getJson("/api/settings").catch(() => ({ concurrency: 3 }));
const concurrency = Math.min(8, Math.max(1, Number(settings.concurrency) || 3));
const books = await getJson("/api/books");
const now = Date.now();

// 1) Source-material analysis (one session per book, counts toward the cap).
for (const book of books.filter((b) => b.analysisStatus === "pending")) {
if (running.size >= concurrency) break;
if ([...running.values()].some((r) => r.bookId === book.id)) continue;
if ((cooldownUntil.get(book.id) || 0) > now) continue;
await fetch(`${BASE}/api/books/${book.id}/analysis`, {
method: "POST", headers: { "content-type": "application/json" },
body: JSON.stringify({ status: "running" }),
}).catch(() => {});
console.log(`[worker] analyzing source material for ${book.title}`);
launch(book, { prompt: analysisPromptFor(book), sessionTitle: `分析《${book.title}》设定`, onExit: async () => {
const after = await getJson("/api/books").catch(() => []);
const b = after.find((x) => x.id === book.id);
if (b && b.analysisStatus === "running") {
await fetch(`${BASE}/api/books/${book.id}/analysis`, {
method: "POST", headers: { "content-type": "application/json" },
body: JSON.stringify({ status: "pending" }),
}).catch(() => {});
console.log("[worker] analysis did not complete; will retry after cooldown");
}
} }, "analysis");
}

// 2) Chapter generation, parallel across independent branches/books.
for (const book of books) {
if (running.size >= concurrency) break;
if (!book.queuedJobs || ["pending", "running"].includes(book.analysisStatus)) continue;
if ((cooldownUntil.get(book.id) || 0) > now) continue;
const runningForBook = [...running.values()].filter((r) => r.bookId === book.id).length;
const eligible = await eligibleCount(book);
let slots = Math.min(concurrency - running.size, eligible - runningForBook);
while (slots-- > 0) {
let resumeSessionId = null;
try {
const tree = await getJson(`/api/books/${book.id}/tree`);
const job = tree.jobs.find((j) => j.status === "queued" && j.resumeSessionId);
if (job && ![...running.values()].some((r) => r.resumeSessionId === job.resumeSessionId)) {
resumeSessionId = job.resumeSessionId;
}
} catch {}
launch(book, resumeSessionId
? { resumeSessionId, prompt: rewritePromptFor(book) }
: {}, "write");
const entry = [...running.values()].pop();
if (entry) entry.resumeSessionId = resumeSessionId;
}
}
return running.size;
}

for (;;) {
try {
await tick();
} catch (err) {
console.error(`[worker] ${err.message}`);
}
if (ONCE) {
while (running.size) await new Promise((r) => setTimeout(r, 1000));
break;
}
await new Promise((r) => setTimeout(r, POLL_MS));
}
