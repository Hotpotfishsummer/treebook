import { Store, newId, now } from "./store.js";
import type {
  Book,
  BookRules,
  CanonStatus,
  Job,
  LoreEntry,
  NodeType,
  Plan,
  PlanMode,
  Recap,
  SettingSections,
  State,
  StoryNode,
  StyleProfile,
  PromptFile,
  WriterModel,
  Trigger,
} from "./types.js";

export interface CoreOptions {
  /** Cap on total prefetch jobs per book, a cost guardrail for speculative generation. */
  maxPrefetchPerBook?: number;
  leaseMs?: number;
}

export const PRIORITY: Record<Trigger, number> = {
  click: 100,
  bulk: 60,
  prefetch: 50,
  manual: 80,
};

function fail(message: string): never {
  throw new Error(message);
}

export function emptySections(): SettingSections {
  return { synopsis: "", world: "", characters: "", places: "", style: "", outline: "" };
}

export function emptyStyle(): StyleProfile {
  return { genre: "", pov: "", tense: "", tone: "", pace: "", dialogue: "", chapterLength: "" };
}

const SECTION_HEADINGS: Array<[keyof SettingSections, string]> = [
  ["synopsis", "梗概"],
  ["world", "世界"],
  ["characters", "人物"],
  ["places", "地点"],
  ["style", "文风"],
  ["outline", "大纲"],
];

export function composeSetting(sections: SettingSections): string {
  return SECTION_HEADINGS.filter(([key]) => sections[key]?.trim())
    .map(([key, heading]) => `## ${heading}\n${sections[key].trim()}`)
    .join("\n\n");
}

/** Fill defaults for books created before structured settings existed. */
export function normalizeBook(book: Book): Book {
  book.settingSections = { ...emptySections(), ...(book.settingSections ?? {}) };
  const hasSections = Object.values(book.settingSections).some((v) => v?.trim());
  if (!hasSections && book.setting?.trim()) book.settingSections.world = book.setting;
  if (hasSections) book.setting = composeSetting(book.settingSections) || book.setting;
  book.styleProfile = { ...emptyStyle(), ...(book.styleProfile ?? {}) };
  book.rules = { must: book.rules?.must ?? [], never: book.rules?.never ?? [] };
  book.authorNote = book.authorNote ?? "";
  book.writerModel = { provider: "", model: "", reasoningEffort: "", ...((book.writerModel ?? {}) as Partial<WriterModel>) };
  book.loreEntries = book.loreEntries ?? [];
  book.sourceMaterial = book.sourceMaterial ?? "";
  book.analysisStatus = book.analysisStatus ?? "none";
  book.analysisSummary = book.analysisSummary ?? "";
  book.promptFiles = book.promptFiles ?? [];
  return book;
}

/** Display label like A / B1 / C2, derived from depth + sibling order. IDs stay stable. */
export function computeLabels(nodes: StoryNode[]): Map<string, string> {
  const labels = new Map<string, string>();
  const children = new Map<string | null, StoryNode[]>();
  for (const n of nodes) {
    const arr = children.get(n.parentId) ?? [];
    arr.push(n);
    children.set(n.parentId, arr);
  }
  for (const arr of children.values()) arr.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const walk = (parentId: string | null, depth: number) => {
    const letter = depth < 26 ? String.fromCharCode(65 + depth) : `L${depth}`;
    (children.get(parentId) ?? []).forEach((node, i) => {
      labels.set(node.id, depth === 0 ? letter : `${letter}${i + 1}`);
      walk(node.id, depth + 1);
    });
  };
  walk(null, 0);
  return labels;
}

/** Node count of a full tree expansion, shown to the user before launching a bulk plan. */
export function estimateTreeNodes(depth: number, branching: number): number {
  if (branching <= 1) return depth;
  let total = 0;
  let level = 1;
  for (let d = 0; d < depth; d++) {
    level *= branching;
    total += level;
  }
  return total;
}

export class Treebook {
  readonly store: Store;
  private maxPrefetchPerBook: number;
  private leaseMs: number;

  constructor(dataDir: string, options: CoreOptions = {}) {
    this.store = new Store(dataDir);
    this.maxPrefetchPerBook = options.maxPrefetchPerBook ?? 200;
    this.leaseMs = options.leaseMs ?? 15 * 60 * 1000;
  }

  // ---------- books & setting ----------

  createBook(input: {
    title: string;
    setting?: string;
    settingSections?: Partial<SettingSections>;
    styleProfile?: Partial<StyleProfile>;
    rules?: Partial<BookRules>;
    authorNote?: string;
    writerModel?: Partial<WriterModel>;
    sourceMaterial?: string;
    analyze?: boolean;
    promptFiles?: PromptFile[];
    loreEntries?: Array<Omit<LoreEntry, "id"> & { id?: string }>;
    openingIntent?: string;
  }): { book: Book; openingJob: Job | null } {
    if (!input.title?.trim()) fail("title is required");
    const sections = { ...emptySections(), ...(input.settingSections ?? {}) };
    if (!Object.values(sections).some((v) => v?.trim()) && input.setting?.trim()) {
      sections.world = input.setting;
    }
    if (!Object.values(sections).some((v) => v?.trim()) && !input.sourceMaterial?.trim())
      fail("setting or sourceMaterial is required");
    if (!Object.values(sections).some((v) => v?.trim()) && input.sourceMaterial?.trim() && !input.analyze)
      sections.world = input.sourceMaterial;
    const book: Book = {
      id: newId("book"),
      title: input.title.trim(),
      setting: composeSetting(sections),
      settingSections: sections,
      styleProfile: { ...emptyStyle(), ...(input.styleProfile ?? {}) },
      rules: { must: [], never: [], ...(input.rules ?? {}) },
      authorNote: input.authorNote ?? "",
      writerModel: { provider: "", model: "", reasoningEffort: "", ...(input.writerModel ?? {}) },
      sourceMaterial: input.sourceMaterial ?? "",
      analysisStatus: input.analyze ? "pending" : "none",
      analysisSummary: "",
      promptFiles: input.promptFiles ?? [],
      loreEntries: (input.loreEntries ?? []).map((e) => ({ ...e, id: e.id ?? newId("lore") })),
      settingVersion: 1,
      currentNodeId: null,
      createdAt: now(),
      updatedAt: now(),
    };
    this.store.saveBook(book);
    let openingJob: Job | null = null;
    if (input.openingIntent?.trim()) {
      openingJob = this.createJob({
        bookId: book.id,
        parentNodeId: null,
        intent: input.openingIntent.trim(),
        type: "main",
        trigger: "click",
      }).job;
    }
    this.store.emitChange();
    return { book, openingJob };
  }

  listBooks(): Array<Book & { nodeCount: number; doneCount: number; queuedJobs: number }> {
    const s = this.store.load();
    return s.books
      .map(normalizeBook)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((book) => ({
        ...book,
        nodeCount: s.nodes.filter((n) => n.bookId === book.id).length,
        doneCount: s.nodes.filter((n) => n.bookId === book.id && n.status === "done").length,
        queuedJobs: s.jobs.filter((j) => j.bookId === book.id && (j.status === "queued" || j.status === "claimed")).length,
      }));
  }

  getBook(bookId: string): Book {
    const book = this.store.load().books.find((b) => b.id === bookId);
    if (!book) fail(`book not found: ${bookId}`);
    return normalizeBook(book);
  }

  updateBookSettings(
    bookId: string,
    input: {
      title?: string;
      settingSections?: Partial<SettingSections>;
      styleProfile?: Partial<StyleProfile>;
      rules?: Partial<BookRules>;
      authorNote?: string;
      writerModel?: Partial<WriterModel>;
      promptFiles?: PromptFile[];
    },
  ): Book {
    const s = this.store.load();
    const book = normalizeBook(s.books.find((b) => b.id === bookId) ?? fail(`book not found: ${bookId}`));
    if (input.title?.trim()) book.title = input.title.trim();
    if (input.settingSections) {
      book.settingSections = { ...book.settingSections, ...input.settingSections };
      book.setting = composeSetting(book.settingSections);
      book.settingVersion += 1;
      this.invalidatePrefetch(s, bookId);
    }
    if (input.styleProfile) book.styleProfile = { ...book.styleProfile, ...input.styleProfile };
    if (input.rules) book.rules = { ...book.rules, ...input.rules };
    if (input.authorNote !== undefined) book.authorNote = input.authorNote;
    if (input.writerModel) book.writerModel = { ...book.writerModel, ...input.writerModel };
    if (input.promptFiles) book.promptFiles = input.promptFiles;
    book.updatedAt = now();
    this.store.saveBook(book);
    this.store.emitChange();
    return book;
  }

  private invalidatePrefetch(s: State, bookId: string): void {
    for (const job of s.jobs) {
      if (job.bookId === bookId && job.trigger === "prefetch" && job.status === "queued") {
        job.status = "stale";
        job.updatedAt = now();
        this.store.saveJob(job);
        const node = s.nodes.find((n) => n.id === job.nodeId);
        if (node && node.status === "queued") {
          node.status = "stale";
          node.updatedAt = now();
          this.store.saveNode(node);
        }
      }
    }
  }

  upsertLore(bookId: string, entry: Omit<LoreEntry, "id"> & { id?: string }): LoreEntry {
    if (!entry.title?.trim()) fail("lore title is required");
    if (!entry.content?.trim()) fail("lore content is required");
    const s = this.store.load();
    const book = normalizeBook(s.books.find((b) => b.id === bookId) ?? fail(`book not found: ${bookId}`));
    const clean: LoreEntry = {
      id: entry.id ?? newId("lore"),
      title: entry.title.trim(),
      category: entry.category?.trim() || "其他",
      keys: (entry.keys ?? []).map((k) => k.trim()).filter(Boolean),
      content: entry.content.trim(),
      always: Boolean(entry.always),
      enabled: entry.enabled !== false,
    };
    const idx = book.loreEntries.findIndex((e) => e.id === clean.id);
    if (idx >= 0) book.loreEntries[idx] = clean;
    else book.loreEntries.push(clean);
    book.updatedAt = now();
    this.store.saveBook(book);
    this.store.emitChange();
    return clean;
  }

  deleteLore(bookId: string, loreId: string): void {
    const s = this.store.load();
    const book = normalizeBook(s.books.find((b) => b.id === bookId) ?? fail(`book not found: ${bookId}`));
    book.loreEntries = book.loreEntries.filter((e) => e.id !== loreId);
    book.updatedAt = now();
    this.store.saveBook(book);
    this.store.emitChange();
  }

  updateSetting(bookId: string, setting: string): Book {
    const s = this.store.load();
    const book = normalizeBook(s.books.find((b) => b.id === bookId) ?? fail(`book not found: ${bookId}`));
    book.settingSections.world = setting;
    book.setting = composeSetting(book.settingSections);
    book.settingVersion += 1;
    book.updatedAt = now();
    this.store.saveBook(book);
    // Speculative work written against the old setting is no longer trustworthy.
    this.invalidatePrefetch(s, bookId);
    this.store.emitChange();
    return book;
  }

  setCurrentNode(bookId: string, nodeId: string | null): void {
    const s = this.store.load();
    const book = s.books.find((b) => b.id === bookId);
    if (!book) return;
    book.currentNodeId = nodeId;
    book.updatedAt = now();
    this.store.saveBook(book);
  }

  // ---------- tree reads ----------

  getTree(bookId: string): {
    book: Book;
    nodes: Array<StoryNode & { label: string }>;
    jobs: Job[];
    plans: Plan[];
    stats: { totalWords: number; doneNodes: number; leaves: number; maxDepth: number; favorites: number };
  } {
    const s = this.store.load();
    const book = normalizeBook(s.books.find((b) => b.id === bookId) ?? fail(`book not found: ${bookId}`));
    const nodes = s.nodes.filter((n) => n.bookId === bookId);
    const labels = computeLabels(nodes);
    return {
      book,
      nodes: nodes
        .map((n) => ({ ...n, label: labels.get(n.id) ?? "?" }))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      jobs: s.jobs.filter((j) => j.bookId === bookId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      plans: s.plans.filter((p) => p.bookId === bookId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      stats: {
        totalWords: nodes.filter((n) => n.status === "done").reduce((sum, n) => sum + n.body.length, 0),
        doneNodes: nodes.filter((n) => n.status === "done").length,
        leaves: nodes.filter((n) => !nodes.some((c) => c.parentId === n.id)).length,
        maxDepth: nodes.reduce((max, n) => Math.max(max, n.depth), 0),
        favorites: nodes.filter((n) => n.favorite).length,
      },
    };
  }

  getNode(nodeId: string): StoryNode & { label: string } {
    const s = this.store.load();
    const node = s.nodes.find((n) => n.id === nodeId) ?? fail(`node not found: ${nodeId}`);
    const labels = computeLabels(s.nodes.filter((n) => n.bookId === node.bookId));
    return { ...node, label: labels.get(node.id) ?? "?" };
  }

  private pathTo(s: State, nodeId: string): StoryNode[] {
    const byId = new Map(s.nodes.map((n) => [n.id, n]));
    const path: StoryNode[] = [];
    let cur = byId.get(nodeId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      path.unshift(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return path;
  }

  /**
   * The one context packet a harness needs before writing the next node.
   * Ancestor chain only: sibling branches never leak into each other.
   */
  private activateLore(
    book: Book,
    scanText: string,
  ): Array<{ title: string; category: string; content: string; matchedKeys: string[]; always: boolean }> {
    const hay = scanText.toLowerCase();
    const activated = [];
    let budget = 6000;
    for (const entry of book.loreEntries) {
      if (!entry.enabled) continue;
      const matchedKeys = entry.keys.filter((k) => k && hay.includes(k.toLowerCase()));
      if (!entry.always && matchedKeys.length === 0) continue;
      if (entry.content.length > budget && activated.length > 0) continue;
      budget -= entry.content.length;
      activated.push({
        title: entry.title,
        category: entry.category,
        content: entry.content,
        matchedKeys,
        always: entry.always,
      });
      if (activated.length >= 12) break;
    }
    return activated;
  }

  private bookContext(book: Book): Record<string, unknown> {
    return {
      bookId: book.id,
      bookTitle: book.title,
      setting: book.setting,
      settingSections: book.settingSections,
      styleProfile: book.styleProfile,
      rules: book.rules,
      authorNote: book.authorNote,
      promptFiles: book.promptFiles,
      sourceMaterial: book.sourceMaterial,
      settingVersion: book.settingVersion,
    };
  }

  contextPack(nodeId: string | null, bookIdHint?: string, intent = ""): Record<string, unknown> {
    const s = this.store.load();
    if (nodeId === null) {
      const book = normalizeBook(
        s.books.find((b) => b.id === bookIdHint) ?? fail("bookId is required when nodeId is null"),
      );
      return {
        ...this.bookContext(book),
        activatedLore: this.activateLore(book, intent),
        branchLore: [],
        recap: null,
        pathSummaries: [],
        recentNodes: [],
        currentState: {},
        hooks: [],
        needsRecap: false,
      };
    }
    const node = s.nodes.find((n) => n.id === nodeId) ?? fail(`node not found: ${nodeId}`);
    const book = normalizeBook(s.books.find((b) => b.id === node.bookId) ?? fail(`book not found: ${node.bookId}`));
    const path = this.pathTo(s, nodeId).filter((n) => n.status === "done");
    const pathIds = new Set(path.map((n) => n.id));
    const recaps = s.recaps
      .filter((r) => r.bookId === book.id && pathIds.has(r.nodeId))
      .sort((a, b) => path.findIndex((n) => n.id === b.nodeId) - path.findIndex((n) => n.id === a.nodeId));
    const recap = recaps[0] ?? null;
    const recapIndex = recap ? path.findIndex((n) => n.id === recap.nodeId) : -1;
    const sinceRecap = path.slice(recapIndex + 1);
    const scanText = [
      intent,
      ...path.slice(-3).map((n) => `${n.title} ${n.summary} ${n.body.slice(-1500)}`),
      JSON.stringify(node.stateAfter),
      node.hooks.join(" "),
    ].join("\n");
    return {
      ...this.bookContext(book),
      activatedLore: this.activateLore(book, scanText),
      branchLore: path.flatMap((n) => n.loreUpdates),
      recap: recap ? { nodeId: recap.nodeId, text: recap.text } : null,
      pathSummaries: sinceRecap.map((n) => ({ nodeId: n.id, title: n.title, summary: n.summary })),
      recentNodes: path.slice(-2).map((n) => ({ nodeId: n.id, title: n.title, body: n.body })),
      currentNodeId: node.id,
      currentState: node.stateAfter,
      hooks: node.hooks,
      needsRecap: sinceRecap.length > 8,
    };
  }

  search(bookId: string, query: string): Array<{ nodeId: string; title: string; snippet: string }> {
    const s = this.store.load();
    const q = query.toLowerCase();
    const hits: Array<{ nodeId: string; title: string; snippet: string }> = [];
    for (const n of s.nodes) {
      if (n.bookId !== bookId || n.status !== "done") continue;
      const hay = `${n.title}\n${n.summary}\n${n.body}`;
      const idx = hay.toLowerCase().indexOf(q);
      if (idx >= 0) hits.push({ nodeId: n.id, title: n.title, snippet: hay.slice(Math.max(0, idx - 40), idx + 80) });
    }
    return hits.slice(0, 20);
  }

  // ---------- jobs: every generation is a job ----------

  createJob(input: {
    bookId: string;
    parentNodeId: string | null;
    intent: string;
    type?: NodeType;
    trigger: Trigger;
    priority?: number;
    planId?: string | null;
    depthRemaining?: number;
    modifier?: string;
    guidance?: string;
    resumeSessionId?: string | null;
    forceNew?: boolean;
  }): { job: Job; node: StoryNode; deduped: boolean } {
    if (!input.intent?.trim()) fail("intent is required");
    const s = this.store.load();
    const book = s.books.find((b) => b.id === input.bookId) ?? fail(`book not found: ${input.bookId}`);
    const parent = input.parentNodeId ? s.nodes.find((n) => n.id === input.parentNodeId) : null;
    if (input.parentNodeId && !parent) fail(`parent node not found: ${input.parentNodeId}`);
    if (parent && parent.bookId !== book.id) fail("parent node belongs to another book");

    const modifier = input.modifier?.trim() ?? "";
    const dedupeKey = `${input.parentNodeId ?? "root"}::${input.intent.trim()}::${modifier}`;
    const existing = input.forceNew
      ? undefined
      : s.jobs.find(
          (j) =>
            j.bookId === book.id &&
            // v0.1 jobs have no modifier suffix in their dedupe key
            (j.dedupeKey === dedupeKey ||
              (modifier === "" && j.dedupeKey === `${input.parentNodeId ?? "root"}::${input.intent.trim()}`)) &&
            ["queued", "claimed", "done"].includes(j.status),
        );
    if (existing) {
      // A click on an already-prefetching card just boosts its priority.
      if (input.trigger === "click" && existing.status !== "done" && existing.priority < PRIORITY.click) {
        existing.priority = PRIORITY.click;
        existing.trigger = "click";
        existing.updatedAt = now();
        this.store.saveJob(existing);
        this.store.emitChange();
      }
      const node = s.nodes.find((n) => n.id === existing.nodeId) ?? fail("stub node missing");
      return { job: existing, node, deduped: true };
    }

    if (input.trigger === "prefetch") {
      const count = s.jobs.filter((j) => j.bookId === book.id && j.trigger === "prefetch").length;
      if (count >= this.maxPrefetchPerBook) fail(`prefetch budget exhausted for this book (${this.maxPrefetchPerBook})`);
    }

    const node: StoryNode = {
      id: newId("node"),
      bookId: book.id,
      parentId: input.parentNodeId,
      type: input.type ?? "main",
      status: "queued",
      intent: input.intent.trim(),
      title: "",
      body: "",
      summary: "",
      stateAfter: {},
      hooks: [],
      loreUpdates: [],
      canon: input.type === "side" ? "side" : "if",
      favorite: false,
      edited: false,
      sessionId: null,
      jobId: null,
      depth: parent ? parent.depth + 1 : 0,
      createdAt: now(),
      updatedAt: now(),
    };
    const job: Job = {
      id: newId("job"),
      bookId: book.id,
      nodeId: node.id,
      parentNodeId: input.parentNodeId,
      intent: input.intent.trim(),
      modifier,
      guidance: input.guidance?.trim() ?? "",
      resumeSessionId: input.resumeSessionId ?? null,
      type: input.type ?? "main",
      trigger: input.trigger,
      priority: input.priority ?? PRIORITY[input.trigger],
      status: "queued",
      planId: input.planId ?? null,
      depthRemaining: input.depthRemaining ?? 0,
      attempts: 0,
      claimedBy: null,
      leaseUntil: null,
      error: null,
      dedupeKey,
      createdAt: now(),
      updatedAt: now(),
    };
    node.jobId = job.id;
    this.store.saveNode(node);
    this.store.saveJob(job);
    this.store.emitChange();
    return { job, node, deduped: false };
  }

  private heartbeat(s: State, workerId: string, jobId: string | null): void {
    // Workers are tracked per book file; use the first book as registry anchor,
    // or keep a synthetic entry when no book exists yet.
    const bookId = s.books[0]?.id;
    if (!bookId) return;
    const prev = s.workers.find((w) => w.id === workerId);
    const workers = s.workers.filter((w) => w.id !== workerId);
    workers.push({
      id: workerId, lastSeenAt: now(), lastJobId: jobId,
      lastError: prev?.lastError ?? "", lastErrorAt: prev?.lastErrorAt ?? "",
    });
    this.store.saveWorkers(bookId, workers);
  }

  /** Presence ping from the worker runner, so the reader shows online even
   *  between harness spawns (the harness itself only heartbeats on claim). */
  workerHeartbeat(workerId: string): void {
    this.heartbeat(this.store.load(), workerId, null);
  }

  workerError(workerId: string, message: string): void {
    const s = this.store.load();
    const bookId = s.books[0]?.id;
    if (!bookId) return;
    const workers = s.workers.filter((w) => w.id !== workerId);
    workers.push({
      id: workerId, lastSeenAt: now(), lastJobId: null,
      lastError: message.slice(0, 500), lastErrorAt: now(),
    });
    this.store.saveWorkers(bookId, workers);
    this.store.emitChange();
  }

  workerStatus(): Array<{ id: string; lastSeenAt: string; online: boolean; lastError: string; lastErrorAt: string }> {
    const s = this.store.load();
    const cutoff = Date.now() - 90_000;
    const byId = new Map<string, (typeof s.workers)[number]>();
    for (const w of s.workers) {
      if (!byId.has(w.id) || byId.get(w.id)!.lastSeenAt < w.lastSeenAt) byId.set(w.id, w);
    }
    return [...byId.values()].map((w) => ({
      id: w.id,
      lastSeenAt: w.lastSeenAt,
      online: new Date(w.lastSeenAt).getTime() > cutoff,
      lastError: w.lastError ?? "",
      lastErrorAt: w.lastErrorAt ?? "",
    }));
  }

  private tryClaim(workerId: string, bookId?: string): { job: Job; context: Record<string, unknown> } | null {
    const s = this.store.load();
    this.heartbeat(s, workerId, null);
    const nowMs = Date.now();
    // Dependency rule for parallel generation: a job is claimable only when
    // its parent node is done (its context depends on the parent's state),
    // and two guided rewrites resuming the same harness session never run
    // at once. Independent branches claim in parallel freely.
    const doneIds = new Set(s.nodes.filter((n) => n.status === "done").map((n) => n.id));
    const busyResumeSessions = new Set(
      s.jobs
        .filter((j) => j.status === "claimed" && j.resumeSessionId && j.leaseUntil && new Date(j.leaseUntil).getTime() >= nowMs)
        .map((j) => j.resumeSessionId),
    );
    const candidates = s.jobs
      .filter(
        (j) =>
          (!bookId || j.bookId === bookId) &&
          (j.parentNodeId === null || doneIds.has(j.parentNodeId)) &&
          !(j.resumeSessionId && busyResumeSessions.has(j.resumeSessionId)) &&
          (j.status === "queued" ||
            (j.status === "claimed" && j.leaseUntil !== null && new Date(j.leaseUntil).getTime() < nowMs)),
      )
      .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));
    const job = candidates[0];
    if (!job) return null;
    job.status = "claimed";
    job.claimedBy = workerId;
    job.leaseUntil = new Date(nowMs + this.leaseMs).toISOString();
    job.attempts += 1;
    job.updatedAt = now();
    this.store.saveJob(job);
    const node = s.nodes.find((n) => n.id === job.nodeId);
    if (node) {
      node.status = "claimed";
      node.updatedAt = now();
      this.store.saveNode(node);
    }
    this.heartbeat(this.store.load(), workerId, job.id);
    this.store.emitChange();
    return {
      job,
      context: this.contextPack(job.parentNodeId, job.bookId, `${job.intent} ${job.modifier ?? ""}`),
    };
  }

  /** Long-poll claim: the pull channel a resident harness session loops on. */
  async taskNext(
    workerId: string,
    waitSeconds = 0,
    bookId?: string,
  ): Promise<{ job: Job; context: Record<string, unknown> } | null> {
    const deadline = Date.now() + Math.min(Math.max(waitSeconds, 0), 120) * 1000;
    for (;;) {
      const claimed = this.tryClaim(workerId, bookId);
      if (claimed) return claimed;
      if (Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  commitJob(
    jobId: string,
    workerId: string,
    input: {
      title: string;
      body: string;
      summary: string;
      stateAfter: Record<string, unknown>;
      hooks: string[];
      loreUpdates?: string[];
    },
  ): { node: StoryNode; spawnedJobs: Job[] } {
    const s = this.store.load();
    const job = s.jobs.find((j) => j.id === jobId) ?? fail(`job not found: ${jobId}`);
    if (job.status === "done") fail(`job already done: ${jobId}`);
    if (job.status !== "claimed") fail(`job is not claimed (status=${job.status}); call task_next first`);
    if (job.claimedBy !== workerId) fail(`job is claimed by ${job.claimedBy}, not ${workerId}`);

    // Deterministic data-contract checks. No opinion about the writing itself.
    const problems: string[] = [];
    if (!input.title?.trim()) problems.push("title is required");
    if (!input.body || input.body.trim().length < 50) problems.push("body must be at least 50 characters");
    if (!input.summary?.trim()) problems.push("summary is required");
    if (!input.stateAfter || typeof input.stateAfter !== "object" || Array.isArray(input.stateAfter))
      problems.push("stateAfter must be an object");
    if (!Array.isArray(input.hooks)) problems.push("hooks must be an array");
    else if (job.type !== "ending" && input.hooks.filter((h) => h?.trim()).length === 0)
      problems.push("hooks must contain at least one next-step candidate (unless type=ending)");
    if (problems.length) fail(`commit rejected: ${problems.join("; ")}`);

    const node = s.nodes.find((n) => n.id === job.nodeId) ?? fail("stub node missing");
    node.title = input.title.trim();
    node.body = input.body;
    node.summary = input.summary.trim();
    node.stateAfter = input.stateAfter;
    node.hooks = input.hooks.map((h) => h.trim()).filter(Boolean).slice(0, 6);
    node.loreUpdates = (input.loreUpdates ?? []).map((l) => l.trim()).filter(Boolean);
    node.status = "done";
    node.updatedAt = now();
    this.store.saveNode(node);

    job.status = "done";
    job.leaseUntil = null;
    job.error = null;
    job.updatedAt = now();
    this.store.saveJob(job);

    const spawnedJobs = this.expandAfterCommit(job, node);
    if (job.planId) this.refreshPlanStatus(job.planId);
    this.store.emitChange();
    return { node, spawnedJobs };
  }

  /**
   * Recursion lives in the scaffold, writing lives in the harness:
   * after a commit, plan/prefetch rules deterministically enqueue child jobs.
   */
  private expandAfterCommit(job: Job, node: StoryNode): Job[] {
    if (job.depthRemaining <= 0 || node.hooks.length === 0) return [];
    const spawned: Job[] = [];
    if (job.planId) {
      const s = this.store.load();
      const plan = s.plans.find((p) => p.id === job.planId);
      if (!plan || plan.status !== "active") return [];
      const branching = plan.mode === "linear" ? 1 : plan.branching;
      for (const hook of node.hooks.slice(0, branching)) {
        if (plan.used >= plan.budget) break;
        const { job: child, deduped } = this.createJob({
          bookId: job.bookId,
          parentNodeId: node.id,
          intent: hook,
          type: "main",
          trigger: "bulk",
          planId: plan.id,
          depthRemaining: job.depthRemaining - 1,
        });
        if (!deduped) {
          plan.used += 1;
          plan.updatedAt = now();
          this.store.savePlan(plan);
          spawned.push(child);
        }
      }
      this.refreshPlanStatus(plan.id);
    } else if (job.trigger === "prefetch") {
      for (const hook of node.hooks) {
        try {
          const { job: child, deduped } = this.createJob({
            bookId: job.bookId,
            parentNodeId: node.id,
            intent: hook,
            type: "main",
            trigger: "prefetch",
            priority: 40,
            depthRemaining: job.depthRemaining - 1,
          });
          if (!deduped) spawned.push(child);
        } catch {
          break; // prefetch budget exhausted: stop speculating quietly
        }
      }
    }
    return spawned;
  }

  failJob(jobId: string, workerId: string, error: string): Job {
    const s = this.store.load();
    const job = s.jobs.find((j) => j.id === jobId) ?? fail(`job not found: ${jobId}`);
    if (job.claimedBy && job.claimedBy !== workerId) fail(`job is claimed by ${job.claimedBy}`);
    job.status = "failed";
    job.error = error;
    job.leaseUntil = null;
    job.updatedAt = now();
    this.store.saveJob(job);
    const node = s.nodes.find((n) => n.id === job.nodeId);
    if (node && node.status !== "done") {
      node.status = "failed";
      node.updatedAt = now();
      this.store.saveNode(node);
    }
    if (job.planId) this.refreshPlanStatus(job.planId);
    this.store.emitChange();
    return job;
  }

  retryJob(jobId: string): Job {
    const s = this.store.load();
    const job = s.jobs.find((j) => j.id === jobId) ?? fail(`job not found: ${jobId}`);
    if (job.status === "done") fail("job already done");
    job.status = "queued";
    job.claimedBy = null;
    job.leaseUntil = null;
    job.error = null;
    job.priority = Math.max(job.priority, PRIORITY.click);
    job.updatedAt = now();
    this.store.saveJob(job);
    const node = s.nodes.find((n) => n.id === job.nodeId);
    if (node && node.status !== "done") {
      node.status = "queued";
      node.updatedAt = now();
      this.store.saveNode(node);
    }
    this.store.emitChange();
    return job;
  }

  cancelJob(jobId: string): Job {
    const s = this.store.load();
    const job = s.jobs.find((j) => j.id === jobId) ?? fail(`job not found: ${jobId}`);
    if (job.status === "done") fail("job already done");
    job.status = "cancelled";
    job.leaseUntil = null;
    job.updatedAt = now();
    this.store.saveJob(job);
    const node = s.nodes.find((n) => n.id === job.nodeId);
    if (node && node.status !== "done") {
      node.status = "cancelled";
      node.updatedAt = now();
      this.store.saveNode(node);
    }
    if (job.planId) this.refreshPlanStatus(job.planId);
    this.store.emitChange();
    return job;
  }

  // ---------- trigger policy: reading prefetch ----------

  /**
   * Called by the reader when the user opens a node. Speculatively enqueues
   * generation for every reachable hook card, depth-limited and deduped.
   */
  viewNode(nodeId: string, options: { prefetch?: boolean; prefetchDepth?: number } = {}): { node: StoryNode; prefetchJobs: Job[] } {
    const s = this.store.load();
    const node = s.nodes.find((n) => n.id === nodeId) ?? fail(`node not found: ${nodeId}`);
    this.setCurrentNode(node.bookId, node.id);
    const prefetchJobs: Job[] = [];
    if (options.prefetch !== false && node.status === "done") {
      const depth = Math.max(1, Math.min(options.prefetchDepth ?? 1, 3));
      for (const hook of node.hooks) {
        try {
          const { job, deduped } = this.createJob({
            bookId: node.bookId,
            parentNodeId: node.id,
            intent: hook,
            type: "main",
            trigger: "prefetch",
            depthRemaining: depth - 1,
          });
          if (!deduped) prefetchJobs.push(job);
        } catch {
          break;
        }
      }
    }
    return { node, prefetchJobs };
  }

  // ---------- bulk plans ----------

  createPlan(input: {
    bookId: string;
    fromNodeId: string | null;
    mode: PlanMode;
    intent?: string;
    depth?: number;
    branching?: number;
    budget?: number;
  }): { plan: Plan; jobs: Job[]; estimate: number } {
    const s = this.store.load();
    const book = s.books.find((b) => b.id === input.bookId) ?? fail(`book not found: ${input.bookId}`);
    const from = input.fromNodeId ? s.nodes.find((n) => n.id === input.fromNodeId) : null;
    if (input.fromNodeId && !from) fail(`node not found: ${input.fromNodeId}`);
    const depth = Math.max(1, Math.min(input.depth ?? 3, 30));
    const branching = input.mode === "linear" ? 1 : Math.max(1, Math.min(input.branching ?? 3, 6));
    const estimate =
      input.mode === "linear" ? depth : input.mode === "tree" ? estimateTreeNodes(depth, branching) : 0;
    const budget = Math.max(1, Math.min(input.budget ?? (estimate || 50), 1000));

    const plan: Plan = {
      id: newId("plan"),
      bookId: book.id,
      fromNodeId: input.fromNodeId,
      mode: input.mode,
      intent: input.intent?.trim() ?? "",
      depth,
      branching,
      budget,
      used: 0,
      status: "active",
      createdAt: now(),
      updatedAt: now(),
    };
    this.store.savePlan(plan);

    const jobs: Job[] = [];
    const enqueue = (parentNodeId: string | null, intent: string, depthRemaining: number) => {
      if (plan.used >= plan.budget) return;
      const { job, deduped } = this.createJob({
        bookId: book.id,
        parentNodeId,
        intent,
        type: "main",
        trigger: "bulk",
        planId: plan.id,
        depthRemaining,
      });
      if (!deduped) {
        plan.used += 1;
        plan.updatedAt = now();
        this.store.savePlan(plan);
        jobs.push(job);
      }
    };

    if (input.mode === "frontier") {
      const childrenIntents = new Set(
        s.nodes.filter((n) => n.bookId === book.id && n.parentId).map((n) => `${n.parentId}::${n.intent}`),
      );
      for (const n of s.nodes) {
        if (n.bookId !== book.id || n.status !== "done") continue;
        for (const hook of n.hooks) {
          if (!childrenIntents.has(`${n.id}::${hook}`)) enqueue(n.id, hook, 0);
        }
      }
    } else if (from && from.status === "done" && from.hooks.length > 0 && !plan.intent) {
      for (const hook of from.hooks.slice(0, branching)) enqueue(from.id, hook, depth - 1);
    } else {
      enqueue(input.fromNodeId, plan.intent || "继续推进故事", depth - 1);
    }

    this.refreshPlanStatus(plan.id);
    this.store.emitChange();
    const fresh = this.store.load().plans.find((p) => p.id === plan.id) ?? plan;
    return { plan: fresh, jobs, estimate: estimate || jobs.length };
  }

  private refreshPlanStatus(planId: string): void {
    const s = this.store.load();
    const plan = s.plans.find((p) => p.id === planId);
    if (!plan || plan.status !== "active") return;
    const active = s.jobs.some(
      (j) => j.planId === planId && (j.status === "queued" || j.status === "claimed"),
    );
    if (!active) {
      plan.status = "done";
      plan.updatedAt = now();
      this.store.savePlan(plan);
    }
  }

  setPlanStatus(planId: string, status: "paused" | "cancelled" | "active"): Plan {
    const s = this.store.load();
    const plan = s.plans.find((p) => p.id === planId) ?? fail(`plan not found: ${planId}`);
    plan.status = status;
    plan.updatedAt = now();
    this.store.savePlan(plan);
    if (status === "cancelled") {
      for (const job of s.jobs) {
        if (job.planId === planId && (job.status === "queued" || job.status === "claimed")) {
          this.cancelJob(job.id);
        }
      }
    }
    this.store.emitChange();
    return plan;
  }

  // ---------- node operations ----------

  editNode(nodeId: string, input: { title?: string; body?: string; summary?: string }): StoryNode {
    const s = this.store.load();
    const node = s.nodes.find((n) => n.id === nodeId) ?? fail(`node not found: ${nodeId}`);
    if (node.status !== "done") fail("only finished nodes can be edited");
    if (input.title !== undefined) node.title = input.title.trim();
    if (input.body !== undefined) node.body = input.body;
    if (input.summary !== undefined) node.summary = input.summary.trim();
    node.edited = true;
    node.updatedAt = now();
    this.store.saveNode(node);
    this.store.emitChange();
    return node;
  }

  toggleFavorite(nodeId: string): StoryNode {
    const s = this.store.load();
    const node = s.nodes.find((n) => n.id === nodeId) ?? fail(`node not found: ${nodeId}`);
    node.favorite = !node.favorite;
    node.updatedAt = now();
    this.store.saveNode(node);
    this.store.emitChange();
    return node;
  }

  /** Prune a node and its whole subtree, including their jobs. */
  deleteSubtree(nodeId: string): { deletedNodes: number } {
    const s = this.store.load();
    const root = s.nodes.find((n) => n.id === nodeId) ?? fail(`node not found: ${nodeId}`);
    const doomed = new Set<string>([nodeId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const n of s.nodes) {
        if (n.parentId && doomed.has(n.parentId) && !doomed.has(n.id)) {
          doomed.add(n.id);
          grew = true;
        }
      }
    }
    for (const job of s.jobs) {
      if (doomed.has(job.nodeId)) this.store.deleteJob(job.bookId, job.id);
    }
    for (const id of doomed) this.store.deleteNode(root.bookId, id);
    const book = s.books.find((b) => b.id === root.bookId);
    if (book && book.currentNodeId && doomed.has(book.currentNodeId)) {
      book.currentNodeId = root.parentId;
      book.updatedAt = now();
      this.store.saveBook(normalizeBook(book));
    }
    this.store.emitChange();
    return { deletedNodes: doomed.size };
  }

  /** Regenerate a node as a new sibling version with the same intent. */
  regenerateNode(
    nodeId: string,
    modifier = "",
    guidance = "",
  ): { job: Job; node: StoryNode; deduped: boolean } {
    const s = this.store.load();
    const node = s.nodes.find((n) => n.id === nodeId) ?? fail(`node not found: ${nodeId}`);
    return this.createJob({
      bookId: node.bookId,
      parentNodeId: node.parentId,
      intent: node.intent,
      type: node.type,
      trigger: "click",
      modifier: modifier || (guidance.trim() ? "按意见改写" : "重写一版"),
      guidance,
      // Guided rewrites resume the session that wrote the original, so the
      // harness keeps its prior conversation context.
      resumeSessionId: guidance.trim() ? node.sessionId : null,
      forceNew: true,
    });
  }

  setNodeSession(nodeId: string, sessionId: string): void {
    const s = this.store.load();
    const node = s.nodes.find((n) => n.id === nodeId);
    if (!node || node.sessionId === sessionId) return;
    node.sessionId = sessionId;
    node.updatedAt = now();
    this.store.saveNode(node);
  }

  setAnalysis(bookId: string, status: string, summary = ""): Book {
    const s = this.store.load();
    const book = normalizeBook(s.books.find((b) => b.id === bookId) ?? fail(`book not found: ${bookId}`));
    book.analysisStatus = status;
    if (summary) book.analysisSummary = summary;
    book.updatedAt = now();
    this.store.saveBook(book);
    this.store.emitChange();
    return book;
  }


  // ---------- canon, recap, export ----------

  markCanon(nodeId: string, canon: CanonStatus): StoryNode {
    const s = this.store.load();
    const node = s.nodes.find((n) => n.id === nodeId) ?? fail(`node not found: ${nodeId}`);
    node.canon = canon;
    node.updatedAt = now();
    this.store.saveNode(node);
    this.store.emitChange();
    return node;
  }

  createRecap(nodeId: string, text: string): Recap {
    if (!text?.trim()) fail("recap text is required");
    const s = this.store.load();
    const node = s.nodes.find((n) => n.id === nodeId) ?? fail(`node not found: ${nodeId}`);
    const recap: Recap = { id: newId("recap"), bookId: node.bookId, nodeId, text: text.trim(), createdAt: now() };
    this.store.saveRecap(recap);
    this.store.emitChange();
    return recap;
  }

  exportPath(nodeId: string): string {
    const s = this.store.load();
    const node = s.nodes.find((n) => n.id === nodeId) ?? fail(`node not found: ${nodeId}`);
    const book = s.books.find((b) => b.id === node.bookId);
    const path = this.pathTo(s, nodeId).filter((n) => n.status === "done");
    const labels = computeLabels(s.nodes.filter((n) => n.bookId === node.bookId));
    const parts = [`# ${book?.title ?? "未命名"}`];
    for (const n of path) {
      parts.push(`\n## ${labels.get(n.id) ?? ""} ${n.title}\n\n${n.body}`);
    }
    return parts.join("\n") + "\n";
  }

  /** Release a dead worker's claimed jobs back to the queue (runner calls
   *  this after its harness process exits, so a crash does not strand a job
   *  for the whole lease). */
  releaseWorkerJobs(workerId: string): number {
    const s = this.store.load();
    let released = 0;
    for (const job of s.jobs) {
      if (job.status === "claimed" && job.claimedBy === workerId) {
        job.status = "queued";
        job.claimedBy = null;
        job.leaseUntil = null;
        job.updatedAt = now();
        this.store.saveJob(job);
        const node = s.nodes.find((n) => n.id === job.nodeId);
        if (node && node.status === "claimed") {
          node.status = "queued";
          node.updatedAt = now();
          this.store.saveNode(node);
        }
        released += 1;
      }
    }
    if (released) this.store.emitChange();
    return released;
  }

  getSettings(): { concurrency: number } {
    return this.store.loadSettings();
  }

  setConcurrency(concurrency: number): { concurrency: number } {
    this.store.saveSettings({ concurrency });
    this.store.emitChange();
    return this.store.loadSettings();
  }

  queueSummary(): { queued: number; claimed: number; workers: ReturnType<Treebook["workerStatus"]> } {
    const s = this.store.load();
    return {
      queued: s.jobs.filter((j) => j.status === "queued").length,
      claimed: s.jobs.filter((j) => j.status === "claimed").length,
      workers: this.workerStatus(),
    };
  }
}
