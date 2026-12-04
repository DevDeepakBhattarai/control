import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { watch, type FSWatcher } from "node:fs";
import { copyFile, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";
import { geminiAccountIndexSchema, geminiThinkingLevelSchema, providerSchema, type AgentProvider, type GeminiThinkingLevel } from "./providers.js";

const MAX_JOBS = 2_000;
const RETAINED_COMPLETED_JOBS = 1_000;
export const MAX_DELEGATION_DEPTH = 3;
const INTERRUPTED_STARTUP_ERROR = "Task startup was interrupted by a service restart. Inspect the browser, stop any running worker, then cancel this job if it is abandoned.";

export class SubagentAdmissionError extends Error {
  constructor(readonly reason: "depth") {
    super("Delegation depth limit reached. Complete the assigned work without creating another worker.");
  }
}

const subagentJobSchema = z.object({
  jobId: z.string().uuid(),
  parentThreadId: z.string(),
  parentConversationUrl: z.string().url().optional(),
  requestId: z.string().optional(),
  promptHash: z.string().optional(),
  childThreadId: z.string().optional(),
  childConversationUrl: z.string().url().optional(),
  title: z.string().optional(),
  resultPath: z.string(),
  specPath: z.string().optional(),
  state: z.enum(["pending", "complete", "cancelled"]),
  cancelledAt: z.string().optional(),
  dismissedAt: z.string().optional(),
  paused: z.boolean().optional(),
  stopping: z.boolean().optional(),
  createdAt: z.string(),
  completedAt: z.string().optional(),
  outcome: z.enum(["passed", "failed", "blocked"]).optional(),
  preparationError: z.string().optional(),
  deliveryUncertain: z.boolean().optional(),
  provider: providerSchema.optional(),
  channelName: z.string().min(1).max(120).optional(),
  requestedTargetUrl: z.string().url().optional(),
  geminiAccount: geminiAccountIndexSchema.optional(),
  geminiModel: z.string().min(1).max(60).optional(),
  geminiThinkingLevel: geminiThinkingLevelSchema.optional(),
});

const subagentStoreSchema = z.object({
  version: z.literal(1),
  jobs: z.array(subagentJobSchema).max(MAX_JOBS),
});

type SubagentJob = z.infer<typeof subagentJobSchema>;
type SubagentStore = z.infer<typeof subagentStoreSchema>;

export class SubagentJobRegistry {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly changes = new EventEmitter().setMaxListeners(MAX_JOBS);
  private watcher?: FSWatcher;

  private constructor(
    private readonly filePath: string,
    private readonly resultDirectory: string,
    private state: SubagentStore,
  ) {}

  static async open(dataDirectory: string) {
    await mkdir(path.resolve(dataDirectory, "tasks"), { recursive: true });
    // Windows temporary paths can contain an 8.3 alias. libuv needs the real path.
    const resultDirectory = await realpath(path.resolve(dataDirectory, "tasks"));
    const filePath = path.join(resultDirectory, "jobs.json");
    let state: SubagentStore = { version: 1, jobs: [] };
    let needsPersist = false;
    try {
      state = subagentStoreSchema.parse(JSON.parse(await readFile(filePath, "utf8")));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      for (const legacyDirectory of ["reviews", "subagents"]) {
        try {
          state = subagentStoreSchema.parse(JSON.parse(await readFile(path.join(dataDirectory, legacyDirectory, "jobs.json"), "utf8")));
          needsPersist = true;
          break;
        } catch (legacyError) {
          if (!(legacyError instanceof Error && "code" in legacyError && legacyError.code === "ENOENT")) throw legacyError;
        }
      }
    }

    for (const job of state.jobs) {
      const nextResultPath = path.join(resultDirectory, `${job.jobId}.md`);
      if (path.resolve(job.resultPath) !== path.resolve(nextResultPath)) {
        try {
          await copyFile(job.resultPath, nextResultPath);
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        job.resultPath = nextResultPath;
        needsPersist = true;
      }
      if (job.state === "pending" && !job.childThreadId && !job.preparationError) {
        job.preparationError = INTERRUPTED_STARTUP_ERROR;
        needsPersist = true;
      }
    }

    const unfinished = state.jobs.filter((job) => job.state === "pending");
    const completed = state.jobs
      .filter((job) => job.state !== "pending")
      .sort((left, right) => Date.parse(right.completedAt ?? right.createdAt) - Date.parse(left.completedAt ?? left.createdAt))
      .slice(0, RETAINED_COMPLETED_JOBS);
    const retained = [...unfinished, ...completed];
    if (retained.length !== state.jobs.length) needsPersist = true;
    state.jobs = retained;

    if (needsPersist) {
      const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
      await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temporaryPath, filePath);
    }
    const registry = new SubagentJobRegistry(filePath, resultDirectory, state);
    registry.watcher = watch(resultDirectory, (_event, filename) => {
      if (!filename) return;
      const job = registry.state.jobs.find((entry) => path.basename(entry.resultPath) === filename);
      if (job) void registry.collectReport(job.jobId).catch((error: unknown) => {
        console.error(`[tasks] Could not collect report ${job.jobId}:`, error);
      });
    });
    registry.watcher.unref();
    await Promise.all(state.jobs.filter((job) => job.state === "pending").map((job) => registry.collectReport(job.jobId)));
    return registry;
  }

  async create(parent: { threadId: string; conversationUrl?: string; parentJobId?: string; requestId?: string; promptHash?: string; prompt?: string; provider?: AgentProvider; channelName?: string; requestedTargetUrl?: string; geminiAccount?: number; geminiModel?: string; geminiThinkingLevel?: GeminiThinkingLevel }) {
    return await this.update(async (state) => {
      const parentJob = parent.parentJobId ? state.jobs.find(job => job.jobId === parent.parentJobId) : undefined;
      if (parent.parentJobId && (!parentJob || !parentJob.childThreadId)) {
        throw new Error("The specified parent task has no known worker conversation.");
      }
      const parentThreadId = parentJob?.childThreadId ?? parent.threadId;
      const parentConversationUrl = parentJob?.childConversationUrl ?? parent.conversationUrl;
      const previous = parent.requestId && state.jobs.find((job) =>
        job.parentThreadId === parentThreadId && job.requestId === parent.requestId);
      if (previous) {
        if (previous.promptHash !== parent.promptHash) throw new Error("requestId already belongs to a different prompt.");
        return { ...previous, reused: true };
      }
      if (parentJob && parentJob.state !== "pending") {
        throw new Error("The specified parent task is no longer active.");
      }
      let depth = 0;
      let ancestor = parentThreadId;
      const visited = new Set<string>();
      while (true) {
        if (visited.has(ancestor)) throw new Error("Cyclic thread ancestry in task registry.");
        visited.add(ancestor);
        const ancestorJob = state.jobs.find(job => job.childThreadId === ancestor);
        if (!ancestorJob) break;
        if (ancestorJob.state !== "pending") {
          throw new Error("Cannot delegate from a completed or cancelled ancestor task.");
        }
        if (ancestorJob.stopping) throw new Error("Cannot delegate from a stopping task.");
        depth++;
        ancestor = ancestorJob.parentThreadId;
      }
      if (depth >= MAX_DELEGATION_DEPTH) throw new SubagentAdmissionError("depth");
      if (state.jobs.length >= MAX_JOBS) throw new Error("Task job limit reached.");
      const jobId = randomUUID();
      const job: SubagentJob = {
        jobId,
        parentThreadId,
        parentConversationUrl,
        requestId: parent.requestId,
        promptHash: parent.promptHash,
        resultPath: path.join(this.resultDirectory, `${jobId}.md`),
        specPath: parent.prompt ? path.join(this.resultDirectory, `${jobId}.spec.md`) : undefined,
        state: "pending",
        createdAt: new Date().toISOString(),
        ...(parent.provider ? { provider: parent.provider } : {}),
        ...(parent.channelName ? { channelName: parent.channelName } : {}),
        ...(parent.requestedTargetUrl ? { requestedTargetUrl: parent.requestedTargetUrl } : {}),
        ...(parent.geminiAccount !== undefined ? { geminiAccount: parent.geminiAccount } : {}),
        ...(parent.geminiModel ? { geminiModel: parent.geminiModel } : {}),
        ...(parent.geminiThinkingLevel ? { geminiThinkingLevel: parent.geminiThinkingLevel } : {}),
      };
      if (job.specPath) await writeFile(job.specPath, `${parent.prompt?.trim()}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      state.jobs.push(job);
      return { ...job, reused: false };
    });
  }

  async assignChild(jobId: string, child: { threadId: string; conversationUrl: string; title?: string }) {
    return await this.update((state) => {
      const job = state.jobs.find((entry) => entry.jobId === jobId);
      if (!job) throw new Error("Task job not found.");
      if (job.state === "cancelled") throw new Error("The task was cancelled before worker creation completed.");
      job.childThreadId = child.threadId;
      job.childConversationUrl = child.conversationUrl;
      if (child.title) job.title = child.title;
      return { ...job };
    });
  }

  async cancel(jobId: string) {
    return await this.update((state) => {
      const job = state.jobs.find((entry) => entry.jobId === jobId);
      if (!job) throw new Error("Task job not found.");
      if (job.state === "pending") {
        if (job.childThreadId && state.jobs.some(child =>
          child.parentThreadId === job.childThreadId && child.state === "pending")) {
          throw new Error("Finish or cancel active child tasks before cancelling their parent.");
        }
        job.state = "cancelled";
        job.cancelledAt = new Date().toISOString();
      }
      return { ...job };
    });
  }

  async requestStop(jobId: string) {
    return this.update(state => {
      const job = state.jobs.find(entry => entry.jobId === jobId);
      if (!job) throw new Error("Task not found.");
      if (job.state === "pending") {
        if (job.childThreadId && state.jobs.some(child =>
          child.parentThreadId === job.childThreadId && child.state === "pending")) {
          throw new Error("Finish or cancel active child tasks before stopping their parent.");
        }
        job.stopping = true;
      }
      return { ...job };
    });
  }

  async dismiss(jobId: string) {
    return this.update(state => {
      const job = state.jobs.find(entry => entry.jobId === jobId);
      if (!job) throw new Error("Task not found.");
      if (job.state === "pending") throw new Error("Cancel or finish the task before dismissing its result.");
      job.dismissedAt ??= new Date().toISOString();
      return { ...job };
    });
  }

  async setPaused(jobId: string, paused: boolean) {
    return this.update(state => {
      const job = state.jobs.find(entry => entry.jobId === jobId);
      if (!job || job.state !== "pending") throw new Error("Only pending tasks can be paused or resumed.");
      job.paused = paused;
      return { ...job };
    });
  }

  isPausedNow(threadId: string) {
    return this.state.jobs.some(job => job.childThreadId === threadId && (job.state !== "pending" || job.paused || job.stopping));
  }

  isTaskPausedNow(jobId: string) {
    return this.state.jobs.some(job => job.jobId === jobId && (job.state !== "pending" || job.paused || job.stopping));
  }

  async isWorker(threadId: string) {
    await this.queue;
    return this.state.jobs.some((job) => job.childThreadId === threadId);
  }

  async all() {
    await this.queue;
    return this.state.jobs.map((job) => ({ ...job }));
  }

  async blocksContinuation(threadId: string) {
    await this.queue;
    return this.blocksContinuationNow(threadId);
  }

  blocksContinuationNow(threadId: string) {
    return this.state.jobs.some((job) =>
      (job.childThreadId === threadId && (job.state !== "pending" || job.paused || job.stopping)) ||
      (job.parentThreadId === threadId && job.state === "pending"));
  }

  complete(jobId: string, result: string) {
    if (!result.trim() || result.length > 200_000) throw new Error("Report must contain 1 to 200000 characters.");
    const operation = this.queue.then(async () => {
      const current = this.state.jobs.find((entry) => entry.jobId === jobId);
      if (!current) throw new Error("Task job not found.");
      if (current.paused) throw new Error("This task is paused. Resume it before collecting its report.");
      if (current.stopping) throw new Error("Resolve the pending stop before collecting this report.");
      if (current.state === "cancelled") throw new Error("This task was cancelled. End this assignment.");
      if (current.state === "complete") return { job: { ...current }, newlyCompleted: false };
      if (current.childThreadId && this.state.jobs.some(job =>
        job.parentThreadId === current.childThreadId && job.state === "pending")) {
        throw new Error("Finish or cancel active child tasks before publishing the parent report.");
      }

      const temporaryResultPath = `${current.resultPath}.${randomUUID()}.tmp`;
      await writeFile(temporaryResultPath, `${result.trim()}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temporaryResultPath, current.resultPath);

      const next = structuredClone(this.state);
      const target = next.jobs.find((entry) => entry.jobId === jobId);
      if (!target) throw new Error("Task job not found.");
      target.state = "complete";
      const outcome = /^Outcome:[ \t]*(passed|failed|blocked)[ \t]*(?:\r?\n|$)/i.exec(result.trimStart())?.[1].toLowerCase();
      target.outcome = outcome === "passed" || outcome === "failed" || outcome === "blocked" ? outcome : undefined;
      target.completedAt = new Date().toISOString();
      target.preparationError = undefined;
      target.deliveryUncertain = undefined;
      await this.persist(next);
      this.state = next;
      this.changes.emit("change");
      return { job: { ...target }, newlyCompleted: true };
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  async recordPreparationFailure(jobId: string, error: string, deliveryUncertain = true) {
    return await this.update((state) => {
      const job = state.jobs.find((entry) => entry.jobId === jobId);
      if (!job) throw new Error("Task job not found.");
      if (job.state !== "pending") return { ...job };
      job.preparationError = error.slice(0, 1_000);
      job.deliveryUncertain = deliveryUncertain;
      return { ...job };
    });
  }

  async job(jobId: string) {
    await this.queue;
    const job = this.state.jobs.find((entry) => entry.jobId === jobId);
    return job ? { ...job } : undefined;
  }

  async collectReport(jobId: string) {
    const job = await this.job(jobId);
    if (!job || job.state !== "pending" || job.paused || job.stopping) return;
    // A report can arrive before its children finish, including while the service is offline.
    if (job.childThreadId && this.state.jobs.some(child =>
      child.parentThreadId === job.childThreadId && child.state === "pending")) return;
    let result: string;
    try {
      result = await readFile(job.resultPath, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
    if (!result.trim() || result.length > 200_000) return;
    await this.complete(jobId, result);
  }

  waitForResult(jobId: string, signal: AbortSignal, returnStartupFailure: boolean) {
    return new Promise<SubagentJob | undefined>((resolve, reject) => {
      const finish = (error?: unknown) => {
        this.changes.off("change", changed);
        signal.removeEventListener("abort", aborted);
        if (error) reject(error);
        else {
          const job = this.state.jobs.find((entry) => entry.jobId === jobId);
          resolve(job ? { ...job } : undefined);
        }
      };
      const changed = () => {
        const job = this.state.jobs.find((entry) => entry.jobId === jobId);
        if (!job || job.state !== "pending" || job.preparationError &&
            (returnStartupFailure || job.deliveryUncertain === false)) finish();
      };
      const aborted = () => finish(signal.reason ?? new Error("Wait cancelled."));
      this.changes.on("change", changed);
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) aborted();
      else void this.queue.then(changed, finish);
    });
  }

  async forParent(parentThreadId: string) {
    await this.queue;
    return this.state.jobs
      .filter((entry) => entry.parentThreadId === parentThreadId)
      .map((entry) => ({ ...entry }));
  }

  async close() {
    this.watcher?.close();
    await this.queue;
  }

  private async persist(state: SubagentStore) {
    const temporaryPath = `${this.filePath}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryPath, this.filePath);
  }

  private update<T>(operation: (state: SubagentStore) => T | Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      const next = structuredClone(this.state);
      const value = await operation(next);
      await this.persist(next);
      this.state = next;
      this.changes.emit("change");
      return value;
    });
    this.queue = result.catch(() => undefined);
    return result;
  }
}
