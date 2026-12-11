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
    settingSections: {
      synopsis: "档案管理员林晚回到即将拆除的旧车站处理外婆遗物，一封无署名来信把她拖进二十年前的失踪案。",
      world: "近未来沿海小城，旧车站即将拆除。雨季，信号时断时续。车站钟楼停在 23:47 已有二十年。",
      characters: "- 林晚：档案管理员，克制，好奇心强，怕黑但不承认。\n- 沈遥：车站值班员，知道很多旧事，不轻易开口，对林晚有保护欲。",
      places: "- 旧车站：候车厅、钟楼、地下档案室。\n- 海堤：退潮时露出沉船残骸。",
      style: "第三人称限知，克制、重氛围，短句与长句交替，每节结尾留一个钩子。",
      outline: "来信 → 档案室异响 → 钟楼钥匙 → 沉船真相 → 拆除前夜抉择。",
    },
    styleProfile: { genre: "悬疑言情", pov: "第三人称限知", tense: "过去时", tone: "克制潮湿", pace: "中速", dialogue: "适中", chapterLength: "1200-2000字" },
    rules: { must: ["每节结尾留钩子", "雨和钟声作为反复意象"], never: ["不要让沈遥直接说出真相", "不要出现超自然实锤"] },
    authorNote: "这一段先压抑后释放，重点写林晚的迟疑。",
    loreEntries: [
      { title: "林晚", category: "人物", keys: ["林晚"], content: "林晚，29岁，档案管理员。外婆曾是旧车站站长。左手腕有烫伤疤，紧张时会摩挲。", always: false, enabled: true },
      { title: "沈遥", category: "人物", keys: ["沈遥", "值班员"], content: "沈遥，32岁，车站值班员。父亲是二十年前失踪案的嫌疑人，他留下来就是为了查清。", always: false, enabled: true },
      { title: "钟楼", category: "地点", keys: ["钟楼", "23:47"], content: "钟楼指针停在23:47，机芯完好却无人能让它走。钥匙在站长办公室的铁盒里。", always: false, enabled: true },
      { title: "核心规则", category: "规则", keys: [], content: "真相必须通过物件和档案逐步拼出，不能靠人物独白交代。", always: true, enabled: true },
    ],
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
