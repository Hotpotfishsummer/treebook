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

function runMock(maxJobs, bookId = "") {
  return new Promise((resolve, reject) => {
    const child = spawn("node", ["examples/mock-harness.mjs", base, "smoke-worker", String(maxJobs), bookId], {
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

  // 8. v0.2: structured settings + lorebook activation + modifier branches
  await api(`/api/books/${book.id}/settings`, {
    settingSections: { characters: "主角：测试者，怕门。", style: "冷峻短句。" },
    styleProfile: { genre: "测试悬疑", pov: "第三人称" },
    rules: { must: ["每节留钩子"], never: ["不要剧透结局"] },
    authorNote: "这一段压抑一点。",
  });
  await api(`/api/books/${book.id}/lore`, {
    title: "那扇门", category: "物品", keys: ["门"], content: "那扇门通向地下档案室，门后有钟声。", always: false, enabled: true,
  });
  await api(`/api/books/${book.id}/lore`, {
    title: "核心规则", category: "规则", keys: [], content: "真相只能通过物件拼出。", always: true, enabled: true,
  });
  const ctx = await api(`/api/nodes/${root.id}/context?intent=${encodeURIComponent("推开那扇门")}`);
  assert.equal(ctx.styleProfile.genre, "测试悬疑");
  assert.equal(ctx.authorNote, "这一段压抑一点。");
  assert.ok(ctx.activatedLore.some((e) => e.title === "那扇门"), "keyword lore activated");
  assert.ok(ctx.activatedLore.some((e) => e.title === "核心规则"), "always lore activated");
  assert.ok(ctx.setting.includes("## 人物"), "composed setting has sections");

  // same hook + different modifier = a different branch, not a dedupe
  const modJob = await api(`/api/books/${book.id}/jobs`, {
    parentNodeId: root.id, intent: root.hooks[0], trigger: "click", modifier: "细写",
  });
  assert.equal(modJob.deduped, false);
  assert.equal(modJob.job.modifier, "细写");
  console.log(await runMock(1));

  // node ops: edit, favorite, search, regenerate, prune
  const edited = await api(`/api/nodes/${root.id}/edit`, { title: "开篇（手改）" });
  assert.equal(edited.edited, true);
  const fav = await api(`/api/nodes/${root.id}/favorite`, {});
  assert.equal(fav.favorite, true);
  const hits = await api(`/api/books/${book.id}/search?q=${encodeURIComponent("mock")}`);
  assert.ok(hits.length >= 1, "search finds nodes");
  const regen = await api(`/api/nodes/${b1.id}/regenerate`, {});
  assert.ok(regen.node.id !== b1.id, "regenerate creates sibling");
  const pruned = await api(`/api/nodes/${regen.node.id}/delete`, {});
  assert.equal(pruned.deletedNodes, 1);

  // per-book writer model round-trips through settings
  const wm = await api(`/api/books/${book.id}/settings`, {
    writerModel: { provider: "magpie", model: "group/deepseek-v4.1-flash-never-stuck", reasoningEffort: "high" },
  });
  assert.equal(wm.writerModel.model, "group/deepseek-v4.1-flash-never-stuck");

  // analysis book + prompt files + guided rewrite resuming the session
  const ab = await api("/api/books", {
    title: "残缺素材书", sourceMaterial: "只有世界观：潮汐决定记忆。", analyze: true,
    writerModel: { provider: "magpie", model: "x/y", reasoningEffort: "high" },
    promptFiles: [{ name: "genre-skill", path: "/tmp/skills/genre/SKILL.md" }],
    openingIntent: "开篇",
  });
  assert.equal(ab.book.analysisStatus, "pending");
  assert.equal(ab.book.writerModel.model, "x/y");
  assert.equal(ab.book.promptFiles[0].name, "genre-skill");
  const doneAnalysis = await api(`/api/books/${ab.book.id}/analysis`, { status: "done", summary: "补全了人物" });
  assert.equal(doneAnalysis.analysisStatus, "done");
  await api(`/api/nodes/${root.id}/session`, { sessionId: "session-abc" });
  const guided = await api(`/api/nodes/${root.id}/regenerate`, { guidance: "第二段太拖沓，压缩" });
  assert.equal(guided.job.guidance, "第二段太拖沓，压缩");
  assert.equal(guided.job.resumeSessionId, "session-abc");
  const skills = await api("/api/skills");
  assert.ok(Array.isArray(skills.skills));

  // concurrency setting + dependency-aware claim
  const set1 = await api("/api/settings", { concurrency: 3 });
  assert.equal(set1.concurrency, 3);
  const depBook = await api("/api/books", { title: "依赖书", setting: "s", openingIntent: "开篇" });
  const depTree = await api(`/api/books/${depBook.book.id}/tree`);
  const stub = depTree.nodes[0];
  await api(`/api/books/${depBook.book.id}/jobs`, { parentNodeId: stub.id, intent: "子节", trigger: "click" });
  // child job must not be claimable before parent is done: mock writes 1 (the parent)
  console.log(await runMock(1, depBook.book.id));
  const depTree2 = await api(`/api/books/${depBook.book.id}/tree`);
  assert.equal(depTree2.nodes.filter((n) => n.status === "done").length, 1);
  console.log(await runMock(1, depBook.book.id));
  const depTree3 = await api(`/api/books/${depBook.book.id}/tree`);
  assert.equal(depTree3.nodes.filter((n) => n.status === "done").length, 2);

  console.log("SMOKE OK");
} finally {
  server.kill();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
