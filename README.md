# treebook

Tree-structured ebook scaffold: a branching story graph (A → B1/B2/B3 → C1/C2/C3,
side branches, jump links), a generation job queue, a reader web UI, and MCP tools
for external agent harnesses.

**The scaffold keeps the books; your harness does the writing.**
treebook contains no LLM, no writing prompts and no agent flow. It stores the
setting pack, the node tree, per-node state snapshots and summaries, decides
*when* a node should be generated (click / reading prefetch / bulk expansion),
and hands each writing job to whatever harness you already use
(DeepSeek harness, Hermes, Claude Code, ...) over MCP.

## Quickstart

```bash
npm install
npm run build
npm run demo          # seed a demo book + opening job
npm start             # reader at http://127.0.0.1:8787/ , MCP at /mcp
```

Then connect your harness (see below) and tell it to work the queue.
No harness handy? `npm run mock` runs a template-based mock worker through the
real MCP endpoint so you can see the loop end to end.

## How generation is triggered

Every generation is a **job**. Creating a job also creates a stub node, so the
tree shows a skeleton while your harness writes.

| Trigger | What happens | Priority |
|---|---|---|
| **Click** a hook card in the reader | Job enqueued immediately (or boosts an existing prefetch job) | 100 |
| **Reading prefetch** | Opening a node speculatively enqueues generation for all its reachable hook cards, depth-limited (1–3), deduped, budget-capped | 50 |
| **Bulk plan** | One click expands linearly (N chapters), as a tree (depth × branching), or fills every ungenerated card. The scaffold enqueues child jobs as parents commit; the harness only ever writes one node at a time | 60 |
| **Manual** | Your harness creates work itself via MCP | 80 |

A resident harness session loops on the pull channel:

```
task_next(workerId, waitSeconds=60)   -> job + full context pack
... write the node however you like ...
node_commit(jobId, workerId, title, body, summary, stateAfter, hooks)
task_next(...)                        -> next job
```

Each chapter costs exactly two tool calls. Commits missing the data contract
(summary, state snapshot, hook candidates) are rejected with reasons.

## MCP tools

| Tool | Purpose |
|---|---|
| `book_list` / `book_create` | Books and setting packs |
| `tree_get` / `node_get` | Story tree with display labels (A, B1, C2, ...) |
| `context_pack` | Everything needed to write after a node: setting, branch-local lore, path recap + summaries, recent full nodes, current state. Ancestor chain only — sibling branches never leak |
| `task_next` | Long-poll claim of the highest-priority job, returns job + context pack |
| `node_commit` / `task_fail` | Submit / fail a claimed job |
| `recap_create` | Store a compressed path recap (when `context_pack` says `needsRecap`) |
| `search` / `export_path` | Find nodes; linearize a path to a markdown ebook |

### Connect a harness

Streamable HTTP (while `npm start` is running):

```json
{ "mcpServers": { "treebook": { "url": "http://127.0.0.1:8787/mcp" } } }
```

stdio (harness spawns the server):

```json
{
  "mcpServers": {
    "treebook": {
      "command": "node",
      "args": ["/path/to/treebook/dist/cli.js", "mcp", "--data", "/path/to/treebook/data"]
    }
  }
}
```

Both transports can share one data directory. Set `TREEBOOK_TOKEN` and send
`Authorization: Bearer <token>` when exposing the HTTP server beyond localhost
(e.g. over Tailscale); bind with `--host`.

## Concepts

- **Setting pack** — free-form markdown per book: world rules, characters,
  places, style, preferences. Versioned; editing it invalidates queued
  prefetch jobs written against the old setting.
- **Node** — one generated section with title, body, one-paragraph summary,
  `stateAfter` world-state snapshot, hook cards for the next step, optional
  branch-local `loreUpdates`, type (`main`/`side`/`jump`/`merge`/`ending`)
  and canon status (`mainline`/`if`/`side`/`discarded`).
- **Path** — an ancestor chain. Context assembly, recaps and export all work
  on paths, so a book can grow indefinitely without blowing up context.
- **Plan** — a bulk expansion with mode, depth, branching and a hard job
  budget. Progress, pause and cancel are visible in the reader.

## Data layout

Plain files, one directory per book, one JSON file per entity:

```
data/books/<bookId>/
  book.json
  nodes/<nodeId>.json
  jobs/<jobId>.json
  plans/<planId>.json
  recaps/<recapId>.json
```

Git-friendly and inspectable; delete `data/` to start over.

## Development

```bash
npm test    # build + end-to-end smoke test with the mock harness over MCP
```

See [docs/DESIGN.md](docs/DESIGN.md) for the architecture and roadmap.

## License

MIT
