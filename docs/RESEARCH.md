# Research notes: what comparable tools teach treebook

Surveyed 2026-12-12. treebook's constraint stays: no LLM, no writing prompts,
no agent flow in the scaffold — the external harness writes. Everything below
is therefore about *what data the scaffold should keep and how it should hand
it over*, plus reader interaction.

## Findings

### Layered context beats one big setting blob
NovelAI and AI Dungeon converge on the same layers: always-on memory / plot
essentials for lasting facts, an author's note placed near the newest text
for immediate steering (strong effect, keep it short), keyword-triggered
lorebook / story cards for facts that only matter sometimes, a running
summary for old plot, and recent text. A context viewer showing exactly what
was sent (and why each lore entry fired) is considered essential for
debugging drift.
Sources: https://troiana.net/guides/novelai/ ,
https://arcanumrpgs.com/blog/novelai-memory-authors-note/ ,
https://aimojo.io/tools/ai-dungeon/

### Lorebooks are keyword-activated dictionaries
SillyTavern World Info entries carry keys, content, constant (always-on),
enabled, insertion order and a token budget; keys are scanned against recent
messages, and only the content reaches the model, so entries must be
self-contained. Character cards separate description, personality, scenario
and example dialogue.
Sources: https://arcanumrpgs.com/blog/sillytavern-lorebook/ ,
https://airmore.ai/ai-review/sillytavern-beginners-guide

### Story bibles are sectioned; codexes auto-inject
Sudowrite's Story Bible is sectioned (synopsis, genre, style, characters,
worldbuilding, outline, scenes) and read on every generation. NovelCrafter's
Codex is a structured wiki whose entries are auto-injected when relevant,
with relations, mentions and progressions.
Sources: https://www.revise.net/blog/sudowrite-vs-novelcrafter ,
https://blog.chapter.pub/sudowrite-vs-novelcrafter/

### Edit / retry / branch are core interactions
AI Dungeon treats edit, retry, undo/redo and branching as first-class;
NovelAI keeps an edit history timeline so alternate takes coexist. Fixing a
passage before it becomes history matters more than regenerating everything.
Source: https://aimojo.io/tools/ai-dungeon/

## Decisions for treebook v0.2

Adopted:
- **Structured setting pack**: sections (synopsis / world / characters /
  places / style / outline) instead of one free-form blob, still composed
  into a single `setting` string for compatibility.
- **Style profile** as data: genre, POV, tense, tone, pace, dialogue level,
  target chapter length — handed to the harness as explicit fields.
- **Rules**: `must` / `never` lists (plot essentials / AI instructions).
- **Author's note**: short, strong, immediate steering, separate from the
  setting pack.
- **Lorebook**: entries with keys, category, content, always-on flag;
  activation scans intent + recent nodes + state; activated entries (with
  matched keys) ride in the context pack, capped.
- **Context viewer** in the reader: see the exact pack a harness would get
  for the current node, including which lore fired and why.
- **Generation modifiers** (chips): 细写 / 快进 / 换视角 / 更悬疑 / 更甜 /
  加长 / 缩短, attached to the job, part of the dedupe key so the same hook
  with a different modifier is a different branch.
- **Node operations**: edit title/body/summary in place, favorite,
  regenerate as a sibling version, prune a subtree, canon marking.
- **Reader quality of life**: breadcrumb path, word counts and book stats,
  tree search + favorites filter, queue panel with retry/cancel, reading
  font size and theme, keyboard navigation (1–6 pick a card, arrows move
  through the tree).

Deferred:
- Character-card structured fields and relations graph (Codex-style);
  lore entries with a `character` category cover the MVP need.
- Secondary keys / regex keys / probability for lore activation.
- Branch comparison view and merge reconciliation.
- EPUB export, CLI-spawn and webhook wake adapters.
