import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Treebook } from "./core.js";

/**
 * MCP surface for external agent harnesses.
 * The scaffold keeps the books; the harness does the writing.
 * Tool descriptions carry the data contract only — no writing instructions.
 */

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function err(error: unknown) {
  return {
    content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
    isError: true,
  };
}

export function buildMcpServer(core: Treebook): McpServer {
  const server = new McpServer({ name: "treebook", version: "0.2.0" });

  server.registerTool(
    "book_list",
    { title: "List books", description: "List all books with node and queue counts.", inputSchema: {} },
    async () => {
      try {
        return ok(core.listBooks());
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "book_create",
    {
      title: "Create book",
      description:
        "Create a book from a setting pack (world rules, characters, places, style, preferences). " +
        "Optionally enqueue the opening chapter job.",
      inputSchema: {
        title: z.string(),
        setting: z.string().optional(),
        settingSections: z
          .object({
            synopsis: z.string().optional(),
            world: z.string().optional(),
            characters: z.string().optional(),
            places: z.string().optional(),
            style: z.string().optional(),
            outline: z.string().optional(),
          })
          .optional(),
        styleProfile: z.record(z.string(), z.string()).optional(),
        rules: z.object({ must: z.array(z.string()).optional(), never: z.array(z.string()).optional() }).optional(),
        authorNote: z.string().optional(),
        sourceMaterial: z.string().optional(),
        analyze: z.boolean().optional(),
        promptFiles: z.array(z.object({ name: z.string(), path: z.string() })).optional(),
        openingIntent: z.string().optional(),
      },
    },
    async (args) => {
      try {
        return ok(core.createBook(args));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "tree_get",
    {
      title: "Get story tree",
      description: "Get a book's full node tree (with display labels like A/B1/C2), jobs and bulk plans.",
      inputSchema: { bookId: z.string() },
    },
    async ({ bookId }) => {
      try {
        return ok(core.getTree(bookId));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "node_get",
    { title: "Get node", description: "Get one story node by id.", inputSchema: { nodeId: z.string() } },
    async ({ nodeId }) => {
      try {
        return ok(core.getNode(nodeId));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "context_pack",
    {
      title: "Get writing context",
      description:
        "Assemble everything needed to write the node after nodeId: setting pack, branch-local lore, " +
        "path recap and summaries, recent full nodes, current world state and hook candidates. " +
        "Only the ancestor chain is included; sibling branches never leak. " +
        "Includes structured setting sections, style profile, rules, author note and " +
        "keyword-activated lore entries. Pass nodeId=null plus bookId for an opening chapter; " +
        "pass intent to activate lore for a planned direction.",
      inputSchema: { nodeId: z.string().nullable(), bookId: z.string().optional(), intent: z.string().optional() },
    },
    async ({ nodeId, bookId, intent }) => {
      try {
        return ok(core.contextPack(nodeId, bookId, intent ?? ""));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "search",
    {
      title: "Search nodes",
      description: "Substring search over finished nodes in a book.",
      inputSchema: { bookId: z.string(), query: z.string() },
    },
    async ({ bookId, query }) => {
      try {
        return ok(core.search(bookId, query));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "task_next",
    {
      title: "Claim next writing job",
      description:
        "Long-poll claim of the highest-priority queued writing job. Returns the job plus its full " +
        "context pack, or null when the queue stays empty for waitSeconds. " +
        "A resident harness session should loop: task_next -> write -> node_commit -> task_next. " +
        "Use a stable workerId per session.",
      inputSchema: {
        workerId: z.string(),
        waitSeconds: z.number().min(0).max(120).optional(),
        bookId: z.string().optional().describe("Only claim jobs from this book (per-book writer model)."),
      },
    },
    async ({ workerId, waitSeconds, bookId }) => {
      try {
        const claimed = await core.taskNext(workerId, waitSeconds ?? 0, bookId);
        return ok(claimed ?? { job: null, note: "queue empty" });
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "node_commit",
    {
      title: "Commit written node",
      description:
        "Submit the finished node for a claimed job. Required: title, body, one-paragraph summary, " +
        "stateAfter (world-state snapshot object: time, location, characters, unresolved, ...), " +
        "and hooks (1-6 next-step candidates shown as cards to the reader). " +
        "Optional loreUpdates are stored as branch-local setting additions. " +
        "Commits missing required fields are rejected with the reasons.",
      inputSchema: {
        jobId: z.string(),
        workerId: z.string(),
        title: z.string(),
        body: z.string(),
        summary: z.string(),
        stateAfter: z.record(z.string(), z.unknown()),
        hooks: z.array(z.string()),
        loreUpdates: z.array(z.string()).optional(),
      },
    },
    async ({ jobId, workerId, ...input }) => {
      try {
        return ok(core.commitJob(jobId, workerId, input));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "task_fail",
    {
      title: "Fail a job",
      description: "Mark a claimed job as failed with a reason. The stub node stays visible for retry.",
      inputSchema: { jobId: z.string(), workerId: z.string(), error: z.string() },
    },
    async ({ jobId, workerId, error }) => {
      try {
        return ok(core.failJob(jobId, workerId, error));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "recap_create",
    {
      title: "Store path recap",
      description:
        "Store a compressed recap of the path up to nodeId. Later context packs use it instead of " +
        "every ancestor summary. Write one when context_pack reports needsRecap=true.",
      inputSchema: { nodeId: z.string(), text: z.string() },
    },
    async ({ nodeId, text }) => {
      try {
        return ok(core.createRecap(nodeId, text));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "export_path",
    {
      title: "Export a path as markdown",
      description: "Linearize the ancestor path ending at nodeId into a markdown ebook.",
      inputSchema: { nodeId: z.string() },
    },
    async ({ nodeId }) => {
      try {
        return { content: [{ type: "text" as const, text: core.exportPath(nodeId) }] };
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "lore_upsert",
    {
      title: "Add or update a lore entry",
      description:
        "Add/update a keyword-activated lore entry (character, place, faction, item, rule). " +
        "Entries fire into the context pack when a key appears in the intent or recent nodes, " +
        "or always when always=true. Content must be self-contained: include the name inside it.",
      inputSchema: {
        bookId: z.string(),
        id: z.string().optional(),
        title: z.string(),
        category: z.string().optional(),
        keys: z.array(z.string()),
        content: z.string(),
        always: z.boolean().optional(),
        enabled: z.boolean().optional(),
      },
    },
    async ({ bookId, ...entry }) => {
      try {
        return ok(core.upsertLore(bookId, { ...entry, category: entry.category ?? "其他", always: entry.always ?? false, enabled: entry.enabled ?? true }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "book_settings_update",
    {
      title: "Update book settings",
      description:
        "Update structured setting sections, style profile, must/never rules or the author note. " +
        "Section changes bump the setting version and invalidate queued prefetch jobs.",
      inputSchema: {
        bookId: z.string(),
        title: z.string().optional(),
        settingSections: z.record(z.string(), z.string()).optional(),
        styleProfile: z.record(z.string(), z.string()).optional(),
        rules: z.object({ must: z.array(z.string()).optional(), never: z.array(z.string()).optional() }).optional(),
        authorNote: z.string().optional(),
        promptFiles: z.array(z.object({ name: z.string(), path: z.string() })).optional(),
      },
    },
    async ({ bookId, ...input }) => {
      try {
        return ok(core.updateBookSettings(bookId, input as never));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "book_get",
    {
      title: "Get book",
      description: "Get a book's full settings, source material, analysis status and prompt files.",
      inputSchema: { bookId: z.string() },
    },
    async ({ bookId }) => {
      try {
        return ok(core.getBook(bookId));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "analysis_complete",
    {
      title: "Complete source analysis",
      description:
        "Mark a book's source-material analysis done (after filling setting sections / lore via " +
        "book_settings_update and lore_upsert). Queued opening jobs then proceed.",
      inputSchema: { bookId: z.string(), summary: z.string() },
    },
    async ({ bookId, summary }) => {
      try {
        return ok(core.setAnalysis(bookId, "done", summary));
      } catch (e) {
        return err(e);
      }
    },
  );

  return server;
}
