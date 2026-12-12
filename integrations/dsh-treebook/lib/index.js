/**
 * dsh-treebook —— 树书在 dsh 宿主侧的注册插件。
 *
 * 为什么需要它：工作区注册表的权威状态在 dsh 宿主进程内存里
 * （ctx.workspaceRegistry），直接改 storages/workspace.json 不会进
 * 原生侧栏，下一次宿主写注册表还会把外部改动覆盖掉。所以树书 worker
 * 通过本插件的端点走正规注册路径：
 *
 *   POST /treebook-api/register  { path, title, sessionIds? }
 *     → resolveByPath 已有则复用，否则 workspaceRegistry.create
 *     → title 不同则 setTitle
 *     → sessionIds 逐个 attachSession（单个失败不阻断其余）
 *   GET  /treebook-api/health
 *
 * 红线：只 import node: 内置模块；只允许注册 ALLOWED_BASE 之下的目录。
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";

export const inject = ["webServer", "workspaceRegistry"];

const PLUGIN = "dsh-treebook";
const ALLOWED_BASE = resolve(process.env.TREEBOOK_DSH_BASE || "/home/hotpotfish/dsh-workspace/projects/treebook");
const MAX_BODY_BYTES = 64 * 1024;
// Shared secret with the treebook worker: routes are anonymous-admission
// (the worker has no browser cookie) but require this header. Token lives
// in a file next to the plugin, never in the repo.
const TOKEN_FILE = process.env.TREEBOOK_DSH_TOKEN_FILE || new URL("../token", import.meta.url).pathname;
function authorized(req) {
  try {
    const expected = Buffer.from(readFileSync(TOKEN_FILE, "utf8").trim());
    const given = Buffer.from(String(req.headers["x-treebook-token"] || ""));
    return expected.length > 0 && given.length === expected.length && timingSafeEqual(given, expected);
  } catch {
    return false;
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) reject(new Error("body too large"));
      else chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export function apply(ctx, _config) {
  ctx.effect(() => {
    const offHealth = ctx.webServer.register({
      kind: "exact",
      auth: "anonymous",
      path: "/treebook-api/health",
      handler: (req, res) => {
        if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "use GET" });
        sendJson(res, 200, { ok: true, plugin: PLUGIN, allowedBase: ALLOWED_BASE });
      },
    });

    const offRegister = ctx.webServer.register({
      kind: "exact",
      auth: "anonymous",
      path: "/treebook-api/register",
      handler: async (req, res) => {
        if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "use POST" });
        if (!authorized(req)) return sendJson(res, 401, { ok: false, error: "bad treebook token" });
        try {
          const body = await readBody(req);
          const path = typeof body.path === "string" ? resolve(body.path) : "";
          const title = typeof body.title === "string" ? body.title.trim() : "";
          const sessionIds = Array.isArray(body.sessionIds) ? body.sessionIds.filter((s) => typeof s === "string") : [];
          if (!isAbsolute(path)) return sendJson(res, 400, { ok: false, error: "path must be absolute" });
          const rel = relative(ALLOWED_BASE, path);
          if (rel.startsWith("..") || rel.includes(`..${sep}`)) {
            return sendJson(res, 403, { ok: false, error: `path outside allowed base ${ALLOWED_BASE}` });
          }
          let workspace = await ctx.workspaceRegistry.resolveByPath(path);
          let created = false;
          if (!workspace) {
            workspace = await ctx.workspaceRegistry.create(path);
            created = true;
          }
          if (title && workspace.title !== title) {
            const conflict = ctx.workspaceRegistry
              .list()
              .some((candidate) => candidate.id !== workspace.id && candidate.title === title);
            if (!conflict) await workspace.setTitle(title);
          }
          const attached = [];
          const failed = [];
          for (const sessionId of sessionIds) {
            try {
              await workspace.attachSession(sessionId);
              attached.push(sessionId);
            } catch (err) {
              failed.push({ sessionId, error: String(err?.message || err) });
            }
          }
          sendJson(res, 200, {
            ok: true,
            created,
            workspace: { id: workspace.id, path: workspace.path, title: workspace.title, sessionIds: [...workspace.sessionIds] },
            attached,
            failed,
          });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: String(err?.message || err) });
        }
      },
    });

    return () => {
      offHealth();
      offRegister();
    };
  });
}
