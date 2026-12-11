#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Treebook } from "./core.js";
import { buildMcpServer } from "./mcp.js";
import { listen } from "./server.js";

function arg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const command = process.argv[2] ?? "serve";
const dataDir = arg("data", process.env.TREEBOOK_DATA ?? "./data");
const core = new Treebook(dataDir);

if (command === "serve") {
  const port = Number(arg("port", process.env.PORT ?? "8787"));
  const host = arg("host", "127.0.0.1");
  const token = process.env.TREEBOOK_TOKEN || undefined;
  await listen(core, { port, host, token });
  console.log(`treebook reader:  http://${host}:${port}/`);
  console.log(`treebook MCP:     http://${host}:${port}/mcp  (Streamable HTTP, stateless)`);
  console.log(`data directory:   ${core.store.dataDir}`);
  if (!token && host !== "127.0.0.1") {
    console.log("WARNING: binding beyond localhost without TREEBOOK_TOKEN set.");
  }
} else if (command === "mcp") {
  // stdio MCP for harnesses that spawn their MCP servers as subprocesses.
  const server = buildMcpServer(core);
  await server.connect(new StdioServerTransport());
} else if (command === "demo") {
  const { book, openingJob } = core.createBook({
    title: "雨夜旧车站（演示）",
    setting: [
      "## 世界",
      "近未来沿海小城，旧车站即将拆除。雨季，信号时断时续。",
      "## 人物",
      "- 林晚：档案管理员，回来处理外婆的遗物，性格克制，好奇心强。",
      "- 沈遥：车站值班员，知道很多旧事，不轻易开口。",
      "## 文风",
      "第三人称限知，克制、重氛围，每节结尾留一个钩子。",
    ].join("\n"),
    openingIntent: "林晚在雨夜抵达旧车站，收到一封没有署名的信",
  });
  console.log(`demo book: ${book.id}`);
  console.log(`opening job queued: ${openingJob?.id}`);
  console.log("Start a harness worker (or `npm run mock`) to write it, then open the reader.");
} else {
  console.error(`unknown command: ${command}`);
  console.error("usage: treebook <serve|mcp|demo> [--port 8787] [--host 127.0.0.1] [--data ./data]");
  process.exit(1);
}
