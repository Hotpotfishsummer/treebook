#!/usr/bin/env node
/**
 * A mock external harness worker. It speaks MCP over Streamable HTTP exactly
 * like a real agent harness would: task_next -> "write" -> node_commit.
 * The writing here is a deterministic template, only to prove the loop.
 * Replace this file with your real harness (DeepSeek / Hermes / ...) pointed
 * at the same MCP endpoint.
 *
 * Usage: node examples/mock-harness.mjs [baseUrl] [workerId] [maxJobs]
 */
const base = process.argv[2] ?? "http://127.0.0.1:8787";
const workerId = process.argv[3] ?? "mock-harness";
const maxJobs = Number(process.argv[4] ?? Infinity);
const onlyBookId = process.argv[5] || undefined;

let rpcId = 0;
async function mcp(method, params) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(process.env.TREEBOOK_TOKEN ? { authorization: `Bearer ${process.env.TREEBOOK_TOKEN}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await res.text();
  // Stateless transport may answer plain JSON or an SSE frame.
  const jsonText = text.startsWith("event:") ? text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) : text;
  const msg = JSON.parse(jsonText);
  if (msg.error) throw new Error(JSON.stringify(msg.error));
  return msg.result;
}

async function callTool(name, args) {
  const result = await mcp("tools/call", { name, arguments: args });
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function fakeWrite(job, context) {
  const intent = job.intent;
  const hooks = [
    `沿着「${intent}」的线索继续追查`,
    "暂时放下线索，先处理眼前的人",
    "出现一个意料之外的转折",
  ];
  return {
    title: intent.slice(0, 24),
    body:
      `（mock harness 生成）这一节从「${intent}」展开。` +
      `故事在《${context.bookTitle}》的设定下继续推进，人物状态随之变化，` +
      `新的悬念在结尾处浮现，等待读者在走向卡里做出选择。` +
      `本段由 examples/mock-harness.mjs 的模板生成，仅用于验证脚手架闭环。`,
    summary: `围绕「${intent}」推进了一节，并留下三个可选走向。`,
    stateAfter: {
      time: "故事内时间推进一节",
      location: "见正文",
      characters: {},
      unresolved: hooks,
      lastIntent: intent,
    },
    hooks,
    loreUpdates: [],
  };
}

await mcp("initialize", {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "mock-harness", version: "0.1.0" },
});

let done = 0;
while (done < maxJobs) {
  const claimed = await callTool("task_next", { workerId, waitSeconds: 10, bookId: onlyBookId });
  if (!claimed.job) {
    console.log("[mock] queue empty, exiting");
    break;
  }
  const { job, context } = claimed;
  console.log(`[mock] claimed ${job.id} intent=${job.intent} trigger=${job.trigger}`);
  const written = fakeWrite(job, context);
  const result = await callTool("node_commit", { jobId: job.id, workerId, ...written });
  console.log(`[mock] committed node ${result.node.id} spawned=${result.spawnedJobs.length}`);
  done += 1;
}
console.log(`[mock] finished ${done} job(s)`);
