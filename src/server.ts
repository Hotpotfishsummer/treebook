import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Treebook } from "./core.js";
import { buildMcpServer } from "./mcp.js";
import { modelCatalog } from "./models.js";
import { listSkills } from "./skills.js";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

export interface ServerOptions {
  port: number;
  host?: string;
  /** Optional bearer token for /api and /mcp. Set when exposing beyond localhost. */
  token?: string;
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(body);
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

export function createHttpServer(core: Treebook, options: ServerOptions): http.Server {
  const sseClients = new Set<http.ServerResponse>();
  core.store.onChange(() => {
    for (const res of sseClients) {
      try {
        res.write(`event: change\ndata: {}\n\n`);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  const authorized = (req: http.IncomingMessage): boolean => {
    if (!options.token) return true;
    return req.headers.authorization === `Bearer ${options.token}`;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const route = url.pathname;
    try {
      // ---- static reader ----
      if (req.method === "GET" && (route === "/" || route === "/index.html")) {
        const html = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && (route === "/logo.svg" || route === "/favicon.svg")) {
        const svg = fs.readFileSync(path.join(publicDir, "logo.svg"), "utf8");
        res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" });
        res.end(svg);
        return;
      }

      // ---- MCP over Streamable HTTP (stateless) ----
      if (route === "/mcp") {
        if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });
        if (req.method !== "POST") return sendJson(res, 405, { error: "POST only (stateless mode)" });
        const body = await readBody(req);
        const mcp = buildMcpServer(core);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      if (!route.startsWith("/api/")) return sendJson(res, 404, { error: "not found" });
      if (!authorized(req)) return sendJson(res, 401, { error: "unauthorized" });

      // ---- SSE live refresh ----
      if (req.method === "GET" && route === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(`event: hello\ndata: {}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      const body = req.method === "POST" ? await readBody(req) : {};
      const str = (v: unknown) => (typeof v === "string" ? v : undefined);
      const num = (v: unknown) => (typeof v === "number" ? v : undefined);

      if (req.method === "GET" && route === "/api/settings") {
        return sendJson(res, 200, core.getSettings());
      }
      if (req.method === "POST" && route === "/api/settings") {
        return sendJson(res, 200, core.setConcurrency(Number(body.concurrency) || 3));
      }
      if (req.method === "GET" && route === "/api/status") {
        return sendJson(res, 200, core.queueSummary());
      }
      const heartbeatMatch = route.match(/^\/api\/workers\/([^/]+)\/heartbeat$/);
      if (req.method === "POST" && heartbeatMatch) {
        core.workerHeartbeat(decodeURIComponent(heartbeatMatch[1]));
        return sendJson(res, 200, { ok: true });
      }
      const errorMatch = route.match(/^\/api\/workers\/([^/]+)\/error$/);
      if (req.method === "POST" && errorMatch) {
        core.workerError(decodeURIComponent(errorMatch[1]), str(body.message) ?? "");
        return sendJson(res, 200, { ok: true });
      }
      const releaseMatch = route.match(/^\/api\/workers\/([^/]+)\/release$/);
      if (req.method === "POST" && releaseMatch) {
        return sendJson(res, 200, { released: core.releaseWorkerJobs(decodeURIComponent(releaseMatch[1])) });
      }
      if (req.method === "GET" && route === "/api/skills") {
        return sendJson(res, 200, listSkills());
      }
      if (req.method === "GET" && route === "/api/models") {
        return sendJson(res, 200, modelCatalog());
      }
      if (req.method === "GET" && route === "/api/books") {
        return sendJson(res, 200, core.listBooks());
      }
      if (req.method === "POST" && route === "/api/books") {
        return sendJson(
          res,
          201,
          core.createBook({
            ...(body as Record<string, unknown>),
            title: str(body.title) ?? "",
            setting: str(body.setting),
            openingIntent: str(body.openingIntent),
          } as never),
        );
      }

      const bookMatch = route.match(/^\/api\/books\/([^/]+)(\/.*)?$/);
      if (bookMatch) {
        const bookId = decodeURIComponent(bookMatch[1]);
        const rest = bookMatch[2] ?? "";
        if (req.method === "GET" && rest === "/tree") return sendJson(res, 200, core.getTree(bookId));
        if (req.method === "POST" && rest === "/setting") {
          return sendJson(res, 200, core.updateSetting(bookId, str(body.setting) ?? ""));
        }
        if (req.method === "POST" && rest === "/analysis") {
          return sendJson(res, 200, core.setAnalysis(bookId, str(body.status) ?? "none", str(body.summary) ?? ""));
        }
        if (req.method === "POST" && rest === "/settings") {
          return sendJson(res, 200, core.updateBookSettings(bookId, body as never));
        }
        if (req.method === "POST" && rest === "/lore") {
          return sendJson(res, 201, core.upsertLore(bookId, body as never));
        }
        const loreDelete = rest.match(/^\/lore\/([^/]+)\/delete$/);
        if (req.method === "POST" && loreDelete) {
          core.deleteLore(bookId, decodeURIComponent(loreDelete[1]));
          return sendJson(res, 200, { ok: true });
        }
        if (req.method === "GET" && rest === "/search") {
          return sendJson(res, 200, core.search(bookId, url.searchParams.get("q") ?? ""));
        }
        if (req.method === "POST" && rest === "/jobs") {
          return sendJson(
            res,
            201,
            core.createJob({
              bookId,
              parentNodeId: str(body.parentNodeId) ?? null,
              intent: str(body.intent) ?? "",
              type: (str(body.type) as never) ?? "main",
              trigger: (str(body.trigger) as never) ?? "click",
              modifier: str(body.modifier),
            }),
          );
        }
        if (req.method === "POST" && rest === "/plans") {
          return sendJson(
            res,
            201,
            core.createPlan({
              bookId,
              fromNodeId: str(body.fromNodeId) ?? null,
              mode: (str(body.mode) as never) ?? "linear",
              intent: str(body.intent),
              depth: num(body.depth),
              branching: num(body.branching),
              budget: num(body.budget),
            }),
          );
        }
      }

      const nodeMatch = route.match(/^\/api\/nodes\/([^/]+)(\/.*)?$/);
      if (nodeMatch) {
        const nodeId = decodeURIComponent(nodeMatch[1]);
        const rest = nodeMatch[2] ?? "";
        if (req.method === "GET" && rest === "") return sendJson(res, 200, core.getNode(nodeId));
        if (req.method === "POST" && rest === "/view") {
          return sendJson(
            res,
            200,
            core.viewNode(nodeId, {
              prefetch: body.prefetch !== false,
              prefetchDepth: num(body.prefetchDepth),
            }),
          );
        }
        if (req.method === "GET" && rest === "/context") {
          return sendJson(res, 200, core.contextPack(nodeId, undefined, url.searchParams.get("intent") ?? ""));
        }
        if (req.method === "POST" && rest === "/edit") {
          return sendJson(res, 200, core.editNode(nodeId, body as never));
        }
        if (req.method === "POST" && rest === "/session") {
          core.setNodeSession(nodeId, str(body.sessionId) ?? "");
          return sendJson(res, 200, { ok: true });
        }
        if (req.method === "POST" && rest === "/favorite") {
          return sendJson(res, 200, core.toggleFavorite(nodeId));
        }
        if (req.method === "POST" && rest === "/delete") {
          return sendJson(res, 200, core.deleteSubtree(nodeId));
        }
        if (req.method === "POST" && rest === "/regenerate") {
          return sendJson(res, 201, core.regenerateNode(nodeId, str(body.modifier) ?? "", str(body.guidance) ?? ""));
        }
        if (req.method === "POST" && rest === "/canon") {
          return sendJson(res, 200, core.markCanon(nodeId, (str(body.canon) as never) ?? "if"));
        }
        if (req.method === "GET" && rest === "/export") {
          res.writeHead(200, {
            "content-type": "text/markdown; charset=utf-8",
            "content-disposition": `attachment; filename="treebook-${nodeId}.md"`,
          });
          res.end(core.exportPath(nodeId));
          return;
        }
      }

      const jobMatch = route.match(/^\/api\/jobs\/([^/]+)\/(retry|cancel)$/);
      if (req.method === "POST" && jobMatch) {
        const jobId = decodeURIComponent(jobMatch[1]);
        return sendJson(res, 200, jobMatch[2] === "retry" ? core.retryJob(jobId) : core.cancelJob(jobId));
      }

      const planMatch = route.match(/^\/api\/plans\/([^/]+)\/status$/);
      if (req.method === "POST" && planMatch) {
        return sendJson(
          res,
          200,
          core.setPlanStatus(decodeURIComponent(planMatch[1]), (str(body.status) as never) ?? "paused"),
        );
      }

      return sendJson(res, 404, { error: "not found" });
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  return server;
}

export function listen(core: Treebook, options: ServerOptions): Promise<http.Server> {
  const server = createHttpServer(core, options);
  return new Promise((resolve) => {
    server.listen(options.port, options.host ?? "127.0.0.1", () => resolve(server));
  });
}
