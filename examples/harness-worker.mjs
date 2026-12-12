#!/usr/bin/env node
// harness-worker: the "active" wake adapter.
//
// The scaffold never calls a model. This runner watches the job queue and,
// when a book has queued jobs, spawns your existing agent harness (dsh
// headless by default) with a minimal glue prompt telling it to loop
// task_next -> write -> node_commit for that book. All writing intelligence
// stays in the harness.
//
// Model selection, in order:
//   1. Per book: writerModel set in the reader's 设定 tab. The runner turns
//      it into a dsh --patch overlay overriding agent-default-model, so each
//      book can be written by a different model.
//   2. Env defaults: TREEBOOK_MODEL_PROVIDER / TREEBOOK_MODEL /
//      TREEBOOK_MODEL_REASONING.
//   3. Neither: the harness profile's own default model.
//
// Env:
//   TREEBOOK_URL        default http://127.0.0.1:8787
//   TREEBOOK_HARNESS_CMD  shell command template; $TREEBOOK_PROMPT is set.
//                         Default builds a dsh headless command (with --patch
//                         when a model is selected).
//   TREEBOOK_POLL_MS    default 5000
//   TREEBOOK_WORKER_ID  default dsh-worker
//
// Usage: node examples/harness-worker.mjs [--once]

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = (process.env.TREEBOOK_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const POLL_MS = Number(process.env.TREEBOOK_POLL_MS || 5000);
const WORKER_ID = process.env.TREEBOOK_WORKER_ID || "dsh-worker";
const ONCE = process.argv.includes("--once");

const promptFor = (book) =>
  `你是 treebook 的写作 worker。循环执行：调用 mcp__treebook__task_next` +
  `（workerId=${WORKER_ID}，waitSeconds=0，bookId=${book.id}）领取一个任务；` +
  `如果返回没有任务就结束并汇报写了几节。领到任务后，严格按返回的 context` +
  `（设定/文风/规则/作者注/词条/前情/状态）和 intent 写正文，然后调用 ` +
  `mcp__treebook__node_commit 交稿，字段齐全：title、body、summary、` +
  `stateAfter（完整状态快照）、hooks（3 个走向）、loreUpdates。交稿后继续领下一个。` +
  `不要做与 treebook 无关的任何事，不要修改任何文件。`;

async function getJson(path) {
  const res = await fetch(BASE + path);
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  return res.json();
}

function modelFor(book) {
  const wm = book.writerModel || {};
  const provider = wm.provider || process.env.TREEBOOK_MODEL_PROVIDER || "";
  const model = wm.model || process.env.TREEBOOK_MODEL || "";
  const reasoningEffort = wm.reasoningEffort || process.env.TREEBOOK_MODEL_REASONING || "";
  return model ? { provider, model, reasoningEffort } : null;
}

function commandFor(book) {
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
        ...(m.provider ? [`    provider: ${JSON.stringify(m.provider)}`] : []),
        `    model: ${JSON.stringify(m.model)}`,
        ...(m.reasoningEffort ? [`    reasoningEffort: ${JSON.stringify(m.reasoningEffort)}`] : []),
        "",
      ].join("\n"),
    );
    patch = ` --patch ${JSON.stringify(file)}`;
  }
  return `dsh headless${patch} --approval-policy never "$TREEBOOK_PROMPT"`;
}

function runHarness(book) {
  return new Promise((resolve) => {
    const cmd = commandFor(book);
    const m = modelFor(book);
    console.log(
      `[worker] book=${book.title} queued=${book.queuedJobs} model=${m ? `${m.provider}/${m.model}` : "(harness default)"}`,
    );
    console.log(`[worker] $ ${cmd}`);
    const child = spawn("sh", ["-c", cmd], {
      env: { ...process.env, TREEBOOK_PROMPT: promptFor(book) },
      stdio: "inherit",
    });
    child.on("error", (err) => {
      console.error(`[worker] spawn failed: ${err.message}`);
      resolve();
    });
    child.on("close", async (code) => {
      console.log(`[worker] harness exited code=${code}`);
      // A crashed harness may leave a job claimed; release it for retry.
      try {
        const res = await fetch(`${BASE}/api/workers/${encodeURIComponent(WORKER_ID)}/release`, { method: "POST" });
        const { released } = await res.json();
        if (released) console.log(`[worker] released ${released} stranded claimed job(s)`);
      } catch {}
      resolve();
    });
  });
}

async function tick() {
  const books = await getJson("/api/books");
  const busy = books.filter((b) => b.queuedJobs > 0);
  for (const book of busy) {
    const started = Date.now();
    await runHarness(book);
    // Fast exit with jobs still queued usually means the model channel is
    // down; cool down instead of hammering it every poll.
    if (Date.now() - started < 30000) {
      const after = await getJson("/api/books").catch(() => []);
      if (after.some((b) => b.id === book.id && b.queuedJobs > 0)) {
        console.log("[worker] harness exited fast with queue remaining; cooling down 60s");
        await new Promise((r) => setTimeout(r, 60000));
      }
    }
  }
  return busy.length;
}

for (;;) {
  try {
    await tick();
  } catch (err) {
    console.error(`[worker] ${err.message}`);
  }
  if (ONCE) break;
  await new Promise((r) => setTimeout(r, POLL_MS));
}
