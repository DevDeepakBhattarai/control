import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

import { getPlaywrightInstallExpression } from "./browser-playwright.js";
import { launchChrome } from "./browser-launch.js";
import { startVideo } from "./browser-recording.js";
import { ElectronBridge } from "./electron-bridge.js";

const BRIDGE_PROTOCOL_VERSION = 1;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_ACTION_TIMEOUT_MS = 5_000;
const MAX_ACTION_TIMEOUT_MS = 30_000;
const MAX_INTERACTIVE_ELEMENTS = 160;
const MAX_AX_NODES = 250;
const MAX_VISIBLE_TEXT = 25_000;
const MAX_DIAGNOSTIC_ENTRIES = 40;
const MAX_ACTION_TIMELINE = 30;
const MAX_UPLOAD_FILES = 20;
const CLAIM_LISTING_TTL_MS = 60_000;
const CONTROL_OVERLAY_MOVE_DELAY_MS = 180;
const BROWSER_CONNECT_TIMEOUT_MS = 15_000;

export type BrowserTab = {
  id: number;
  windowId: number;
  nativeTabId?: number;
  targetId?: string;
  targetKind?: "chrome" | "electron";
  processId?: number;
  rendererId?: number;
  appName?: string;
  index: number;
  active: boolean;
  pinned: boolean;
  highlighted: boolean;
  openerTabId?: number;
  groupId?: number;
  lastAccessed?: number;
  discarded?: boolean;
  autoDiscardable?: boolean;
  status?: string;
  title?: string;
  url?: string;
  ownership?: "user" | "agent" | "claimed";
  controlled?: boolean;
  parentTabId?: number;
};

export type BrowserInteractiveElement = {
  ref: string;
  locator: string;
  tag: string;
  role?: string;
  name?: string;
  type?: string;
  value?: string;
  disabled: boolean;
  checked?: boolean;
  selected?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type BrowserAxNode = {
  nodeId: string;
  parentId?: string;
  role?: string;
  name?: string;
  value?: string;
  description?: string;
  backendDOMNodeId?: number;
  properties?: Record<string, string | number | boolean>;
};

export type BrowserDiagnosticEntry = {
  at: string;
  kind: string;
  text: string;
  url?: string;
  status?: number;
};

export type BrowserActionEvent = {
  at: string;
  action: string;
  detail?: string;
};

export type BrowserSnapshot = {
  controlMode?: "debugger" | "page";
  limitations?: string[];
  tabId: number;
  snapshotId: string;
  epoch: number;
  url: string;
  title: string;
  loading: boolean;
  visibleText: string;
  interactiveElements: BrowserInteractiveElement[];
  accessibilityTree: BrowserAxNode[];
  consoleEntries: BrowserDiagnosticEntry[];
  networkEntries: BrowserDiagnosticEntry[];
  actionTimeline: BrowserActionEvent[];
  relatedTabs: BrowserTab[];
  screenshot?: {
    mimeType: "image/png";
    width?: number;
    height?: number;
    bytes: number;
  };
};

export type BrowserSnapshotResult = {
  snapshot: BrowserSnapshot;
  screenshotData?: string;
};

export type BrowserActionInput = {
  tabId?: number;
  action: "navigate" | "back" | "forward" | "reload" | "click" | "dblclick" | "type" | "press" | "scroll" | "wait" | "activate" | "close" | "hover" | "drag" | "select" | "check";
  path?: Array<{ x: number; y: number }>;
  values?: string[];
  checked?: boolean;
  url?: string;
  ref?: string;
  locator?: string;
  x?: number;
  y?: number;
  text?: string;
  clear?: boolean;
  key?: string;
  modifiers?: Array<"Alt" | "Control" | "Meta" | "Shift">;
  deltaX?: number;
  deltaY?: number;
  waitForText?: string;
  waitForUrlIncludes?: string;
  timeoutMs?: number;
  bypassCache?: boolean;
  button?: "left" | "middle" | "right";
  force?: boolean;
};

export type BrowserDownload = {
  id: number;
  tabId?: number;
  url?: string;
  finalUrl?: string;
  filename?: string;
  mime?: string;
  state?: "in_progress" | "interrupted" | "complete";
  paused?: boolean;
  canResume?: boolean;
  bytesReceived?: number;
  totalBytes?: number;
  fileSize?: number;
  error?: string;
  exists?: boolean;
  startTime?: string;
  endTime?: string;
};

export type BrowserDownloadInput = {
  action: "list" | "trigger" | "wait" | "cancel";
  tabId?: number;
  downloadId?: number;
  ref?: string;
  locator?: string;
  timeoutMs?: number;
  waitForCompletion?: boolean;
};

export type BrowserServiceStatus = {
  connected: boolean;
  bridgeUrl: string;
  extensionDirectory: string;
  extensionId?: string;
  extensionVersion?: string;
  userAgent?: string;
};

type BridgeHello = {
  type: "hello";
  protocolVersion: number;
  extensionId: string;
  extensionVersion: string;
  userAgent?: string;
};

type BridgeResponse = {
  type: "response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { message?: string };
};

export type BridgeEvent = {
  type: "event";
  event: string;
  tabId?: number;
  method?: string;
  params?: Record<string, unknown>;
  changeInfo?: Record<string, unknown>;
  reason?: string;
  tab?: BrowserTab;
  download?: BrowserDownload;
  downloadId?: number;
};

type PendingBridgeRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type FileChooserEvent = {
  mode?: "selectSingle" | "selectMultiple" | "selectFolder";
  backendNodeId?: number;
};

type PendingFileChooser = {
  resolve: (event: FileChooserEvent) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type PendingDownload = {
  tabId?: number;
  downloadId?: number;
  resolve: (download: BrowserDownload) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  completed: boolean;
};

type BrowserTabState = {
  pageControl?: boolean;
  ownership: "agent" | "claimed";
  parentTabId?: number;
  epoch: number;
  attached: boolean;
  attaching?: Promise<void>;
  snapshotSequence: number;
  latestSnapshotId?: string;
  refs: Map<string, { locator: string; epoch: number; snapshotId: string }>;
  consoleEntries: BrowserDiagnosticEntry[];
  networkEntries: BrowserDiagnosticEntry[];
  actionTimeline: BrowserActionEvent[];
  requestUrls: Map<string, string>;
  popupTabIds: Set<number>;
};

type CdpRuntimeResult = {
  result?: { value?: unknown; description?: string; objectId?: string; subtype?: string };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
};

type CdpAxNode = {
  nodeId?: string;
  parentId?: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  description?: { value?: unknown };
  backendDOMNodeId?: number;
  properties?: Array<{ name?: string; value?: { value?: unknown } }>;
};

class BrowserBridge {
  private readonly server: WebSocketServer;
  private socket: WebSocket | undefined;
  private hello: BridgeHello | undefined;
  private sequence = 0;
  private readonly pending = new Map<string, PendingBridgeRequest>();
  private readonly eventListeners = new Set<(event: BridgeEvent) => void>();

  private constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly token: string,
    server: WebSocketServer,
  ) {
    this.server = server;
    this.server.on("connection", (socket, request) => this.handleConnection(socket, request.url));
  }

  static async listen(host: string, port: number, token: string) {
    const server = new WebSocketServer({ host, port });
    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      server.once("listening", onListening);
      server.once("error", onError);
    });
    return new BrowserBridge(host, port, token, server);
  }

  status(extensionDirectory: string): BrowserServiceStatus {
    return {
      connected: Boolean(this.socket && this.socket.readyState === WebSocket.OPEN && this.hello),
      bridgeUrl: `ws://${this.host}:${this.port}`,
      extensionDirectory,
      ...(this.hello
        ? {
            extensionId: this.hello.extensionId,
            extensionVersion: this.hello.extensionVersion,
            ...(this.hello.userAgent ? { userAgent: this.hello.userAgent } : {}),
          }
        : {}),
    };
  }

  onEvent(listener: (event: BridgeEvent) => void) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  async close() {
    this.failPending(new Error("Browser bridge is shutting down."));
    if (this.socket && this.socket.readyState < WebSocket.CLOSING) {
      this.socket.close(1001, "server shutdown");
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  async request<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || !this.hello) {
      throw new Error("Chrome browser bridge disconnected during the operation. Retry the browser tool to reconnect.");
    }

    const id = `browser_${++this.sequence}_${Date.now().toString(36)}`;
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Browser bridge request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      socket.send(JSON.stringify({ type: "request", id, method, params }), (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(error);
      });
    });
  }

  private handleConnection(socket: WebSocket, rawUrl: string | undefined) {
    if (!this.authorized(rawUrl)) {
      socket.close(1008, "unauthorized");
      return;
    }

    if (this.socket && this.socket !== socket && this.socket.readyState < WebSocket.CLOSING) {
      this.socket.close(1012, "replaced by a newer browser bridge connection");
    }
    this.failPending(new Error("Browser bridge connection was replaced."));
    this.socket = socket;
    this.hello = undefined;

    socket.on("message", (raw) => this.handleMessage(socket, raw.toString()));
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.hello = undefined;
      this.failPending(new Error("Chrome browser bridge disconnected."));
      for (const listener of this.eventListeners) listener({ type: "event", event: "disconnected" });
    });
    socket.on("error", () => undefined);
  }

  private handleMessage(socket: WebSocket, raw: string) {
    if (socket !== this.socket) return;
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    const record = message as Record<string, unknown>;

    if (record.type === "hello") {
      if (
        record.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
        typeof record.extensionId !== "string" ||
        typeof record.extensionVersion !== "string"
      ) {
        socket.close(1002, "incompatible protocol");
        return;
      }
      this.hello = record as unknown as BridgeHello;
      return;
    }

    if (record.type === "response" && typeof record.id === "string") {
      const response = record as unknown as BridgeResponse;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(response.id);
      if (response.ok) pending.resolve(response.result);
      else {
        let message = response.error?.message ?? "Browser bridge request failed.";
        if (message.includes("Cannot access a chrome-extension:// URL of different extension")) {
          message += ". Chrome blocks debugger access to an extension page or embedded extension frame. File URL access does not change this restriction.";
        }
        pending.reject(new Error(message));
      }
      return;
    }

    if (record.type === "event") {
      const event = record as unknown as BridgeEvent;
      for (const listener of this.eventListeners) listener(event);
    }
  }

  private authorized(rawUrl: string | undefined) {
    try {
      const url = new URL(rawUrl ?? "/", `ws://${this.host}:${this.port}`);
      const candidate = url.searchParams.get("token");
      if (!candidate) return false;
      const expected = Buffer.from(this.token);
      const actual = Buffer.from(candidate);
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    } catch {
      return false;
    }
  }

  private failPending(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export class BrowserService {
  private starting: Promise<void> | undefined;
  private closed = false;
  private readonly states = new Map<number, BrowserTabState>();
  private readonly locks = new Map<number, Promise<void>>();
  private readonly claimListings = new Map<number, { title?: string; url?: string; listedAt: number }>();
  private readonly fileChooserWaiters = new Map<number, PendingFileChooser>();
  private readonly downloads = new Map<number, BrowserDownload>();
  private readonly downloadWaiters = new Set<PendingDownload>();
  private readonly recordings = new Map<number, Awaited<ReturnType<typeof startVideo>>>();
  private readonly dialogs = new Map<number, { type: string; message: string; defaultPrompt?: string }>();

  private constructor(
    private readonly bridge: Pick<BrowserBridge, "status" | "onEvent" | "request" | "close">,
    private readonly extensionDirectory: string,
    private readonly launchBrowser: () => Promise<void>,
    private readonly dataDirectory: string,
  ) {
    this.bridge.onEvent((event) => this.handleBridgeEvent(event));
  }

  static async create(input: {
    dataDirectory: string;
    host?: string;
    port: number;
    launchBrowser?: () => Promise<void>;
    prepareExtension?: boolean;
    kind?: "chrome" | "electron";
  }) {
    const host = input.host ?? "127.0.0.1";
    const token = await loadOrCreateBridgeToken(input.dataDirectory);
    const extensionDirectory = input.prepareExtension === false
      ? ""
      : await prepareBrowserExtension(
          input.dataDirectory,
          `ws://${host}:${input.port}`,
          token,
        );
    const bridge = input.kind === "electron"
      ? await ElectronBridge.listen(host, input.port, token)
      : await BrowserBridge.listen(host, input.port, token);
    return new BrowserService(bridge, extensionDirectory, input.launchBrowser ?? launchChrome, input.dataDirectory);
  }

  status() {
    return this.bridge.status(this.extensionDirectory);
  }

  private async ensureConnected() {
    if (this.closed) throw new Error("Browser service is shutting down.");
    if (this.status().connected) return;
    if (this.bridge instanceof ElectronBridge) throw new Error("The selected Electron process disconnected. Start the app in dev:agent mode, then list targets and claim it again.");
    if (!this.starting) {
      this.starting = this.startBrowser().finally(() => {
        this.starting = undefined;
      });
    }
    await this.starting;
  }

  private async startBrowser() {
    // Give an already-running extension a moment to reconnect before launching.
    if (await this.waitForConnection(750)) return;
    await this.launchBrowser();
    if (await this.waitForConnection(BROWSER_CONNECT_TIMEOUT_MS)) return;
    throw new Error(
      `The Chrome extension did not connect within 15 seconds. ` +
      `Load or enable the unpacked extension at ${this.extensionDirectory} in chrome://extensions. ` +
      `If it is installed in another profile, set BROWSER_PROFILE_DIRECTORY to that profile's directory name.`,
    );
  }

  private async waitForConnection(timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (this.closed) throw new Error("Browser service is shutting down.");
      if (this.status().connected) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await sleep(Math.min(100, remaining));
    }
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.recordings.keys()].map((tabId) => this.stopRecording(tabId)));
    for (const pending of this.fileChooserWaiters.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Browser service is shutting down."));
    }
    this.fileChooserWaiters.clear();
    for (const pending of this.downloadWaiters) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Browser service is shutting down."));
    }
    this.downloadWaiters.clear();
    await Promise.all(
      [...this.states.keys()].map((tabId) => this.detachTab(tabId).catch(() => undefined)),
    );
    await this.bridge.close();
  }

  async listTabs() {
    await this.ensureConnected();
    const tabs = await this.bridge.request<BrowserTab[]>("tabs.list");
    this.claimListings.clear();
    const listedAt = Date.now();
    for (const tab of tabs) {
      if (!this.states.has(tab.id)) {
        this.claimListings.set(tab.id, { title: tab.title, url: tab.url, listedAt });
      }
    }
    return tabs.map((tab) => this.describeTab(tab));
  }

  async observeVoiceAudio(tabId: number, conversationUrl: string) {
    if (!this.status().connected) throw new Error("Connect Browser Bridge to monitor the existing Voice call.");
    if (!/^https:\/\/chatgpt\.com\/(?:c\/(?:local-chatgpt%3A)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/.test(conversationUrl)) throw new Error("Voice audio requires a regular ChatGPT tab.");
    await this.withTabLock(tabId, async () => {
      const tab = await this.bridge.request<BrowserTab>("tabs.get", { tabId });
      const current = new URL(tab.url ?? "about:blank");
      const targetPath = new URL(conversationUrl).pathname.replace(/\/$/, "").toLowerCase();
      if (current.origin !== "https://chatgpt.com" || current.searchParams.get("temporary-chat") === "true" || current.pathname.replace(/\/$/, "").toLowerCase() !== targetPath) throw new Error("Voice tab navigated away before audio discovery.");
      const attached = this.states.get(tabId)?.attached === true;
      const objectGroup = `voice-audio-${randomUUID()}`;
      try {
        const prototype = await this.sendCdp<CdpRuntimeResult>(tabId, "Runtime.evaluate", {
          expression: "globalThis.__localCodexVoiceAudio?.registerPeers && (globalThis.__localCodexVoiceAudio.registerPeers([]) || RTCPeerConnection.prototype)",
          returnByValue: false, objectGroup,
        });
        if (!prototype.exceptionDetails && typeof prototype.result?.value === "number" && prototype.result.value > 0) return;
        if (prototype.exceptionDetails || !prototype.result?.objectId) throw new Error("Voice audio observer is unavailable. Reload Control Support.");
        const peers = await this.sendCdp<{ objects: { objectId: string } }>(tabId, "Runtime.queryObjects", {
          prototypeObjectId: prototype.result.objectId, objectGroup,
        });
        const registered = await this.sendCdp<CdpRuntimeResult>(tabId, "Runtime.callFunctionOn", {
          objectId: peers.objects.objectId,
          functionDeclaration: `function () {
            const current = new URL(location.href);
            if (current.origin !== "https://chatgpt.com" || current.searchParams.get("temporary-chat") === "true" || current.pathname.replace(/\\/$/, "").toLowerCase() !== ${JSON.stringify(targetPath)}) throw new Error("Voice tab navigated during audio discovery.");
            return globalThis.__localCodexVoiceAudio.registerPeers(this);
          }`, returnByValue: true,
        });
        if (registered.exceptionDetails || typeof registered.result?.value !== "number" || registered.result.value < 1) {
          throw new Error("The Voice call has no observable WebRTC audio connection.");
        }
      } finally {
        await this.sendCdp(tabId, "Runtime.releaseObjectGroup", { objectGroup }).catch(() => undefined);
        if (!attached) await this.bridge.request("debugger.detach", { tabId }).catch(() => undefined);
      }
    });
  }

  async open(input: { url?: string; active?: boolean; newWindow?: boolean }) {
    const url = input.url ?? "about:blank";
    validateNavigationUrl(url);
    await this.ensureConnected();
    const tab = await this.bridge.request<BrowserTab>("tabs.open", {
      url,
      active: input.active !== false,
      newWindow: input.newWindow === true,
    });
    this.createState(tab.id, "agent");
    try {
      await this.ensureAttached(tab.id);
      await this.waitForPageReady(tab.id, DEFAULT_ACTION_TIMEOUT_MS);
      return await this.snapshot(tab.id, false);
    } catch (error) {
      await this.finishTab(tab.id).catch(() => undefined);
      throw error;
    }
  }

  async snapshot(tabId?: number, includeScreenshot = true): Promise<BrowserSnapshotResult> {
    const resolvedTabId = await this.resolveTabId(tabId);
    this.requireControlled(resolvedTabId);
    return await this.withTabLock(resolvedTabId, async () => {
      await this.ensureAttached(resolvedTabId);
      return await this.captureSnapshot(resolvedTabId, includeScreenshot);
    });
  }

  async recording(input: { action: "start" | "stop" | "status"; tabId: number; jobId?: string }) {
    if (input.action === "stop") return await this.stopRecording(input.tabId);
    if (input.action === "status") return this.recordings.get(input.tabId)?.status() ?? { status: "inactive" };
    this.requireControlled(input.tabId);
    return await this.withTabLock(input.tabId, async () => {
      if (this.recordings.has(input.tabId)) throw new Error("This tab already has a recording. Stop it before starting another.");
      if (input.jobId && !/^[0-9a-f-]{36}$/i.test(input.jobId)) throw new Error("Invalid recording job ID.");
      await this.ensureAttached(input.tabId);
      const directory = path.resolve(this.dataDirectory, "recordings", input.jobId ?? "manual");
      await mkdir(directory, { recursive: true });
      if (this.bridge instanceof ElectronBridge) await this.bridge.request("tabs.activate", { tabId: input.tabId });
      const first = await this.sendCdp<{ data: string }>(input.tabId, "Page.captureScreenshot", {
        format: "jpeg", quality: 75,
      });
      const video = await startVideo(path.join(directory, `${randomUUID()}.webm`), first.data, () => {
        void this.sendCdp(input.tabId, "Page.stopScreencast").catch(() => undefined);
      });
      this.recordings.set(input.tabId, video);
      try {
        await this.sendCdp(input.tabId, "Page.startScreencast", { format: "jpeg", quality: 75, maxWidth: 1280, maxHeight: 720 });
      } catch (error) {
        await this.stopRecording(input.tabId);
        throw error;
      }
      return video.status();
    });
  }

  private async stopRecording(tabId: number) {
    const video = this.recordings.get(tabId);
    if (!video) return { status: "inactive" };
    await this.sendCdp(tabId, "Page.stopScreencast").catch(() => undefined);
    const result = await video.stop();
    this.recordings.delete(tabId);
    return result;
  }

  async screenshot(input: { tabId: number; fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number }; jobId?: string }) {
    this.requireControlled(input.tabId);
    return await this.withTabLock(input.tabId, async () => {
      await this.ensureAttached(input.tabId);
      if (input.fullPage && input.clip) throw new Error("Use fullPage or clip, not both.");
      if (this.state(input.tabId).pageControl && (input.fullPage || input.clip)) {
        throw new Error("Full-page and clipped screenshots require Chrome debugger access on this page.");
      }
      let clip = input.clip;
      if (this.bridge instanceof ElectronBridge) {
        await this.bridge.request("tabs.activate", { tabId: input.tabId });
      }
      if (input.fullPage) {
        const metrics = await this.sendCdp<{ cssContentSize: { x: number; y: number; width: number; height: number } }>(input.tabId, "Page.getLayoutMetrics");
        clip = metrics.cssContentSize;
      }
      const result = this.state(input.tabId).pageControl
        ? await this.capturePageScreenshot(input.tabId, input.fullPage === true || Boolean(input.clip))
        : await this.sendCdp<{ data: string }>(input.tabId, "Page.captureScreenshot", {
        format: "png", captureBeyondViewport: !!clip, ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
      });
      if (input.jobId && !/^[0-9a-f-]{36}$/i.test(input.jobId)) throw new Error("Invalid screenshot job ID.");
      const directory = path.resolve(this.dataDirectory, "recordings", input.jobId ?? "manual");
      await mkdir(directory, { recursive: true });
      const filePath = path.join(directory, `${randomUUID()}.png`);
      await writeFile(filePath, Buffer.from(result.data, "base64"), { mode: 0o600 });
      return { path: filePath, data: result.data };
    });
  }

  async viewport(input: { tabId: number; width?: number; height?: number }) {
    this.requireControlled(input.tabId);
    return await this.withTabLock(input.tabId, async () => {
      await this.ensureAttached(input.tabId);
      if (input.width === undefined && input.height === undefined) await this.sendCdp(input.tabId, "Emulation.clearDeviceMetricsOverride");
      else {
        if (!input.width || !input.height) throw new Error("Provide both width and height, or omit both to reset.");
        await this.sendCdp(input.tabId, "Emulation.setDeviceMetricsOverride", { width: input.width, height: input.height, deviceScaleFactor: 1, mobile: false });
      }
      return await this.captureSnapshot(input.tabId, true);
    });
  }

  async dialog(input: { tabId: number; action: "get" | "accept" | "dismiss"; text?: string }) {
    this.requireControlled(input.tabId);
    const dialog = this.dialogs.get(input.tabId);
    if (input.action === "get") return { dialog: dialog ?? null };
    if (!dialog) throw new Error("This tab has no open JavaScript dialog.");
    // Dialogs can block an action holding the tab lock. Handle them outside it.
    await this.sendCdp(input.tabId, "Page.handleJavaScriptDialog", { accept: input.action === "accept", promptText: input.text ?? "" });
    return { handled: true };
  }

  async evaluate(tabId: number | undefined, expression: string, awaitPromise = true) {
    const resolvedTabId = await this.resolveTabId(tabId);
    this.requireControlled(resolvedTabId);
    return await this.withTabLock(resolvedTabId, async () => {
      await this.ensureAttached(resolvedTabId);
      if (this.state(resolvedTabId).pageControl) throw new Error("Arbitrary JavaScript evaluation is unavailable on a debugger-restricted page. Use structured page actions.");
      const value = await this.evaluateExpression(resolvedTabId, expression, awaitPromise);
      this.recordAction(resolvedTabId, "evaluate", truncate(String(expression), 160));
      return {
        tabId: resolvedTabId,
        value,
        page: await this.pageIdentity(resolvedTabId),
      };
    });
  }

  async action(input: BrowserActionInput): Promise<BrowserSnapshotResult> {
    const timeoutMs = clampTimeout(input.timeoutMs);
    const tabId = await this.resolveTabId(input.tabId);
    this.requireControlled(tabId);

    if (input.action === "close") {
      await this.stopRecording(tabId);
      await this.bridge.request("tabs.close", { tabId });
      this.states.delete(tabId);
      return {
        snapshot: {
          tabId,
          snapshotId: "closed",
          epoch: 0,
          url: "",
          title: "",
          loading: false,
          visibleText: "Tab closed.",
          interactiveElements: [],
          accessibilityTree: [],
          consoleEntries: [],
          networkEntries: [],
          actionTimeline: [],
          relatedTabs: [],
        },
      };
    }

    return await this.withTabLock(tabId, async () => {
      if (input.action === "activate") {
        await this.bridge.request("tabs.activate", { tabId });
        this.recordAction(tabId, "activate");
        await this.ensureAttached(tabId);
        return await this.captureSnapshot(tabId, false);
      }

      // Navigation must be able to leave a page that Chrome refuses to debug.
      if (input.action !== "navigate") await this.ensureAttached(tabId);
      if (this.state(tabId).pageControl && !["navigate", "back", "forward", "reload"].includes(input.action)) {
        if (input.action === "type") requireString(input.text, "text", true);
        if (input.action === "press") requireString(input.key, "key");
        if (input.action === "check" && typeof input.checked !== "boolean") throw new Error("check requires checked=true or checked=false.");
        if (input.action === "select" && (!input.values?.length || input.values.some(value => typeof value !== "string"))) throw new Error("select requires option values.");
        if (input.action === "wait" && !input.ref && !input.locator && !input.waitForText && !input.waitForUrlIncludes) {
          throw new Error("wait requires ref/locator, waitForText, or waitForUrlIncludes.");
        }
        const locator = this.resolveLocator(tabId, input, true);
        await this.pageCommand(tabId, "action", { ...input, locator, timeoutMs });
        this.recordAction(tabId, input.action, locator);
        this.invalidateRefs(tabId);
        await sleep(100);
        return await this.captureSnapshot(tabId, false);
      }
      switch (input.action) {
        case "navigate":
          await this.navigate(tabId, requireString(input.url, "url"), timeoutMs);
          break;
        case "back":
          await this.historyNavigation(tabId, "back", timeoutMs);
          break;
        case "forward":
          await this.historyNavigation(tabId, "forward", timeoutMs);
          break;
        case "reload":
          await this.reload(tabId, input.bypassCache === true, timeoutMs);
          break;
        case "click":
          await this.click(tabId, input, timeoutMs, 1);
          break;
        case "dblclick":
          await this.click(tabId, input, timeoutMs, 2);
          break;
        case "hover": {
          const point = typeof input.x === "number" && typeof input.y === "number" ? { x: input.x, y: input.y }
            : await this.waitForClickPoint(tabId, this.resolveLocator(tabId, input)!, timeoutMs);
          await this.sendCdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", ...point, modifiers: keyboardModifiers(input.modifiers ?? []) });
          await this.bridge.request("overlay.move", { tabId, ...point }).catch(() => undefined);
          this.recordAction(tabId, "hover");
          break;
        }
        case "drag": {
          const points = input.path;
          if (!points || points.length < 2) throw new Error("drag requires a path with at least two points.");
          const modifiers = keyboardModifiers(input.modifiers ?? []);
          await this.bridge.request("overlay.move", { tabId, ...points[0] }).catch(() => undefined);
          await this.sendCdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", ...points[0], modifiers });
          await this.sendCdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", ...points[0], button: "left", buttons: 1, clickCount: 1, modifiers });
          await this.bridge.request("overlay.click", { tabId }).catch(() => undefined);
          try {
            for (const point of points.slice(1)) {
              await this.bridge.request("overlay.move", { tabId, ...point }).catch(() => undefined);
              await this.sendCdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", ...point, button: "left", buttons: 1, modifiers });
              await sleep(30);
            }
          } finally {
            await this.sendCdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", ...points[points.length - 1], button: "left", buttons: 0, clickCount: 1, modifiers });
          }
          this.recordAction(tabId, "drag");
          break;
        }
        case "select":
        case "check":
          await this.setFormControl(tabId, input, timeoutMs);
          break;
        case "type":
          await this.typeText(tabId, input, timeoutMs);
          break;
        case "press":
          await this.pressKey(tabId, input, timeoutMs);
          break;
        case "scroll":
          await this.scroll(tabId, input, timeoutMs);
          break;
        case "wait":
          await this.waitFor(tabId, input, timeoutMs);
          break;
      }
      await this.ensureAttached(tabId);
      await sleep(100);
      return await this.captureSnapshot(tabId, false);
    });
  }

  async claimTab(input: { tabId: number; title: string; url: string }) {
    await this.ensureConnected();
    const tabId = await this.resolveTabId(input.tabId);
    if (this.states.has(tabId)) return { tab: this.describeTab(await this.bridge.request<BrowserTab>("tabs.get", { tabId })) };
    const listing = this.claimListings.get(tabId);
    if (!listing || Date.now() - listing.listedAt > CLAIM_LISTING_TTL_MS) {
      throw new Error("The tab claim listing is missing or expired. List browser tabs again before claiming.");
    }
    if (input.title !== listing.title || input.url !== listing.url) {
      throw new Error("The tab title or URL does not match the latest browser tab listing.");
    }
    const current = await this.bridge.request<BrowserTab>("tabs.get", { tabId });
    if (current.title !== listing.title || current.url !== listing.url) {
      this.claimListings.delete(tabId);
      throw new Error("The browser tab changed after it was listed. List tabs again before claiming.");
    }
    this.createState(tabId, "claimed");
    this.claimListings.delete(tabId);
    await this.ensureAttached(tabId);
    this.recordAction(tabId, "claim");
    return { tab: this.describeTab(current) };
  }

  async releaseTab(tabId: number) {
    await this.ensureConnected();
    const resolvedTabId = await this.resolveTabId(tabId);
    const state = this.state(resolvedTabId);
    const origin = state.ownership === "agent" ? "opened" : "claimed";
    const closed = await this.finishTab(resolvedTabId);
    return { tabId: resolvedTabId, origin, closed };
  }

  async upload(input: { tabId?: number; ref?: string; locator?: string; files: string[]; timeoutMs?: number }) {
    const timeoutMs = clampTimeout(input.timeoutMs);
    const tabId = await this.resolveTabId(input.tabId);
    this.requireControlled(tabId);
    const selector = this.resolveLocator(tabId, { action: "click", ref: input.ref, locator: input.locator })!;
    const selection = await validateUploadFiles(input.files);
    const files = selection.files;

    return await this.withTabLock(tabId, async () => {
      await this.ensureAttached(tabId);
      if (this.state(tabId).pageControl) {
        if (selection.directory) throw new Error("Folder upload requires Chrome debugger access on this page.");
        const metadata = await Promise.all(files.map(file => stat(file)));
        if (metadata.reduce((total, file) => total + file.size, 0) > 32 * 1024 * 1024) {
          throw new Error("Uploads on debugger-restricted pages are limited to 32 MiB per selection by the content-script transport.");
        }
        const payload = await Promise.all(files.map(async (file, index) => ({
          name: path.basename(file), lastModified: metadata[index]!.mtimeMs,
          type: ({ ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".webm": "video/webm" } as Record<string, string>)[path.extname(file).toLowerCase()] ?? "",
          data: (await readFile(file)).toString("base64"),
        })));
        await this.pageCommand(tabId, "upload", { locator: selector, files: payload, timeoutMs });
        this.recordAction(tabId, "upload", `${files.length} file(s) via ${selector}`);
        this.invalidateRefs(tabId);
        await sleep(100);
        return { files, snapshot: (await this.captureSnapshot(tabId, false)).snapshot };
      }
      const directFileInput = await this.fileInputBackendNodeId(tabId, selector);
      if (directFileInput !== undefined) {
        validateUploadMode(selection, directFileInput.directory ? "selectFolder" : directFileInput.multiple ? "selectMultiple" : "selectSingle");
        await this.sendCdp(tabId, "DOM.setFileInputFiles", {
          files,
          backendNodeId: directFileInput.backendNodeId,
        });
        this.recordAction(tabId, "upload", `${files.length} file(s) via ${selector}`);
        await sleep(100);
        return { files, snapshot: (await this.captureSnapshot(tabId, false)).snapshot };
      }

      await this.sendCdp(tabId, "Page.setInterceptFileChooserDialog", { enabled: true });
      const waiter = this.createFileChooserWaiter(tabId, timeoutMs);
      let openedInputNodeId: number | undefined;
      let submitted = false;
      try {
        await this.click(tabId, { action: "click", locator: selector, force: true }, timeoutMs, 1);
        const chooser = await waiter.promise;
        openedInputNodeId = chooser.backendNodeId;
        if (openedInputNodeId === undefined) throw new Error("Chrome did not identify the file input for the chooser.");
        const chooserInput = await this.describeFileInput(tabId, openedInputNodeId);
        validateUploadMode(selection, chooserInput.directory ? "selectFolder" : chooser.mode);
        await this.sendCdp(tabId, "DOM.setFileInputFiles", {
          files,
          backendNodeId: openedInputNodeId,
        });
        submitted = true;
      } finally {
        // An intercepted chooser has no native dialog to close. Resolve failed
        // selections too, so a rejected upload does not strand the chooser.
        if (openedInputNodeId !== undefined && !submitted) {
          await this.sendCdp(tabId, "DOM.setFileInputFiles", {
            files: [],
            backendNodeId: openedInputNodeId,
          }).catch(() => undefined);
        }
        waiter.cancel();
        await this.sendCdp(tabId, "Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => undefined);
      }
      this.recordAction(tabId, "upload", `${files.length} file(s) via ${selector}`);
      await sleep(100);
      return { files, snapshot: (await this.captureSnapshot(tabId, false)).snapshot };
    });
  }

  async download(input: BrowserDownloadInput) {
    await this.ensureConnected();
    const timeoutMs = clampTimeout(input.timeoutMs);
    if (input.action === "list") {
      const downloads = await this.bridge.request<BrowserDownload[]>("downloads.list");
      for (const download of downloads) this.updateDownload(download);
      return {
        downloads: downloads
          .map((download) => this.downloads.get(download.id)!)
          .filter((download) => download.tabId !== undefined && this.states.has(download.tabId)),
      };
    }
    if (input.action === "cancel") {
      const downloadId = requireDownloadId(input.downloadId);
      const download = await this.bridge.request<BrowserDownload | null>("downloads.cancel", { id: downloadId });
      if (download) this.downloads.set(download.id, download);
      return { download };
    }
    if (input.action === "wait") {
      const downloadId = requireDownloadId(input.downloadId);
      return { download: await this.waitForDownload({ downloadId, completed: true, timeoutMs }).promise };
    }

    const tabId = await this.resolveTabId(input.tabId);
    this.requireControlled(tabId);
    const selector = this.resolveLocator(tabId, { action: "click", ref: input.ref, locator: input.locator })!;
    const createdWaiter = this.waitForDownload({ tabId, completed: false, timeoutMs });
    try {
      await this.withTabLock(tabId, async () => {
        await this.ensureAttached(tabId);
        await this.click(tabId, { action: "click", locator: selector }, timeoutMs, 1);
      });
      const created = await createdWaiter.promise;
      if (input.waitForCompletion === false) return { download: created };
      return { download: await this.waitForDownload({ downloadId: created.id, completed: true, timeoutMs }).promise };
    } catch (error) {
      createdWaiter.cancel();
      throw error;
    }
  }

  private async resolveTabId(tabId?: number) {
    await this.ensureConnected();
    if (tabId !== undefined) {
      if (!Number.isInteger(tabId) || tabId < 0) throw new Error("tabId must be a non-negative integer.");
      await this.bridge.request<BrowserTab>("tabs.get", { tabId });
      return tabId;
    }
    const active = await this.bridge.request<BrowserTab | null>("tabs.active");
    if (!active) throw new Error("Chrome has no active tab to control.");
    return active.id;
  }

  private state(tabId: number) {
    const state = this.states.get(tabId);
    if (!state) throw new Error(`Chrome tab ${tabId} is not controlled. List tabs and claim it first.`);
    return state;
  }

  private createState(tabId: number, ownership: "agent" | "claimed", parentTabId?: number) {
    const existing = this.states.get(tabId);
    if (existing) return existing;
    const state: BrowserTabState = {
      ownership,
      ...(parentTabId !== undefined ? { parentTabId } : {}),
      epoch: 0,
      attached: false,
      snapshotSequence: 0,
      refs: new Map(),
      consoleEntries: [],
      networkEntries: [],
      actionTimeline: [],
      requestUrls: new Map(),
      popupTabIds: new Set(),
    };
    this.states.set(tabId, state);
    return state;
  }

  private requireControlled(tabId: number) {
    this.state(tabId);
  }

  private describeTab(tab: BrowserTab): BrowserTab {
    const state = this.states.get(tab.id);
    return {
      ...tab,
      ownership: state?.ownership ?? "user",
      controlled: Boolean(state),
      ...(state?.parentTabId !== undefined ? { parentTabId: state.parentTabId } : {}),
    };
  }

  private async finishTab(tabId: number) {
    await this.stopRecording(tabId);
    const state = this.state(tabId);
    if (state.ownership === "agent") {
      await state.attaching?.catch(() => undefined);
      this.fileChooserWaiters.get(tabId)?.reject(new Error("Browser tab was closed."));
      this.fileChooserWaiters.delete(tabId);
      await this.bridge.request("tabs.close", { tabId });
      this.states.delete(tabId);
      return true;
    }
    await this.detachTab(tabId);
    return false;
  }

  private async detachTab(tabId: number) {
    await this.stopRecording(tabId);
    const state = this.state(tabId);
    await state.attaching?.catch(() => undefined);
    await this.bridge.request("overlay.hide", { tabId }).catch(() => undefined);
    if (state.attached) {
      await this.bridge.request("debugger.detach", { tabId }).catch(() => undefined);
    }
    this.fileChooserWaiters.get(tabId)?.reject(new Error("Browser tab control was released."));
    this.fileChooserWaiters.delete(tabId);
    this.states.delete(tabId);
  }

  private createFileChooserWaiter(tabId: number, timeoutMs: number) {
    const previous = this.fileChooserWaiters.get(tabId);
    previous?.reject(new Error("A newer file chooser wait replaced this one."));
    let pending!: PendingFileChooser;
    const promise = new Promise<FileChooserEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.fileChooserWaiters.get(tabId) === pending) this.fileChooserWaiters.delete(tabId);
        reject(new Error(`Browser file chooser did not open within ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref();
      pending = { resolve, reject, timer };
      this.fileChooserWaiters.set(tabId, pending);
    });
    // The click can still be waiting for its locator when this timer rejects.
    // Observe it now and preserve the rejection for the caller's later await.
    void promise.catch(() => undefined);
    const cancel = () => {
      if (this.fileChooserWaiters.get(tabId) !== pending) return;
      clearTimeout(pending.timer);
      this.fileChooserWaiters.delete(tabId);
    };
    return { promise, cancel };
  }

  private waitForDownload(input: { tabId?: number; downloadId?: number; completed: boolean; timeoutMs: number }) {
    if (input.downloadId !== undefined) {
      const existing = this.downloads.get(input.downloadId);
      if (existing && (!input.completed || existing.state === "complete" || existing.state === "interrupted")) {
        return { promise: Promise.resolve(existing), cancel: () => undefined };
      }
    }

    let pending!: PendingDownload;
    const promise = new Promise<BrowserDownload>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.downloadWaiters.delete(pending);
        reject(new Error(`Browser download did not ${input.completed ? "finish" : "start"} within ${input.timeoutMs}ms.`));
      }, input.timeoutMs);
      timer.unref();
      pending = {
        ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
        ...(input.downloadId !== undefined ? { downloadId: input.downloadId } : {}),
        resolve,
        reject,
        timer,
        completed: input.completed,
      };
      this.downloadWaiters.add(pending);
    });
    // Download delivery can time out before its trigger finishes clicking.
    void promise.catch(() => undefined);
    const cancel = () => {
      if (!this.downloadWaiters.delete(pending)) return;
      clearTimeout(pending.timer);
    };
    return { promise, cancel };
  }

  private updateDownload(download: BrowserDownload) {
    const previous = this.downloads.get(download.id);
    const current = { ...previous, ...download };
    this.downloads.set(download.id, current);
    for (const waiter of [...this.downloadWaiters]) {
      if (waiter.downloadId !== undefined && waiter.downloadId !== current.id) continue;
      if (waiter.tabId !== undefined && current.tabId !== undefined && waiter.tabId !== current.tabId) continue;
      if (waiter.completed && current.state !== "complete" && current.state !== "interrupted") continue;
      if (current.tabId === undefined && waiter.tabId !== undefined && waiter.downloadId === undefined) {
        current.tabId = waiter.tabId;
        this.downloads.set(current.id, current);
      }
      clearTimeout(waiter.timer);
      this.downloadWaiters.delete(waiter);
      waiter.resolve(current);
    }
  }

  private async ensureAttached(tabId: number) {
    const state = this.state(tabId);
    if (state.pageControl) return;
    if (state.attached) return;
    if (state.attaching) return await state.attaching;
    const attaching = (async () => {
      try {
        await this.bridge.request("debugger.attach", { tabId });
      } catch (error) {
        if (await this.enablePageControl(tabId, error)) return;
        throw error;
      }
      state.attached = true;
      const domains = ["Runtime.enable", "Accessibility.enable", "Network.enable", "Log.enable", "Page.enable"];
      await Promise.all(
        domains.map((method) =>
          this.sendCdp(tabId, method).catch(() => undefined),
        ),
      );
      await this.bridge.request("overlay.show", { tabId }).catch(() => undefined);
    })();
    state.attaching = attaching;
    try {
      await attaching;
    } finally {
      if (state.attaching === attaching) state.attaching = undefined;
    }
  }

  private async pageCommand<T = Record<string, unknown>>(tabId: number, command: string, commandParams: Record<string, unknown> = {}) {
    const timeoutMs = Math.max(DEFAULT_REQUEST_TIMEOUT_MS,
      typeof commandParams.timeoutMs === "number" ? clampTimeout(commandParams.timeoutMs) + 1_000 : DEFAULT_REQUEST_TIMEOUT_MS);
    try {
      return await this.bridge.request<T>("page.command", { tabId, command, commandParams }, timeoutMs);
    } catch (error) {
      if (command === "action") await this.pageCommand(tabId, "cancel").catch(() => undefined);
      throw error;
    }
  }

  private async capturePageScreenshot(tabId: number, beyondViewport = false) {
    if (beyondViewport) throw new Error("Full-page and clipped screenshots require Chrome debugger access on this page.");
    await this.bridge.request("tabs.activate", { tabId });
    return await this.bridge.request<{ data: string }>("page.capture", { tabId });
  }

  private async enablePageControl(tabId: number, error: unknown) {
    if (this.bridge instanceof ElectronBridge || !(error instanceof Error) ||
      !error.message.includes("Cannot access a chrome-extension:// URL of different extension")) return false;
    // Chrome's content-script API still permits the ordinary main document.
    // Keep protected extension frames untouched and do not retry their debugger.
    await this.bridge.request("overlay.show", { tabId });
    await this.pageCommand(tabId, "identity");
    this.state(tabId).pageControl = true;
    return true;
  }

  private async sendCdp<T = Record<string, unknown>>(
    tabId: number,
    method: string,
    commandParams: Record<string, unknown> = {},
  ) {
    try {
      return await this.bridge.request<T>("debugger.command", {
        tabId,
        method,
        commandParams,
      });
    } catch (error) {
      throw new Error(`${method}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  private async evaluateExpression<T = unknown>(tabId: number, expression: string, awaitPromise = true) {
    const response = await this.sendCdp<CdpRuntimeResult>(tabId, "Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
    });
    if (response.exceptionDetails) {
      const detail =
        response.exceptionDetails.exception?.description ??
        response.exceptionDetails.text ??
        "Page evaluation failed.";
      throw new Error(truncate(detail, 1_000));
    }
    return response.result?.value as T;
  }

  private async fileInputBackendNodeId(tabId: number, locator: string) {
    await this.ensurePlaywrightInjected(tabId);
    const locatorJson = JSON.stringify(locator);
    const response = await this.sendCdp<CdpRuntimeResult>(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const injected = globalThis.__localCodexPlaywrightInjected;
        const element = injected.querySelector(injected.parseSelector(${locatorJson}), document, true);
        return element instanceof HTMLInputElement && element.type === "file" ? element : null;
      })()`,
      returnByValue: false,
      userGesture: true,
    });
    if (response.exceptionDetails) return undefined;
    const objectId = response.result?.objectId;
    if (!objectId || response.result?.subtype === "null") return undefined;
    try {
      const described = await this.sendCdp<{ node?: { backendNodeId?: number } }>(tabId, "DOM.describeNode", { objectId });
      if (described.node?.backendNodeId === undefined) return undefined;
      return await this.describeFileInput(tabId, described.node.backendNodeId);
    } finally {
      await this.sendCdp(tabId, "Runtime.releaseObject", { objectId }).catch(() => undefined);
    }
  }

  private async describeFileInput(tabId: number, backendNodeId: number) {
    const described = await this.sendCdp<{ node?: { attributes?: string[] } }>(tabId, "DOM.describeNode", { backendNodeId });
    const attributes = described.node?.attributes ?? [];
    return {
      backendNodeId,
      multiple: attributes.some((attribute, index) => index % 2 === 0 && attribute === "multiple"),
      directory: attributes.some((attribute, index) => index % 2 === 0 && attribute === "webkitdirectory"),
    };
  }

  private async ensurePlaywrightInjected(tabId: number) {
    const installed = await this.evaluateExpression<boolean>(
      tabId,
      "Boolean(globalThis.__localCodexPlaywrightInjected)",
    );
    if (installed) return;
    const installExpression = await getPlaywrightInstallExpression();
    await this.evaluateExpression(tabId, installExpression);
  }

  private async navigate(tabId: number, url: string, timeoutMs: number) {
    validateNavigationUrl(url);
    this.state(tabId).pageControl = false;
    await this.bridge.request("tabs.navigate", { tabId, url });
    this.invalidateRefs(tabId);
    this.recordAction(tabId, "navigate", url);
    await this.waitForPageReady(tabId, timeoutMs);
  }

  private async historyNavigation(tabId: number, direction: "back" | "forward", timeoutMs: number) {
    this.state(tabId).pageControl = false;
    await this.bridge.request(`tabs.${direction}`, { tabId });
    this.invalidateRefs(tabId);
    this.recordAction(tabId, direction);
    await this.waitForPageReady(tabId, timeoutMs);
  }

  private async reload(tabId: number, bypassCache: boolean, timeoutMs: number) {
    this.state(tabId).pageControl = false;
    await this.bridge.request("tabs.reload", { tabId, bypassCache });
    this.invalidateRefs(tabId);
    this.recordAction(tabId, "reload", bypassCache ? "bypass cache" : undefined);
    await this.waitForPageReady(tabId, timeoutMs);
  }

  private async click(tabId: number, input: BrowserActionInput, timeoutMs: number, clickCount: 1 | 2) {
    const directCoordinates =
      typeof input.x === "number" && typeof input.y === "number"
        ? { x: input.x, y: input.y }
        : undefined;
    const locator = directCoordinates ? undefined : this.resolveLocator(tabId, input);
    const point = directCoordinates ?? (await this.waitForClickPoint(tabId, locator!, timeoutMs, input.force === true));
    const viewport = await this.evaluateExpression<{ width: number; height: number }>(
      tabId,
      "({ width: window.innerWidth, height: window.innerHeight })",
    );
    if (
      !Number.isFinite(point.x) ||
      !Number.isFinite(point.y) ||
      point.x < 0 ||
      point.y < 0 ||
      point.x > viewport.width ||
      point.y > viewport.height
    ) {
      throw new Error(`Click coordinates (${point.x}, ${point.y}) are outside the ${viewport.width}x${viewport.height} viewport.`);
    }
    const overlayMove = await this.bridge
      .request<{ delivered: boolean }>("overlay.move", { tabId, x: point.x, y: point.y })
      .catch(() => ({ delivered: false }));
    if (overlayMove.delivered) await sleep(CONTROL_OVERLAY_MOVE_DELAY_MS);
    await this.sendCdp(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: point.x,
      y: point.y,
    });
    const button = input.button ?? "left";
    const modifiers = keyboardModifiers(input.modifiers ?? []);
    for (let count = 1; count <= clickCount; count += 1) {
      await this.sendCdp(tabId, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: point.x,
        y: point.y,
        button,
        clickCount: count,
        modifiers,
      });
      await this.sendCdp(tabId, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: point.x,
        y: point.y,
        button,
        clickCount: count,
        modifiers,
      });
      await this.bridge.request("overlay.click", { tabId }).catch(() => undefined);
    }
    this.recordAction(tabId, clickCount === 2 ? "dblclick" : "click", locator ?? `${point.x},${point.y}`);
  }

  private async setFormControl(tabId: number, input: BrowserActionInput, timeoutMs: number) {
    const locator = this.resolveLocator(tabId, input)!;
    await this.waitForLocator(tabId, locator, timeoutMs, "visible");
    const target = `const injected = globalThis.__localCodexPlaywrightInjected;
      const element = injected.querySelector(injected.parseSelector(${JSON.stringify(locator)}), document, true);
      if (!element || element.disabled) throw new Error("Control is missing or disabled.");`;
    if (input.action === "check") {
      if (typeof input.checked !== "boolean") throw new Error("check requires checked=true or checked=false.");
      const readChecked = `(() => { ${target}
        if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type)) return element.checked;
        if (["checkbox", "radio", "switch"].includes(element.getAttribute("role"))) return element.getAttribute("aria-checked") === "true";
        throw new Error("Target is not a checkbox, radio, or switch."); })()`;
      if (await this.evaluateExpression(tabId, readChecked) !== input.checked) await this.click(tabId, input, timeoutMs, 1);
      if (await this.evaluateExpression(tabId, readChecked) !== input.checked) throw new Error("Control did not reach the requested checked state.");
    } else {
      if (!input.values?.length) throw new Error("select requires at least one option value.");
      await this.evaluateExpression(tabId, `(() => { ${target}
        if (!(element instanceof HTMLSelectElement)) throw new Error("Target is not a native select.");
        const values = ${JSON.stringify(input.values)};
        if (!element.multiple && values.length !== 1) throw new Error("This select accepts only one value.");
        if (values.some(value => !Array.from(element.options).some(option => option.value === value && !option.disabled && !option.parentElement?.disabled))) throw new Error("Option is missing or disabled.");
        for (const option of element.options) option.selected = values.includes(option.value);
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
    }
    this.recordAction(tabId, input.action, locator);
  }

  private async waitForClickPoint(tabId: number, locator: string, timeoutMs: number, force = false) {
    await this.ensurePlaywrightInjected(tabId);
    const locatorJson = JSON.stringify(locator);
    const startedAt = Date.now();
    let lastInvalidSelector: string | undefined;
    while (Date.now() - startedAt <= timeoutMs) {
      const result = await this.evaluateExpression<
        | { ok: true; x: number; y: number }
        | { notFound: true }
        | { invalidSelector: true; message: string }
      >(
        tabId,
        `(() => {
          try {
            const injected = globalThis.__localCodexPlaywrightInjected;
            const parsed = injected.parseSelector(${locatorJson});
            const element = injected.querySelector(parsed, document, true);
            if (!element) return { notFound: true };
            const visible = injected.elementState(element, "visible");
            const enabled = injected.elementState(element, "enabled");
            if (!visible.matches || (!${force} && !enabled.matches)) return { notFound: true };
            element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
            const rect = element.getBoundingClientRect();
            return { ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          } catch (error) {
            return { invalidSelector: true, message: String(error) };
          }
        })()`,
      );
      if ("ok" in result) return { x: result.x, y: result.y };
      if ("invalidSelector" in result) {
        lastInvalidSelector = result.message;
        break;
      }
      await sleep(100);
    }
    if (lastInvalidSelector) throw new Error(`Invalid browser locator: ${truncate(lastInvalidSelector, 500)}`);
    throw new Error(`Browser target was not visible and enabled within ${timeoutMs}ms: ${locator}`);
  }

  private async typeText(tabId: number, input: BrowserActionInput, timeoutMs: number) {
    const text = requireString(input.text, "text", true);
    const locator = this.resolveLocator(tabId, input, true);
    if (locator) {
      await this.waitForLocator(tabId, locator, timeoutMs, "editable");
      await this.ensurePlaywrightInjected(tabId);
    }
    const locatorJson = locator ? JSON.stringify(locator) : "null";
    const textJson = JSON.stringify(text);
    const clear = input.clear === true;
    const result = await this.evaluateExpression<
      { ok: true } | { notFound: true } | { notEditable: true } | { invalidSelector: true; message: string }
    >(
      tabId,
      `(() => {
        try {
          const element = ${locator ? `(() => { const injected = globalThis.__localCodexPlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, true); })()` : "document.activeElement"};
          if (!element) return { notFound: true };
          const textControl = element instanceof HTMLTextAreaElement ||
            (element instanceof HTMLInputElement && !new Set(["button","checkbox","color","file","hidden","image","radio","range","reset","submit"]).has(element.type));
          const editable = textControl || element.isContentEditable;
          if (!editable || element.disabled || element.readOnly) return { notEditable: true };
          element.focus();
          if (document.activeElement !== element) return { notEditable: true };
          if (${clear}) {
            if (textControl) element.select();
            else {
              const range = document.createRange();
              range.selectNodeContents(element);
              const selection = document.getSelection();
              selection?.removeAllRanges();
              selection?.addRange(range);
            }
          } else if (textControl && typeof element.setSelectionRange === "function") {
            const end = element.value.length;
            element.setSelectionRange(end, end);
          }
          const text = ${textJson};
          let inserted = true;
          if (text.length > 0) inserted = document.execCommand("insertText", false, text);
          else if (${clear}) document.execCommand("delete", false);
          if (!inserted) return { notEditable: true };
          element.dispatchEvent(new Event("change", { bubbles: true }));
          return { ok: true };
        } catch (error) {
          return { invalidSelector: true, message: String(error) };
        }
      })()`,
    );
    if ("notFound" in result) throw new Error("Browser typing target was not found.");
    if ("notEditable" in result) throw new Error("Browser typing target is not editable.");
    if ("invalidSelector" in result) throw new Error(`Invalid browser locator: ${truncate(result.message, 500)}`);
    this.recordAction(tabId, "type", locator ?? "focused element");
  }

  private async pressKey(tabId: number, input: BrowserActionInput, timeoutMs: number) {
    if (input.ref || input.locator) {
      const locator = this.resolveLocator(tabId, input);
      await this.waitForLocator(tabId, locator!, timeoutMs, "visible");
      await this.focusLocator(tabId, locator!);
    }
    const key = requireString(input.key, "key");
    const modifiers = keyboardModifiers(input.modifiers ?? []);
    const descriptor = keyDescriptor(key);
    const keyDown: Record<string, unknown> = {
      type: descriptor.text && modifiers === 0 ? "keyDown" : "rawKeyDown",
      key: descriptor.key,
      code: descriptor.code,
      windowsVirtualKeyCode: descriptor.keyCode,
      nativeVirtualKeyCode: descriptor.keyCode,
      modifiers,
      ...(descriptor.text && modifiers === 0 ? { text: descriptor.text, unmodifiedText: descriptor.text } : {}),
    };
    await this.sendCdp(tabId, "Input.dispatchKeyEvent", keyDown);
    await this.sendCdp(tabId, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: descriptor.key,
      code: descriptor.code,
      windowsVirtualKeyCode: descriptor.keyCode,
      nativeVirtualKeyCode: descriptor.keyCode,
      modifiers,
    });
    this.recordAction(tabId, "press", [...(input.modifiers ?? []), key].join("+"));
  }

  private async scroll(tabId: number, input: BrowserActionInput, timeoutMs: number) {
    const locator = this.resolveLocator(tabId, input, true);
    if (locator) await this.waitForLocator(tabId, locator, timeoutMs, "visible");
    const locatorJson = locator ? JSON.stringify(locator) : "null";
    if (locator) await this.ensurePlaywrightInjected(tabId);
    const deltaX = finiteNumber(input.deltaX ?? 0, "deltaX");
    const deltaY = finiteNumber(input.deltaY ?? 0, "deltaY");
    const result = await this.evaluateExpression<
      { ok: true } | { notFound: true } | { invalidSelector: true; message: string }
    >(
      tabId,
      `(() => {
        try {
          const target = ${locator ? `(() => { const injected = globalThis.__localCodexPlaywrightInjected; return injected.querySelector(injected.parseSelector(${locatorJson}), document, true); })()` : "window"};
          if (!target) return { notFound: true };
          target.scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: "instant" });
          return { ok: true };
        } catch (error) {
          return { invalidSelector: true, message: String(error) };
        }
      })()`,
    );
    if ("notFound" in result) throw new Error("Browser scroll target was not found.");
    if ("invalidSelector" in result) throw new Error(`Invalid browser locator: ${truncate(result.message, 500)}`);
    this.recordAction(tabId, "scroll", `${deltaX},${deltaY}${locator ? ` on ${locator}` : ""}`);
  }

  private async waitFor(tabId: number, input: BrowserActionInput, timeoutMs: number) {
    const locator = this.resolveLocator(tabId, input, true);
    if (!locator && !input.waitForText && !input.waitForUrlIncludes) {
      throw new Error("wait requires ref/locator, waitForText, or waitForUrlIncludes.");
    }
    if (locator) await this.ensurePlaywrightInjected(tabId);
    const locatorJson = locator ? JSON.stringify(locator) : "null";
    const textJson = input.waitForText !== undefined ? JSON.stringify(input.waitForText) : "null";
    const urlJson = input.waitForUrlIncludes !== undefined ? JSON.stringify(input.waitForUrlIncludes) : "null";
    const startedAt = Date.now();
    while (Date.now() - startedAt <= timeoutMs) {
      const matches = await this.evaluateExpression<boolean>(
        tabId,
        `(() => {
          try {
            const injected = globalThis.__localCodexPlaywrightInjected;
            const locator = ${locatorJson};
            const expectedText = ${textJson};
            const expectedUrl = ${urlJson};
            if (locator) {
              const element = injected.querySelector(injected.parseSelector(locator), document, true);
              if (!element || !injected.elementState(element, "visible").matches) return false;
            }
            if (expectedText !== null && !(document.body?.innerText ?? "").includes(expectedText)) return false;
            if (expectedUrl !== null && !location.href.includes(expectedUrl)) return false;
            return true;
          } catch {
            return false;
          }
        })()`,
      ).catch(() => false);
      if (matches) {
        this.recordAction(tabId, "wait", locator ?? input.waitForText ?? input.waitForUrlIncludes);
        return;
      }
      await sleep(100);
    }
    throw new Error(`Browser wait condition did not match within ${timeoutMs}ms.`);
  }

  private async waitForLocator(
    tabId: number,
    locator: string,
    timeoutMs: number,
    desiredState: "visible" | "editable",
  ) {
    await this.ensurePlaywrightInjected(tabId);
    const locatorJson = JSON.stringify(locator);
    const startedAt = Date.now();
    while (Date.now() - startedAt <= timeoutMs) {
      const matches = await this.evaluateExpression<boolean>(
        tabId,
        `(() => {
          try {
            const injected = globalThis.__localCodexPlaywrightInjected;
            const element = injected.querySelector(injected.parseSelector(${locatorJson}), document, true);
            if (!element || !injected.elementState(element, "visible").matches) return false;
            if (${JSON.stringify(desiredState)} === "editable") {
              const textControl = element instanceof HTMLTextAreaElement ||
                (element instanceof HTMLInputElement && !new Set(["button","checkbox","color","file","hidden","image","radio","range","reset","submit"]).has(element.type));
              return (textControl || element.isContentEditable) && !element.disabled && !element.readOnly;
            }
            return true;
          } catch {
            return false;
          }
        })()`,
      ).catch(() => false);
      if (matches) return;
      await sleep(100);
    }
    throw new Error(`Browser target did not become ${desiredState} within ${timeoutMs}ms: ${locator}`);
  }

  private async focusLocator(tabId: number, locator: string) {
    await this.ensurePlaywrightInjected(tabId);
    const locatorJson = JSON.stringify(locator);
    const focused = await this.evaluateExpression<boolean>(
      tabId,
      `(() => {
        const injected = globalThis.__localCodexPlaywrightInjected;
        const element = injected.querySelector(injected.parseSelector(${locatorJson}), document, true);
        if (!element) return false;
        element.focus();
        return document.activeElement === element;
      })()`,
    );
    if (!focused) throw new Error(`Could not focus browser target: ${locator}`);
  }

  private resolveLocator(tabId: number, input: BrowserActionInput, optional = false) {
    if (input.ref) {
      const state = this.state(tabId);
      const target = state.refs.get(input.ref);
      if (!target) throw new Error(`Unknown or stale browser element ref: ${input.ref}. Take a new browser snapshot.`);
      if (target.epoch !== state.epoch || target.snapshotId !== state.latestSnapshotId) {
        throw new Error(`Browser element ref ${input.ref} is stale after the page changed. Take a new browser snapshot.`);
      }
      return target.locator;
    }
    if (input.locator) return input.locator;
    if (optional) return undefined;
    if (typeof input.x === "number" && typeof input.y === "number") return undefined;
    throw new Error("Browser action requires a fresh element ref, a Playwright locator, or coordinates.");
  }

  private async captureSnapshot(tabId: number, includeScreenshot: boolean): Promise<BrowserSnapshotResult> {
    await this.ensureAttached(tabId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const state = this.state(tabId);
      const startingEpoch = state.epoch;
      type Page = {
        url: string;
        title: string;
        loading: boolean;
        visibleText: string;
        interactiveElements: Array<Omit<BrowserInteractiveElement, "ref">>;
      };
      const page = await (async () => {
        if (state.pageControl) return await this.pageCommand<Page>(tabId, "snapshot");
        try {
          return await this.evaluateExpression<Page>(tabId, PAGE_SNAPSHOT_EXPRESSION);
        } catch (error) {
          if (!await this.enablePageControl(tabId, error)) throw error;
          return await this.pageCommand<Page>(tabId, "snapshot");
        }
      })();

      // Hidden Electron windows can answer DOM requests while their compositor is suspended.
      if (includeScreenshot && this.bridge instanceof ElectronBridge) await this.bridge.request("tabs.activate", { tabId });
      const [axResponse, screenshotResponse] = await Promise.all([
        state.pageControl ? Promise.resolve({ nodes: [] }) : this.sendCdp<{ nodes?: CdpAxNode[] }>(tabId, "Accessibility.getFullAXTree").catch(() => ({ nodes: [] })),
        includeScreenshot
          ? state.pageControl ? this.capturePageScreenshot(tabId) : this.sendCdp<{ data?: string }>(tabId, "Page.captureScreenshot", {
              format: "png",
              fromSurface: true,
              captureBeyondViewport: false,
            })
          : Promise.resolve({ data: undefined as string | undefined }),
      ]);

      if (state.epoch !== startingEpoch && attempt === 0) continue;

      const snapshotId = `s${++state.snapshotSequence}-e${state.epoch}`;
      state.refs.clear();
      const interactiveElements = page.interactiveElements.slice(0, MAX_INTERACTIVE_ELEMENTS).map((element, index) => {
        const ref = `e${index + 1}`;
        state.refs.set(ref, { locator: element.locator, epoch: state.epoch, snapshotId });
        return { ref, ...element };
      });
      state.latestSnapshotId = snapshotId;

      const screenshotData = screenshotResponse.data;
      const screenshotBuffer = screenshotData ? Buffer.from(screenshotData, "base64") : undefined;
      const dimensions = screenshotBuffer ? pngDimensions(screenshotBuffer) : undefined;
      const relatedTabs = await this.relatedTabs(tabId);
      const snapshot: BrowserSnapshot = {
        controlMode: state.pageControl ? "page" : "debugger",
        ...(state.pageControl ? { limitations: [
          "Only the ordinary main document is controlled; protected extension frames remain inaccessible.",
          "Debugger accessibility, network, and console diagnostics are unavailable. Screenshots capture the visible viewport.",
          "Uploads require a file input, up to 32 MiB; folder and chooser-button uploads require debugger access.",
          "Arbitrary evaluation, drag, viewport emulation, and video recording require debugger access.",
        ] } : {}),
        tabId,
        snapshotId,
        epoch: state.epoch,
        url: page.url,
        title: page.title,
        loading: page.loading,
        visibleText: truncate(page.visibleText ?? "", MAX_VISIBLE_TEXT),
        interactiveElements,
        accessibilityTree: normalizeAccessibilityTree(axResponse.nodes ?? []),
        consoleEntries: state.consoleEntries.slice(-MAX_DIAGNOSTIC_ENTRIES),
        networkEntries: state.networkEntries.slice(-MAX_DIAGNOSTIC_ENTRIES),
        actionTimeline: state.actionTimeline.slice(-MAX_ACTION_TIMELINE),
        relatedTabs,
        ...(screenshotBuffer
          ? {
              screenshot: {
                mimeType: "image/png" as const,
                ...(dimensions ?? {}),
                bytes: screenshotBuffer.byteLength,
              },
            }
          : {}),
      };
      return { snapshot, ...(screenshotData ? { screenshotData } : {}) };
    }
    throw new Error("Page changed repeatedly while capturing a browser snapshot. Try again.");
  }

  private async pageIdentity(tabId: number) {
    if (this.state(tabId).pageControl) return await this.pageCommand<{ url: string; title: string }>(tabId, "identity");
    return await this.evaluateExpression<{ url: string; title: string }>(
      tabId,
      "({ url: location.href, title: document.title })",
    );
  }

  private async relatedTabs(tabId: number) {
    const state = this.state(tabId);
    const tabIds = new Set(state.popupTabIds);
    if (state.parentTabId !== undefined) tabIds.add(state.parentTabId);
    const tabs = await Promise.all(
      [...tabIds].map((relatedTabId) =>
        this.bridge.request<BrowserTab>("tabs.get", { tabId: relatedTabId }).catch(() => undefined),
      ),
    );
    return tabs.filter((tab): tab is BrowserTab => Boolean(tab)).map((tab) => this.describeTab(tab));
  }

  private async waitForPageReady(tabId: number, timeoutMs: number) {
    const startedAt = Date.now();
    let lastError: unknown;
    while (Date.now() - startedAt <= timeoutMs) {
      try {
        const tab = await this.bridge.request<BrowserTab>("tabs.get", { tabId });
        if (tab.status === "complete") {
          const ready = this.state(tabId).pageControl
            ? (await this.pageCommand<{ readyState: string }>(tabId, "identity")).readyState
            : await this.evaluateExpression<string>(tabId, "document.readyState");
          if (ready !== "loading") return;
        }
      } catch (error) {
        if (await this.enablePageControl(tabId, error)) continue;
        if (error instanceof Error && /Cannot access a chrome(?:-extension)?:\/\//.test(error.message)) throw error;
        lastError = error;
      }
      await sleep(100);
    }
    const detail = lastError instanceof Error ? ` ${lastError.message}` : "";
    throw new Error(`Browser navigation did not become ready within ${timeoutMs}ms.${detail}`, { cause: lastError });
  }

  private recordAction(tabId: number, action: string, detail?: string) {
    const state = this.state(tabId);
    state.actionTimeline.push({
      at: new Date().toISOString(),
      action,
      ...(detail ? { detail: truncate(detail, 500) } : {}),
    });
    trimArray(state.actionTimeline, MAX_ACTION_TIMELINE);
  }

  private invalidateRefs(tabId: number) {
    const state = this.state(tabId);
    state.epoch += 1;
    state.refs.clear();
    state.latestSnapshotId = undefined;
  }

  private handleBridgeEvent(event: BridgeEvent) {
    if (event.event === "disconnected") {
      for (const tabId of this.recordings.keys()) void this.stopRecording(tabId).catch(console.error);
      for (const [tabId, state] of this.states) {
        state.attached = false;
        state.attaching = undefined;
        state.pageControl = false;
        this.invalidateRefs(tabId);
      }
      return;
    }
    if (event.event === "downloadCreated" || event.event === "downloadChanged") {
      if (event.download) this.updateDownload(event.download);
      return;
    }
    if (event.event === "downloadErased") {
      if (event.downloadId !== undefined) this.downloads.delete(event.downloadId);
      return;
    }
    if (!Number.isInteger(event.tabId)) return;
    const tabId = event.tabId!;
    if (event.event === "debugger" && event.method === "Page.screencastFrame") {
      if (typeof event.params?.data === "string") this.recordings.get(tabId)?.update(event.params.data);
      return;
    }

    if (event.event === "tabCreated") {
      const parentTabId = event.tab?.openerTabId;
      if (parentTabId === undefined || !this.states.has(parentTabId)) return;
      const parent = this.state(parentTabId);
      this.createState(tabId, "agent", parentTabId);
      parent.popupTabIds.add(tabId);
      this.recordAction(parentTabId, "popup", `tab ${tabId}`);
      void this.ensureAttached(tabId).catch(() => undefined);
      return;
    }

    if (event.event === "tabRemoved") {
      void this.stopRecording(tabId).catch(console.error);
      const removed = this.states.get(tabId);
      if (removed?.parentTabId !== undefined) this.states.get(removed.parentTabId)?.popupTabIds.delete(tabId);
      for (const state of this.states.values()) state.popupTabIds.delete(tabId);
      this.fileChooserWaiters.get(tabId)?.reject(new Error("Browser tab closed before the file chooser completed."));
      this.fileChooserWaiters.delete(tabId);
      this.states.delete(tabId);
      this.claimListings.delete(tabId);
      this.dialogs.delete(tabId);
      return;
    }

    const state = this.states.get(tabId);
    if (!state) return;

    if (event.event === "debuggerDetached") {
      void this.stopRecording(tabId).catch(console.error);
      state.attached = false;
      state.attaching = undefined;
      state.pageControl = false;
      this.invalidateRefs(tabId);
      return;
    }
    if (event.event === "tabUpdated") {
      if (event.changeInfo?.url || event.changeInfo?.status === "loading") {
        state.pageControl = false;
        state.attached = false;
        this.invalidateRefs(tabId);
      }
      return;
    }
    if (event.event !== "debugger" || !event.method) return;
    if (event.method === "Page.javascriptDialogOpening") {
      this.dialogs.set(tabId, { type: String(event.params?.type ?? "alert"), message: String(event.params?.message ?? ""),
        ...(typeof event.params?.defaultPrompt === "string" ? { defaultPrompt: event.params.defaultPrompt } : {}) });
      return;
    }
    if (event.method === "Page.javascriptDialogClosed") {
      this.dialogs.delete(tabId);
      return;
    }

    if (event.method === "Page.fileChooserOpened") {
      const pending = this.fileChooserWaiters.get(tabId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.fileChooserWaiters.delete(tabId);
      pending.resolve({
        ...(event.params?.mode === "selectSingle" || event.params?.mode === "selectMultiple" || event.params?.mode === "selectFolder"
          ? { mode: event.params.mode }
          : {}),
        ...(typeof event.params?.backendNodeId === "number"
          ? { backendNodeId: event.params.backendNodeId }
          : {}),
      });
      return;
    }

    if (event.method === "Page.frameNavigated") {
      const frame = event.params?.frame as Record<string, unknown> | undefined;
      if (frame && !frame.parentId) this.invalidateRefs(tabId);
      return;
    }
    if (event.method === "Network.requestWillBeSent") {
      const requestId = event.params?.requestId;
      const request = event.params?.request as Record<string, unknown> | undefined;
      if (typeof requestId === "string" && typeof request?.url === "string") {
        state.requestUrls.set(requestId, request.url);
        if (state.requestUrls.size > 200) {
          const oldest = state.requestUrls.keys().next().value;
          if (typeof oldest === "string") state.requestUrls.delete(oldest);
        }
      }
      return;
    }
    if (event.method === "Network.responseReceived") {
      const requestId = event.params?.requestId;
      const response = event.params?.response as Record<string, unknown> | undefined;
      const url = typeof response?.url === "string"
        ? response.url
        : typeof requestId === "string"
          ? state.requestUrls.get(requestId)
          : undefined;
      state.networkEntries.push({
        at: new Date().toISOString(),
        kind: "response",
        text: truncate(`${response?.status ?? ""} ${url ?? ""}`.trim(), 1_000),
        ...(url ? { url } : {}),
        ...(typeof response?.status === "number" ? { status: response.status } : {}),
      });
      trimArray(state.networkEntries, MAX_DIAGNOSTIC_ENTRIES);
      return;
    }
    if (event.method === "Network.loadingFailed") {
      const requestId = event.params?.requestId;
      const url = typeof requestId === "string" ? state.requestUrls.get(requestId) : undefined;
      const errorText = typeof event.params?.errorText === "string" ? event.params.errorText : "Network request failed";
      state.networkEntries.push({
        at: new Date().toISOString(),
        kind: "failed",
        text: truncate(`${errorText}${url ? ` ${url}` : ""}`, 1_000),
        ...(url ? { url } : {}),
      });
      trimArray(state.networkEntries, MAX_DIAGNOSTIC_ENTRIES);
      return;
    }
    if (event.method === "Runtime.consoleAPICalled") {
      const type = typeof event.params?.type === "string" ? event.params.type : "console";
      const args = Array.isArray(event.params?.args) ? event.params.args : [];
      const text = args
        .map((arg) => {
          if (!arg || typeof arg !== "object") return String(arg);
          const record = arg as Record<string, unknown>;
          if (record.value !== undefined) return String(record.value);
          if (typeof record.description === "string") return record.description;
          return "";
        })
        .filter(Boolean)
        .join(" ");
      state.consoleEntries.push({
        at: new Date().toISOString(),
        kind: type,
        text: truncate(text, 1_000),
      });
      trimArray(state.consoleEntries, MAX_DIAGNOSTIC_ENTRIES);
      return;
    }
    if (event.method === "Log.entryAdded") {
      const entry = event.params?.entry as Record<string, unknown> | undefined;
      const text = typeof entry?.text === "string" ? entry.text : "";
      state.consoleEntries.push({
        at: new Date().toISOString(),
        kind: typeof entry?.level === "string" ? entry.level : "log",
        text: truncate(text, 1_000),
        ...(typeof entry?.url === "string" ? { url: entry.url } : {}),
      });
      trimArray(state.consoleEntries, MAX_DIAGNOSTIC_ENTRIES);
    }
  }

  private async withTabLock<T>(tabId: number, operation: () => Promise<T>) {
    const previous = this.locks.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.catch(() => undefined).then(() => current);
    this.locks.set(tabId, queued);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(tabId) === queued) this.locks.delete(tabId);
    }
  }
}


type UnifiedTargetKind = "chrome" | "electron";

type UnifiedRoute = {
  kind: UnifiedTargetKind;
  nativeTabId: number;
};

export class UnifiedBrowserService {
  private readonly routes = new Map<number, UnifiedRoute>();
  private readonly reverseRoutes = new Map<string, number>();
  private nextTabId = 1;
  private activeTabId: number | undefined;
  private readonly downloadRoutes = new Map<number, { kind: UnifiedTargetKind; nativeId: number }>();
  private readonly downloadIds = new Map<string, number>();

  constructor(
    private readonly chrome: BrowserService,
    private readonly electron: BrowserService,
    private readonly descriptorPath: string,
  ) {}

  private readonly sessions = new Map<string, UnifiedBrowserService>();

  forSession(key: string) {
    let session = this.sessions.get(key);
    if (!session) {
      session = new UnifiedBrowserService(this.chrome, this.electron, this.descriptorPath);
      this.sessions.set(key, session);
    }
    return session;
  }

  status() {
    const chrome = this.chrome.status();
    const electron = this.electron.status();
    return {
      ...chrome,
      connected: chrome.connected || electron.connected,
      electronConnected: electron.connected,
      electronBridgeUrl: electron.bridgeUrl,
      descriptorPath: this.descriptorPath,
    };
  }

  async close() {
    await Promise.all([this.chrome.close(), this.electron.close()]);
  }

  async listTabs() {
    const chromeConnected = this.chrome.status().connected;
    const electronConnected = this.electron.status().connected;
    const [chromeTabs, electronTabs] = await Promise.all([
      chromeConnected ? this.chrome.listTabs() : Promise.resolve([]),
      electronConnected ? this.electron.listTabs() : Promise.resolve([]),
    ]);
    return [
      ...chromeTabs.map((tab) => this.mapTab("chrome", tab)),
      ...electronTabs.map((tab) => this.mapTab("electron", tab)),
    ];
  }

  async open(input: { url?: string; active?: boolean; newWindow?: boolean }) {
    const result = await this.chrome.open(input);
    const mapped = this.mapSnapshotResult("chrome", result);
    this.activeTabId = mapped.snapshot.tabId;
    return mapped;
  }

  async claimTab(input: { tabId: number; title: string; url: string }) {
    const route = this.route(this.resolveControlledTab(input.tabId));
    const service = this.service(route.kind);
    const result = await service.claimTab({ ...input, tabId: route.nativeTabId });
    const tab = this.mapTab(route.kind, result.tab);
    this.activeTabId = tab.id;
    return { tab };
  }

  async releaseTab(tabId: number) {
    const route = this.route(tabId);
    const result = await this.service(route.kind).releaseTab(route.nativeTabId);
    if (this.activeTabId === tabId) this.activeTabId = undefined;
    return { ...result, tabId };
  }

  async snapshot(tabId?: number, includeScreenshot = true) {
    const resolved = this.resolveControlledTab(tabId);
    const route = this.route(resolved);
    const result = this.mapSnapshotResult(
      route.kind,
      await this.service(route.kind).snapshot(route.nativeTabId, includeScreenshot),
    );
    this.activeTabId = resolved;
    return result;
  }

  async action(input: BrowserActionInput) {
    const resolved = this.resolveControlledTab(input.tabId);
    const route = this.route(resolved);
    const result = await this.service(route.kind).action({ ...input, tabId: route.nativeTabId });
    const mapped = this.mapSnapshotResult(route.kind, result);
    if (input.action === "close") {
      if (this.activeTabId === resolved) this.activeTabId = undefined;
    } else {
      this.activeTabId = mapped.snapshot.tabId;
    }
    return mapped;
  }

  async screenshot(input: { tabId?: number; fullPage?: boolean; clip?: { x: number; y: number; width: number; height: number }; jobId?: string }) {
    const route = this.route(this.resolveControlledTab(input.tabId));
    return await this.service(route.kind).screenshot({ ...input, tabId: route.nativeTabId });
  }

  async viewport(input: { tabId?: number; width?: number; height?: number }) {
    const route = this.route(this.resolveControlledTab(input.tabId));
    return this.mapSnapshotResult(route.kind, await this.service(route.kind).viewport({ ...input, tabId: route.nativeTabId }));
  }

  async dialog(input: { tabId?: number; action: "get" | "accept" | "dismiss"; text?: string }) {
    const route = this.route(this.resolveControlledTab(input.tabId));
    return await this.service(route.kind).dialog({ ...input, tabId: route.nativeTabId });
  }

  async recording(input: { action: "start" | "stop" | "status"; tabId?: number; jobId?: string }) {
    const route = this.route(this.resolveControlledTab(input.tabId));
    return await this.service(route.kind).recording({ ...input, tabId: route.nativeTabId });
  }

  async upload(input: { tabId?: number; ref?: string; locator?: string; files: string[]; timeoutMs?: number }) {
    const resolved = this.resolveControlledTab(input.tabId);
    const route = this.route(resolved);
    const result = await this.service(route.kind).upload({ ...input, tabId: route.nativeTabId });
    return { ...result, snapshot: this.mapSnapshotResult(route.kind, { snapshot: result.snapshot }).snapshot };
  }

  async download(input: BrowserDownloadInput) {
    if (input.action === "list") {
      const groups = await Promise.all((["chrome", "electron"] as const).map(async kind => {
        const service = this.service(kind);
        if (!service.status().connected) return [];
        const result = await service.download(input);
        return (result.downloads ?? []).map(download => this.mapDownload(kind, download));
      }));
      return { downloads: groups.flat() };
    }
    let kind: UnifiedTargetKind;
    let params = input;
    if (input.action === "wait" || input.action === "cancel") {
      const route = this.downloadRoutes.get(input.downloadId ?? -1);
      if (!route) throw new Error("Unknown download. List downloads or trigger one first.");
      kind = route.kind;
      params = { ...input, downloadId: route.nativeId };
    } else {
      const route = this.route(this.resolveControlledTab(input.tabId));
      kind = route.kind;
      params = { ...input, tabId: route.nativeTabId };
    }
    const result = await this.service(kind).download(params);
    const downloads = result.downloads;
    return downloads
      ? { downloads: downloads.map((download) => this.mapDownload(kind, download)) }
      : { download: result.download ? this.mapDownload(kind, result.download) : null };
  }

  private mapDownload(kind: UnifiedTargetKind, download: BrowserDownload) {
    const key = `${kind}:${download.id}`;
    let id = this.downloadIds.get(key);
    if (id === undefined) {
      id = this.downloadIds.size + 1;
      this.downloadIds.set(key, id);
      this.downloadRoutes.set(id, { kind, nativeId: download.id });
    }
    return { ...download, id, ...(download.tabId !== undefined ? { tabId: this.globalTabId(kind, download.tabId) } : {}) };
  }

  async evaluate(tabId: number | undefined, expression: string, awaitPromise = true) {
    const resolved = this.resolveControlledTab(tabId);
    const route = this.route(resolved);
    const result = await this.service(route.kind).evaluate(route.nativeTabId, expression, awaitPromise);
    return { ...result, tabId: resolved };
  }

  async observeVoiceAudio(tabId: number, conversationUrl: string) {
    // Voice support reports Chrome's native tab ID directly, outside the unified MCP target namespace.
    return await this.chrome.observeVoiceAudio(tabId, conversationUrl);
  }

  private service(kind: UnifiedTargetKind) {
    return kind === "electron" ? this.electron : this.chrome;
  }

  private resolveControlledTab(tabId?: number) {
    if (tabId !== undefined) return tabId;
    if (this.activeTabId !== undefined) return this.activeTabId;
    throw new Error("No sticky control target is selected. List targets and claim one, or open a Chrome tab first.");
  }

  private route(tabId: number) {
    const route = this.routes.get(tabId);
    if (!route) throw new Error(`Unknown browser/app target ${tabId}. List targets again before controlling it.`);
    return route;
  }

  private mapTab(kind: UnifiedTargetKind, tab: BrowserTab): BrowserTab {
    const nativeTabId = tab.id;
    const id = this.globalTabId(kind, nativeTabId);
    const openerTabId = tab.openerTabId !== undefined ? this.globalTabId(kind, tab.openerTabId) : undefined;
    const processId = kind === "electron" ? tab.processId : undefined;
    return {
      ...tab,
      id,
      nativeTabId: tab.rendererId ?? nativeTabId,
      targetKind: kind,
      targetId: kind === "electron"
        ? `electron:${processId ?? "unknown"}:${tab.rendererId ?? nativeTabId}`
        : `chrome:${nativeTabId}`,
      ...(openerTabId !== undefined ? { openerTabId } : {}),
      ...(tab.parentTabId !== undefined ? { parentTabId: this.globalTabId(kind, tab.parentTabId) } : {}),
    };
  }

  private mapSnapshotResult(kind: UnifiedTargetKind, result: BrowserSnapshotResult): BrowserSnapshotResult {
    const tabId = this.globalTabId(kind, result.snapshot.tabId);
    return {
      ...result,
      snapshot: {
        ...result.snapshot,
        tabId,
        relatedTabs: result.snapshot.relatedTabs.map((tab) => this.mapTab(kind, tab)),
      },
    };
  }

  private globalTabId(kind: UnifiedTargetKind, nativeTabId: number) {
    const key = `${kind}:${nativeTabId}`;
    const existing = this.reverseRoutes.get(key);
    if (existing !== undefined) return existing;
    while (this.routes.has(this.nextTabId)) this.nextTabId += 1;
    const id = this.nextTabId++;
    this.reverseRoutes.set(key, id);
    this.routes.set(id, { kind, nativeTabId });
    return id;
  }
}

export async function createUnifiedBrowserService(input: {
  dataDirectory: string;
  port: number;
  electronPort: number;
  host?: string;
  launchBrowser?: () => Promise<void>;
  descriptorPath?: string;
}) {
  const host = input.host ?? "127.0.0.1";
  const chrome = await BrowserService.create({
    dataDirectory: input.dataDirectory,
    host,
    port: input.port,
    launchBrowser: input.launchBrowser,
  });
  let electron: BrowserService | undefined;
  try {
    electron = await BrowserService.create({
      dataDirectory: path.join(input.dataDirectory, "electron"),
      host,
      port: input.electronPort,
      kind: "electron",
      launchBrowser: async () => undefined,
      prepareExtension: false,
    });
    const token = await loadOrCreateBridgeToken(path.join(input.dataDirectory, "electron"));
    const descriptorPath = input.descriptorPath ?? path.join(homedir(), ".control", "electron-browser-bridge.json");
    const descriptor = `${JSON.stringify({ bridgeUrl: `ws://${host}:${input.electronPort}`, token }, null, 2)}\n`;
    // Electron apps built before the rename still read the pre-rename default location.
    const descriptorPaths = input.descriptorPath
      ? [descriptorPath]
      : [descriptorPath, path.join(homedir(), ".win-codex", "electron-browser-bridge.json")];
    for (const target of descriptorPaths) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, descriptor, { encoding: "utf8", mode: 0o600 });
    }
    return new UnifiedBrowserService(chrome, electron, descriptorPath);
  } catch (error) {
    await Promise.all([chrome.close(), electron?.close()]);
    throw error;
  }
}

export async function createBrowserService(input: {
  dataDirectory: string;
  port: number;
  host?: string;
  launchBrowser?: () => Promise<void>;
}) {
  return await BrowserService.create(input);
}

async function loadOrCreateBridgeToken(dataDirectory: string) {
  const tokenPath = path.join(dataDirectory, "browser-bridge-token");
  await mkdir(dataDirectory, { recursive: true });
  try {
    const token = (await readFile(tokenPath, "utf8")).trim();
    if (token.length >= 32) return token;
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) throw error;
  }
  const token = randomBytes(32).toString("base64url");
  await writeFile(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  return token;
}

async function prepareBrowserExtension(dataDirectory: string, bridgeUrl: string, token: string) {
  const sourceDirectory = fileURLToPath(new URL("../browser-extension/", import.meta.url));
  const extensionDirectory = path.join(dataDirectory, "browser-extension");
  await mkdir(extensionDirectory, { recursive: true });
  await Promise.all([
    copyFile(path.join(sourceDirectory, "manifest.json"), path.join(extensionDirectory, "manifest.json")),
    copyFile(path.join(sourceDirectory, "service-worker.js"), path.join(extensionDirectory, "service-worker.js")),
    copyFile(path.join(sourceDirectory, "control-overlay.js"), path.join(extensionDirectory, "control-overlay.js")),
    (async () => {
      const [install, control] = await Promise.all([
        getPlaywrightInstallExpression(), readFile(path.join(sourceDirectory, "page-control.js"), "utf8"),
      ]);
      await writeFile(path.join(extensionDirectory, "page-control.js"),
        `globalThis.__localCodexInstallPageRuntime = () => ${install};\nglobalThis.__localCodexPageSnapshot = () => ${PAGE_SNAPSHOT_EXPRESSION};\n${control}`, { mode: 0o600 });
    })(),
    copyFile(path.join(sourceDirectory, "content-script.js"), path.join(extensionDirectory, "content-script.js")),
    copyFile(path.join(sourceDirectory, "cursor.svg"), path.join(extensionDirectory, "cursor.svg")),
    copyFile(path.join(sourceDirectory, "empty.svg"), path.join(extensionDirectory, "empty.svg")),
  ]);
  const config = `globalThis.LOCAL_CODEX_BROWSER_CONFIG = ${JSON.stringify({ bridgeUrl, token })};\n`;
  await writeFile(path.join(extensionDirectory, "config.js"), config, { encoding: "utf8", mode: 0o600 });
  return extensionDirectory;
}

function normalizeAccessibilityTree(nodes: CdpAxNode[]) {
  const output: BrowserAxNode[] = [];
  for (const node of nodes) {
    if (node.ignored || !node.nodeId) continue;
    const role = primitiveString(node.role?.value);
    const name = primitiveString(node.name?.value);
    const value = primitiveString(node.value?.value);
    const description = primitiveString(node.description?.value);
    const properties: Record<string, string | number | boolean> = {};
    for (const property of node.properties ?? []) {
      if (!property.name) continue;
      const primitive = primitiveValue(property.value?.value);
      if (primitive !== undefined && IMPORTANT_AX_PROPERTIES.has(property.name)) {
        properties[property.name] = primitive;
      }
    }
    if (!role && !name && !value) continue;
    output.push({
      nodeId: node.nodeId,
      ...(node.parentId ? { parentId: node.parentId } : {}),
      ...(role ? { role: truncate(role, 120) } : {}),
      ...(name ? { name: truncate(name, 500) } : {}),
      ...(value ? { value: truncate(value, 500) } : {}),
      ...(description ? { description: truncate(description, 500) } : {}),
      ...(typeof node.backendDOMNodeId === "number" ? { backendDOMNodeId: node.backendDOMNodeId } : {}),
      ...(Object.keys(properties).length > 0 ? { properties } : {}),
    });
    if (output.length >= MAX_AX_NODES) break;
  }
  return output;
}

const IMPORTANT_AX_PROPERTIES = new Set([
  "checked",
  "disabled",
  "expanded",
  "focused",
  "level",
  "multiselectable",
  "pressed",
  "readonly",
  "required",
  "selected",
]);

const PAGE_SNAPSHOT_EXPRESSION = `(() => {
  const unique = (selector) => {
    try { return document.querySelectorAll(selector).length === 1; } catch { return false; }
  };
  const attrSelector = (name, value) => '[' + name + '=\"' + CSS.escape(value) + '\"]';
  const selectorFor = (element) => {
    if (element.id) {
      const selector = '#' + CSS.escape(element.id);
      if (unique(selector)) return 'css=' + selector;
    }
    for (const attribute of ['data-testid', 'data-test', 'aria-label', 'name']) {
      const value = element.getAttribute(attribute);
      if (!value) continue;
      const selector = attrSelector(attribute, value);
      if (unique(selector)) return 'css=' + selector;
    }
    const parts = [];
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE && parts.length < 8) {
      const tag = current.tagName.toLowerCase();
      const parent = current.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const sameTag = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
      const segment = sameTag.length <= 1 ? tag : tag + ':nth-of-type(' + (sameTag.indexOf(current) + 1) + ')';
      parts.unshift(segment);
      const selector = parts.join(' > ');
      if (unique(selector)) return 'css=' + selector;
      current = parent;
    }
    return 'css=' + parts.join(' > ');
  };
  const implicitRole = (element) => {
    const tag = element.tagName.toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && element.hasAttribute('href')) return 'link';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'input') {
      const type = (element.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (['button','submit','reset'].includes(type)) return 'button';
      return 'textbox';
    }
    return undefined;
  };
  const elements = [];
  const candidates = document.querySelectorAll('a[href],button,input,textarea,select,[role],[tabindex],[contenteditable="true"]');
  for (const element of candidates) {
    if (elements.length >= ${MAX_INTERACTIVE_ELEMENTS}) break;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (rect.width <= 0 || rect.height <= 0 || style.visibility === 'hidden' || style.display === 'none') continue;
    const label = element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('placeholder') ||
      ((element.innerText || element.textContent || '').trim()) || (typeof element.value === 'string' ? element.value : '');
    elements.push({
      locator: selectorFor(element),
      tag: element.tagName.toLowerCase(),
      role: element.getAttribute('role') || implicitRole(element),
      name: label ? label.slice(0, 500) : undefined,
      type: element instanceof HTMLInputElement ? element.type : undefined,
      value: typeof element.value === 'string' ? element.value.slice(0, 500) : undefined,
      disabled: Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true'),
      checked: typeof element.checked === 'boolean' ? element.checked : undefined,
      selected: typeof element.selected === 'boolean' ? element.selected : undefined,
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    });
  }
  return {
    url: location.href,
    title: document.title,
    loading: document.readyState === 'loading',
    visibleText: (document.body?.innerText || '').slice(0, ${MAX_VISIBLE_TEXT}),
    interactiveElements: elements,
  };
})()`;

function validateNavigationUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid browser URL: ${value}`);
  }
  if (url.protocol === "about:" && url.href === "about:blank") return;
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Browser navigation currently supports http://, https://, and about:blank URLs only.");
  }
}

type UploadSelection = { files: string[]; directory: boolean };

async function validateUploadFiles(values: string[]): Promise<UploadSelection> {
  if (!Array.isArray(values) || values.length === 0) throw new Error("At least one upload file or folder is required.");
  if (values.length > MAX_UPLOAD_FILES) throw new Error(`At most ${MAX_UPLOAD_FILES} paths can be uploaded at once.`);
  const files: string[] = [];
  let directory = false;
  for (const value of values) {
    if (typeof value !== "string" || !path.isAbsolute(value)) {
      throw new Error(`Browser upload paths must be absolute: ${value}`);
    }
    const resolved = path.resolve(value);
    const metadata = await stat(resolved).catch(() => undefined);
    if (!metadata?.isFile() && !metadata?.isDirectory()) {
      throw new Error(`Browser upload file or folder does not exist: ${resolved}`);
    }
    if (metadata.isDirectory()) directory = true;
    files.push(resolved);
  }
  if (directory && files.length !== 1) {
    throw new Error("A folder chooser accepts one folder at a time; do not mix folders and files.");
  }
  return { files, directory };
}

function validateUploadMode(selection: UploadSelection, mode: FileChooserEvent["mode"]) {
  if (selection.directory && mode !== "selectFolder") {
    throw new Error(`A folder can only be uploaded through an input with webkitdirectory enabled (chooser mode: ${mode ?? "unknown"}).`);
  }
  if (!selection.directory && mode === "selectFolder") {
    throw new Error("The folder chooser requires a folder path, not individual files.");
  }
  if (selection.files.length > 1 && mode !== "selectMultiple") {
    throw new Error("The browser file chooser accepts only one file.");
  }
}

function requireDownloadId(value: number | undefined) {
  if (!Number.isInteger(value) || value! < 0) throw new Error("A valid downloadId is required.");
  return value!;
}

function clampTimeout(value: number | undefined) {
  if (value === undefined) return DEFAULT_ACTION_TIMEOUT_MS;
  if (!Number.isFinite(value)) throw new Error("timeoutMs must be a finite number.");
  return Math.max(100, Math.min(MAX_ACTION_TIMEOUT_MS, Math.trunc(value)));
}

function requireString(value: string | undefined, name: string, allowEmpty = false) {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    throw new Error(`${name} is required for this browser action.`);
  }
  return value;
}

function finiteNumber(value: number, name: string) {
  if (!Number.isFinite(value)) throw new Error(`${name} must be a finite number.`);
  return value;
}

function keyboardModifiers(modifiers: Array<"Alt" | "Control" | "Meta" | "Shift">) {
  let value = 0;
  for (const modifier of modifiers) {
    if (modifier === "Alt") value |= 1;
    if (modifier === "Control") value |= 2;
    if (modifier === "Meta") value |= 4;
    if (modifier === "Shift") value |= 8;
  }
  return value;
}

function keyDescriptor(input: string) {
  const aliases: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
    Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
    Escape: { key: "Escape", code: "Escape", keyCode: 27 },
    Tab: { key: "Tab", code: "Tab", keyCode: 9, text: "\t" },
    Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
    Delete: { key: "Delete", code: "Delete", keyCode: 46 },
    ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
    ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
    ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
    ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
    Home: { key: "Home", code: "Home", keyCode: 36 },
    End: { key: "End", code: "End", keyCode: 35 },
    PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
    PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
    Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  };
  const aliased = aliases[input];
  if (aliased) return aliased;
  if (input.length === 1) {
    const upper = input.toUpperCase();
    const code = /[A-Z]/.test(upper) ? `Key${upper}` : /[0-9]/.test(input) ? `Digit${input}` : "";
    return { key: input, code, keyCode: upper.charCodeAt(0), text: input };
  }
  throw new Error(`Unsupported browser key: ${input}`);
}

function primitiveString(value: unknown) {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function primitiveValue(value: unknown): string | number | boolean | undefined {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : undefined;
}

function pngDimensions(buffer: Buffer) {
  if (buffer.length < 24 || buffer.toString("ascii", 1, 4) !== "PNG") return undefined;
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function truncate(value: string, maximum: number) {
  return value.length <= maximum ? value : `${value.slice(0, maximum)}â€¦`;
}

function trimArray<T>(values: T[], maximum: number) {
  if (values.length > maximum) values.splice(0, values.length - maximum);
}

function sleep(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}
