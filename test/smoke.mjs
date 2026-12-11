#!/usr/bin/env node
/**
 * End-to-end smoke test: reader API + click trigger + prefetch + bulk plan,
 * with the mock harness writing through the real MCP HTTP endpoint.
 */
import assert from "node:assert";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "treebook-test-"));
const port = 18787;
const base = `http://127.0.0.1:${port}`;

const server = spawn("node", ["dist/cli.js", "serve", "--port", String(port), "--data", dataDir], {
  stdio: ["ignore", "pipe", "pipe"],
});
server.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

async function api(route, body) {
  const res = await fetch(`${base}${route}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  assert.ok(res.ok, `${route} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}

function runMock(maxJobs) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", ["examples/mock-harness.mjs", base, "smoke-worker", String(maxJobs)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`mock exit ${code}\n${out}`))));
  });
}

try {
  // wait for server
  for (let i = 0; i < 50; i++) {
    try {
      await api("/api/status");
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  // 1. create book with opening intent -> opening job queued
  const { book, openingJob } = await api("/api/books", {
    title: "冒烟测试之书",
    setting: "## 世界\n测试世界。\n## 人物\n- 主角：测试者。",
    openingIntent: "主角推开一扇门",
  });
  assert.ok(openingJob?.id, "opening job created");

  // 2. mock harness writes the opening through MCP
  console.log(await runMock(1));
  let tree = await api(`/api/books/${book.id}/tree`);
  const root = tree.nodes.find((n) => n.parentId === null);
  assert.equal(root.status, "done");
  assert.equal(root.label, "A");
  assert.equal(root.hooks.length, 3);

  // 3. reading the root prefetches all reachable hooks
  const view = await api(`/api/nodes/${root.id}/view`, { prefetch: true, prefetchDepth: 1 });
  assert.equal(view.prefetchJobs.length, 3, "prefetch enqueues 3 hook jobs");
  const viewAgain = await api(`/api/nodes/${root.id}/view`, { prefetch: true, prefetchDepth: 1 });
  assert.equal(viewAgain.prefetchJobs.length, 0, "prefetch dedupes");

  // 4. clicking a card boosts the prefetched job instead of duplicating it
  const click = await api(`/api/books/${book.id}/jobs`, {
    parentNodeId: root.id,
    intent: root.hooks[0],
    trigger: "click",
  });
  assert.equal(click.deduped, true);
  assert.equal(click.job.priority, 100);

  // 5. worker drains the three prefetched branches
  console.log(await runMock(3));
  tree = await api(`/api/books/${book.id}/tree`);
  const children = tree.nodes.filter((n) => n.parentId === root.id);
  assert.equal(children.filter((n) => n.status === "done").length, 3);
  assert.deepEqual(children.map((n) => n.label).sort(), ["B1", "B2", "B3"]);

  // 6. bulk linear plan: 3 more chapters from B1, recursion in the scaffold
  const b1 = children.find((n) => n.label === "B1");
  const { plan, estimate } = await api(`/api/books/${book.id}/plans`, {
    fromNodeId: b1.id,
    mode: "linear",
    depth: 3,
  });
  assert.equal(estimate, 3);
  console.log(await runMock(3));
  tree = await api(`/api/books/${book.id}/tree`);
  const finishedPlan = tree.plans.find((p) => p.id === plan.id);
  assert.equal(finishedPlan.status, "done");
  assert.equal(finishedPlan.used, 3);
  const doneNodes = tree.nodes.filter((n) => n.status === "done");
  assert.equal(doneNodes.length, 1 + 3 + 3, "root + 3 branches + 3 linear chapters");

  // 7. export the deepest path as markdown
  const deepest = doneNodes.sort((a, b) => b.depth - a.depth)[0];
  const md = await (await fetch(`${base}/api/nodes/${deepest.id}/export`)).text();
  assert.ok(md.includes("# 冒烟测试之书"));
  assert.ok((md.match(/^## /gm) || []).length >= 4);

  console.log("SMOKE OK");
} finally {
  server.kill();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
