import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Request, RequestHandler, Response } from "express";
import type { McpServer, CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SubagentJobRegistry } from "./subagent-jobs.js";
import { CONTINUE_MESSAGE, TURN_STATUS_PROTOCOL, formatTranscript, parseTurnStatus, type TranscriptEntry } from "./turn-status.js";
import {
  canonicalProjectId,
  defaultChannelNameForJob,
  defaultStartUrlForProvider,
  geminiAccountIndexSchema,
  geminiThinkingLevelSchema,
  inferProviderFromUrl,
  normalizeThreadTitle,
  parseConversationUrl,
  providerSchema,
  type AgentProvider,
  type GeminiThinkingLevel,
} from "./providers.js";
export {
  defaultStartUrlForProvider,
  inferProviderFromUrl,
  parseConversationUrl,
  providerSchema,
  type AgentProvider,
} from "./providers.js";

const threadIdParamSchema = z.union([
  z.string().uuid(),
  z.string().regex(/^(?:gemini|claude-duet):[A-Za-z0-9_-]{1,128}$/),
]);

const MAX_RALPH_THREADS = 2_000;
const MAX_RALPH_PROJECTS = 100;
const LEGACY_RALPH_DEFAULT_INTERVAL_MS = 25 * 60 * 1000;
const INTERIM_RALPH_DEFAULT_INTERVAL_MS = 10 * 1000;
const DEFAULT_RALPH_CHECK_INTERVAL_MS = 3 * 60 * 1000;
const MIN_RALPH_INTERVAL_SECONDS = 2 * 60;
const MAX_RALPH_INTERVAL_SECONDS = 24 * 60 * 60;
const RALPH_SCHEDULER_TICK_MS = 1_000;
const DEFAULT_FALLBACK_IDLE_SECONDS = 10 * 60;
const FAILURE_RETRY_MS = 2 * 60 * 1000;
// A conversation the signed-in ChatGPT account cannot open stays unreachable until the user changes accounts.
const INACCESSIBLE_RETRY_MS = 6 * 60 * 60 * 1000;
// Automatic settling. RALPH stops watching a chat, with a reason the sidebar shows, when watching it
// any longer would only reopen the same tab: the chat cannot be read, Continue no longer changes it,
// or the agent has been continued many times without a word from the user. New activity in the chat
// (the user writes in it, or reopens it from the sidebar) makes it active again.
const RALPH_MISS_BACKOFF_CAP_MS = 60 * 60 * 1000;
const RALPH_SETTLE_AFTER_MISSES = 6;
const RALPH_SETTLE_AFTER_MISSING_MS = 60 * 60 * 1000;
const RALPH_SETTLE_AFTER_INACCESSIBLE = 2;
const RALPH_SETTLE_AFTER_UNCHANGED = 3;
const RALPH_MAX_AUTO_CONTINUES = 40;
const RALPH_SETTLE_AFTER_REPEATED_REPLIES = 2;
const RALPH_RUNNING_BACKOFF_CAP_MS = 30 * 60 * 1000;
const RALPH_SETTLE_AFTER_RUNNING_MS = 6 * 60 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 20 * 60 * 1000;
const INSPECT_CLAIM_LEASE_MS = 5 * 60 * 1000;
const CLAIM_WAIT_MS = 20_000;
const RALPH_BROWSER_INSPECTION_TIMEOUT_MS = 3 * 60_000;
const SUPPORT_BROWSER_HEARTBEAT_GRACE_MS = 90_000;
const SUPPORT_BROWSER_LAUNCH_COOLDOWN_MS = 60_000;
const SUPPORT_BROWSER_CONNECT_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_THREAD_PREPARATIONS = 3;
const RALPH_PREPARE_TIMEOUT_MS = 3 * 60 * 1000;
const THREAD_PREPARATION_HOLD_MS = 2 * 60 * 1000;
const COMPLETED_THREAD_TAB_RETENTION_MS = 0;
const THREAD_TAB_CLEANUP_TICK_MS = 5 * 1000;
const TOOL_REQUEST_REPLAY_TTL_MS = 30 * 60 * 1000;
const MAX_TOOL_REQUEST_REPLAYS = 1_000;
const MESSAGE_COOLDOWN_MS = 10 * 60_000;
const MESSAGE_SEND_SPACING_MS = 5_000;
const RECOVERY_RESERVATION_MS = 9 * 60_000;

type ToolRequestReplay = {
  expiresAt: number;
  result: Promise<CallToolResult>;
};
const toolRequestReplays = new Map<string, ToolRequestReplay>();

function replayToolRequest(replayKey: string, createResult: () => Promise<CallToolResult>) {
  const now = Date.now();
  for (const [key, entry] of toolRequestReplays) {
    if (entry.expiresAt <= now) toolRequestReplays.delete(key);
  }
  const replay = toolRequestReplays.get(replayKey);
  if (replay) return replay.result;

  const result = createResult();
  toolRequestReplays.set(replayKey, {
    expiresAt: now + TOOL_REQUEST_REPLAY_TTL_MS,
    result,
  });
  while (toolRequestReplays.size > MAX_TOOL_REQUEST_REPLAYS) {
    const oldest = toolRequestReplays.keys().next().value;
    if (oldest === undefined) break;
    toolRequestReplays.delete(oldest);
  }
  return result;
}

export const SUBAGENT_AGENT_INSTRUCTION = "Use the Control thread tool or local CLI (node dist/cli.js) to delegate independent work across ChatGPT, Gemini, or Claude Duet when useful. A worker may delegate bounded work and remains responsible for evaluating its results. Keep one writer per shared workspace. Read complete reports and reported outcome; receiving a report does not mean verification passed.";

export const supportFeatureSchema = z.enum(["ralph", "threadMessaging", "threadPreparation", "threadLifecycle", "voice"]);
export type SupportFeature = z.infer<typeof supportFeatureSchema>;

const threadMessageSchema = z.object({
  id: z.string(),
  text: z.string(),
});

export const threadInspectionSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("loading"), title: z.string().optional() }),
  z.object({ status: z.literal("running"), title: z.string().optional() }),
  z.object({
    status: z.literal("idle"),
    title: z.string().optional(),
    workedSeconds: z.number().int().nonnegative().nullable(),
    users: z.array(threadMessageSchema),
    assistant: z.object({
      synthetic: z.boolean(),
      hasMedia: z.boolean().optional(),
      id: z.string().nullable().optional(),
      text: z.string(),
    }),
    // Every visible message in order. The fallback judge reads it when a turn carries no status line.
    transcript: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string() })).max(2_000).optional(),
  }),
]);
export type ThreadInspection = z.infer<typeof threadInspectionSchema>;

const sendMessageResultSchema = z.object({
  status: z.literal("sent"),
  conversationUrl: z.string().url(),
  title: z.string().optional(),
});
export type SendMessageResult = z.infer<typeof sendMessageResultSchema>;

const stopThreadResultSchema = z.object({
  status: z.enum(["stopped", "idle"]),
  conversationUrl: z.string().url(),
});

const supportCommandSchema = z.union([
  z.object({
    id: z.string(),
    feature: z.literal("voice"),
    kind: z.enum(["voice_status", "voice_start", "voice_stop", "voice_mute", "voice_unmute"]),
    targetUrl: z.string().url(),
    discover: z.boolean().optional(),
  }),
  z.object({
    id: z.string(),
    refreshRevision: z.string().optional(),
    feature: z.enum(["ralph", "threadMessaging"]),
    kind: z.literal("inspect_thread"),
    conversationUrl: z.string().url(),
    executorOnly: z.boolean().optional(),
  }),
  z.object({
    id: z.string(),
    refreshRevision: z.string().optional(),
    feature: z.literal("threadPreparation"),
    kind: z.literal("prepare_thread"),
    conversationUrl: z.string().url(),
  }),
  z.object({
    id: z.string(),
    refreshRevision: z.string().optional(),
    feature: z.literal("threadLifecycle"),
    kind: z.literal("close_thread"),
    conversationUrl: z.string().url(),
  }),
  z.object({
    id: z.string(),
    refreshRevision: z.string().optional(),
    feature: z.literal("ralph"),
    kind: z.literal("send_message"),
    targetUrl: z.string().url(),
    message: z.string(),
    stopBeforeSend: z.boolean().optional(),
  }),
  z.object({
    id: z.string(),
    refreshRevision: z.string().optional(),
    feature: z.literal("threadMessaging"),
    kind: z.literal("send_message"),
    targetUrl: z.string().url(),
    message: z.string(),
    connectorName: z.string().min(1).optional(),
    temporary: z.boolean().optional(),
    taskJobId: z.uuid().optional(),
    provider: providerSchema.optional(),
    createChannel: z.boolean().optional(),
    channelName: z.string().min(1).max(120).optional(),
    stopBeforeSend: z.boolean().optional(),
    geminiModel: z.string().min(1).max(60).optional(),
    geminiThinkingLevel: geminiThinkingLevelSchema.optional(),
  }),
  z.object({
    id: z.string(),
    refreshRevision: z.string().optional(),
    feature: z.literal("threadMessaging"),
    kind: z.literal("stop_thread"),
    targetUrl: z.string().url(),
  }),
]);
export type SupportCommand = z.infer<typeof supportCommandSchema>;
type WithoutCommandId<T> = T extends { id: string } ? Omit<T, "id"> : never;
type SupportCommandInput = WithoutCommandId<SupportCommand>;

const commandResultSchema = z.union([
  z.object({
    commandId: z.string(),
    browserId: z.string(),
    kind: z.enum(["voice_status", "voice_start", "voice_stop", "voice_mute", "voice_unmute"]),
    ok: z.literal(true),
    result: z.object({
      status: z.enum(["closed", "active", "loading", "unavailable"]),
      conversationUrl: z.string().url(),
      microphone: z.enum(["muted", "unmuted", "unavailable"]).optional(),
      tabId: z.number().int().nonnegative().optional(),
    }),
  }),
  z.object({
    commandId: z.string(),
    browserId: z.string(),
    kind: z.literal("inspect_thread"),
    ok: z.literal(true),
    result: threadInspectionSchema,
  }),
  z.object({
    commandId: z.string(),
    browserId: z.string(),
    kind: z.literal("prepare_thread"),
    ok: z.literal(true),
    result: z.object({
      status: z.literal("prepared"),
      conversationUrl: z.string().url(),
    }),
  }),
  z.object({
    commandId: z.string(),
    browserId: z.string(),
    kind: z.literal("close_thread"),
    ok: z.literal(true),
    result: z.object({
      status: z.enum(["closed", "not_owned"]),
      conversationUrl: z.string().url(),
    }),
  }),
  z.object({
    commandId: z.string(),
    browserId: z.string(),
    kind: z.literal("send_message"),
    ok: z.literal(true),
    result: sendMessageResultSchema,
  }),
  z.object({
    commandId: z.string(),
    browserId: z.string(),
    kind: z.literal("stop_thread"),
    ok: z.literal(true),
    result: stopThreadResultSchema,
  }),
  z.object({
    commandId: z.string(),
    browserId: z.string(),
    kind: z.enum(["inspect_thread", "prepare_thread", "close_thread", "send_message", "stop_thread", "voice_status", "voice_start", "voice_stop", "voice_mute", "voice_unmute"]),
    ok: z.literal(false),
    error: z.string().min(1).max(2_000),
    deliveryUncertain: z.boolean().optional(),
  }),
]);
export type SupportCommandResult = z.infer<typeof commandResultSchema>;

interface PendingCommand {
  command: SupportCommand;
  resolve: (result: SupportCommandResult) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
  timeoutMs: number;
  deadline: number;
  claimedBy?: string;
  claimedAt?: number;
  inspectionFallback?: NodeJS.Timeout;
  allowBrowserLaunch: boolean;
}

interface ClaimWaiter {
  browserId: string;
  features: Set<SupportFeature>;
  resolve: (command: SupportCommand | undefined) => void;
  timeout: NodeJS.Timeout;
  signal?: AbortSignal;
  abortHandler?: () => void;
}

export class SupportCommandBus {
  private readonly queued: PendingCommand[] = [];
  private readonly pending = new Map<string, PendingCommand>();
  private readonly waiters = new Set<ClaimWaiter>();
  private readonly browsers = new Map<string, { features: Set<SupportFeature>; lastSeenAt: number; openThreads: Set<string> }>();
  private launchInFlight?: Promise<void>;
  private lastLaunchAt = 0;
  private readonly backgroundLaunchPending = new Set<SupportFeature>();
  private cooldownUntil = 0;
  private nextMessageClaimAt = 0;
  private messagePacingActive = false;
  private pauseInFlight?: Promise<number>;
  private readonly recoveryReservations = new Map<string, { id: string; browserId: string; expiresAt: number }>();
  private readonly voiceConfigurations = new Set<string>();

  messageCooldownUntil() {
    return this.cooldownUntil > Date.now() ? this.cooldownUntil : 0;
  }

  automationPausedUntil() {
    return this.registry?.automationPausedUntil() ?? 0;
  }

  voiceConversationUrl() {
    return this.registry?.voiceConversationUrl();
  }

  hasPendingMessage(conversationUrl: string, exceptCommandId?: string) {
    const { threadId } = parseConversationUrl(conversationUrl);
    return [...this.pending.values()].some(({ command }) => {
      if (command.kind !== "send_message" || command.id === exceptCommandId) return false;
      try { return parseConversationUrl(command.targetUrl).threadId === threadId; } catch { return false; }
    });
  }

  private recoveryReservation(threadId: string) {
    const reservation = this.recoveryReservations.get(threadId);
    if (reservation && reservation.expiresAt <= Date.now()) this.recoveryReservations.delete(threadId);
    return this.recoveryReservations.get(threadId);
  }

  reserveRecovery(browserId: string, conversationUrl: string, commandId?: string) {
    const { threadId } = parseConversationUrl(conversationUrl);
    if (commandId) {
      const pending = this.pending.get(commandId);
      if (!pending || pending.claimedBy !== browserId || pending.command.kind !== "send_message" ||
          parseConversationUrl(pending.command.targetUrl).threadId !== threadId) {
        throw new Error("Recovery command does not belong to this browser and conversation.");
      }
    }
    if (this.isThreadPaused(threadId) || this.pauseInFlight || this.automationPausedUntil() || this.registry?.isVoiceConversation(conversationUrl) || this.voiceConfigurations.has(threadId) ||
        this.recoveryReservation(threadId) || this.hasPendingMessage(conversationUrl, commandId)) {
      throw new Error("Recovery conflicts with Voice, a pending message, or another browser's recovery.");
    }
    const reservation = { id: randomUUID(), browserId, expiresAt: Date.now() + RECOVERY_RESERVATION_MS };
    this.recoveryReservations.set(threadId, reservation);
    return reservation;
  }

  releaseRecovery(browserId: string, conversationUrl: string, id: string) {
    const { threadId } = parseConversationUrl(conversationUrl);
    const reservation = this.recoveryReservation(threadId);
    if (reservation?.id === id && reservation.browserId === browserId) this.recoveryReservations.delete(threadId);
  }

  protectVoiceConfiguration(conversationUrl: string) {
    const { threadId } = parseConversationUrl(conversationUrl);
    const pendingAutomation = [...this.pending.values()].some(({ command }) => {
      if (command.feature === "voice") return false;
      const target = "conversationUrl" in command ? command.conversationUrl : command.targetUrl;
      try { return parseConversationUrl(target).threadId === threadId; } catch { return false; }
    });
    if (this.recoveryReservation(threadId) || pendingAutomation) {
      throw new Error("This conversation has recovery or thread automation in progress. Retry Voice configuration after it finishes.");
    }
    this.voiceConfigurations.add(threadId);
    return () => { this.voiceConfigurations.delete(threadId); };
  }

  async pauseAutomation(until?: number) {
    while (this.pauseInFlight) await this.pauseInFlight;
    const operation = this.persistAutomationPause(until);
    this.pauseInFlight = operation;
    try { return await operation; } finally { if (this.pauseInFlight === operation) this.pauseInFlight = undefined; }
  }

  private async persistAutomationPause(requestedUntil?: number) {
    if (!this.registry) throw new Error("Automation pause requires the persistent registry.");
    const previous = this.automationPausedUntil();
    const until = await this.registry.pauseAutomation(requestedUntil);
    const extension = until - Math.max(Date.now(), previous);
    if (extension > 0) {
      for (const pending of this.pending.values()) {
        if (pending.command.feature === "voice") continue;
        pending.deadline += extension;
        clearTimeout(pending.timeout);
        pending.timeout = setTimeout(() => {
          this.removePending(pending.command.id);
          pending.reject(new Error(`ChatGPT support command timed out: ${pending.command.kind}`));
        }, Math.max(1, pending.deadline - Date.now()));
        pending.timeout.unref();
      }
    }
    for (const waiter of [...this.waiters]) this.resolveWaiter(waiter, undefined);
    return until;
  }

  isThreadPaused(threadId: string) {
    return this.registry?.isPaused(threadId) === true || this.jobs?.isPausedNow(threadId) === true;
  }

  cancelThreadAutomation(threadId: string) {
    this.recoveryReservations.delete(threadId);
    for (const pending of this.pending.values()) {
      const command = pending.command;
      const url = "conversationUrl" in command ? command.conversationUrl : command.targetUrl;
      if (command.feature === "voice" || command.kind === "stop_thread" || command.kind === "close_thread") continue;
      let pendingThreadId: string;
      try { pendingThreadId = parseConversationUrl(url).threadId; } catch { continue; }
      if (pendingThreadId !== threadId) continue;
      this.removePending(command.id);
      pending.reject(new Error("Thread automation was paused or cancelled."));
    }
  }

  setTaskPaused(jobId: string, paused: boolean) {
    for (const pending of this.pending.values()) {
      if (!("taskJobId" in pending.command) || pending.command.taskJobId !== jobId || pending.claimedBy) continue;
      clearTimeout(pending.timeout);
      if (!paused) {
        pending.deadline = Date.now() + pending.timeoutMs;
        pending.timeout = setTimeout(() => {
          this.removePending(pending.command.id);
          pending.reject(new Error("Task startup command timed out."));
        }, pending.timeoutMs);
        pending.timeout.unref();
      }
    }
    if (!paused) this.dispatchQueuedCommandsToWaiters();
  }

  cancelTaskStartup(jobId: string) {
    for (const pending of this.pending.values()) {
      if (!("taskJobId" in pending.command) || pending.command.taskJobId !== jobId || pending.claimedBy) continue;
      this.removePending(pending.command.id);
      pending.reject(new Error("Task startup was cancelled."));
    }
  }

  cancelThreadChecks(threadId: string, ralphOnly = false) {
    for (const pending of this.pending.values()) {
      const command = pending.command;
      const url = "conversationUrl" in command ? command.conversationUrl : command.targetUrl;
      if ((command.feature !== "ralph" && (ralphOnly || command.feature !== "threadPreparation")) || parseConversationUrl(url).threadId !== threadId) continue;
      this.removePending(command.id);
      pending.reject(new Error(ralphOnly ? "RALPH check was superseded." : "RALPH thread tab was closed."));
    }
  }

  constructor(
    private readonly inspectClaimLeaseMs = INSPECT_CLAIM_LEASE_MS,
    private readonly messageCooldownMs = MESSAGE_COOLDOWN_MS,
    private readonly messageSendSpacingMs = MESSAGE_SEND_SPACING_MS,
    private readonly launchBrowser?: () => Promise<void>,
    private readonly registry?: RalphRegistry,
    private readonly jobs?: SubagentJobRegistry,
    private readonly browserConnectWaitMs = SUPPORT_BROWSER_CONNECT_TIMEOUT_MS,
  ) {}

  async execute(
    command: SupportCommandInput,
    timeoutMs = COMMAND_TIMEOUT_MS,
    options: { allowBrowserLaunch?: boolean } = {},
  ) {
    const allowBrowserLaunch = options.allowBrowserLaunch !== false;
    while (command.feature !== "voice" && this.automationPausedUntil()) {
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(1000, this.automationPausedUntil() - Date.now())));
    }
    const targetUrl = "conversationUrl" in command ? command.conversationUrl : command.targetUrl;
    if (command.feature !== "voice" && this.registry?.isVoiceConversation(targetUrl)) {
      throw new Error("The dedicated Voice conversation is protected from thread automation.");
    }
    let targetThreadId: string | undefined;
    try { targetThreadId = parseConversationUrl(targetUrl).threadId; } catch { targetThreadId = undefined; }
    if (command.feature !== "voice" && targetThreadId &&
        (this.voiceConfigurations.has(targetThreadId) || (command.kind === "send_message" && this.recoveryReservation(targetThreadId)))) {
      throw new Error("The conversation has Voice configuration or recovery in progress. The command was not sent. Retry after it finishes.");
    }
    if ("taskJobId" in command && command.taskJobId && this.jobs?.isTaskPausedNow(command.taskJobId)) throw new Error("Task startup is paused or cancelled.");
    if (targetThreadId && command.feature !== "voice" && command.kind !== "stop_thread" && command.kind !== "close_thread" && this.isThreadPaused(targetThreadId)) throw new Error("Thread automation is paused.");
    if (command.feature === "ralph" && targetThreadId && this.jobs?.blocksContinuationNow(targetThreadId)) {
      throw new Error("RALPH is paused for this task handoff.");
    }
    if (allowBrowserLaunch && (command.feature === "voice" || command.kind === "send_message" || command.kind === "stop_thread" || command.kind === "prepare_thread") && this.launchBrowser) {
      await this.ensureBrowser(command.feature, this.launchBrowser);
    }
    if (allowBrowserLaunch && command.kind === "inspect_thread" && this.launchBrowser) {
      const threadId = parseConversationUrl(targetUrl).threadId;
      if (command.executorOnly || !this.hasOpenThreadOwner(threadId)) {
        await this.ensureBrowser(command.feature, this.launchBrowser);
      }
    }
    const refreshRevision = this.registry ? await this.registry.externalRevision(targetUrl) : undefined;
    const fullCommand = supportCommandSchema.parse({ ...command, ...(refreshRevision ? { refreshRevision } : {}), id: randomUUID() });
    if (command.feature !== "voice" && targetThreadId &&
        (this.voiceConfigurations.has(targetThreadId) || this.registry?.isVoiceConversation(targetUrl) ||
          (command.kind === "send_message" && this.recoveryReservation(targetThreadId)))) {
      throw new Error("The conversation has Voice configuration or recovery in progress. The command was not sent. Retry after it finishes.");
    }
    if ("taskJobId" in command && command.taskJobId && this.jobs?.isTaskPausedNow(command.taskJobId)) throw new Error("Task startup is paused or cancelled.");
    if (targetThreadId && command.feature !== "voice" && command.kind !== "stop_thread" && command.kind !== "close_thread" && this.isThreadPaused(targetThreadId)) throw new Error("Thread automation is paused.");
    return new Promise<SupportCommandResult>((resolve, reject) => {
      const pending: PendingCommand = {
        command: fullCommand,
        resolve,
        reject,
        timeout: setTimeout(() => {
          this.removePending(fullCommand.id);
          reject(new Error(`ChatGPT support command timed out: ${fullCommand.kind}`));
        }, timeoutMs),
        timeoutMs,
        deadline: Date.now() + timeoutMs,
        allowBrowserLaunch,
      };
      pending.timeout.unref();
      this.pending.set(fullCommand.id, pending);
      if ("taskJobId" in fullCommand && fullCommand.taskJobId && this.jobs?.isTaskPausedNow(fullCommand.taskJobId)) clearTimeout(pending.timeout);

      const waiter = [...this.waiters].find((candidate) =>
        this.browserCanClaim(candidate.browserId, fullCommand) && this.canClaim(fullCommand));
      if (waiter) {
        this.markClaimed(pending, waiter.browserId);
        this.resolveWaiter(waiter, fullCommand);
        return;
      }

      // The browser runs one command at a time. A message or task send must not wait behind scheduled
      // RALPH inspections and thread preparations. It goes right after the last queued interactive command
      // (a send, stop, or close), so order among those is kept and only background work is skipped.
      if (fullCommand.kind === "send_message" && fullCommand.feature === "threadMessaging") {
        const isBackground = ({ command }: PendingCommand) => command.kind === "prepare_thread" ||
          (command.kind === "inspect_thread" && command.feature === "ralph");
        let insertAt = this.queued.length;
        while (insertAt > 0 && isBackground(this.queued[insertAt - 1]!)) insertAt -= 1;
        this.queued.splice(insertAt, 0, pending);
      } else {
        this.queued.push(pending);
      }
      this.scheduleInspectionFallback(pending);
    });
  }

  hasBrowser(feature: SupportFeature) {
    const now = Date.now();
    for (const [browserId, browser] of this.browsers) {
      const hasClaimedCommand = [...this.pending.values()].some((pending) => pending.claimedBy === browserId);
      if (now - browser.lastSeenAt > SUPPORT_BROWSER_HEARTBEAT_GRACE_MS && !hasClaimedCommand) {
        this.browsers.delete(browserId);
        continue;
      }
      if (browser.features.has(feature) && (hasClaimedCommand || now - browser.lastSeenAt <= SUPPORT_BROWSER_HEARTBEAT_GRACE_MS)) {
        return true;
      }
    }
    return false;
  }

  async ensureBrowser(feature: SupportFeature, launchBrowser: () => Promise<void>) {
    if (this.hasBrowser(feature)) return;
    if (this.launchInFlight) {
      await this.launchInFlight;
      if (await this.waitForBrowser(feature)) return;
      throw this.executorUnavailableError(feature);
    }

    const sinceLastLaunch = Date.now() - this.lastLaunchAt;
    if (sinceLastLaunch < SUPPORT_BROWSER_LAUNCH_COOLDOWN_MS) {
      if (await this.waitForBrowser(feature)) return;
      throw this.executorUnavailableError(feature);
    }

    const launch = launchBrowser();
    this.launchInFlight = launch;
    try {
      await launch;
      this.lastLaunchAt = Date.now();
    } finally {
      if (this.launchInFlight === launch) this.launchInFlight = undefined;
    }
    if (await this.waitForBrowser(feature)) return;
    throw this.executorUnavailableError(feature);
  }

  private async waitForBrowser(feature: SupportFeature) {
    const deadline = Date.now() + this.browserConnectWaitMs;
    while (Date.now() < deadline) {
      if (this.hasBrowser(feature)) return true;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))));
    }
    return this.hasBrowser(feature);
  }

  private executorUnavailableError(feature: SupportFeature) {
    return new Error(
      `Chrome is running, but Control Support did not connect as a ${feature} executor. ` +
      'In the Chrome automation profile, reload the generated .data/support-extension and enable the designated preparation/automation executor plus the required support feature.',
    );
  }

  async ensureBackgroundBrowserOnce(feature: SupportFeature) {
    if (this.automationPausedUntil()) return;
    if (this.hasBrowser(feature)) {
      this.backgroundLaunchPending.delete(feature);
      return;
    }
    if (!this.launchBrowser || this.backgroundLaunchPending.has(feature)) return;
    this.backgroundLaunchPending.add(feature);
    try {
      if (this.launchInFlight) {
        await this.launchInFlight;
        return;
      }
      const launch = this.launchBrowser();
      this.launchInFlight = launch;
      try {
        await launch;
        this.lastLaunchAt = Date.now();
      } finally {
        if (this.launchInFlight === launch) this.launchInFlight = undefined;
      }
    } catch (error) {
      this.backgroundLaunchPending.delete(feature);
      throw error;
    }
  }

  browserHasFeature(browserId: string, feature: SupportFeature) {
    const browser = this.browsers.get(browserId);
    return Boolean(browser && Date.now() - browser.lastSeenAt <= SUPPORT_BROWSER_HEARTBEAT_GRACE_MS && browser.features.has(feature));
  }

  claim(browserId: string, features: SupportFeature[], waitMs = CLAIM_WAIT_MS, signal?: AbortSignal, openThreads: string[] = []) {
    for (const pending of [...this.queued]) {
      const command = pending.command;
      const target = "conversationUrl" in command ? command.conversationUrl : command.targetUrl;
      if (command.feature === "ralph" && this.jobs?.blocksContinuationNow(parseConversationUrl(target).threadId)) {
        this.removePending(command.id);
        pending.reject(new Error("RALPH command cancelled because this thread is paused for task."));
      }
    }
    const featureSet = new Set(features);
    for (const feature of featureSet) this.backgroundLaunchPending.delete(feature);
    this.browsers.set(browserId, {
      features: featureSet,
      lastSeenAt: Date.now(),
      openThreads: new Set(openThreads.map(url => parseConversationUrl(url).threadId)),
    });
    this.dispatchQueuedCommandsToWaiters();
    for (const pending of this.pending.values()) this.scheduleInspectionFallback(pending);
    const resumable = [...this.pending.values()].find((pending) =>
      (pending.command.kind === "inspect_thread" || pending.command.kind === "prepare_thread" || pending.command.kind === "close_thread") &&
      this.canClaim(pending.command) &&
      this.browserCanClaim(browserId, pending.command) &&
      (pending.claimedBy === browserId ||
        (pending.claimedAt !== undefined && Date.now() - pending.claimedAt >= this.inspectClaimLeaseMs)));
    if (resumable) {
      this.markClaimed(resumable, browserId);
      return Promise.resolve(resumable.command);
    }

    const queuedIndex = this.queued.findIndex((pending) =>
      this.browserCanClaim(browserId, pending.command) && this.canClaim(pending.command));
    if (queuedIndex >= 0) {
      const [pending] = this.queued.splice(queuedIndex, 1);
      this.markClaimed(pending, browserId);
      return Promise.resolve(pending.command);
    }

    if ((featureSet.size === 0 && openThreads.length === 0) || waitMs <= 0 || signal?.aborted) return Promise.resolve(undefined);

    return new Promise<SupportCommand | undefined>((resolve) => {
      let waiter: ClaimWaiter;
      const timeout = setTimeout(() => this.resolveWaiter(waiter, undefined), waitMs);
      waiter = { browserId, features: featureSet, resolve, timeout, signal };
      if (signal) {
        waiter.abortHandler = () => this.resolveWaiter(waiter, undefined);
        signal.addEventListener("abort", waiter.abortHandler, { once: true });
      }
      waiter.timeout.unref();
      this.waiters.add(waiter);
    });
  }

  complete(input: unknown) {
    const result = commandResultSchema.parse(input);
    const pending = this.pending.get(result.commandId);
    if (!pending) throw new Error("Support command is unknown or already finished.");
    if (pending.claimedBy !== result.browserId) throw new Error("Support command belongs to another browser instance.");
    if (pending.command.kind !== result.kind) throw new Error("Support command result kind does not match the request.");

    if (!result.ok && /^CHATGPT_RATE_LIMITED(?:_RETRYABLE)?:/.test(result.error)) {
      if (!this.messageCooldownUntil()) this.cooldownUntil = Date.now() + this.messageCooldownMs;
      this.messagePacingActive = true;
      this.nextMessageClaimAt = Math.max(this.nextMessageClaimAt, this.cooldownUntil);
      console.warn(`[chatgpt-support] message_cooldown until=${new Date(this.cooldownUntil).toISOString()}`);
      const browser = this.browsers.get(result.browserId);
      if (browser) browser.lastSeenAt = Date.now();
      const retryableSend = result.kind === "send_message" && result.error.startsWith("CHATGPT_RATE_LIMITED_RETRYABLE:");
      if (!retryableSend) {
        this.removePending(result.commandId);
        pending.resolve(result);
        return;
      }
      pending.claimedBy = undefined;
      pending.claimedAt = undefined;
      clearTimeout(pending.timeout);
      pending.deadline = Date.now() + this.messageCooldownMs + pending.timeoutMs;
      pending.timeout = setTimeout(() => {
        this.removePending(pending.command.id);
        pending.reject(new Error(`ChatGPT support command timed out after rate-limit cooldown: ${pending.command.kind}`));
      }, this.messageCooldownMs + pending.timeoutMs);
      pending.timeout.unref();
      if (!this.queued.includes(pending)) this.queued.unshift(pending);
      return;
    }

    const browser = this.browsers.get(result.browserId);
    if (browser) browser.lastSeenAt = Date.now();
    this.removePending(result.commandId);
    if (this.messagePacingActive && ![...this.pending.values()].some((entry) => entry.command.kind === "send_message")) {
      this.messagePacingActive = false;
      this.nextMessageClaimAt = 0;
    }
    pending.resolve(result);
  }

  close() {
    for (const waiter of [...this.waiters]) this.resolveWaiter(waiter, undefined);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      if (pending.inspectionFallback) clearTimeout(pending.inspectionFallback);
      pending.reject(new Error("ChatGPT support service is shutting down."));
    }
    this.pending.clear();
    this.queued.length = 0;
    this.browsers.clear();
  }

  private browserCanClaim(browserId: string, command: SupportCommand) {
    const browser = this.browsers.get(browserId);
    if (!browser) return false;
    if (command.kind === "inspect_thread") {
      if (command.executorOnly) return browser.features.has(command.feature);
      const threadId = parseConversationUrl(command.conversationUrl).threadId;
      const owners = [...this.browsers.entries()].filter(([, candidate]) =>
        Date.now() - candidate.lastSeenAt <= SUPPORT_BROWSER_HEARTBEAT_GRACE_MS && candidate.openThreads.has(threadId));
      const owner = owners.find(([, candidate]) => candidate.features.size === 0) ?? owners[0];
      if (owner) return owner[0] === browserId;
    }
    return browser.features.has(command.feature);
  }

  hasOpenThreadOwner(threadId: string) {
    return [...this.browsers.values()].some((browser) =>
      Date.now() - browser.lastSeenAt <= SUPPORT_BROWSER_HEARTBEAT_GRACE_MS && browser.openThreads.has(threadId));
  }

  private dispatchQueuedCommandsToWaiters() {
    for (let index = 0; index < this.queued.length;) {
      const pending = this.queued[index];
      if (!this.canClaim(pending.command)) {
        index += 1;
        continue;
      }
      const waiter = [...this.waiters].find((candidate) => this.browserCanClaim(candidate.browserId, pending.command));
      if (!waiter) {
        index += 1;
        continue;
      }
      this.queued.splice(index, 1);
      this.markClaimed(pending, waiter.browserId);
      this.resolveWaiter(waiter, pending.command);
    }
  }

  private scheduleInspectionFallback(pending: PendingCommand) {
    if (pending.inspectionFallback) {
      clearTimeout(pending.inspectionFallback);
      pending.inspectionFallback = undefined;
    }
    if (this.automationPausedUntil()) return;
    if (!this.launchBrowser || pending.command.kind !== "inspect_thread" || !pending.allowBrowserLaunch) return;
    if (pending.command.executorOnly) {
      if (pending.claimedBy) return;
      this.dispatchQueuedCommandsToWaiters();
      if (!pending.claimedBy) void this.ensureBrowser(pending.command.feature, this.launchBrowser).catch(() => undefined);
      return;
    }

    const threadId = parseConversationUrl(pending.command.conversationUrl).threadId;
    const claimant = pending.claimedBy ? this.browsers.get(pending.claimedBy) : undefined;
    const observerClaim = Boolean(pending.claimedBy && !claimant?.features.has(pending.command.feature));
    if (pending.claimedBy && !observerClaim) return;

    const owners = [...this.browsers.entries()].filter(([, browser]) =>
      Date.now() - browser.lastSeenAt <= SUPPORT_BROWSER_HEARTBEAT_GRACE_MS && browser.openThreads.has(threadId));
    const claimantStillOwnsThread = Boolean(pending.claimedBy && owners.some(([browserId]) => browserId === pending.claimedBy));
    if (observerClaim && !claimantStillOwnsThread) {
      pending.claimedBy = undefined;
      pending.claimedAt = undefined;
      if (!this.queued.includes(pending)) this.queued.unshift(pending);
      this.dispatchQueuedCommandsToWaiters();
      if (pending.claimedBy) return;
    }
    if (owners.length === 0) {
      this.dispatchQueuedCommandsToWaiters();
      if (!pending.claimedBy) void this.ensureBrowser(pending.command.feature, this.launchBrowser).catch(() => undefined);
      return;
    }

    const nextExpiry = Math.max(...owners.map(([, browser]) => browser.lastSeenAt + SUPPORT_BROWSER_HEARTBEAT_GRACE_MS));
    pending.inspectionFallback = setTimeout(() => {
      pending.inspectionFallback = undefined;
      if (this.pending.has(pending.command.id)) this.scheduleInspectionFallback(pending);
    }, Math.max(1, nextExpiry - Date.now() + 1));
    pending.inspectionFallback.unref();
  }

  private canClaim(command: SupportCommand) {
    if (command.feature === "voice") return true;
    if ("taskJobId" in command && command.taskJobId && this.jobs?.isTaskPausedNow(command.taskJobId)) return false;
    const target = "conversationUrl" in command ? command.conversationUrl : command.targetUrl;
    if (this.registry?.isVoiceConversation(target)) return false;
    let threadId: string | undefined;
    try { threadId = parseConversationUrl(target).threadId; } catch { /* New chats have no saved thread yet. */ }
    if (threadId && command.kind !== "stop_thread" && command.kind !== "close_thread" && this.isThreadPaused(threadId)) return false;
    if (command.kind === "stop_thread" && threadId && [...this.pending.values()].some(({ command: pending, claimedBy }) => {
      if (!claimedBy || pending.kind !== "send_message") return false;
      try { return parseConversationUrl(pending.targetUrl).threadId === threadId; } catch { return false; }
    })) return false;
    if (this.automationPausedUntil()) return false;
    if (command.kind !== "send_message") return true;
    if (this.messageCooldownUntil()) return false;
    return !this.messagePacingActive || Date.now() >= this.nextMessageClaimAt;
  }

  private markClaimed(pending: PendingCommand, browserId: string) {
    pending.claimedBy = browserId;
    pending.claimedAt = Date.now();
    if (pending.command.kind === "send_message" && this.messagePacingActive) {
      this.nextMessageClaimAt = Date.now() + this.messageSendSpacingMs;
    }
    this.scheduleInspectionFallback(pending);
  }

  private resolveWaiter(waiter: ClaimWaiter, command: SupportCommand | undefined) {
    if (!this.waiters.delete(waiter)) return;
    clearTimeout(waiter.timeout);
    if (waiter.signal && waiter.abortHandler) waiter.signal.removeEventListener("abort", waiter.abortHandler);
    waiter.resolve(command);
  }

  private removePending(commandId: string) {
    const pending = this.pending.get(commandId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    if (pending.inspectionFallback) clearTimeout(pending.inspectionFallback);
    this.pending.delete(commandId);
    const queuedIndex = this.queued.indexOf(pending);
    if (queuedIndex >= 0) this.queued.splice(queuedIndex, 1);
  }
}

const ralphThreadSchema = z.object({
  conversationUrl: z.string().url(),
  // The URL that opens this conversation in the automation browser, when it differs from conversationUrl.
  // Google account numbers (/u/<n>) are per browser, so a Gemini chat observed in another browser can live
  // under a different number in the executor. Registrations never overwrite this field.
  executorUrl: z.string().url().optional(),
  threadId: z.string(),
  provider: providerSchema.optional(),
  title: z.string().optional(),
  parentThreadId: z.union([
    z.uuid(),
    z.string().regex(/^(?:gemini|claude-duet):[A-Za-z0-9_-]{1,128}$/),
    z.string().regex(/^api:[a-zA-Z0-9_-]{1,100}$/),
    z.string().regex(/^mcp:[^:]+:[\s\S]+$/),
  ]).optional(),
  manuallyRegistered: z.boolean().optional(),
  createdBySession: z.string().optional(),
  agentCreated: z.boolean().optional(),
  registeredAt: z.string(),
  nextCheckAt: z.number(),
  state: z.enum(["active", "complete"]),
  paused: z.boolean().optional(),
  activity: z.enum(["running", "idle", "blocked"]).optional(),
  activityAt: z.string().optional(),
  attentionAt: z.string().optional(),
  settledAt: z.string().optional(),
  observedOnly: z.boolean().optional(),
  completionCheckEnabled: z.boolean().optional(),
  checkRevision: z.uuid().optional(),
  externalRevision: z.string().optional(),
  lastCheckedAt: z.string().optional(),
  lastContinuationAt: z.string().optional(),
  lastError: z.string().optional(),
  checkpointFingerprint: z.string().optional(),
  checkpointWakeAt: z.number().optional(),
  resumedFingerprint: z.string().optional(),
  // Why RALPH stopped watching. "manual" is the user's own Mark complete.
  settledKind: z.enum(["finished", "blocked", "stalled", "unreachable", "manual"]).optional(),
  settledReason: z.string().max(500).optional(),
  // Consecutive checks that could not read the chat, or found it unchanged after Continue.
  misses: z.number().int().nonnegative().optional(),
  missingSince: z.string().optional(),
  // "unreadable" misses end when a check can read the chat; the others need real progress.
  missCause: z.enum(["unreadable", "failed", "unchanged"]).optional(),
  // When the inspected page started showing a reply in progress.
  generatingSince: z.string().optional(),
  // Continue messages sent since the user last wrote in the chat.
  autoContinues: z.number().int().nonnegative().optional(),
  continuedFromReply: z.string().optional(),
  repeatedReplies: z.number().int().nonnegative().optional(),
});
type RalphThread = z.infer<typeof ralphThreadSchema>;
export type RalphSettleKind = NonNullable<RalphThread["settledKind"]>;

function resetSettleTracking(thread: RalphThread) {
  thread.settledKind = undefined;
  thread.settledReason = undefined;
  thread.misses = undefined;
  thread.missingSince = undefined;
  thread.missCause = undefined;
  thread.generatingSince = undefined;
  thread.autoContinues = undefined;
  thread.continuedFromReply = undefined;
  thread.repeatedReplies = undefined;
}

function settleThread(thread: RalphThread, kind?: RalphSettleKind, reason?: string) {
  const now = new Date().toISOString();
  thread.state = "complete";
  thread.lastCheckedAt = now;
  thread.attentionAt = now;
  thread.activity = "idle";
  thread.settledAt = now;
  thread.lastError = undefined;
  thread.settledKind = kind;
  thread.settledReason = reason?.slice(0, 500);
  thread.misses = undefined;
  thread.missingSince = undefined;
  thread.missCause = undefined;
  thread.generatingSince = undefined;
  if (kind && kind !== "manual") {
    console.warn(`[ralph] settled thread=${JSON.stringify(thread.conversationUrl)} kind=${kind}: ${reason ?? ""}`);
  }
}

function formatDuration(ms: number) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 90) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

/** True for the messages RALPH itself sends, so a human reply can be told apart from automation. */
export function isRalphMessage(text: string | undefined) {
  const value = (text ?? "").trim();
  return /^Continue\.(?:\s|$)/.test(value) && /RALPH_STATUS/.test(value) ||
    value.startsWith("Resume the saved engineering checkpoint.");
}
const ralphStoreV1Schema = z.object({
  version: z.literal(1),
  threads: z.array(ralphThreadSchema).max(MAX_RALPH_THREADS),
  exclusions: z.array(z.object({
    conversationUrl: z.string().url(),
    threadId: z.string(),
    excludedAt: z.string(),
  })).max(MAX_RALPH_THREADS),
});
const ralphStoreSchema = z.object({
  version: z.literal(2),
  projects: z.array(z.string()).max(MAX_RALPH_PROJECTS),
  threads: z.array(ralphThreadSchema).max(MAX_RALPH_THREADS),
  loopIntervalMs: z.number().int().positive().max(MAX_RALPH_INTERVAL_SECONDS * 1000).default(DEFAULT_RALPH_CHECK_INTERVAL_MS),
  minWorkedSeconds: z.number().int().min(0).max(86_400).default(30 * 60),
  // How long a finished turn without a RALPH_STATUS line stays idle before the fallback judge reads it.
  fallbackIdleSeconds: z.number().int().min(0).max(86_400).default(DEFAULT_FALLBACK_IDLE_SECONDS),
  subagentProjectUrl: z.string().url().optional(),
  automationPausedUntil: z.number().int().nonnegative().optional(),
  voiceConversationUrl: z.string().url().optional(),
  geminiAccounts: z.array(geminiAccountIndexSchema).max(20).optional(),
  geminiAccountCursor: z.number().int().nonnegative().optional(),
  geminiModel: z.string().min(1).max(60).optional(),
  geminiThinkingLevel: geminiThinkingLevelSchema.optional(),
});

function defaultGeminiAccounts(): number[] {
  const raw = process.env.GEMINI_ACCOUNTS;
  if (raw) {
    const parsed = [...new Set(
      raw.split(",")
        .map((part) => Number(part.trim()))
        .filter((value) => Number.isInteger(value) && value >= 0 && value <= 20),
    )];
    if (parsed.length > 0) return parsed;
  }
  return [1, 2];
}
const DEFAULT_GEMINI_MODEL = (process.env.GEMINI_DEFAULT_MODEL ?? "Neon").trim() || "Neon";
const DEFAULT_GEMINI_THINKING_LEVEL: GeminiThinkingLevel =
  geminiThinkingLevelSchema.safeParse((process.env.GEMINI_DEFAULT_THINKING_LEVEL ?? "high").trim().toLowerCase()).data ?? "high";
type RalphStore = z.infer<typeof ralphStoreSchema>;
const ralphLoopIntervalSecondsSchema = z.number().int()
  .min(MIN_RALPH_INTERVAL_SECONDS)
  .max(MAX_RALPH_INTERVAL_SECONDS);

export class RalphRegistry {
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly filePath: string,
    private state: RalphStore,
  ) {}

  static async open(dataDirectory: string, intervalMs?: number) {
    await mkdir(dataDirectory, { recursive: true });
    const filePath = path.join(dataDirectory, "ralph.json");
    let state: RalphStore = {
      version: 2,
      projects: [],
      threads: [],
      loopIntervalMs: DEFAULT_RALPH_CHECK_INTERVAL_MS,
      minWorkedSeconds: 30 * 60,
      fallbackIdleSeconds: DEFAULT_FALLBACK_IDLE_SECONDS,
    };
    let migrated = false;
    try {
      const raw: unknown = JSON.parse(await readFile(filePath, "utf8"));
      const current = ralphStoreSchema.safeParse(raw);
      if (current.success) {
        state = current.data;
      } else if (ralphStoreV1Schema.safeParse(raw).success) {
        // Version 1 registered every synced thread and permanently excluded agent-created
        // threads. Neither behavior belongs in the project-scoped RALPH model.
        migrated = true;
      } else {
        state = ralphStoreSchema.parse(raw);
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    for (const thread of state.threads) {
      if (thread.settledAt && thread.state === "active") {
        if (thread.activity === "running" || thread.activity === "blocked") thread.settledAt = undefined;
        else thread.state = "complete";
        migrated = true;
      }
      if (thread.state === "complete" && !thread.settledAt) {
        thread.settledAt = thread.lastCheckedAt ?? thread.registeredAt;
        migrated = true;
      }
      const title = normalizeThreadTitle(thread.title);
      if (title === thread.title) continue;
      migrated = true;
      if (title) thread.title = title;
      else delete thread.title;
    }
    if (intervalMs === undefined &&
        (state.loopIntervalMs === LEGACY_RALPH_DEFAULT_INTERVAL_MS ||
         state.loopIntervalMs === INTERIM_RALPH_DEFAULT_INTERVAL_MS ||
         state.loopIntervalMs === 30 * 60 * 1000)) {
      state.loopIntervalMs = DEFAULT_RALPH_CHECK_INTERVAL_MS;
      const nextCheckAt = Date.now() + DEFAULT_RALPH_CHECK_INTERVAL_MS;
      for (const thread of state.threads) {
        if (thread.state === "active") thread.nextCheckAt = nextCheckAt;
      }
      migrated = true;
    }
    if (migrated) {
      await writeFile(filePath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    }
    if (intervalMs !== undefined) {
      if (!Number.isInteger(intervalMs) || intervalMs <= 0) throw new Error("RALPH interval must be a positive integer.");
      state.loopIntervalMs = intervalMs;
    }
    return new RalphRegistry(filePath, state);
  }

  async projects() {
    await this.queue;
    return [...this.state.projects];
  }

  automationPausedUntil() {
    const until = this.state.automationPausedUntil ?? 0;
    return until > Date.now() ? until : 0;
  }

  async pauseAutomation(requestedUntil = Date.now() + 5 * 60_000) {
    return this.update(state => {
      const current = state.automationPausedUntil ?? 0;
      const until = current > Date.now() ? current : Math.min(requestedUntil, Date.now() + 5 * 60_000);
      state.automationPausedUntil = until;
      return until;
    });
  }

  async threads() {
    await this.queue;
    return this.state.threads.map((entry) => ({ ...entry }));
  }

  voiceConversationUrl() {
    return this.state.voiceConversationUrl;
  }

  isVoiceConversation(value: string) {
    const configured = this.state.voiceConversationUrl;
    if (!configured) return false;
    try { return parseConversationUrl(value).threadId === parseConversationUrl(configured).threadId; }
    catch { return false; }
  }

  private voiceConversationCandidate(value: string) {
    const conversation = parseConversationUrl(value);
    if (conversation.projectId || new URL(value).searchParams.get("temporary-chat") === "true") {
      throw new Error("Voice requires a regular saved ChatGPT conversation outside a project.");
    }
    if (this.state.threads.some(thread => thread.threadId === conversation.threadId && thread.parentThreadId)) {
      throw new Error("A delegated worker cannot be used as the Voice conversation.");
    }
    return conversation;
  }

  async validateVoiceConversation(value: string) {
    await this.queue;
    return this.voiceConversationCandidate(value);
  }

  async setVoiceConversation(value: string) {
    return this.update(state => {
      const conversation = this.voiceConversationCandidate(value);
      state.voiceConversationUrl = conversation.conversationUrl;
      state.threads = state.threads.filter(thread => thread.threadId !== conversation.threadId);
      return conversation.conversationUrl;
    });
  }

  async externalRevision(conversationUrl: string) {
    let threadId: string;
    try { threadId = parseConversationUrl(conversationUrl).threadId; }
    catch { return undefined; }
    await this.queue;
    return this.state.threads.find((thread) => thread.threadId === threadId)?.externalRevision;
  }

  isPaused(threadId: string) {
    return this.state.threads.some(thread => thread.threadId === threadId && thread.paused === true);
  }

  async setPaused(threadId: string, paused: boolean) {
    return this.update(state => {
      const thread = state.threads.find(entry => entry.threadId === threadId);
      if (!thread) return false;
      thread.paused = paused;
      thread.checkRevision = randomUUID();
      if (!paused) thread.nextCheckAt = Date.now() + state.loopIntervalMs;
      return true;
    });
  }

  async remove(threadId: string) {
    await this.update((state) => {
      state.threads = state.threads.filter(thread => thread.threadId !== threadId);
    });
  }

  async setExecutorUrl(threadId: string, executorUrl: string) {
    await this.update((state) => {
      const thread = state.threads.find(entry => entry.threadId === threadId);
      if (thread) thread.executorUrl = executorUrl;
    });
  }

  async settings() {
    await this.queue;
    const geminiAccounts = this.state.geminiAccounts?.length ? [...this.state.geminiAccounts] : defaultGeminiAccounts();
    return {
      loopIntervalSeconds: this.state.loopIntervalMs / 1000,
      minWorkedSeconds: this.state.minWorkedSeconds,
      fallbackIdleSeconds: this.state.fallbackIdleSeconds,
      subagentProjectUrl: this.state.subagentProjectUrl,
      geminiAccounts,
      geminiModel: this.state.geminiModel ?? DEFAULT_GEMINI_MODEL,
      geminiThinkingLevel: this.state.geminiThinkingLevel ?? DEFAULT_GEMINI_THINKING_LEVEL,
    };
  }

  async setGeminiSettings(input: { geminiAccounts?: number[]; geminiModel?: string; geminiThinkingLevel?: GeminiThinkingLevel }) {
    return this.update((state) => {
      if (input.geminiAccounts !== undefined) {
        const cleaned = [...new Set(input.geminiAccounts.map((entry) => geminiAccountIndexSchema.parse(entry)))];
        if (cleaned.length === 0) throw new Error("At least one Gemini account index is required.");
        state.geminiAccounts = cleaned;
        state.geminiAccountCursor = (state.geminiAccountCursor ?? 0) % cleaned.length;
      }
      if (input.geminiModel !== undefined) {
        const trimmed = input.geminiModel.trim();
        if (!trimmed) throw new Error("Gemini model name cannot be empty.");
        state.geminiModel = trimmed.slice(0, 60);
      }
      if (input.geminiThinkingLevel !== undefined) {
        state.geminiThinkingLevel = geminiThinkingLevelSchema.parse(input.geminiThinkingLevel);
      }
      return {
        geminiAccounts: state.geminiAccounts ?? defaultGeminiAccounts(),
        geminiModel: state.geminiModel ?? DEFAULT_GEMINI_MODEL,
        geminiThinkingLevel: state.geminiThinkingLevel ?? DEFAULT_GEMINI_THINKING_LEVEL,
      };
    });
  }

  async nextGeminiAccount(): Promise<number> {
    return this.update((state) => {
      const accounts = state.geminiAccounts?.length ? state.geminiAccounts : defaultGeminiAccounts();
      const cursor = (state.geminiAccountCursor ?? 0) % accounts.length;
      const selected = accounts[cursor];
      state.geminiAccountCursor = (cursor + 1) % accounts.length;
      return selected;
    });
  }

  async setSubagentProjectUrl(value: string | null) {
    const subagentProjectUrl = value === null ? undefined : normalizeSubagentProjectUrl(value);
    return this.update((state) => {
      state.subagentProjectUrl = subagentProjectUrl;
      return { subagentProjectUrl };
    });
  }

  async setLoopIntervalSeconds(value: number) {
    const loopIntervalSeconds = ralphLoopIntervalSecondsSchema.parse(value);
    const loopIntervalMs = loopIntervalSeconds * 1000;
    return this.update((state) => {
      state.loopIntervalMs = loopIntervalMs;
      const nextCheckAt = Date.now() + loopIntervalMs;
      for (const thread of state.threads) {
        if (thread.state === "active") thread.nextCheckAt = nextCheckAt;
      }
      return { loopIntervalSeconds };
    });
  }

  async setFallbackIdleSeconds(value: number) {
    const fallbackIdleSeconds = ralphStoreSchema.shape.fallbackIdleSeconds.parse(value);
    return this.update((state) => {
      state.fallbackIdleSeconds = fallbackIdleSeconds;
      return { fallbackIdleSeconds };
    });
  }

  async setMinWorkedSeconds(value: number) {
    const minWorkedSeconds = ralphStoreSchema.shape.minWorkedSeconds.parse(value);
    return this.update((state) => {
      state.minWorkedSeconds = minWorkedSeconds;
      return { minWorkedSeconds };
    });
  }

  async setProjects(values: string[]) {
    const projects = [...new Set(values.map(parseRalphProjectId))];
    if (projects.length > MAX_RALPH_PROJECTS) throw new Error(`RALPH supports at most ${MAX_RALPH_PROJECTS} projects.`);
    return this.update((state) => {
      state.projects = projects;
      const allowed = new Set(projects);
      state.threads = state.threads.filter((thread) => {
        if (thread.manuallyRegistered || thread.agentCreated) return true;
        const projectId = parseConversationUrl(thread.conversationUrl).projectId;
        if (projectId !== undefined && allowed.has(projectId)) {
          if (thread.completionCheckEnabled !== undefined) {
            thread.completionCheckEnabled = undefined;
            thread.observedOnly = undefined;
            thread.checkRevision = randomUUID();
            thread.nextCheckAt = Date.now() + state.loopIntervalMs;
          }
          return true;
        }
        return thread.completionCheckEnabled !== undefined && (projectId === undefined || thread.completionCheckEnabled);
      });
      return [...projects];
    });
  }

  async register(
    conversationUrl: string,
    options: { externalUpdate?: boolean; manual?: boolean; checkForCompletion?: boolean; reactivate?: boolean; agentCreated?: boolean; title?: string; parentThreadId?: string; createdBySession?: string; activity?: "running" | "idle" | "blocked" } = {},
  ): Promise<"ignored" | "registered" | "active" | "reactivated"> {
    const conversation = parseConversationUrl(conversationUrl);
    const title = normalizeThreadTitle(options.title);
    const explicitlyMarked = options.manual && !options.activity && options.checkForCompletion === undefined;
    return this.update((state) => {
      if (this.isVoiceConversation(conversation.conversationUrl)) return "ignored" as const;
      const projectAllowed = conversation.projectId && state.projects.includes(conversation.projectId);
      const existing = state.threads.find((entry) => entry.threadId === conversation.threadId);
      if (!options.manual && options.checkForCompletion === undefined && !options.agentCreated && !projectAllowed &&
          !existing?.manuallyRegistered && !existing?.agentCreated) return "ignored" as const;
      if (existing) {
        existing.provider = conversation.provider;
        if (options.externalUpdate) existing.externalRevision = randomUUID();
        if (existing.conversationUrl !== conversation.conversationUrl) existing.conversationUrl = conversation.conversationUrl;
        if (title) existing.title = title;
        if (options.parentThreadId) existing.parentThreadId = options.parentThreadId;
        if (options.manual) existing.manuallyRegistered = true;
        if (options.createdBySession && !existing.createdBySession) existing.createdBySession = options.createdBySession;
        if (options.agentCreated) existing.agentCreated = true;
        const settingManaged = !projectAllowed && !existing.agentCreated && !existing.parentThreadId &&
          (existing.observedOnly || existing.completionCheckEnabled !== undefined);
        if (settingManaged && options.checkForCompletion !== undefined) {
          if (options.checkForCompletion && existing.observedOnly) existing.nextCheckAt = Date.now() + state.loopIntervalMs;
          if (existing.completionCheckEnabled !== options.checkForCompletion) existing.checkRevision = randomUUID();
          existing.completionCheckEnabled = options.checkForCompletion;
          existing.observedOnly = options.checkForCompletion ? undefined : true;
        }
        if (explicitlyMarked || options.agentCreated || projectAllowed) {
          if (existing.observedOnly) {
            existing.checkRevision = randomUUID();
            existing.nextCheckAt = Date.now() + state.loopIntervalMs;
          }
          existing.observedOnly = undefined;
          existing.completionCheckEnabled = undefined;
        }
        if (options.activity === "running" && options.reactivate) {
          existing.checkRevision = randomUUID();
          existing.nextCheckAt = Date.now() + state.loopIntervalMs;
        }
        if (options.activity && options.activity !== existing.activity) {
          existing.checkRevision = randomUUID();
          const now = new Date().toISOString();
          if (options.activity !== "running") {
            existing.attentionAt = existing.activity ? now : existing.lastCheckedAt ?? existing.registeredAt;
          } else {
            if (existing.state === "complete") resetSettleTracking(existing);
            existing.state = "active";
            existing.settledAt = undefined;
            existing.nextCheckAt = Date.now() + state.loopIntervalMs;
          }
          existing.activity = options.activity;
          existing.activityAt = now;
        }
        if (options.reactivate || explicitlyMarked) existing.settledAt = undefined;
        if ((explicitlyMarked || options.agentCreated || options.reactivate) && existing.state === "complete") {
          resetSettleTracking(existing);
          existing.state = "active";
          existing.lastError = undefined;
          existing.nextCheckAt = Date.now() + state.loopIntervalMs;
          return "reactivated" as const;
        }
        return "active" as const;
      }
      if (state.threads.length >= MAX_RALPH_THREADS) {
        state.threads = state.threads.filter((thread) => !thread.settledAt);
      }
      if (state.threads.length >= MAX_RALPH_THREADS) throw new Error("RALPH thread registration limit reached.");
      state.threads.push({
        conversationUrl: conversation.conversationUrl,
        threadId: conversation.threadId,
        provider: conversation.provider,
        checkRevision: randomUUID(),
        ...(title ? { title } : {}),
        ...(options.parentThreadId ? { parentThreadId: options.parentThreadId } : {}),
        ...(options.manual ? { manuallyRegistered: true } : {}),
        ...(options.createdBySession ? { createdBySession: options.createdBySession } : {}),
        ...(options.agentCreated ? { agentCreated: true } : {}),
        ...(!options.agentCreated && !options.parentThreadId && !projectAllowed && options.checkForCompletion !== undefined
          ? { completionCheckEnabled: options.checkForCompletion, ...(options.checkForCompletion ? {} : { observedOnly: true }) }
          : options.activity && !options.agentCreated && !projectAllowed ? { observedOnly: true } : {}),
        ...(options.externalUpdate ? { externalRevision: randomUUID() } : {}),
        registeredAt: new Date().toISOString(),
        ...(options.activity ? { activity: options.activity, activityAt: new Date().toISOString(),
          ...(options.activity !== "running" ? { attentionAt: new Date().toISOString() } : {}) } : {}),
        nextCheckAt: Date.now() + state.loopIntervalMs,
        state: "active",
      });
      return "registered" as const;
    });
  }

  async subagents(parentThreadId: string) {
    await this.queue;
    return this.state.threads
      .filter((entry) => entry.parentThreadId === parentThreadId)
      .map((entry) => ({ ...entry }));
  }

  async settle(threadId: string) {
    return this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId);
      if (!thread || thread.activity === "running" || thread.activity === "blocked") return false;
      if (!thread.observedOnly && thread.state === "active") return false;
      thread.state = "complete";
      thread.settledAt = new Date().toISOString();
      return true;
    });
  }

  async due(now = Date.now()) {
    await this.queue;
    return this.state.threads
      .filter((entry) => entry.state === "active" && !entry.paused && !entry.settledAt && !entry.observedOnly && !entry.parentThreadId && entry.nextCheckAt <= now)
      .map((entry) => ({ ...entry }));
  }

  async isActive(threadId: string) {
    await this.queue;
    return this.state.threads.some(thread => thread.threadId === threadId && thread.state === "active" && !thread.paused && !thread.settledAt);
  }

  async isCheckCurrent(threadId: string, expected?: { checkRevision?: string }) {
    await this.queue;
    return this.state.threads.some(thread => thread.threadId === threadId && thread.state === "active" && !thread.paused &&
      !thread.settledAt && !thread.observedOnly && (expected === undefined || thread.checkRevision === expected.checkRevision));
  }

  async scheduleNow(threadId: string): Promise<"scheduled" | "complete" | "paused" | "missing"> {
    return this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId);
      if (!thread) return "missing";
      if (thread.state === "complete") return "complete";
      if (thread.paused) return "paused";
      thread.observedOnly = undefined;
      thread.settledAt = undefined;
      thread.nextCheckAt = Date.now();
      return "scheduled";
    });
  }

  /**
   * Records that the chat is busy. `observed` means the inspected page itself showed a reply in progress;
   * without it, RALPH is only holding off (a message cooldown or a delegated task).
   */
  async recordRunning(threadId: string, options: { observed?: boolean } = {}) {
    return this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId && entry.state === "active");
      if (!thread) return "missing" as const;
      const now = Date.now();
      thread.lastCheckedAt = new Date(now).toISOString();
      if (thread.activity !== "running") thread.activityAt = thread.lastCheckedAt;
      thread.activity = "running";
      thread.settledAt = undefined;
      thread.lastError = undefined;
      thread.misses = undefined;
      thread.missingSince = undefined;
      thread.missCause = undefined;
      let delay = state.loopIntervalMs;
      if (options.observed) {
        thread.generatingSince ??= thread.lastCheckedAt;
        const runningFor = now - Date.parse(thread.generatingSince);
        if (runningFor >= RALPH_SETTLE_AFTER_RUNNING_MS) {
          settleThread(thread, "stalled", `The chat still showed a reply in progress after ${formatDuration(runningFor)}, so it is probably stuck. Reopen it to watch it again.`);
          return "settled" as const;
        }
        // A long reply is checked less and less often instead of reopening the tab every few minutes.
        delay = Math.min(Math.max(state.loopIntervalMs, Math.round(runningFor / 4)), Math.max(state.loopIntervalMs, RALPH_RUNNING_BACKOFF_CAP_MS));
      }
      thread.nextCheckAt = now + delay;
      return "running" as const;
    });
  }

  /**
   * Records a check that could read the chat. It ends a run of "could not read" misses; misses where
   * RALPH read the chat and still got nowhere are kept until the chat makes progress.
   */
  async recordReachable(threadId: string, options: { generating: boolean }) {
    await this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId && entry.state === "active");
      if (!thread) return;
      if (thread.missCause === "unreadable") {
        thread.misses = undefined;
        thread.missingSince = undefined;
        thread.missCause = undefined;
        thread.lastError = undefined;
      }
      if (!options.generating) thread.generatingSince = undefined;
    });
  }

  async recordLoading(threadId: string) {
    return this.recordMiss(threadId, {
      kind: "unreachable",
      cause: "unreadable",
      baseDelayMs: (state) => state.loopIntervalMs,
      settleAfter: RALPH_SETTLE_AFTER_MISSES,
      describe: "the chat did not finish loading",
    });
  }

  /** `unreadable` means the chat itself could not be inspected, as opposed to a later step failing. */
  async recordFailure(threadId: string, error: string, options: { unreadable?: boolean } = {}) {
    return this.recordMiss(threadId, {
      kind: options.unreadable ? "unreachable" : "stalled",
      cause: options.unreadable ? "unreadable" : "failed",
      error,
      baseDelayMs: () => FAILURE_RETRY_MS,
      settleAfter: RALPH_SETTLE_AFTER_MISSES,
      describe: "every check failed",
    });
  }

  async recordInaccessible(threadId: string, error: string) {
    return this.recordMiss(threadId, {
      kind: "unreachable",
      cause: "unreadable",
      error,
      baseDelayMs: () => INACCESSIBLE_RETRY_MS,
      settleAfter: RALPH_SETTLE_AFTER_INACCESSIBLE,
      minimumMissingMs: 0,
      describe: "the automation browser's account cannot open this chat",
    });
  }

  /** The chat looks exactly as it did when RALPH sent Continue, so the message changed nothing. */
  async recordUnchanged(threadId: string) {
    return this.recordMiss(threadId, {
      kind: "stalled",
      cause: "unchanged",
      baseDelayMs: (state) => state.loopIntervalMs,
      settleAfter: RALPH_SETTLE_AFTER_UNCHANGED,
      minimumMissingMs: 0,
      describe: "Continue did not change the chat",
    });
  }

  /**
   * Counts a check that made no progress. Each one waits twice as long as the last, up to an hour,
   * and after enough of them over enough time the thread is settled with the reason.
   */
  private async recordMiss(threadId: string, options: {
    kind: RalphSettleKind;
    cause: NonNullable<RalphThread["missCause"]>;
    error?: string;
    baseDelayMs: (state: RalphStore) => number;
    settleAfter: number;
    minimumMissingMs?: number;
    describe: string;
  }) {
    return this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId && entry.state === "active");
      if (!thread) return "missing" as const;
      const now = Date.now();
      thread.lastCheckedAt = new Date(now).toISOString();
      thread.misses = (thread.misses ?? 0) + 1;
      thread.missingSince ??= thread.lastCheckedAt;
      thread.missCause = options.cause;
      const missingFor = now - Date.parse(thread.missingSince);
      const detail = options.error ? ` Last error: ${options.error.slice(0, 300)}` : "";
      if (thread.misses >= options.settleAfter && missingFor >= (options.minimumMissingMs ?? RALPH_SETTLE_AFTER_MISSING_MS)) {
        const span = missingFor > 0 ? ` over ${formatDuration(missingFor)}` : "";
        settleThread(thread, options.kind, `Stopped watching: ${options.describe} on ${thread.misses} checks in a row${span}.${detail} Reopen it to watch it again.`);
        return "settled" as const;
      }
      thread.lastError = options.error?.slice(0, 1_000) ??
        (thread.misses > 1 ? `RALPH could not make progress: ${options.describe} on the last ${thread.misses} checks.` : undefined);
      const base = options.baseDelayMs(state);
      thread.nextCheckAt = now + Math.max(base, Math.min(base * 2 ** (thread.misses - 1), RALPH_MISS_BACKOFF_CAP_MS));
      return "retrying" as const;
    });
  }

  /**
   * Decides whether RALPH may send another Continue. The count resets whenever the user wrote last.
   * It settles the thread when the agent has been continued too often without the user, or answered
   * Continue with the same reply again.
   */
  async continuationAllowed(threadId: string, input: { humanSpokeLast: boolean; replyHash: string; checkRepeats: boolean }) {
    return this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId && entry.state === "active");
      if (!thread) return false;
      if (input.humanSpokeLast) {
        thread.autoContinues = undefined;
        thread.repeatedReplies = undefined;
        thread.continuedFromReply = undefined;
        return true;
      }
      if (input.checkRepeats && thread.continuedFromReply === input.replyHash) {
        thread.repeatedReplies = (thread.repeatedReplies ?? 0) + 1;
        if (thread.repeatedReplies >= RALPH_SETTLE_AFTER_REPEATED_REPLIES) {
          settleThread(thread, "stalled", `The agent gave the same reply to Continue ${thread.repeatedReplies} times in a row, so another Continue would not help. Reopen it to watch it again.`);
          return false;
        }
      } else {
        thread.repeatedReplies = undefined;
      }
      if ((thread.autoContinues ?? 0) >= RALPH_MAX_AUTO_CONTINUES) {
        settleThread(thread, "stalled", `RALPH sent ${thread.autoContinues} Continue messages in a row without a message from you, so it stopped. Reopen it to let RALPH keep going.`);
        return false;
      }
      return true;
    });
  }

  async recordTitle(threadId: string, value: string | undefined) {
    const title = normalizeThreadTitle(value);
    if (!title) return false;
    return this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId);
      if (!thread) return false;
      thread.title = title;
      return true;
    });
  }

  async recordComplete(threadId: string, settled?: { kind: RalphSettleKind; reason?: string }) {
    return this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId);
      if (!thread) return false;
      settleThread(thread, settled?.kind, settled?.reason);
      return true;
    });
  }

  async recordActive(threadId: string) {
    return this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId);
      if (!thread) return false;
      resetSettleTracking(thread);
      thread.state = "active";
      thread.settledAt = undefined;
      thread.observedOnly = undefined;
      thread.completionCheckEnabled = undefined;
      thread.checkRevision = randomUUID();
      thread.lastError = undefined;
      thread.nextCheckAt = Date.now() + state.loopIntervalMs;
      return true;
    });
  }

  /**
   * "ready": RALPH may act on this state now. "waiting": the state has not been quiet long enough yet.
   * "unchanged": RALPH already sent Continue from exactly this state, and the chat has not moved since.
   */
  async checkpointReady(threadId: string, fingerprint: string, delayMs: number): Promise<"ready" | "waiting" | "unchanged" | "missing"> {
    return this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId && entry.state === "active");
      if (!thread) return "missing";
      if (thread.resumedFingerprint === fingerprint) return "unchanged";
      if (thread.checkpointFingerprint !== fingerprint) {
        thread.checkpointFingerprint = fingerprint;
        thread.checkpointWakeAt = Date.now() + delayMs;
      }
      const wakeAt = thread.checkpointWakeAt ?? 0;
      if (wakeAt > Date.now()) {
        thread.nextCheckAt = wakeAt;
        return "waiting";
      }
      return "ready";
    });
  }

  async recordContinuation(threadId: string, fingerprint?: string, replyHash?: string) {
    await this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId && entry.state === "active");
      if (!thread) return;
      const now = new Date().toISOString();
      thread.lastCheckedAt = now;
      thread.lastContinuationAt = now;
      thread.activity = "running";
      thread.activityAt = now;
      thread.settledAt = undefined;
      thread.misses = undefined;
      thread.missingSince = undefined;
      thread.missCause = undefined;
      if (replyHash) {
        thread.autoContinues = (thread.autoContinues ?? 0) + 1;
        thread.continuedFromReply = replyHash;
      }
      if (fingerprint) thread.resumedFingerprint = fingerprint;
      thread.lastError = undefined;
      thread.nextCheckAt = Date.now() + state.loopIntervalMs;
    });
  }

  private async reschedule(threadId: string, delayMs?: number) {
    await this.update((state) => {
      const thread = state.threads.find((entry) => entry.threadId === threadId && entry.state === "active");
      if (!thread) return;
      thread.lastCheckedAt = new Date().toISOString();
      thread.lastError = undefined;
      thread.nextCheckAt = Date.now() + (delayMs ?? state.loopIntervalMs);
    });
  }

  private update<T>(operation: (state: RalphStore) => T): Promise<T> {
    const result = this.queue.then(async () => {
      const next = structuredClone(this.state);
      const value = operation(next);
      const temporaryPath = `${this.filePath}.tmp`;
      await writeFile(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temporaryPath, this.filePath);
      this.state = next;
      return value;
    });
    this.queue = result.catch(() => undefined);
    return result;
  }
}



export function normalizeSubagentProjectUrl(value: string) {
  const url = new URL(value.trim());
  if (url.origin !== "https://chatgpt.com" || url.username || url.password ||
      !/^\/g\/[A-Za-z0-9_-]+\/project\/?$/.test(url.pathname)) {
    throw new Error("Use a ChatGPT project URL ending in /project.");
  }
  return `https://chatgpt.com${url.pathname.replace(/\/$/, "")}`;
}

export function parseRalphProjectId(value: string) {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("RALPH project entries cannot be empty.");
  if (!trimmed.includes("://")) return canonicalProjectId(trimmed);

  const url = new URL(trimmed);
  if (url.origin !== "https://chatgpt.com" || url.username || url.password) {
    throw new Error("RALPH projects must use https://chatgpt.com.");
  }
  const match = url.pathname.match(/^\/g\/([^/]+)\/(?:project|c\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i);
  if (!match) throw new Error("Expected a ChatGPT project home or project conversation URL.");
  return canonicalProjectId(match[1]);
}


interface RalphControllerOptions {
  registry: RalphRegistry;
  commands: SupportCommandBus;
  apiKey?: string;
  model: string;
  auditLogPath: string;
  checkEveryMs?: number;
  jobs?: SubagentJobRegistry;
}

class RalphOpenAiAuditLog {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async write(
    event: string,
    details: Record<string, unknown>,
    level: "info" | "error" = "info",
    required = false,
  ) {
    const record = JSON.stringify({ timestamp: new Date().toISOString(), event, ...details });
    const terminalMessage = `[ralph/openai] ${record}`;
    if (level === "error") console.error(terminalMessage);
    else console.log(terminalMessage);

    const pending = this.queue.then(() => appendFile(this.filePath, `${record}\n`, {
      encoding: "utf8",
      mode: 0o600,
    }));
    this.queue = pending.catch(() => undefined);
    try {
      await pending;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ralph/openai] audit_write_failed path=${JSON.stringify(this.filePath)} error=${JSON.stringify(message)}`);
      if (required) throw new Error(`Cannot persist the RALPH OpenAI audit log: ${message}`);
    }
  }
}

const WEB_JUDGE_TRANSCRIPT_CHARACTERS = 40_000;
const WEB_JUDGE_TIMEOUT_MS = 3 * 60_000;
const WEB_JUDGE_POLL_MS = 5_000;

export class RalphController {
  private readonly inFlight = new Set<string>();
  private webJudgeQueue: Promise<void> = Promise.resolve();
  private readonly timer: NodeJS.Timeout;
  private readonly auditLog: RalphOpenAiAuditLog;

  constructor(private readonly options: RalphControllerOptions) {
    this.auditLog = new RalphOpenAiAuditLog(options.auditLogPath);
    this.timer = setInterval(() => void this.tick(), options.checkEveryMs ?? RALPH_SCHEDULER_TICK_MS);
    this.timer.unref();
  }

  async tick() {
    if (this.options.commands.automationPausedUntil()) return;
    const due = await this.options.registry.due();
    for (const thread of due) {
      if (this.inFlight.has(thread.threadId)) continue;
      this.inFlight.add(thread.threadId);
      void this.check(thread)
        .catch((error: unknown) => console.error(`[ralph] check_failed thread=${JSON.stringify(thread.conversationUrl)}:`, error))
        .finally(() => this.inFlight.delete(thread.threadId));
    }
  }

  close() {
    clearInterval(this.timer);
  }

  private async check(thread: z.infer<typeof ralphThreadSchema>) {
    // Failures before the chat has been read mean RALPH could not open it; later ones are its own steps.
    let readChat = false;
    try {
      if (this.options.commands.automationPausedUntil()) return;
      if (this.options.commands.messageCooldownUntil() || await this.options.jobs?.blocksContinuation(thread.threadId)) {
        await this.options.registry.recordRunning(thread.threadId);
        return;
      }
      const located = await this.inspectAtExecutorUrl(thread);
      const commandResult = located.result;
      if (!commandResult.ok) throw new Error(commandResult.error);
      if (commandResult.kind !== "inspect_thread") throw new Error("RALPH received the wrong support command result.");
      // Commands below must reach the conversation where the automation browser can open it.
      const target = located.url === thread.conversationUrl ? thread : { ...thread, conversationUrl: located.url };
      if (!await this.options.registry.isCheckCurrent(thread.threadId, thread)) return;

      const observedInspection = commandResult.result;
      const observedByExecutor = this.options.commands.browserHasFeature(commandResult.browserId, "ralph");
      if (observedInspection.title) await this.options.registry.recordTitle(thread.threadId, observedInspection.title);
      if (observedInspection.status === "loading") {
        await this.options.registry.recordLoading(thread.threadId);
        return;
      }
      if (observedInspection.status === "running") {
        await this.options.registry.recordRunning(thread.threadId, { observed: true });
        return;
      }
      readChat = true;
      if (thread.missCause === "unreadable" || thread.generatingSince) await this.options.registry.recordReachable(thread.threadId, { generating: false });

      if (!await this.options.registry.isCheckCurrent(thread.threadId, thread)) return;
      if (await this.options.jobs?.blocksContinuation(thread.threadId)) {
        await this.options.registry.recordRunning(thread.threadId);
        return;
      }
      const inspection = observedByExecutor
        ? observedInspection
        : await this.inspectExecutorBeforeContinuation(target);
      if (!inspection) return;
      if (!await this.options.registry.isCheckCurrent(thread.threadId, thread)) return;

      const threadProvider = thread.provider ?? parseConversationUrl(thread.conversationUrl).provider;
      const stopBeforeSend = threadProvider === "gemini" ? true : undefined;
      // Non-worker Claude Duet channels do not rely on DOM scraping for ordinary RALPH completion checks.
      if (threadProvider === "claude-duet" && !thread.parentThreadId && inspection.assistant.synthetic) {
        await this.options.registry.recordComplete(thread.threadId, { kind: "finished", reason: "Claude Duet replied. RALPH does not continue Duet channels." });
        return;
      }
      // The agent's own status line is the primary signal. The judge is only a fallback.
      const status = parseTurnStatus(inspection.assistant.text);
      if (status === "COMPLETE") {
        await this.options.registry.recordComplete(thread.threadId, { kind: "finished", reason: "The agent ended with RALPH_STATUS: COMPLETE." });
        return;
      }
      if (status === "BLOCKED") {
        await this.options.registry.recordComplete(thread.threadId, { kind: "blocked", reason: "The agent ended with RALPH_STATUS: BLOCKED. It needs something from you before it can go on." });
        return;
      }
      const fingerprint = createHash("sha256").update(JSON.stringify([
        inspection.users.at(-1), inspection.assistant,
      ])).digest("base64url");
      const replyHash = createHash("sha256").update(inspection.assistant.text).digest("base64url");
      const humanSpokeLast = !isRalphMessage(inspection.users.at(-1)?.text);
      if (status === "CONTINUE" || status === "WAIT_CI") {
        const checkpoint = await this.options.registry.checkpointReady(thread.threadId, fingerprint,
          status === "WAIT_CI" ? 5 * 60_000 : 0);
        if (checkpoint === "unchanged") await this.options.registry.recordUnchanged(thread.threadId);
        if (checkpoint !== "ready") return;
        if (await this.options.jobs?.blocksContinuation(thread.threadId)) return;
        // A CI wait legitimately repeats the same pending report, so only CONTINUE replies are compared.
        if (!await this.options.registry.continuationAllowed(thread.threadId,
          { humanSpokeLast, replyHash, checkRepeats: status === "CONTINUE" && !inspection.assistant.synthetic })) return;
        await this.sendContinuation(target, fingerprint, stopBeforeSend, status === "WAIT_CI"
          ? "Resume the saved engineering checkpoint. Inspect CI once for the saved PR head, fix actionable failures, and continue the task and verification loop. If checks are still pending, save the checkpoint and end with RALPH_STATUS: WAIT_CI."
          : CONTINUE_MESSAGE, replyHash);
        return;
      }
      // An image-only answer is a final response, not a stopped turn.
      if (inspection.assistant.synthetic && inspection.assistant.hasMedia) {
        await this.options.registry.recordComplete(thread.threadId, { kind: "finished", reason: "The last reply was an image, which is a finished answer." });
        return;
      }
      if (!inspection.assistant.synthetic) {
        const { minWorkedSeconds, fallbackIdleSeconds } = await this.options.registry.settings();
        // ChatGPT gates classification by worked duration; Gemini has no worked-duration badge and hits per-turn tool limits.
        if (threadProvider === "chatgpt" && (inspection.workedSeconds === null || inspection.workedSeconds <= minWorkedSeconds)) {
          await this.options.registry.recordComplete(thread.threadId, { kind: "finished",
            reason: `ChatGPT answered without a status line after a short turn (under ${formatDuration(minWorkedSeconds * 1000)}), so there was nothing to continue.` });
          return;
        }
        const providerDisplay = threadProvider === "gemini" ? "Gemini" : threadProvider === "claude-duet" ? "Claude Duet" : "ChatGPT";
        if (inspection.users.length === 0 || inspection.users.some((message) => !message.text.trim())) {
          throw new Error(`RALPH could not extract every ${providerDisplay} user message.`);
        }
        if (!inspection.assistant.text.trim()) {
          throw new Error(`RALPH could not extract the final ${providerDisplay} assistant message.`);
        }
        // Without a status line, give the agent's turn time to settle before asking the judge.
        const checkpoint = await this.options.registry.checkpointReady(thread.threadId, fingerprint, fallbackIdleSeconds * 1000);
        if (checkpoint === "unchanged") await this.options.registry.recordUnchanged(thread.threadId);
        if (checkpoint !== "ready") return;
        const decision = await this.decide(inspection, thread.conversationUrl);
        if (!await this.options.registry.isCheckCurrent(thread.threadId, thread)) return;
        if (decision.complete) {
          await this.options.registry.recordComplete(thread.threadId, { kind: "finished",
            reason: "No status line, so the judge read the chat: the work is finished or the agent is waiting for you." });
          return;
        }
      }
      if (!await this.options.registry.isCheckCurrent(thread.threadId, thread)) return;
      if (await this.options.jobs?.blocksContinuation(thread.threadId)) {
        await this.options.registry.recordRunning(thread.threadId);
        return;
      }
      if (!await this.options.registry.isCheckCurrent(thread.threadId, thread)) return;
      if (!await this.options.registry.continuationAllowed(thread.threadId,
        { humanSpokeLast, replyHash, checkRepeats: !inspection.assistant.synthetic })) return;
      await this.sendContinuation(target, inspection.assistant.synthetic ? undefined : fingerprint, stopBeforeSend, CONTINUE_MESSAGE, replyHash);
    } catch (error) {
      if (!await this.options.registry.isCheckCurrent(thread.threadId, thread)) return;
      const message = error instanceof Error ? error.message : String(error);
      if (/timed out/i.test(message)) {
        await this.options.registry.recordLoading(thread.threadId);
        return;
      }
      if (message.startsWith("CHATGPT_THREAD_INACCESSIBLE:")) {
        console.warn(`[ralph] thread=${JSON.stringify(thread.conversationUrl)} is not accessible to the signed-in ChatGPT account. Next check in ${INACCESSIBLE_RETRY_MS / 3_600_000} hours.`);
        await this.options.registry.recordInaccessible(thread.threadId, message);
        return;
      }
      console.error(`[ralph] thread=${JSON.stringify(thread.conversationUrl)} failed: ${message}`);
      await this.options.registry.recordFailure(thread.threadId, message, { unreadable: !readChat });
    }
  }

  /** Asks the OpenAI API judge; on any failure, asks the same question once in a temporary ChatGPT chat. */
  private async decide(inspection: Extract<ThreadInspection, { status: "idle" }>, conversationUrl: string) {
    try {
      return await decideRalphContinuation(inspection, this.options.apiKey, this.options.model, conversationUrl, this.auditLog);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[ralph] API judge failed for ${JSON.stringify(conversationUrl)}; asking a temporary ChatGPT chat. ${reason.slice(0, 300)}`);
      const run = this.webJudgeQueue.then(() => this.decideInTemporaryChat(inspection, conversationUrl));
      this.webJudgeQueue = run.then(() => undefined, () => undefined);
      try {
        return await run;
      } catch (webError) {
        const webReason = webError instanceof Error ? webError.message : String(webError);
        throw new Error(`${reason} The ChatGPT web judge also failed: ${webReason}`);
      }
    }
  }

  private async decideInTemporaryChat(inspection: Extract<ThreadInspection, { status: "idle" }>, conversationUrl: string) {
    const commands = this.options.commands;
    const sent = await commands.execute({
      feature: "threadMessaging",
      kind: "send_message",
      targetUrl: "https://chatgpt.com/",
      provider: "chatgpt",
      temporary: true,
      message: webJudgePrompt(formatTranscript(ralphJudgeTranscript(inspection), WEB_JUDGE_TRANSCRIPT_CHARACTERS)),
    });
    if (!sent.ok) throw new Error(`The ChatGPT web judge could not start: ${sent.error}`);
    if (sent.kind !== "send_message") throw new Error("The ChatGPT web judge received the wrong send result.");
    const judgeUrl = sent.result.conversationUrl;
    try {
      const deadline = Date.now() + WEB_JUDGE_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, WEB_JUDGE_POLL_MS));
        const result = await commands.execute({ feature: "threadMessaging", kind: "inspect_thread", conversationUrl: judgeUrl },
          RALPH_BROWSER_INSPECTION_TIMEOUT_MS);
        if (!result.ok) throw new Error(`The ChatGPT web judge could not be read: ${result.error}`);
        if (result.kind !== "inspect_thread") throw new Error("The ChatGPT web judge received the wrong inspection result.");
        if (result.result.status !== "idle") continue;
        const verdict = parseJudgeVerdict(result.result.assistant.text);
        if (!verdict) throw new Error("The ChatGPT web judge must answer CONTINUE or COMPLETE.");
        await this.auditLog.write("web_judge_succeeded", { thread: conversationUrl, judge: judgeUrl, action: verdict.toLowerCase() })
          .catch(() => undefined);
        return { complete: verdict === "COMPLETE" };
      }
      throw new Error("The ChatGPT web judge did not answer in time.");
    } finally {
      // The judge chat is temporary; drop any registration the extension made and close its tab.
      try {
        await this.options.registry.remove(parseConversationUrl(judgeUrl).threadId);
      } catch {
        // Nothing was registered.
      }
      if (commands.hasBrowser("threadLifecycle")) {
        await commands.execute({ feature: "threadLifecycle", kind: "close_thread", conversationUrl: judgeUrl }, 60_000)
          .catch(() => undefined);
      }
    }
  }

  /**
   * Inspects the conversation where the automation browser can open it. A Gemini chat registered from
   * another browser may carry that browser's account number; when it does not load, try the aliased
   * account once and remember the URL that works.
   */
  private async inspectAtExecutorUrl(thread: z.infer<typeof ralphThreadSchema>) {
    const inspect = (conversationUrl: string) => this.options.commands.execute({
      feature: "ralph",
      kind: "inspect_thread",
      conversationUrl,
    }, RALPH_BROWSER_INSPECTION_TIMEOUT_MS);
    const url = thread.executorUrl ?? thread.conversationUrl;
    let first: Awaited<ReturnType<typeof inspect>> | undefined;
    let firstError: unknown;
    try {
      first = await inspect(url);
    } catch (error) {
      firstError = error;
    }
    const unreachable = !first || !first.ok || (first.kind === "inspect_thread" && first.result.status === "loading");
    const alias = unreachable ? geminiExecutorAlias(url) : undefined;
    if (alias) {
      try {
        const second = await inspect(alias);
        if (second.ok && second.kind === "inspect_thread" && second.result.status !== "loading") {
          await this.options.registry.setExecutorUrl(thread.threadId, alias);
          console.warn(`[ralph] thread=${JSON.stringify(thread.conversationUrl)} opens as ${JSON.stringify(alias)} in the automation browser.`);
          return { url: alias, result: second };
        }
      } catch {
        // Keep the original result; the alias did not help.
      }
    }
    if (!first) throw firstError;
    return { url, result: first };
  }

  private async sendContinuation(thread: z.infer<typeof ralphThreadSchema>, fingerprint: string | undefined,
    stopBeforeSend: true | undefined, message: string, replyHash?: string) {
    const sendResult = await this.options.commands.execute({
      feature: "ralph",
      kind: "send_message",
      targetUrl: thread.conversationUrl,
      ...(stopBeforeSend ? { stopBeforeSend } : {}),
      message,
    });
    if (!sendResult.ok) throw new Error(sendResult.error);
    if (sendResult.kind !== "send_message") throw new Error("RALPH received the wrong send-message result.");
    if (await this.options.registry.isCheckCurrent(thread.threadId, thread)) {
      await this.options.registry.recordContinuation(thread.threadId, fingerprint, replyHash);
    }
  }

  private async inspectExecutorBeforeContinuation(thread: z.infer<typeof ralphThreadSchema>) {
    const result = await this.options.commands.execute({
      feature: "ralph",
      kind: "inspect_thread",
      conversationUrl: thread.conversationUrl,
      executorOnly: true,
    }, RALPH_BROWSER_INSPECTION_TIMEOUT_MS);
    if (!result.ok) throw new Error(result.error);
    if (result.kind !== "inspect_thread") throw new Error("RALPH received the wrong pre-send inspection result.");
    if (!await this.options.registry.isCheckCurrent(thread.threadId, thread)) return undefined;
    if (result.result.title) await this.options.registry.recordTitle(thread.threadId, result.result.title);
    if (result.result.status === "loading") {
      await this.options.registry.recordLoading(thread.threadId);
      return undefined;
    }
    if (result.result.status === "running") {
      await this.options.registry.recordRunning(thread.threadId, { observed: true });
      return undefined;
    }
    return result.result;
  }
}

export class ThreadTabCleanupController {
  private readonly inFlight = new Set<string>();
  private readonly closed = new Set<string>();
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly options: {
    commands: SupportCommandBus;
    registry: RalphRegistry;
    retentionMs?: number;
    checkEveryMs?: number;
  }) {
    this.timer = setInterval(() => void this.tick(), options.checkEveryMs ?? THREAD_TAB_CLEANUP_TICK_MS);
    this.timer.unref();
  }

  async tick(now = Date.now()) {
    if (this.options.commands.automationPausedUntil()) return;
    const retentionMs = this.options.retentionMs ?? COMPLETED_THREAD_TAB_RETENTION_MS;
    const threads = await this.options.registry.threads();
    for (const thread of threads) {
      if (thread.state === "active" || !thread.parentThreadId) {
        this.closed.delete(thread.threadId);
        continue;
      }
      if (this.closed.has(thread.threadId) || this.inFlight.has(thread.threadId) || !thread.lastCheckedAt) continue;
      const completedAt = Date.parse(thread.lastCheckedAt);
      if (!Number.isFinite(completedAt) || completedAt + retentionMs > now) continue;

      this.inFlight.add(thread.threadId);
      void this.closeThread(thread.threadId, thread.conversationUrl, thread.lastCheckedAt)
        .finally(() => this.inFlight.delete(thread.threadId));
    }
  }

  close() {
    clearInterval(this.timer);
  }

  private async closeThread(threadId: string, conversationUrl: string, expectedCompletedAt: string) {
    try {
      // Never launch Chrome just to close a tab. If the automation browser is gone, its tabs are gone too.
      if (!this.options.commands.hasBrowser("threadLifecycle")) return;
      const current = (await this.options.registry.threads()).find((thread) => thread.threadId === threadId);
      if (!current || current.state !== "complete" || current.lastCheckedAt !== expectedCompletedAt) return;
      const result = await this.options.commands.execute({
        feature: "threadLifecycle",
        kind: "close_thread",
        conversationUrl,
      }, 60_000);
      if (!result.ok) throw new Error(result.error);
      if (result.kind !== "close_thread") throw new Error("Thread cleanup received the wrong support command result.");
      this.closed.add(threadId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[chatgpt-support] thread_tab_cleanup_failed thread=${JSON.stringify(conversationUrl)}: ${message}`);
    }
  }
}

function responseTokenUsage(value: unknown) {
  if (!value || typeof value !== "object") return {};
  const usage = Reflect.get(value, "usage");
  if (!usage || typeof usage !== "object") return {};
  const tokenCount = (key: string) => {
    const count = Reflect.get(usage, key);
    return typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : undefined;
  };
  return {
    input_tokens: tokenCount("input_tokens"),
    output_tokens: tokenCount("output_tokens"),
    total_tokens: tokenCount("total_tokens"),
  };
}

const RALPH_JUDGE_INSTRUCTION = [
  "You are the fallback judge for an automation loop that keeps an AI agent working until its task is done.",
  "The agent was told to end every reply with a RALPH_STATUS line, but its last reply has none and the conversation has been idle for a while.",
  "Read the whole conversation and decide whether the automation should send the agent the message Continue.",
  "The working agent is more capable than you and already has the full conversation, so do not plan or choose how it should work.",
  "If work clearly remains and the agent stopped early (it ran out of tool calls, time, or output; it said it will continue or do a next step; or it was cut off mid-task), reply with exactly CONTINUE.",
  "If the request is finished, the agent answered a question, or it is waiting for the user (a question, a decision, a credential, or missing access), reply with exactly COMPLETE. Sending Continue to an agent that is waiting for the user wastes a turn.",
  "Reply with one word only. Do not explain, add steps, or repeat completed work.",
].join(" ");

/** The one-shot prompt for the web judge: the same question, asked in a temporary ChatGPT chat. */
export function webJudgePrompt(transcript: string) {
  return [
    RALPH_JUDGE_INSTRUCTION,
    "Do not use any tools, connectors, search, files, or code. Answer only from the conversation below.",
    "",
    "--- CONVERSATION ---",
    transcript,
    "--- END CONVERSATION ---",
    "",
    "Reply with exactly one word: CONTINUE or COMPLETE.",
  ].join("\n");
}

/** Reads the web judge's one-word verdict, tolerating trailing punctuation or formatting. */
export function parseJudgeVerdict(text: string): "CONTINUE" | "COMPLETE" | undefined {
  const match = /(?:^|\s|[*_`])(CONTINUE|COMPLETE)[\s*_`.!]*$/i.exec(text.trim());
  return match ? match[1]!.toUpperCase() as "CONTINUE" | "COMPLETE" : undefined;
}

/**
 * Parses GEMINI_ACCOUNT_ALIASES, such as "1:0,6:4,2:8": a Google account number in the user's other
 * browser, then the number of the same account in the automation browser.
 */
export function geminiAccountAliases(value = process.env.GEMINI_ACCOUNT_ALIASES): Map<number, number> {
  const aliases = new Map<number, number>();
  for (const entry of (value ?? "").split(",")) {
    const match = /^\s*(\d{1,2})\s*[:=]\s*(\d{1,2})\s*$/.exec(entry);
    if (match) aliases.set(Number(match[1]), Number(match[2]));
  }
  return aliases;
}

/** The same Gemini conversation under the automation browser's account number, if an alias applies. */
export function geminiExecutorAlias(conversationUrl: string, aliases = geminiAccountAliases()): string | undefined {
  let url: URL;
  try {
    url = new URL(conversationUrl);
  } catch {
    return undefined;
  }
  if (url.hostname !== "gemini.google.com") return undefined;
  const match = /^\/u\/(\d{1,2})(\/.*)$/.exec(url.pathname);
  if (!match) return undefined;
  const target = aliases.get(Number(match[1]));
  if (target === undefined || target === Number(match[1])) return undefined;
  url.pathname = `/u/${target}${match[2]}`;
  return url.toString();
}

function ralphJudgeTranscript(inspection: Extract<ThreadInspection, { status: "idle" }>): TranscriptEntry[] {
  if (inspection.transcript?.length) {
    const entries = [...inspection.transcript];
    // The transcript is read from the page; make sure it ends with the same final reply RALPH inspected.
    if (entries.at(-1)?.role !== "assistant") entries.push({ role: "assistant", text: inspection.assistant.text });
    return entries;
  }
  return [
    ...inspection.users.map((message) => ({ role: "user" as const, text: message.text })),
    { role: "assistant", text: inspection.assistant.text },
  ];
}

async function decideRalphContinuation(
  inspection: Extract<ThreadInspection, { status: "idle" }>,
  apiKey: string | undefined,
  model: string,
  conversationUrl: string,
  auditLog: RalphOpenAiAuditLog,
) {
  if (!apiKey) throw new Error("OPENAI_API_KEY is required for RALPH continuation decisions.");
  const transcript = formatTranscript(ralphJudgeTranscript(inspection));
  const instruction = RALPH_JUDGE_INSTRUCTION;
  const requestBody = {
    model,
    reasoning: { effort: "low" },
    input: [
      { role: "system", content: [{ type: "input_text", text: instruction }] },
      { role: "user", content: [{ type: "input_text", text: transcript }] },
    ],
  };

  const startedAt = Date.now();
  await auditLog.write("request_started", {
    thread: conversationUrl,
    model,
    worked_seconds: inspection.workedSeconds,
    request: requestBody,
  }, "info", true);

  let response: globalThis.Response | undefined;
  let responseBody: unknown;
  try {
    response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(60_000),
    });
    const requestId = response.headers.get("x-request-id");
    if (!response.ok) {
      const rawBody = await response.text();
      try {
        responseBody = JSON.parse(rawBody);
      } catch {
        responseBody = rawBody;
      }
      throw new Error(`OpenAI RALPH decision failed with HTTP ${response.status}: ${rawBody.slice(0, 1_000)}`);
    }

    responseBody = await response.json();
    const text = extractResponsesText(responseBody).trim();
    if (!text) throw new Error("OpenAI RALPH decision returned no text.");
    if (!/^(?:COMPLETE|CONTINUE)\.?$/i.test(text)) throw new Error("OpenAI RALPH decision must be COMPLETE or CONTINUE.");
    const decision = { complete: /^COMPLETE\.?$/i.test(text) };
    await auditLog.write("request_succeeded", {
      thread: conversationUrl,
      model,
      request_id: requestId,
      http_status: response.status,
      duration_ms: Date.now() - startedAt,
      ...responseTokenUsage(responseBody),
      action: decision.complete ? "complete" : "continue",
      response_text: text,
    });
    return decision;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await auditLog.write("request_failed", {
      thread: conversationUrl,
      model,
      request_id: response?.headers.get("x-request-id"),
      http_status: response?.status,
      duration_ms: Date.now() - startedAt,
      error: message,
      response: responseBody,
    }, "error");
    throw error;
  }
}

function extractResponsesText(value: unknown) {
  if (!value || typeof value !== "object") return "";
  const output = Reflect.get(value, "output");
  if (!Array.isArray(output)) return "";
  const parts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const content = Reflect.get(item, "content");
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      if (Reflect.get(part, "type") === "output_text" && typeof Reflect.get(part, "text") === "string") {
        parts.push(Reflect.get(part, "text") as string);
      }
    }
  }
  return parts.join("\n");
}

export function authenticateSupportExtension(req: Request, res: Response, extensionToken: string) {
  const authorization = req.get("authorization");
  const candidate = Buffer.from(authorization?.startsWith("Bearer ") ? authorization.slice(7) : "");
  const expected = Buffer.from(extensionToken);
  if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
    res.status(401).json({ error: "Control Support extension authentication failed." });
    return false;
  }
  const origin = req.get("origin");
  if (origin && !/^(?:chrome-extension|moz-extension):\/\/[A-Za-z0-9_-]+$/.test(origin)) {
    res.status(403).json({ error: "Only the Control Support extension may use this endpoint." });
    return false;
  }
  return true;
}

export function supportCommandClaimHandler(commands: SupportCommandBus, extensionToken: string): RequestHandler {
  const bodySchema = z.object({
    browserId: z.string().min(1).max(200),
    features: z.array(supportFeatureSchema).max(5),
    conversationUnavailable: z.boolean().optional(),
    automationPausedUntil: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    statusOnly: z.boolean().optional(),
    recoveryConversationUrl: z.string().max(2048).refine(value => {
      try { parseConversationUrl(value); return true; } catch { return false; }
    }).optional(),
    recoveryReservation: z.discriminatedUnion("action", [
      z.object({ action: z.literal("acquire"), commandId: z.string().uuid().optional() }).strict(),
      z.object({ action: z.literal("release"), id: z.string().uuid() }).strict(),
    ]).optional(),
    openThreads: z.array(z.string().max(2048).refine(value => {
      try { parseConversationUrl(value); return true; } catch { return false; }
    })).max(2000).optional(),
  }).strict();
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid support command claim." });
      return;
    }
    if (parsed.data.recoveryReservation && (!parsed.data.statusOnly || !parsed.data.recoveryConversationUrl)) {
      res.status(400).json({ error: "A recovery reservation requires a status-only conversation request." });
      return;
    }
    const abortController = new AbortController();
    const onDisconnect = () => abortController.abort();
    req.once("aborted", onDisconnect);
    res.once("close", onDisconnect);
    try {
      if (parsed.data.conversationUnavailable) await commands.pauseAutomation(parsed.data.automationPausedUntil);
      if (parsed.data.statusOnly) {
        if (parsed.data.recoveryReservation) {
          const url = parsed.data.recoveryConversationUrl;
          if (!url) { res.status(400).json({ error: "Recovery requires a conversation URL." }); return; }
          const reservation = parsed.data.recoveryReservation;
          if (reservation.action === "release") {
            commands.releaseRecovery(parsed.data.browserId, url, reservation.id);
            res.status(204).end();
          } else {
            try { res.json(commands.reserveRecovery(parsed.data.browserId, url, reservation.commandId)); }
            catch (error) { res.status(409).json({ error: error instanceof Error ? error.message : String(error) }); }
          }
          return;
        }
        res.setHeader("X-Automation-Paused-Until", String(commands.automationPausedUntil()));
        res.setHeader("X-Voice-Conversation-Url", commands.voiceConversationUrl() ?? "");
        if (parsed.data.recoveryConversationUrl) {
          res.setHeader("X-Recovery-Message-Pending", String(commands.hasPendingMessage(parsed.data.recoveryConversationUrl)));
          res.setHeader("X-Thread-Automation-Paused", String(commands.isThreadPaused(parseConversationUrl(parsed.data.recoveryConversationUrl).threadId)));
        }
        res.status(204).end();
        return;
      }
      const command = await commands.claim(parsed.data.browserId, parsed.data.features, CLAIM_WAIT_MS, abortController.signal, parsed.data.openThreads);
      if (abortController.signal.aborted) return;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Automation-Paused-Until", String(commands.automationPausedUntil()));
      res.setHeader("X-Voice-Conversation-Url", commands.voiceConversationUrl() ?? "");
      if (!command) {
        res.status(204).end();
        return;
      }
      res.json(command);
    } finally {
      req.off("aborted", onDisconnect);
      res.off("close", onDisconnect);
    }
  };
}

export function ralphRegistrationHandler(
  registry: RalphRegistry,
  extensionToken: string,
  commands?: SupportCommandBus,
  jobs?: SubagentJobRegistry,
): RequestHandler {
  const bodySchema = z.object({
    conversationUrl: z.string().max(2048),
    manual: z.boolean().optional(),
    checkForCompletion: z.boolean().optional(),
    reactivate: z.boolean().optional(),
    externalUpdate: z.boolean().optional(),
    agentCreated: z.boolean().optional(),
    title: z.string().max(300).optional(),
    removed: z.boolean().optional(),
    settled: z.boolean().optional(),
    paused: z.boolean().optional(),
    activity: z.enum(["running", "idle", "blocked"]).optional(),
  }).strict();
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid RALPH registration request." });
      return;
    }
    try {
      if (parsed.data.paused !== undefined) {
        const { threadId } = parseConversationUrl(parsed.data.conversationUrl);
        if (parsed.data.paused && !(await registry.threads()).some(thread => thread.threadId === threadId)) {
          await registry.register(parsed.data.conversationUrl, { manual: true, checkForCompletion: false });
        }
        await registry.setPaused(threadId, parsed.data.paused);
        for (const job of await jobs?.all() ?? []) {
          if (job.childThreadId === threadId && job.state === "pending") {
            await jobs?.setPaused(job.jobId, parsed.data.paused);
            commands?.setTaskPaused(job.jobId, parsed.data.paused);
          }
        }
        if (parsed.data.paused) commands?.cancelThreadAutomation(threadId);
        res.json({ status: parsed.data.paused ? "paused" : "resumed" });
        return;
      }
      if (parsed.data.settled) {
        const { threadId } = parseConversationUrl(parsed.data.conversationUrl);
        const settled = await registry.settle(threadId);
        res.json({ status: settled ? "settled" : "working" });
        return;
      }
      if (parsed.data.removed) {
        const { threadId } = parseConversationUrl(parsed.data.conversationUrl);
        for (const job of await jobs?.all() ?? []) {
          if (job.childThreadId === threadId && job.state === "pending") await jobs?.cancel(job.jobId);
        }
        commands?.cancelThreadChecks(threadId);
        commands?.cancelThreadAutomation(threadId);
        await registry.remove(threadId);
        // The extension removes a thread when its watched tab closes; log it so removals can be traced.
        console.info(`[ralph] stopped watching ${JSON.stringify(parsed.data.conversationUrl)}: its tab was closed.`);
        res.json({ status: "removed" });
        return;
      }
      const registration = await registry.register(parsed.data.conversationUrl, {
        manual: parsed.data.manual === true,
        checkForCompletion: parsed.data.checkForCompletion,
        reactivate: parsed.data.reactivate === true,
        externalUpdate: parsed.data.externalUpdate === true,
        agentCreated: parsed.data.agentCreated === true,
        title: parsed.data.title,
        activity: parsed.data.activity,
      });
      const { threadId } = parseConversationUrl(parsed.data.conversationUrl);
      if (parsed.data.activity === "running" ||
          (parsed.data.checkForCompletion === false && !await registry.isCheckCurrent(threadId))) {
        commands?.cancelThreadChecks(threadId, true);
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({ status: registration === "ignored" ? "ignored" : "registered" });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "RALPH registration failed." });
    }
  };
}

export function ralphProjectsGetHandler(registry: RalphRegistry, extensionToken: string): RequestHandler {
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    res.setHeader("Cache-Control", "no-store");
    res.json({ projects: await registry.projects() });
  };
}

export function ralphThreadsGetHandler(registry: RalphRegistry, extensionToken: string, jobs?: SubagentJobRegistry, continuationEnabled = true): RequestHandler {
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    res.setHeader("Cache-Control", "no-store");
    const threads = await registry.threads();
    const tasks = await jobs?.all() ?? [];
    res.json({ threads: threads.map((thread) => ({
      ...thread,
      waitingForTask: tasks.some((job) => job.parentThreadId === thread.threadId &&
        job.state === "pending"),
    })), tasks: tasks.filter(job => !job.dismissedAt), continuationEnabled, automationPausedUntil: registry.automationPausedUntil() });
  };
}

export function taskActionHandler(
  jobs: SubagentJobRegistry, registry: RalphRegistry, commands: SupportCommandBus,
  launchBrowser: () => Promise<void>, extensionToken: string,
): RequestHandler {
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    const input = z.object({ action: z.enum(["cancel", "pause", "resume", "dismiss"]), confirmedStopped: z.boolean().optional() }).strict().safeParse(req.body);
    const id = z.string().uuid().safeParse(req.params.jobId);
    if (!input.success || !id.success) { res.status(400).json({ error: "Invalid task action." }); return; }
    try {
      const job = await jobs.job(id.data);
      if (!job) { res.status(404).json({ error: "Task not found." }); return; }
      if (input.data.action === "dismiss") {
        await jobs.dismiss(job.jobId);
      } else if (job.state !== "pending") {
        if (input.data.action !== "cancel" || job.state !== "cancelled") throw new Error("Only pending tasks can be changed.");
      } else if (input.data.action === "cancel") {
        // Cancellation is durable even when the worker tab or browser is gone.
        await jobs.cancel(job.jobId);
        commands.cancelTaskStartup(job.jobId);
        if (job.childThreadId) {
          commands.cancelThreadAutomation(job.childThreadId);
          await registry.recordComplete(job.childThreadId);
        }
        if (job.childConversationUrl && commands.hasBrowser("threadMessaging")) {
          void commands.execute({ feature: "threadMessaging", kind: "stop_thread", targetUrl: job.childConversationUrl },
            30_000, { allowBrowserLaunch: false }).catch(() => undefined);
        }
      } else {
        const paused = input.data.action === "pause";
        await jobs.setPaused(job.jobId, paused);
        commands.setTaskPaused(job.jobId, paused);
        if (job.childThreadId) {
          await registry.setPaused(job.childThreadId, paused);
          if (paused) commands.cancelThreadAutomation(job.childThreadId);
        }
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({ status: "accepted" });
    } catch (error) { res.status(409).json({ error: String(error) }); }
  };
}

export function ralphThreadCompleteHandler(registry: RalphRegistry, extensionToken: string): RequestHandler {
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    const parsed = threadIdParamSchema.safeParse(req.params.threadId);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid RALPH thread id." });
      return;
    }
    const completed = await registry.recordComplete(parsed.data, { kind: "manual", reason: "You marked it complete." });
    if (!completed) {
      res.status(404).json({ error: "RALPH thread not found." });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ threadId: parsed.data, state: "complete" });
  };
}

export function ralphThreadActiveHandler(registry: RalphRegistry, extensionToken: string): RequestHandler {
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    const parsed = threadIdParamSchema.safeParse(req.params.threadId);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid RALPH thread id." });
      return;
    }
    const activated = await registry.recordActive(parsed.data);
    if (!activated) {
      res.status(404).json({ error: "RALPH thread not found." });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ threadId: parsed.data, state: "active" });
  };
}

export function ralphThreadCheckHandler(
  registry: RalphRegistry,
  controller: RalphController,
  extensionToken: string,
): RequestHandler {
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    const parsed = threadIdParamSchema.safeParse(req.params.threadId);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid RALPH thread id." });
      return;
    }
    const result = await registry.scheduleNow(parsed.data);
    if (result === "missing") {
      res.status(404).json({ error: "RALPH thread not found." });
      return;
    }
    if (result === "complete" || result === "paused") {
      res.status(409).json({ error: "Resume this thread or mark it active before checking it again." });
      return;
    }
    await controller.tick();
    res.setHeader("Cache-Control", "no-store");
    res.status(202).json({ threadId: parsed.data, status: "scheduled" });
  };
}

export function ralphSettingsGetHandler(registry: RalphRegistry, extensionToken: string): RequestHandler {
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    res.setHeader("Cache-Control", "no-store");
    res.json(await registry.settings());
  };
}

export function ralphSettingsPutHandler(registry: RalphRegistry, extensionToken: string): RequestHandler {
  const bodySchema = z.object({
    loopIntervalSeconds: ralphLoopIntervalSecondsSchema.optional(),
    minWorkedSeconds: ralphStoreSchema.shape.minWorkedSeconds.optional(),
    fallbackIdleSeconds: ralphStoreSchema.shape.fallbackIdleSeconds.unwrap().optional(),
    subagentProjectUrl: z.string().max(2048).nullable().optional(),
    geminiAccounts: z.array(geminiAccountIndexSchema).min(1).max(20).optional(),
    geminiModel: z.string().trim().min(1).max(60).optional(),
    geminiThinkingLevel: geminiThinkingLevelSchema.optional(),
  }).strict().refine((value) =>
    value.loopIntervalSeconds !== undefined ||
    value.minWorkedSeconds !== undefined ||
    value.fallbackIdleSeconds !== undefined ||
    value.subagentProjectUrl !== undefined ||
    value.geminiAccounts !== undefined ||
    value.geminiModel !== undefined ||
    value.geminiThinkingLevel !== undefined,
  );
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid Control Support settings." });
      return;
    }
    try {
      if (parsed.data.loopIntervalSeconds !== undefined) {
        await registry.setLoopIntervalSeconds(parsed.data.loopIntervalSeconds);
      }
      if (parsed.data.minWorkedSeconds !== undefined) {
        await registry.setMinWorkedSeconds(parsed.data.minWorkedSeconds);
      }
      if (parsed.data.fallbackIdleSeconds !== undefined) {
        await registry.setFallbackIdleSeconds(parsed.data.fallbackIdleSeconds);
      }
      if (parsed.data.subagentProjectUrl !== undefined) {
        await registry.setSubagentProjectUrl(parsed.data.subagentProjectUrl);
      }
      if (parsed.data.geminiAccounts !== undefined || parsed.data.geminiModel !== undefined || parsed.data.geminiThinkingLevel !== undefined) {
        await registry.setGeminiSettings({
          geminiAccounts: parsed.data.geminiAccounts,
          geminiModel: parsed.data.geminiModel,
          geminiThinkingLevel: parsed.data.geminiThinkingLevel,
        });
      }
      res.setHeader("Cache-Control", "no-store");
      res.json(await registry.settings());
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Could not update Control Support settings." });
    }
  };
}

export function ralphProjectsPutHandler(registry: RalphRegistry, extensionToken: string): RequestHandler {
  const bodySchema = z.object({
    projects: z.array(z.string().min(1).max(2048)).max(MAX_RALPH_PROJECTS),
  }).strict();
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid RALPH projects request." });
      return;
    }
    try {
      const projects = await registry.setProjects(parsed.data.projects);
      res.setHeader("Cache-Control", "no-store");
      res.json({ projects });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Could not update RALPH projects." });
    }
  };
}

export function supportCommandResultHandler(commands: SupportCommandBus, extensionToken: string): RequestHandler {
  return (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    try {
      commands.complete(req.body);
      res.setHeader("Cache-Control", "no-store");
      res.json({ status: "accepted" });
    } catch (error) {
      res.status(409).json({ error: error instanceof Error ? error.message : "Support command result failed." });
    }
  };
}

interface ThreadBindingLookup {
  binding(identity: { ownerId: string; sessionId: string }): Promise<{
    threadId: string;
    conversationUrl: string;
    boundAt: string;
  } | undefined>;
  hasThread(threadId: string): Promise<boolean>;
}

export class ThreadPreparationCoordinator {
  private readonly inFlight = new Map<string, { ready: Promise<void>; done: Promise<void> }>();
  private readonly prepared = new Set<string>();
  private readonly boundWaiters = new Map<string, () => void>();
  private readonly slotWaiters: Array<() => void> = [];
  private activePreparations = 0;

  constructor(
    private readonly commands: SupportCommandBus,
    private readonly bindings: ThreadBindingLookup,
    private readonly launchBrowser: () => Promise<void>,
  ) {}

  markPrepared(conversationUrl: string) {
    this.prepared.add(parseConversationUrl(conversationUrl).threadId);
  }

  markBound(threadId: string) {
    this.boundWaiters.get(threadId)?.();
  }

  async schedule(conversationUrl: string, observerCanPrepare = false): Promise<"preparing" | "prepared"> {
    const conversation = parseConversationUrl(conversationUrl);
    if (this.prepared.has(conversation.threadId)) return "prepared";
    if (this.inFlight.has(conversation.threadId)) return "preparing";

    this.start(conversation.conversationUrl, conversation.threadId, observerCanPrepare);
    return "preparing";
  }

  async ensurePrepared(conversationUrl: string, observerCanPrepare = false): Promise<"prepared"> {
    const conversation = parseConversationUrl(conversationUrl);
    if (this.prepared.has(conversation.threadId)) return "prepared";

    const task = this.inFlight.get(conversation.threadId)
      ?? this.start(conversation.conversationUrl, conversation.threadId, observerCanPrepare);
    await task.ready;
    if (this.prepared.has(conversation.threadId)) return "prepared";
    throw new Error("Thread preparation finished without opening the thread in the automation browser.");
  }

  private start(conversationUrl: string, threadId: string, observerCanPrepare: boolean) {
    let slotHeld = false;
    const ready = (async () => {
      await this.acquireSlot();
      slotHeld = true;
      if (!observerCanPrepare) await this.commands.ensureBrowser("threadPreparation", this.launchBrowser);

      const prepare = (url: string) => this.commands.execute({
        feature: "threadPreparation",
        kind: "prepare_thread",
        conversationUrl: url,
      }, RALPH_PREPARE_TIMEOUT_MS);
      let result = await prepare(conversationUrl);
      // A Gemini chat observed in another browser may use that browser's account number.
      const alias = !result.ok ? geminiExecutorAlias(conversationUrl) : undefined;
      if (alias) {
        const retried = await prepare(alias).catch(() => undefined);
        if (retried?.ok) result = retried;
      }
      if (!result.ok) throw new Error(result.error);
      if (result.kind !== "prepare_thread") throw new Error("Thread preparation received the wrong support command result.");
      this.prepared.add(threadId);
    })();

    const done = ready
      .then(async () => {
        if (!this.prepared.has(threadId) || await this.bindings.hasThread(threadId)) return;
        await this.waitForBindingRelease(threadId);
      })
      .finally(() => {
        if (slotHeld) this.releaseSlot();
        this.inFlight.delete(threadId);
      });

    void done.catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[thread-sync] preparation failed thread=${JSON.stringify(conversationUrl)}: ${message}`);
    });
    const task = { ready, done };
    this.inFlight.set(threadId, task);
    return task;
  }

  private acquireSlot() {
    if (this.activePreparations < MAX_CONCURRENT_THREAD_PREPARATIONS) {
      this.activePreparations += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => this.slotWaiters.push(resolve));
  }

  private releaseSlot() {
    const next = this.slotWaiters.shift();
    if (next) {
      next();
      return;
    }
    this.activePreparations -= 1;
  }

  private async waitForBindingRelease(threadId: string) {
    let timeout: NodeJS.Timeout;
    const released = new Promise<void>((resolve) => {
      const finish = () => {
        if (this.boundWaiters.get(threadId) !== finish) return;
        this.boundWaiters.delete(threadId);
        clearTimeout(timeout);
        resolve();
      };
      timeout = setTimeout(finish, THREAD_PREPARATION_HOLD_MS);
      timeout.unref();
      this.boundWaiters.set(threadId, finish);
    });
    if (await this.bindings.hasThread(threadId)) this.markBound(threadId);
    await released;
  }
}

export function threadObservationHandler(
  preparer: ThreadPreparationCoordinator,
  extensionToken: string,
  registry: RalphRegistry,
): RequestHandler {
  const bodySchema = z.object({
    conversationUrl: z.string().max(2048),
    canPrepare: z.boolean().optional(),
  }).strict();
  return async (req, res) => {
    if (!authenticateSupportExtension(req, res, extensionToken)) return;
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid thread observation request." });
      return;
    }
    try {
      if (parsed.data.canPrepare === false) {
        res.setHeader("Cache-Control", "no-store");
        res.json({ status: "observed" });
        return;
      }
      const conversation = parseConversationUrl(parsed.data.conversationUrl);
      const managed = (await registry.threads()).some((thread) =>
        thread.threadId === conversation.threadId && thread.state === "active" && !thread.observedOnly && !thread.settledAt);
      if (!managed) {
        res.setHeader("Cache-Control", "no-store");
        res.json({ status: "ignored" });
        return;
      }
      const status = await preparer.schedule(
        parsed.data.conversationUrl,
        parsed.data.canPrepare === true,
      );
      res.setHeader("Cache-Control", "no-store");
      res.json({ status });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Thread observation failed." });
    }
  };
}

/**
 * Turns a worker's final chat reply into a report when the worker could not write the report file.
 * Returns undefined unless the reply contains an "Outcome:" line, which every report starts with.
 */
export function reportFromChatReply(reply: string): string | undefined {
  const start = /^[ \t>*_]*Outcome:[ \t]*\**[ \t]*(passed|failed|blocked)\b/im.exec(reply);
  if (!start) return undefined;
  const lines = reply.slice(start.index).replace(/^[ \t>*_]+/, "").split(/\r?\n/);
  while (lines.length > 0 && (!lines.at(-1)!.trim() || parseTurnStatus(lines.at(-1)!))) lines.pop();
  const [outcome, ...rest] = lines;
  if (outcome === undefined) return undefined;
  const remainder = outcome.replace(/^Outcome:[ \t]*\**[ \t]*(?:passed|failed|blocked)\b[*_ \t.:-]*/i, "").trim();
  return [
    `Outcome: ${start[1]!.toLowerCase()}`,
    "",
    "(Captured from the worker's chat reply because it did not write the report file.)",
    ...(remainder ? [remainder] : []),
    ...rest,
  ].join("\n").trim();
}

/** The ChatGPT display name of the user's Control connector, which the extension @-attaches to worker chats. */
export function workerConnectorName() {
  return process.env.CHATGPT_WORKER_CONNECTOR_NAME?.trim() || "Codex";
}


function agentPrompt(message: string, jobId: string, resultPath: string, provider: AgentProvider = "chatgpt") {
  const roleLabel = provider === "gemini" ? "Gemini worker" : provider === "claude-duet" ? "Claude Duet worker" : "ChatGPT worker";
  const providerNotes = provider === "gemini"
    ? [
        "Use the local Control connector (terminal, files, and browser_* tools) directly for all local work.",
      ]
    : provider === "claude-duet"
      ? [
          "Use the local Control connector (terminal, files, and browser_* tools) directly for all local work on this machine.",
          "Other agents do not need to scrape messages from this Claude Duet channel: publishing the final report file below is the authoritative completion signal to the parent agent.",
        ]
      : [];
  return [
    message.trim(),
    "",
    ...providerNotes,
    `ROLE: ${roleLabel}. The specification above is your assignment. You own its result and may delegate a genuinely independent bounded subtask.`,
    "Execute this bounded assignment yourself. Use terminal for specified commands and this server's browser_* tools for browser work. Change files only when the specification authorizes it. Submit a blocker if the specification or access is insufficient. You may delegate a bounded independent subtask with the CLI --parent-job-id or thread tool parentJobId using your job ID, but you must read and judge the child report. Avoid unnecessary recursive delegation. When using the ChatGPT thread tool, sync your own worker conversation before delegating. The service periodically resumes interrupted work until you publish the report.",
    `For browser work, save important evidence with browser_screenshot and jobId ${JSON.stringify(jobId)}. When recording is requested, start browser_recording before interacting, stop it before releasing the tab, and include the video path.`,
    "Inspect a fresh browser_snapshot before interacting and verify the observed result after each meaningful action. Never report an unperformed check as passed.",
    "Begin the report with Outcome: passed, Outcome: failed, or Outcome: blocked. Then include the tested workspace and revision, each check's expected and observed result, pass or fail, reproduction steps, evidence paths, and any blocker. An unsuccessful test or missing login is a reportable result.",
    `When finished, write your complete report to ${JSON.stringify(resultPath + ".tmp")} with terminal, then rename that file to ${JSON.stringify(resultPath)}. The rename marks the assignment done and releases the waiting parent request.`,
    "Publish a report even if checks fail or access is blocked. Include observed progress and the exact blocker. After the rename succeeds, end the turn. No thread binding or completion tool is required.",
    "",
    TURN_STATUS_PROTOCOL,
    "End with RALPH_STATUS: COMPLETE only after the report rename succeeds. If you stop before that, end with RALPH_STATUS: CONTINUE.",
  ].join("\n");
}


type SubagentJob = NonNullable<Awaited<ReturnType<SubagentJobRegistry["job"]>>>;
type AgentServices = {
  commands: SupportCommandBus;
  registry: RalphRegistry;
  jobs: SubagentJobRegistry;
  launchBrowser: () => Promise<void>;
};

export async function startSubagentJob(job: SubagentJob, message: string,
  { commands, registry, jobs, preparer, launchBrowser }: AgentServices & { preparer: ThreadPreparationCoordinator }) {
  let deliveryUncertain = false;
  let createdConversationUrl: string | undefined;
  try {
    await commands.ensureBrowser("threadMessaging", launchBrowser);
    if ((await jobs.job(job.jobId))?.state !== "pending") throw new Error("Task startup was cancelled.");
    const provider: AgentProvider = job.provider ?? (job.requestedTargetUrl ? inferProviderFromUrl(job.requestedTargetUrl) : undefined) ?? "chatgpt";
    const currentSettings = provider === "gemini" ? await registry.settings() : undefined;
    const geminiAccount = provider === "gemini" && !job.requestedTargetUrl
      ? (job.geminiAccount ?? await registry.nextGeminiAccount())
      : undefined;
    const geminiModel = provider === "gemini" && !job.requestedTargetUrl
      ? (job.geminiModel ?? currentSettings?.geminiModel)
      : undefined;
    const geminiThinkingLevel = provider === "gemini" && !job.requestedTargetUrl
      ? (job.geminiThinkingLevel ?? currentSettings?.geminiThinkingLevel)
      : undefined;
    const targetUrl = job.requestedTargetUrl ?? defaultStartUrlForProvider(provider, geminiAccount);
    let createChannel = false;
    if (provider === "claude-duet") {
      try {
        createChannel = parseConversationUrl(targetUrl).channelId === "main";
      } catch {
        createChannel = true;
      }
    }
    const channelName = createChannel ? (job.channelName ?? defaultChannelNameForJob(job.jobId, message)) : undefined;
    const stopBeforeSend = provider === "gemini" && Boolean(job.requestedTargetUrl) ? true : undefined;
    deliveryUncertain = true;
    const result = await commands.execute({
      feature: "threadMessaging",
      kind: "send_message",
      targetUrl,
      provider,
      ...(provider === "chatgpt" && !job.requestedTargetUrl ? { temporary: true } : {}),
      // A new ChatGPT chat has no connectors. Without this @-attachment the worker has no terminal and
      // cannot read files or publish its report.
      ...(provider === "chatgpt" ? { connectorName: workerConnectorName() } : {}),
      ...(createChannel ? { createChannel: true, channelName } : {}),
      ...(stopBeforeSend ? { stopBeforeSend: true } : {}),
      ...(geminiModel ? { geminiModel } : {}),
      ...(geminiThinkingLevel ? { geminiThinkingLevel } : {}),
      taskJobId: job.jobId,
      message: agentPrompt(message, job.jobId, job.resultPath, provider),
    });
    if (!result.ok) {
      deliveryUncertain = result.deliveryUncertain ?? true;
      throw new Error(result.error);
    }
    if (result.kind !== "send_message") throw new Error("Sub-agent creation received the wrong support command result.");
    const child = parseConversationUrl(result.result.conversationUrl);
    createdConversationUrl = child.conversationUrl;
    await jobs.assignChild(job.jobId, { ...child, title: result.result.title });
    await registry.register(child.conversationUrl, { agentCreated: true, parentThreadId: job.parentThreadId, title: result.result.title });
    const current = await jobs.job(job.jobId);
    if (current?.state === "cancelled") throw new Error("Task startup was cancelled.");
    if (current?.state === "complete") await registry.recordComplete(child.threadId);
    if (current?.paused && current.state === "pending") await registry.setPaused(child.threadId, true);
    preparer.markPrepared(child.conversationUrl);
  } catch (error) {
    if (createdConversationUrl && (await jobs.job(job.jobId))?.state === "cancelled") {
      await registry.remove(parseConversationUrl(createdConversationUrl).threadId);
      await commands.execute({ feature: "threadMessaging", kind: "stop_thread", targetUrl: createdConversationUrl }, 30_000, { allowBrowserLaunch: false }).catch(() => undefined);
    }
    await jobs.recordPreparationFailure(job.jobId, error instanceof Error ? error.message : String(error), deliveryUncertain);
    throw error;
  }
}

export function registerChatGptAgents(
  server: McpServer,
  commands: SupportCommandBus,
  bindings: ThreadBindingLookup,
  jobs: SubagentJobRegistry,
  registry: RalphRegistry,
  preparer: ThreadPreparationCoordinator,
  launchBrowser: () => Promise<void>,
  ownerId: string,
) {
  const success = (value: Record<string, unknown>): CallToolResult => ({
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
  });
  const errorResult = (error: unknown): CallToolResult => ({
    isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
  });
  const identitiesFor = async (session: string) => {
    if (!session) throw new Error("This operation requires a ChatGPT conversation session.");
    const current = await bindings.binding({ ownerId, sessionId: session });
    return { current, identities: new Set([current?.threadId, "mcp:" + ownerId + ":" + session]) };
  };
  const authorizedJob = async (jobId: string, session: string) => {
    const { identities } = await identitiesFor(session);
    const all = await jobs.all();
    const target = all.find(job => job.jobId === jobId);
    if (!target) throw new Error("Task not found.");
    let candidate: typeof target | undefined = target;
    const visited = new Set<string>();
    while (candidate && !visited.has(candidate.jobId)) {
      if (identities.has(candidate.parentThreadId) ||
          (candidate.childThreadId && identities.has(candidate.childThreadId))) return target;
      visited.add(candidate.jobId);
      candidate = all.find(job => job.childThreadId === candidate?.parentThreadId);
    }
    throw new Error("This task does not belong to the current conversation.");
  };
  const describeJob = async (jobId: string) => {
    const job = await jobs.job(jobId);
    if (!job) throw new Error("Task not found.");
    const result = job.state === "complete" ? await readFile(job.resultPath, "utf8") : undefined;
    return {
      jobId: job.jobId,
      state: job.state,
      outcome: job.outcome ?? "unreported",
      parentThreadId: job.parentThreadId,
      conversationUrl: job.childConversationUrl ?? null,
      resultPath: job.resultPath,
      result: result ?? null,
      preparationError: job.preparationError ?? null,
      deliveryUncertain: job.deliveryUncertain ?? false,
      stopping: job.stopping ?? false,
    };
  };
  const stopJob = async (jobId: string) => {
    const job = await jobs.requestStop(jobId);
    if (job.state === "complete") {
      return success({ ...(await describeJob(jobId)), stopRequested: false });
    }
    if (job.childConversationUrl) {
      await commands.ensureBrowser("threadMessaging", launchBrowser);
      const stopped = await commands.execute({ feature: "threadMessaging",
        kind: "stop_thread", targetUrl: job.childConversationUrl });
      if (!stopped.ok) throw new Error("The worker is not confirmed stopped: " + stopped.error);
    }
    await jobs.cancel(jobId);
    if (!job.childConversationUrl) commands.cancelTaskStartup(jobId);
    if (job.childThreadId) {
      commands.cancelThreadAutomation(job.childThreadId);
      await registry.recordComplete(job.childThreadId);
    }
    return success({ ...(await describeJob(jobId)), stopRequested: true,
      remoteStop: job.childConversationUrl ? "acknowledged" : "unknown" });
  };

  server.registerTool("thread", {
    title: "Control Multi-Agent Thread",
    description: "Unified multi-provider conversation and delegation tool for ChatGPT, Google Gemini, and Claude Duet via Control Support. Actions: create a new thread or Claude Duet channel, delegate a tracked worker job (with automatic report-file completion and RALPH continuation on Gemini/ChatGPT), message an existing thread/channel (Gemini automatically stops active generation before sending), inspect status, wait up to 25s for a job report, or stop a running thread/job. Transport retries of the same MCP request are deduplicated; inspect status after an uncertain delivery instead of sending again. A report marked complete is not automatically passed; always verify the report evidence.",
    inputSchema: {
      action: z.enum(["create", "delegate", "message", "inspect", "wait", "stop"]).describe("Workflow action to perform."),
      provider: providerSchema.optional().describe("Target web app: chatgpt (default), gemini, or claude-duet."),
      message: z.string().min(1).max(190_000).optional().describe("Prompt or task specification to send."),
      targetUrl: z.string().url().optional().describe("Existing ChatGPT, Gemini (/app/<id>), or Claude Duet (/duet or /duet/chan_<id>) URL."),
      projectUrl: z.string().url().optional().describe("Optional ChatGPT project URL when action=create and provider=chatgpt."),
      channelName: z.string().min(1).max(120).optional().describe("Channel name to create when targeting claude-duet."),
      createChannel: z.boolean().optional().describe("For claude-duet create/message: create a new channel before sending (delegated claude-duet jobs auto-create a channel by default)."),
      geminiAccount: geminiAccountIndexSchema.optional().describe("Optional Google account index (/u/<n>) for Gemini. Omit to round-robin across configured Gemini accounts."),
      geminiModel: z.string().min(1).max(60).optional().describe("Optional Gemini model name to select before sending (defaults to configured model, e.g. Neon)."),
      geminiThinkingLevel: geminiThinkingLevelSchema.optional().describe("Optional Gemini thinking level (low, medium, high; defaults to high)."),
      jobId: z.string().uuid().optional().describe("Tracked task job UUID for inspect, wait, or stop."),
      parentJobId: z.string().uuid().optional().describe("Assigned parent job UUID when a worker delegates a bounded subtask."),
      requestId: z.string().min(1).max(100).optional().describe("Idempotent retry identifier for delegate."),
      waitSeconds: z.number().int().min(1).max(25).optional().describe("Seconds to wait when action=wait (default 20, max 25)."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async (args, extra): Promise<CallToolResult> => {
    const session = typeof extra.mcpReq._meta?.["openai/session"] === "string"
      ? extra.mcpReq._meta["openai/session"] : "";
    const requestKey = ownerId + ":" + session + ":" + String(extra.mcpReq.id);
    try {
      if (args.action === "create") {
        if (!args.message) throw new Error("create requires message.");
        const current = session ? await bindings.binding({ ownerId, sessionId: session }) : undefined;
        if (current && await jobs.isWorker(current.threadId)) {
          throw new Error("Worker conversations must delegate tracked subtasks instead of creating untracked standalone threads.");
        }
        const provider: AgentProvider = args.provider ?? "chatgpt";
        const createChannel = provider === "claude-duet" ? (args.createChannel ?? Boolean(args.channelName)) : false;
        const channelName = createChannel ? (args.channelName ?? defaultChannelNameForJob(randomUUID(), args.message)) : undefined;
        const fingerprint = createHash("sha256").update(provider).update("\0").update(args.projectUrl ?? "").update("\0").update(String(args.geminiAccount ?? "")).update("\0").update(channelName ?? "").update("\0").update(args.message).digest("base64url");
        return await replayToolRequest("thread:create:" + requestKey + ":" + fingerprint, async () => {
          const currentSettings = provider === "gemini" ? await registry.settings() : undefined;
          const geminiAccount = provider === "gemini" ? (args.geminiAccount ?? await registry.nextGeminiAccount()) : undefined;
          const geminiModel = provider === "gemini" ? (args.geminiModel ?? currentSettings?.geminiModel) : undefined;
          const geminiThinkingLevel = provider === "gemini" ? (args.geminiThinkingLevel ?? currentSettings?.geminiThinkingLevel) : undefined;
          const targetUrl = args.projectUrl && provider === "chatgpt"
            ? normalizeSubagentProjectUrl(args.projectUrl)
            : defaultStartUrlForProvider(provider, geminiAccount);
          await commands.ensureBrowser("threadMessaging", launchBrowser);
          const result = await commands.execute({ feature: "threadMessaging", kind: "send_message",
            targetUrl, provider,
            ...(createChannel ? { createChannel: true, channelName } : {}),
            ...(geminiModel ? { geminiModel } : {}),
            ...(geminiThinkingLevel ? { geminiThinkingLevel } : {}),
            message: args.message! });
          if (!result.ok) throw new Error(result.error);
          if (result.kind !== "send_message") throw new Error("Unexpected thread creation result.");
          const { conversationUrl } = parseConversationUrl(result.result.conversationUrl);
          preparer.markPrepared(conversationUrl);
          await registry.register(conversationUrl, { manual: true, checkForCompletion: false,
            createdBySession: ownerId + ":" + session });
          return success({ conversationUrl });
        });
      }

      if (args.action === "message") {
        if (!args.targetUrl || !args.message) throw new Error("message requires targetUrl and message.");
        const parsedTarget = parseConversationUrl(args.targetUrl);
        const target = parsedTarget.conversationUrl;
        const stopBeforeSend = parsedTarget.provider === "gemini" ? true : undefined;
        const fingerprint = createHash("sha256").update(target).update("\0").update(args.message).digest("base64url");
        return await replayToolRequest("thread:message:" + requestKey + ":" + fingerprint, async () => {
          await commands.ensureBrowser("threadMessaging", launchBrowser);
          const result = await commands.execute({ feature: "threadMessaging", kind: "send_message",
            targetUrl: target, provider: parsedTarget.provider, ...(stopBeforeSend ? { stopBeforeSend: true } : {}), message: args.message! });
          if (!result.ok) throw new Error(result.error);
          if (result.kind !== "send_message") throw new Error("Unexpected message result.");
          return success({ conversationUrl: parseConversationUrl(result.result.conversationUrl).conversationUrl });
        });
      }

      if (args.action === "delegate") {
        if (!args.message) throw new Error("delegate requires an assignment in message.");
        if (!args.parentJobId && !session) {
          throw new Error("delegate requires a bound conversation session or a parentJobId supplied to a worker.");
        }
        const bound = session ? await bindings.binding({ ownerId, sessionId: session }) : undefined;
        if (args.parentJobId) {
          if (!bound) throw new Error("Sync the worker conversation before delegating with parentJobId.");
          const parentJob = await jobs.job(args.parentJobId);
          if (!parentJob || parentJob.childThreadId !== bound.threadId) {
            throw new Error("parentJobId must belong to the current bound worker conversation.");
          }
        }
        const threadId = bound?.threadId ?? "mcp:" + ownerId + ":" + session;
        const requestId = args.requestId ?? String(extra.mcpReq.id) + ":" +
          createHash("sha256").update(args.message).digest("hex").slice(0, 16);
        const requestedTargetUrl = args.targetUrl ? parseConversationUrl(args.targetUrl).conversationUrl : undefined;
        const delegateProvider: AgentProvider = args.provider ?? (requestedTargetUrl ? inferProviderFromUrl(requestedTargetUrl) : undefined) ?? "chatgpt";
        const job = await jobs.create({
          threadId, conversationUrl: bound?.conversationUrl, parentJobId: args.parentJobId,
          requestId, promptHash: createHash("sha256").update(args.message).digest("hex"),
          prompt: args.message, provider: delegateProvider, channelName: args.channelName, requestedTargetUrl,
          geminiAccount: args.geminiAccount, geminiModel: args.geminiModel, geminiThinkingLevel: args.geminiThinkingLevel,
        });
        if (!job.reused) {
          void startSubagentJob(job, args.message, { commands, jobs, registry, preparer, launchBrowser })
            .catch((cause: unknown) => console.error("[threads] Task startup failed:", cause));
        }
        return success({ jobId: job.jobId, state: job.state, outcome: job.outcome ?? "unreported",
          conversationUrl: job.childConversationUrl ?? null, resultPath: job.resultPath,
          preparationError: job.preparationError ?? null, reused: job.reused });
      }

      if (args.action === "inspect" || args.action === "wait") {
        if (args.jobId) {
          await authorizedJob(args.jobId, session);
          if (args.action === "wait") {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), (args.waitSeconds ?? 20) * 1_000);
            try { await jobs.waitForResult(args.jobId, controller.signal, true); }
            catch (cause) {
              if (!controller.signal.aborted) throw cause;
            } finally { clearTimeout(timer); }
          }
          return success(await describeJob(args.jobId));
        }
        if (args.action === "wait") throw new Error("wait requires jobId.");
        if (!args.targetUrl) throw new Error("inspect requires jobId or targetUrl.");
        const conversationUrl = parseConversationUrl(args.targetUrl).conversationUrl;
        await commands.ensureBrowser("threadMessaging", launchBrowser);
        const inspection = await commands.execute({ feature: "threadMessaging",
          kind: "inspect_thread", conversationUrl });
        if (!inspection.ok) throw new Error(inspection.error);
        if (inspection.kind !== "inspect_thread") throw new Error("Unexpected inspection result.");
        return success({ conversationUrl, status: inspection.result.status });
      }

      if (args.action === "stop") {
        if (args.jobId) {
          await authorizedJob(args.jobId, session);
          return await stopJob(args.jobId);
        }
        if (!args.targetUrl) throw new Error("stop requires jobId or targetUrl.");
        const targetUrl = parseConversationUrl(args.targetUrl).conversationUrl;
        const { current } = await identitiesFor(session);
        const ownedManual = (await registry.threads()).some(thread =>
          thread.conversationUrl === targetUrl && thread.createdBySession === ownerId + ":" + session);
        const child = (await jobs.all()).find(job => job.childConversationUrl === targetUrl);
        let ownsChild = false;
        if (child) {
          try { await authorizedJob(child.jobId, session); ownsChild = true; }
          catch { ownsChild = false; }
        }
        if (current?.conversationUrl !== targetUrl && !ownedManual && !ownsChild) {
          throw new Error("Cannot stop a conversation outside the current conversation's owned tasks or created threads.");
        }
        if (child && ownsChild) return await stopJob(child.jobId);
        await commands.ensureBrowser("threadMessaging", launchBrowser);
        const stopped = await commands.execute({ feature: "threadMessaging", kind: "stop_thread", targetUrl });
        if (!stopped.ok) throw new Error(stopped.error);
        return success({ conversationUrl: targetUrl, status: "stopped" });
      }
      throw new Error("Unsupported action.");
    } catch (error) {
      return errorResult(error);
    }
  });
}


export class SubagentResultController {
  private readonly inFlight = new Set<string>();
  private readonly completedThreads = new Set<string>();
  private readonly inspectionAfter = new Map<string, number>();
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly jobs: SubagentJobRegistry,
    private readonly commands: SupportCommandBus,
    private readonly launchBrowser: () => Promise<void>,
    private readonly registry: RalphRegistry,
    checkEveryMs = 5_000,
  ) {
    this.timer = setInterval(() => void this.tick().catch((error: unknown) => console.error("[tasks] Report check failed:", error)), checkEveryMs);
    this.timer.unref();
  }

  async tick() {
    const now = Date.now();
    const intervalMs = (await this.registry.settings()).loopIntervalSeconds * 1000;
    for (const job of await this.jobs.all()) {
      if (job.state !== "pending") {
        if (job.childThreadId && !this.completedThreads.has(job.childThreadId)) {
          await this.registry.recordComplete(job.childThreadId);
          this.completedThreads.add(job.childThreadId);
        }
        continue;
      }
      await this.jobs.collectReport(job.jobId).catch((error: unknown) => console.error("[tasks] Report read failed:", error));
      if ((await this.jobs.job(job.jobId))?.state !== "pending") continue;
      if (job.paused || job.stopping || (job.childThreadId && await this.jobs.blocksContinuation(job.childThreadId)) || (job.childThreadId && this.commands.isThreadPaused(job.childThreadId)) || job.preparationError || !job.childConversationUrl || this.commands.automationPausedUntil() || this.commands.messageCooldownUntil()) continue;
      if (this.inFlight.has(job.jobId) || (this.inspectionAfter.get(job.jobId) ?? Date.parse(job.createdAt) + intervalMs) > now) continue;
      this.inFlight.add(job.jobId);
      void this.inspectUnreportedWorker(job.jobId, job.childConversationUrl).catch((error: unknown) => {
        console.error(`[tasks] worker_inspection_failed job=${job.jobId} error=${String(error)}`);
      }).finally(() => {
        this.inspectionAfter.set(job.jobId, Date.now() + intervalMs);
        this.inFlight.delete(job.jobId);
      });
    }
  }

  close() {
    clearInterval(this.timer);
  }

  private async inspectUnreportedWorker(jobId: string, conversationUrl: string) {
    await this.commands.ensureBrowser("threadMessaging", this.launchBrowser);
    const provider = parseConversationUrl(conversationUrl).provider;
    let status: ReturnType<typeof parseTurnStatus>;
    let reply: string | undefined;
    if (provider !== "claude-duet") {
      const inspection = await this.commands.execute({ feature: "threadMessaging", kind: "inspect_thread", conversationUrl });
      if (!inspection.ok) throw new Error(inspection.error);
      if (inspection.kind !== "inspect_thread") throw new Error("Unexpected worker inspection result.");
      if (inspection.result.status !== "idle") return;
      reply = inspection.result.assistant.text;
      status = parseTurnStatus(reply);
    }
    await this.jobs.collectReport(jobId);
    const current = await this.jobs.job(jobId);
    if (current?.state !== "pending" || current.paused || current.stopping ||
        (current.childThreadId && await this.jobs.blocksContinuation(current.childThreadId)) ||
        (current.childThreadId && this.commands.isThreadPaused(current.childThreadId))) return;
    // A worker that finished or is blocked but could not write the file (for example, because its chat has
    // no connector) would otherwise be nudged forever. Its reply already holds the report, so publish that.
    const chatReport = status === "COMPLETE" || status === "BLOCKED" ? reportFromChatReply(reply ?? "") : undefined;
    if (chatReport) {
      await this.jobs.complete(jobId, chatReport);
      return;
    }
    const resumed = await this.commands.execute({
      feature: "threadMessaging", kind: "send_message", targetUrl: conversationUrl, provider,
      ...(provider === "gemini" ? { stopBeforeSend: true } : {}),
      // A worker that said CONTINUE only needs Continue. Any other idle worker still owes its report.
      message: status === "CONTINUE"
        ? CONTINUE_MESSAGE
        : `Resume your existing assignment from its current state. Do not repeat completed checks. If work remains, continue it. If you are finished or blocked, publish your complete report, including observed failures and blockers. Write it to ${JSON.stringify(current.resultPath + ".tmp")}, then rename it to ${JSON.stringify(current.resultPath)}. The report file is the completion signal. End your reply with exactly one final line: RALPH_STATUS: COMPLETE after the rename succeeds, or RALPH_STATUS: CONTINUE if work remains.`,
    });
    if (!resumed.ok) throw new Error(resumed.error);
    if (resumed.kind !== "send_message") throw new Error("Unexpected worker continuation result.");
    if (current.childThreadId) await this.registry.recordContinuation(current.childThreadId);
  }
}
