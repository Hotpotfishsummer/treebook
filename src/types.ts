export type NodeType = "main" | "side" | "jump" | "merge" | "ending";
export type NodeStatus = "queued" | "claimed" | "done" | "failed" | "cancelled" | "stale";
export type CanonStatus = "mainline" | "if" | "side" | "discarded";
export type Trigger = "click" | "prefetch" | "bulk" | "manual";
export type JobStatus = "queued" | "claimed" | "done" | "failed" | "cancelled" | "stale";
export type PlanMode = "linear" | "tree" | "frontier";
export type PlanStatus = "active" | "done" | "paused" | "cancelled";

export interface SettingSections {
  synopsis: string;
  world: string;
  characters: string;
  places: string;
  style: string;
  outline: string;
}

export interface StyleProfile {
  genre: string;
  pov: string;
  tense: string;
  tone: string;
  pace: string;
  dialogue: string;
  chapterLength: string;
}

export interface BookRules {
  must: string[];
  never: string[];
}

/** Keyword-activated lore entry, NovelAI lorebook / SillyTavern World Info style. */
export interface LoreEntry {
  id: string;
  title: string;
  category: string;
  keys: string[];
  content: string;
  always: boolean;
  enabled: boolean;
}

/** Which harness model writes this book. Empty = harness default model.
 *  The scaffold never calls a model itself; the worker runner reads this
 *  and passes it to the harness (e.g. a dsh --patch overlay). */
export interface WriterModel {
  provider: string;
  model: string;
  reasoningEffort: string;
}

/** External prompt file / harness skill this book always carries.
 *  Content stays outside the scaffold; the worker instructs every
 *  session for this book to load it before writing. */
export interface PromptFile {
  name: string;
  path: string;
}

export interface Book {
  id: string;
  title: string;
  /** Composed setting pack markdown, kept in sync with settingSections. */
  setting: string;
  settingSections: SettingSections;
  styleProfile: StyleProfile;
  rules: BookRules;
  /** Short, strong, immediate steering note (author's note). */
  authorNote: string;
  writerModel: WriterModel;
  /** Raw material the user supplied at creation (worldview, fragments). */
  sourceMaterial: string;
  /** Agent analysis of sourceMaterial: none | pending | running | done | failed */
  analysisStatus: string;
  analysisSummary: string;
  promptFiles: PromptFile[];
  loreEntries: LoreEntry[];
  settingVersion: number;
  currentNodeId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoryNode {
  id: string;
  bookId: string;
  parentId: string | null;
  type: NodeType;
  status: NodeStatus;
  /** The intent/hook this node was generated from. */
  intent: string;
  title: string;
  body: string;
  summary: string;
  /** World-state snapshot after this node: time, location, characters, unresolved hooks, ... */
  stateAfter: Record<string, unknown>;
  /** Candidate next-step hooks shown as cards in the reader. */
  hooks: string[];
  /** Branch-local setting additions discovered while writing this node. */
  loreUpdates: string[];
  canon: CanonStatus;
  favorite: boolean;
  edited: boolean;
  /** Harness session that generated this node (for guided rewrites). */
  sessionId: string | null;
  jobId: string | null;
  depth: number;
  createdAt: string;
  updatedAt: string;
}

export interface Job {
  id: string;
  bookId: string;
  /** Stub node created up-front so the tree shows a skeleton while generating. */
  nodeId: string;
  parentNodeId: string | null;
  intent: string;
  /** Optional generation modifier chip, e.g. 细写 / 快进 / 换视角. Part of the dedupe key. */
  modifier: string;
  /** User guidance for a rewrite; empty for ordinary generation. */
  guidance: string;
  /** Harness session to resume (guided rewrite reuses prior conversation). */
  resumeSessionId: string | null;
  type: NodeType;
  trigger: Trigger;
  priority: number;
  status: JobStatus;
  planId: string | null;
  /** For bulk plans / prefetch: how many more levels to auto-expand after this job commits. */
  depthRemaining: number;
  attempts: number;
  claimedBy: string | null;
  leaseUntil: string | null;
  error: string | null;
  dedupeKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface Plan {
  id: string;
  bookId: string;
  fromNodeId: string | null;
  mode: PlanMode;
  intent: string;
  depth: number;
  branching: number;
  /** Hard cap on total jobs this plan may create. */
  budget: number;
  used: number;
  status: PlanStatus;
  createdAt: string;
  updatedAt: string;
}

export interface Recap {
  id: string;
  bookId: string;
  nodeId: string;
  text: string;
  createdAt: string;
}

export interface WorkerInfo {
  id: string;
  lastSeenAt: string;
  lastJobId: string | null;
  lastError: string;
  lastErrorAt: string;
}

export interface State {
  books: Book[];
  nodes: StoryNode[];
  jobs: Job[];
  plans: Plan[];
  recaps: Recap[];
  workers: WorkerInfo[];
}
