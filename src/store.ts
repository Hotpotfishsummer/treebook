import fs from "node:fs";
import path from "node:path";
import type { Book, Job, Plan, Recap, State, StoryNode, WorkerInfo } from "./types.js";

/**
 * Plain-file store. One directory per book, one JSON file per entity.
 * State is reloaded from disk on every operation so a web server process
 * and a stdio MCP process can share one data directory at MVP scale.
 */
export class Store {
  readonly dataDir: string;
  private listeners = new Set<() => void>();

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(path.join(this.dataDir, "books"), { recursive: true });
  }

  onChange(fn: () => void): void {
    this.listeners.add(fn);
  }

  emitChange(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        /* listener errors never break a write */
      }
    }
  }

  private bookDir(bookId: string): string {
    return path.join(this.dataDir, "books", bookId);
  }

  private writeJson(file: string, value: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  }

  private readJsonDir<T>(dir: string): T[] {
    if (!fs.existsSync(dir)) return [];
    const out: T[] = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as T);
      } catch {
        /* skip a torn file rather than failing every read */
      }
    }
    return out;
  }

  load(): State {
    const state: State = { books: [], nodes: [], jobs: [], plans: [], recaps: [], workers: [] };
    const booksDir = path.join(this.dataDir, "books");
    if (!fs.existsSync(booksDir)) return state;
    for (const bookId of fs.readdirSync(booksDir)) {
      const dir = path.join(booksDir, bookId);
      const bookFile = path.join(dir, "book.json");
      if (!fs.existsSync(bookFile)) continue;
      try {
        state.books.push(JSON.parse(fs.readFileSync(bookFile, "utf8")) as Book);
      } catch {
        continue;
      }
      state.nodes.push(...this.readJsonDir<StoryNode>(path.join(dir, "nodes")));
      state.jobs.push(...this.readJsonDir<Job>(path.join(dir, "jobs")));
      state.plans.push(...this.readJsonDir<Plan>(path.join(dir, "plans")));
      state.recaps.push(...this.readJsonDir<Recap>(path.join(dir, "recaps")));
      const workersFile = path.join(dir, "workers.json");
      if (fs.existsSync(workersFile)) {
        try {
          state.workers.push(...(JSON.parse(fs.readFileSync(workersFile, "utf8")) as WorkerInfo[]));
        } catch {
          /* ignore */
        }
      }
    }
    return state;
  }

  saveBook(book: Book): void {
    this.writeJson(path.join(this.bookDir(book.id), "book.json"), book);
  }

  saveNode(node: StoryNode): void {
    this.writeJson(path.join(this.bookDir(node.bookId), "nodes", `${node.id}.json`), node);
  }

  saveJob(job: Job): void {
    this.writeJson(path.join(this.bookDir(job.bookId), "jobs", `${job.id}.json`), job);
  }

  savePlan(plan: Plan): void {
    this.writeJson(path.join(this.bookDir(plan.bookId), "plans", `${plan.id}.json`), plan);
  }

  saveRecap(recap: Recap): void {
    this.writeJson(path.join(this.bookDir(recap.bookId), "recaps", `${recap.id}.json`), recap);
  }

  deleteNode(bookId: string, nodeId: string): void {
    fs.rmSync(path.join(this.bookDir(bookId), "nodes", `${nodeId}.json`), { force: true });
  }

  deleteJob(bookId: string, jobId: string): void {
    fs.rmSync(path.join(this.bookDir(bookId), "jobs", `${jobId}.json`), { force: true });
  }

  loadSettings(): { concurrency: number } {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dataDir, "settings.json"), "utf8"));
      return { concurrency: Math.min(8, Math.max(1, Number(raw.concurrency) || 3)) };
    } catch {
      return { concurrency: 3 };
    }
  }

  saveSettings(settings: { concurrency: number }): void {
    fs.writeFileSync(
      path.join(this.dataDir, "settings.json"),
      JSON.stringify({ concurrency: Math.min(8, Math.max(1, settings.concurrency)) }, null, 2),
    );
  }

  saveWorkers(bookId: string, workers: WorkerInfo[]): void {
    this.writeJson(path.join(this.bookDir(bookId), "workers.json"), workers);
  }
}

let counter = 0;
export function newId(prefix: string): string {
  counter = (counter + 1) % 1296;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${counter.toString(36).padStart(2, "0")}${rand}`;
}

export function now(): string {
  return new Date().toISOString();
}
