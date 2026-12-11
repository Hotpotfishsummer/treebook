# treebook design

## Principle

The scaffold keeps the books; the harness does the writing.

- No LLM, no writing prompts, no agent flow inside treebook.
- Writing intelligence stays in the user's existing agent harness
  (DeepSeek harness, Hermes, ...), reached over MCP.
- The scaffold owns: setting packs, the story graph, per-node state
  snapshots and summaries, the generation job queue, trigger policy,
  deterministic commit validation, and the reader UI.
- Recursion lives in the scaffold (bulk plans enqueue child jobs as parents
  commit); the harness only ever writes one node per job and does not need
  to know a plan exists.

## Model

Like Git: a node is a commit, a reading path is a branch, the setting pack
is the initial version. Display labels (A, B1, C2) are derived from depth and
sibling order; IDs are stable.

- **Book**: title + setting pack (markdown) + setting version.
- **Node**: parent, type (`main`/`side`/`jump`/`merge`/`ending`), intent,
  title, body, summary, `stateAfter` snapshot, hook candidates,
  branch-local `loreUpdates`, canon status, status
  (`queued`/`claimed`/`done`/`failed`/`cancelled`/`stale`).
- **Job**: one generation request. Created together with a stub node so the
  tree shows skeletons. Carries trigger, priority, plan link,
  `depthRemaining` for auto-expansion, lease and dedupe key
  (`parent + intent`).
- **Plan**: bulk expansion (`linear` / `tree` / `frontier`) with depth,
  branching and a hard job budget.
- **Recap**: compressed path summary written by the harness when
  `context_pack` reports `needsRecap`.

Context assembly is path-based and bounded: setting + branch lore + recap +
summaries since recap + last two full nodes + current state. Sibling
branches never leak into each other; branch-local lore is inherited down its
own path only.

## Triggers

MCP is passive, so generation is pulled by the harness. The scaffold decides
*when* work exists:

1. **Click** (priority 100): clicking a hook card enqueues a job, or boosts
   the matching prefetch job instead of duplicating it.
2. **Reading prefetch** (50): opening a node enqueues its reachable hooks,
   depth 1–3, deduped, with a per-book prefetch budget. Editing the setting
   marks queued prefetch jobs `stale`.
3. **Bulk plan** (60): linear N chapters, tree depth×branching, or frontier
   fill. Estimated node count is shown before launch; budget is a hard cap;
   pause/cancel per plan; a failed node does not kill the plan.
4. **Manual** (80): harness-initiated work via MCP.

Wake channels, in order of preference:

- **Pull long-poll** (implemented): a resident harness session loops
  `task_next(waitSeconds)` → write → `node_commit`. Two tool calls per node.
- **CLI spawn** (roadmap): user-configured command template, scaffold spawns
  a fresh harness process per job; only the job id is passed.
- **Webhook doorbell** (roadmap): POST "job pending" to a harness HTTP
  endpoint; the work itself still flows over MCP.

## Validation

Deterministic data-contract checks on commit: title, body length, summary,
`stateAfter` object, at least one hook (unless ending). No opinion about the
writing. Rejections return reasons so the harness can fix and resubmit.

## Storage

Plain files, one JSON per entity under `data/books/<bookId>/`. State is
reloaded per operation so the web server and a stdio MCP process can share a
data directory at MVP scale. Job claims use leases; expired leases are
reclaimable.

## Roadmap

- CLI-spawn and webhook wake adapters; multiple parallel workers.
- Hover/dwell intent signals to reprioritize prefetch.
- Merge nodes with state reconciliation view; promote branch lore to canon.
- EPUB export; side branches as appendix.
- Markdown node files as an alternative to JSON entities.
- Per-book prefetch/token budgets surfaced in the reader.

## v0.2 additions (from docs/RESEARCH.md)

- Structured setting pack: sections (synopsis/world/characters/places/style/
  outline), style profile, must/never rules, author's note — all handed to
  the harness as explicit context-pack fields.
- Lorebook: keyword-activated entries (always-on supported), activation scans
  intent + recent nodes + state, capped, matched keys reported.
- Generation modifiers on jobs (part of the dedupe key).
- Node operations: edit, favorite, regenerate-as-sibling, prune subtree.
- Reader: setting/lore/queue/context tabs, context viewer, modifier chips,
  breadcrumb, tree search + favorites, stats, reading font/theme, keyboard
  navigation.
