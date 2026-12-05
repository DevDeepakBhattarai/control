import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { RalphController, RalphRegistry, SupportCommandBus, ralphRegistrationHandler } from "../dist/chatgpt-support.js";

const url = "https://chatgpt.com/c/11111111-1111-4111-8111-111111111111";
const threadId = url.split("/c/")[1];
const directory = await mkdtemp(path.join(os.tmpdir(), "ralph-lifecycle-"));
let launches = 0;
const commands = new SupportCommandBus(undefined, undefined, undefined, async () => {
  launches++;
  await commands.claim("chrome-launch", ["ralph"], 0);
});
try {
  const registry = await RalphRegistry.open(directory);
  await registry.register(url, { manual: true });
  const handler = ralphRegistrationHandler(registry, "x".repeat(32), commands);
  const pending = commands.execute({ feature: "ralph", kind: "inspect_thread", conversationUrl: url });
  const cancelled = assert.rejects(pending, /tab was closed/);
  await new Promise(resolve => setImmediate(resolve));
  const response = {
    statusCode: 200, status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; },
  };
  await handler({ body: { conversationUrl: url, removed: true },
    get: key => ({ authorization: `Bearer ${"x".repeat(32)}`, origin: `chrome-extension://${"a".repeat(32)}` })[key],
  }, response, error => { throw error; });
  await cancelled;
  assert.equal(response.body.status, "removed");
  assert.deepEqual(await registry.threads(), []);
  assert.deepEqual(await (await RalphRegistry.open(directory)).threads(), [], "removal survives a server restart");
  assert.equal(await commands.claim("existing", ["ralph"], 0, undefined, [url]), undefined);

  await registry.register(url, { manual: true, activity: "running", reactivate: true });
  assert.equal(await registry.settle(threadId), false, "closing a running tab cannot settle its work");
  await registry.register(url, { manual: true, activity: "blocked" });
  assert.equal(await registry.settle(threadId), false, "a blocked thread still needs attention");
  await registry.register(url, { manual: true, activity: "idle" });
  assert.equal(await registry.settle(threadId), true);
  const settled = (await (await RalphRegistry.open(directory)).threads())[0];
  assert.equal(settled.state, "complete", "a settled chat cannot remain active");
  assert.ok(settled.settledAt, "settlement survives restart without deleting the conversation");
  assert.deepEqual(await registry.due(Date.now() + 24 * 60 * 60_000), []);
  await registry.register(url, { manual: true, activity: "running", reactivate: true });
  assert.equal((await registry.threads())[0].settledAt, undefined, "new work returns a settled thread to the active list");
  assert.deepEqual(await registry.due(Date.now() + 24 * 60 * 60_000), [], "observed manual threads never receive unsolicited continuation");

  const completionCheckResponse = {
    statusCode: 200, status(code) { this.statusCode = code; return this; },
    setHeader() {}, json(body) { this.body = body; },
  };
  await handler({ body: { conversationUrl: url, manual: true, activity: "idle", checkForCompletion: true },
    get: key => ({ authorization: `Bearer ${"x".repeat(32)}`, origin: `chrome-extension://${"a".repeat(32)}` })[key],
  }, completionCheckResponse, error => { throw error; });
  assert.equal(completionCheckResponse.statusCode, 200, "extension completion-check registration is accepted");
  assert.equal((await registry.threads())[0].observedOnly, undefined, "enabling checks promotes an existing observed chat");
  const defaultInterval = (await registry.settings()).loopIntervalSeconds;
  assert.equal(defaultInterval, 180, "completion checks use the requested three-minute interval");
  const nextCheckAt = (await registry.threads())[0].nextCheckAt;
  assert.deepEqual(await registry.due(nextCheckAt - 1), [], "completion checking does not run before its timer");
  assert.equal((await registry.due(nextCheckAt))[0].threadId, threadId, "the idle chat becomes due on the timer");
  const promotedRegistry = await RalphRegistry.open(directory);
  assert.equal((await promotedRegistry.due(nextCheckAt))[0].threadId, threadId, "enabled completion checks survive restart");
  const queuedContinuation = commands.execute({ feature: "ralph", kind: "send_message", targetUrl: url, message: "Continue" });
  const optedOut = assert.rejects(queuedContinuation, /superseded/);
  await new Promise(resolve => setImmediate(resolve));
  await handler({ body: { conversationUrl: url, manual: true, checkForCompletion: false },
    get: key => ({ authorization: `Bearer ${"x".repeat(32)}`, origin: `chrome-extension://${"a".repeat(32)}` })[key],
  }, completionCheckResponse, error => { throw error; });
  await optedOut;
  assert.deepEqual(await registry.due(nextCheckAt), [], "turning checks off demotes a previously enrolled chat");
  assert.deepEqual(await (await RalphRegistry.open(directory)).due(nextCheckAt), [], "the opt-out survives restart");
  await registry.register(url, { manual: true, checkForCompletion: true, activity: "idle" });
  await registry.recordComplete(threadId);

  const legacyMarkedRegistry = await RalphRegistry.open(path.join(directory, "legacy-marked"));
  await legacyMarkedRegistry.register(url, { manual: true });
  await legacyMarkedRegistry.register(url, { manual: true, checkForCompletion: true });
  await legacyMarkedRegistry.register(url, { manual: true, checkForCompletion: false });
  assert.equal((await legacyMarkedRegistry.due(Date.now() + 86400_000)).length, 1,
    "the ordinary-chat setting does not remove a deliberate legacy RALPH mark");

  await registry.register(url, { manual: true, checkForCompletion: true, title: "Finished task" });
  assert.equal((await registry.threads())[0].state, "complete", "automatic title registration cannot restart a finished task");
  assert.deepEqual(await registry.due(Date.now() + 24 * 60 * 60_000), []);
  const resumedAt = Date.now();
  await registry.register(url, { manual: true, checkForCompletion: true, activity: "running", reactivate: true });
  const resumedThread = (await registry.threads())[0];
  assert.equal(resumedThread.state, "active", "a new user turn reactivates completion checks");
  assert.ok(resumedThread.nextCheckAt >= resumedAt + 180_000, "the new turn receives a fresh three-minute timer");
  assert.deepEqual(await registry.due(resumedAt), [], "the old expired timer cannot immediately check new work");
  await registry.recordComplete(threadId);

  for (const decision of ["CONTINUE", "COMPLETE"]) {
    for (const change of ["running", "disabled", "reenrolled"]) {
      const raceDirectory = path.join(directory, `classifier-${decision}-${change}`);
      const raceRegistry = await RalphRegistry.open(raceDirectory);
      await raceRegistry.setFallbackIdleSeconds(0);
      const raceCommands = new SupportCommandBus();
      const raceProject = "g-p-6a87fafd6d948191ab3338e485c07c39";
      const raceUrl = change === "reenrolled" ? url.replace("/c/", `/g/${raceProject}/c/`) : url;
      if (change === "reenrolled") await raceRegistry.setProjects([raceProject]);
      await raceRegistry.register(raceUrl, { checkForCompletion: true, activity: "idle" });
      await raceRegistry.scheduleNow(threadId);
      const previousFetch = globalThis.fetch;
      let release;
      let started;
      const gate = new Promise(resolve => { release = resolve; });
      const apiStarted = new Promise(resolve => { started = resolve; });
      globalThis.fetch = async () => {
        started();
        await gate;
        return new Response(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: decision }] }] }),
          { headers: { "content-type": "application/json" } });
      };
      const raceController = new RalphController({ registry: raceRegistry, commands: raceCommands, apiKey: "fixture-key",
        model: "fixture-model", auditLogPath: path.join(raceDirectory, "audit.log"), checkEveryMs: 60_000 });
      try {
        await raceController.tick();
        const inspect = await raceCommands.claim("chrome", ["ralph"], 1000, undefined, [raceUrl]);
        assert.equal(inspect.kind, "inspect_thread");
        raceCommands.complete({ commandId: inspect.id, browserId: "chrome", kind: inspect.kind, ok: true,
          result: { status: "idle", workedSeconds: 30 * 60 + 1, users: [{ id: "u1", text: "Finish the task" }],
            assistant: { id: "a1", synthetic: false, text: "Work remains" } } });
        await apiStarted;
        if (change === "reenrolled") {
          await raceRegistry.setProjects([]);
          assert.deepEqual(await raceRegistry.threads(), [], "project removal deletes its previous registration");
        }
        await raceRegistry.register(raceUrl, { checkForCompletion: change !== "disabled",
          ...(change === "running" ? { activity: "running", reactivate: true } : {}) });
        const changed = (await raceRegistry.threads())[0];
        release();
        const keepAlive = setTimeout(() => {}, 250);
        try {
          assert.equal(await raceCommands.claim("chrome", ["ralph"], 150, undefined, [raceUrl]), undefined,
            `${change} invalidates an in-flight ${decision} decision`);
        } finally { clearTimeout(keepAlive); }
        const after = (await raceRegistry.threads())[0];
        assert.equal(after.state, "active", "an obsolete COMPLETE cannot settle newer work");
        assert.equal(after.nextCheckAt, changed.nextCheckAt, "an obsolete check preserves the new timer");
      } finally {
        release(); raceController.close(); raceCommands.close(); globalThis.fetch = previousFetch;
      }
    }
  }

  const legacyDirectory = path.join(directory, "legacy-settlement");
  await mkdir(legacyDirectory);
  await writeFile(path.join(legacyDirectory, "ralph.json"), JSON.stringify({
    version: 2, projects: [], threads: [{ conversationUrl: url, threadId, state: "active", activity: "idle",
      manuallyRegistered: true, registeredAt: new Date().toISOString(), nextCheckAt: 0, settledAt: new Date().toISOString() }],
  }));
  const migratedRegistry = await RalphRegistry.open(legacyDirectory);
  assert.equal((await migratedRegistry.threads())[0].state, "complete", "legacy settled history cannot restart unsolicited work");
  assert.deepEqual(await migratedRegistry.due(), []);

  const capacityDirectory = path.join(directory, "capacity");
  await mkdir(capacityDirectory);
  const completedAt = new Date().toISOString();
  const retained = Array.from({ length: 2000 }, (_, index) => {
    const id = `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
    return { threadId: id, conversationUrl: `https://chatgpt.com/c/${id}?temporary-chat=true`,
      parentThreadId: "api:old", agentCreated: true, state: "complete", activity: "idle",
      registeredAt: completedAt, nextCheckAt: 0, mode: "normal", settledAt: completedAt };
  });
  delete retained[0].settledAt;
  delete retained[0].parentThreadId;
  retained[1].state = "active";
  retained[1].activity = "running";
  delete retained[1].settledAt;
  await writeFile(path.join(capacityDirectory, "ralph.json"), JSON.stringify({
    version: 2, projects: [], loopIntervalMs: 1800_000, threads: retained,
  }));
  const capacityRegistry = await RalphRegistry.open(capacityDirectory);
  assert.equal((await capacityRegistry.settings()).loopIntervalSeconds, 180,
    "the saved thirty-minute default migrates to three minutes on restart");
  assert.equal(await capacityRegistry.register(url, { agentCreated: true, parentThreadId: "api:new" }), "registered",
    "settled history cannot exhaust registration capacity");
  const remaining = await capacityRegistry.threads();
  assert.equal(remaining.length, 2);
  assert.ok(!remaining.some(thread => thread.threadId === retained[0].threadId), "completed history can be pruned when registration reaches capacity");
  assert.ok(remaining.some(thread => thread.threadId === retained[1].threadId), "running workers retain their registration");

  const startupCommands = new SupportCommandBus(undefined, undefined, undefined, async () => {
    launches++;
    await startupCommands.claim("startup-chrome-launch", ["ralph"], 0);
  });
  const startupRegistry = await RalphRegistry.open(path.join(directory, "startup"), 1);
  await startupRegistry.register(url, { manual: true });
  const controller = new RalphController({ registry: startupRegistry, commands: startupCommands,
    model: "unused", auditLogPath: path.join(directory, "audit.log"), checkEveryMs: 60_000 });
  try {
    const beforeStartup = launches;
    await new Promise(resolve => setTimeout(resolve, 5));
    await controller.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(launches, beforeStartup + 1, "scheduled RALPH checks start Chrome when no browser is connected");
    const check = await startupCommands.claim("restarted-chrome", ["ralph"], 0, undefined, []);
    assert.equal(check?.kind, "inspect_thread");
    startupCommands.complete({ commandId: check.id, browserId: "restarted-chrome", kind: check.kind,
      ok: true, result: { status: "running" } });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok((await startupRegistry.threads())[0].lastCheckedAt, "the restarted executor completes the scheduled check");
  } finally {
    controller.close();
    startupCommands.close();
  }
} finally {
  commands.close();
  await rm(directory, { recursive: true, force: true });
}

const source = await readFile("support-extension/service-worker.js", "utf8");
const panelBehaviors = [];
const config = { extensionToken: "x".repeat(32) };
for (const [key, route] of Object.entries({ bindUrl: "/thread-sync/bind", commandClaimUrl: "/chatgpt-support/commands/claim",
  commandResultUrl: "/chatgpt-support/commands/result", threadObserveUrl: "/chatgpt-support/threads/observe",
  ralphRegisterUrl: "/chatgpt-support/ralph/register" })) config[key] = `http://127.0.0.1:6002${route}`;
const storage = {};
const tabs = new Map([[7, { id: 7, windowId: 3, url, status: "complete" }]]);
const results = [];
const removals = [];
const creations = [];
let offline = false;
let pageFailure = false;
let dispatches = 0;
let reloads = 0;
let releaseInspection;
let holdTracking = false;
let releaseTracking;
const context = {
  URL, AbortSignal, AbortController, crypto: globalThis.crypto, Response, console, setTimeout, clearTimeout,
  importScripts() {}, LOCAL_CODEX_THREAD_SYNC: config,
  browser: {
    sidePanel: { async setPanelBehavior(options) { panelBehaviors.push(options); } },
    runtime: { id: "a".repeat(32), onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } },
    storage: { local: {
      async get(query) { return typeof query === "string" ? { [query]: storage[query] } : { ...query, threadSync: false, ...storage }; },
      async set(values) {
        if (holdTracking && Object.entries(values).some(([key, value]) => key.startsWith("closedThread:") && value === false)) {
          await new Promise(resolve => { releaseTracking = resolve; });
        }
        Object.assign(storage, values);
      },
      async remove(keys) { for (const key of [keys].flat()) delete storage[key]; },
    } },
    scripting: { async executeScript() {} },
    tabs: {
      async query() { return [...tabs.values()]; },
      async get(id) { if (!tabs.has(id)) throw new Error("No tab"); return tabs.get(id); },
      async create(properties) { creations.push(properties); const tab = { id: 8, status: "complete", ...properties }; tabs.set(tab.id, tab); return tab; },
      async reload() { reloads++; },
      async remove() { assert.fail("inspection must not close tabs"); },
      async sendMessage(id, { command }) {
        assert.ok(tabs.has(id));
        if (command.kind === "page_health") return { ok: true, result: { status: "ok" } };
        dispatches++;
        if (pageFailure) throw new Error("Timed out waiting for ChatGPT page automation.");
        if (releaseInspection) await new Promise(resolve => { releaseInspection = resolve; });
        return { ok: true, result: { status: "running" } };
      },
    },
  },
  async fetch(endpoint, options) {
    if (endpoint === config.commandResultUrl) results.push(JSON.parse(options.body));
    if (endpoint === config.ralphRegisterUrl) {
      if (offline) throw new Error("offline");
      const body = JSON.parse(options.body);
      if (body.settled || body.removed) removals.push(body);
    }
    return new Response(null, { status: 204 });
  },
};
vm.runInNewContext(source, context);
assert.deepEqual(panelBehaviors.map(value => value.openPanelOnActionClick), [true], "startup enables toolbar opening");
await new Promise(resolve => setImmediate(resolve));
context.getSettings = async () => ({ threadSync: false, automationExecutor: true, ralph: false });
const inspect = id => context.executeCommand({ id, feature: "ralph", kind: "inspect_thread", conversationUrl: url }, "existing");
pageFailure = true;
await inspect("timeout");
assert.equal(results.at(-1).result.status, "loading");
assert.equal(reloads, 1, "timeouts refresh once before deferring inspection");
pageFailure = false;
await inspect("recovered");
assert.equal(results.at(-1).result.status, "running");
assert.equal(creations.length, 0);
releaseInspection = true;
const first = inspect("same-command");
const duplicate = inspect("same-command");
await new Promise(resolve => setImmediate(resolve));
releaseInspection();
await Promise.all([first, duplicate]);
releaseInspection = undefined;
assert.equal(dispatches, 4, "a resumed command shares the existing inspection");
tabs.delete(7);
offline = true;
await assert.rejects(context.threadTabRemoved(7), /offline/);
assert.equal(storage["closedRalphTab:7"], url, "closure is retained while the server is offline");
offline = false;
await context.reportClosedThreadTabs();
assert.deepEqual(removals, [{ conversationUrl: url, removed: true }]);
assert.equal(storage["closedRalphTab:7"], undefined);
storage["threadPausePending:" + url] = url;
storage["threadPaused:" + url] = true;
offline = true;
await assert.rejects(context.syncAutomationPause(false, url), /offline/);
assert.equal(storage["threadPausePending:" + url], url, "failed manual pause remains queued");
assert.equal(storage["threadPaused:" + url], true);
offline = false;
await context.reportPendingThreadPauses();
assert.equal(storage["threadPausePending:" + url], undefined, "manual pause retries once the server returns");
delete storage["threadPaused:" + url];
await inspect("after-close");
assert.equal(creations.length, 0, "a stale RALPH check cannot reopen the closed tab");
await context.executeCommand({ id: "stale-prepare", feature: "threadPreparation", kind: "prepare_thread", conversationUrl: url }, "existing");
assert.equal(results.at(-1).ok, false);
assert.equal(creations.length, 0, "a queued preparation cannot reopen the closed tab");
await assert.rejects(context.acquireAutomationTab(url, false), /Open a Chrome window/);
tabs.set(9, { id: 9, windowId: 3, url: "https://example.com" });
await context.acquireAutomationTab(url, false);
assert.equal(creations[0].windowId, 3, "new tabs target an existing window explicitly");
await context.threadTabRemoved(8, { isWindowClosing: true });
assert.equal(storage["closedThread:" + url], true, "closing a window also settles its old idle threads");
tabs.delete(8);
await inspect("after-browser-close");
assert.equal(creations.length, 1, "a closed window does not reopen idle threads");
await inspect("reuse-reopened-thread");
assert.equal(creations.length, 1, "later inspections still respect closed tabs");
const raceUrl = "https://chatgpt.com/c/22222222-2222-4222-8222-222222222222";
tabs.set(10, { id: 10, windowId: 3, url: raceUrl, status: "complete" });
holdTracking = true;
const tracking = context.trackThreadTab(10, raceUrl);
await new Promise(resolve => setImmediate(resolve));
tabs.delete(10);
const removal = context.threadTabRemoved(10, { isWindowClosing: false });
await new Promise(resolve => setImmediate(resolve));
holdTracking = false;
releaseTracking();
await Promise.all([tracking, removal]);
assert.equal(removals.at(-1).conversationUrl, raceUrl, "closure during tracking still removes the registered thread");
assert.equal(storage["closedThread:" + raceUrl], true, "a late tracking write must not erase deliberate closure");
assert.equal(storage["ralphTab:10"], undefined, "late tracking must not restore a removed tab");
await context.executeCommand({ id: "closed-during-tracking", feature: "ralph", kind: "inspect_thread", conversationUrl: raceUrl }, "existing");
assert.equal(creations.length, 1, "a stale inspection cannot recreate the tab closed during tracking");
const temporaryUrl = url + "?temporary-chat=true";
await assert.rejects(context.acquireAutomationTab(temporaryUrl, false), /cannot be reopened/);
assert.equal(creations.length, 1, "a missing temporary worker cannot become a saved conversation");
tabs.set(11, { id: 11, windowId: 3, active: true, url, status: "complete" });
storage[`threadActivity:${url}`] = "idle";
await context.trackViewedThread(tabs.get(11));
const beforeLeaving = removals.length;
await context.reportClosedThreadTabs();
assert.equal(removals.length, beforeLeaving, "a viewed completion stays ready while its tab is active");
offline = true;
tabs.get(11).active = false;
tabs.set(12, { id: 12, windowId: 3, active: true, url: "https://example.com", status: "complete" });
await assert.rejects(context.trackViewedThread(tabs.get(12)), /offline/);
assert.equal(storage[`viewedCompletion:${url}`], true);
offline = false;
await context.reportClosedThreadTabs();
assert.deepEqual(removals.at(-1), { conversationUrl: url, settled: true }, "monitoring retries settlement after the server returns");
assert.equal(storage[`viewedCompletion:${url}`], undefined);
const beforeInvalidConfig = panelBehaviors.length;
assert.throws(() => vm.runInNewContext(source, { ...context, LOCAL_CODEX_THREAD_SYNC: { ...config, bindUrl: "https://example.com/" } }), /endpoint must/);
assert.equal(panelBehaviors.length, beforeInvalidConfig + 1, "toolbar opening config runs even when automation config is invalid");

const completionRegistrations = [];
const originalFetch = context.fetch;
context.fetch = async (endpoint, options) => {
  if (endpoint === config.ralphRegisterUrl) {
    completionRegistrations.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ status: "registered" }), { headers: { "content-type": "application/json" } });
  }
  return originalFetch(endpoint, options);
};
context.getSettings = async () => ({ threadSync: true, automationExecutor: false, errorRecovery: false, ralph: true });
await context.reactivateRalphConversation({ conversationUrl: url, activity: "idle", completed: true }, {
  id: "a".repeat(32), frameId: 0, tab: { id: 11 },
});
assert.equal(completionRegistrations.at(-1).checkForCompletion, true, "Helium's completion-check setting reaches registration");
assert.equal(completionRegistrations.at(-1).activity, "idle", "checking completion preserves the observed idle state");
context.getSettings = async () => ({ threadSync: true, automationExecutor: false, errorRecovery: false, ralph: false });
await context.reactivateRalphConversation({ conversationUrl: url, activity: "idle", completed: true }, {
  id: "a".repeat(32), frameId: 0, tab: { id: 11 },
});
assert.equal(completionRegistrations.at(-1).checkForCompletion, false, "disabling checks sends an explicit opt-out");
assert.equal(completionRegistrations.at(-1).manual, undefined, "automatic observations cannot create a manual mark");
const projectDirectory = await mkdtemp(path.join(os.tmpdir(), "ralph-project-toggle-"));
try {
  const projectRegistry = await RalphRegistry.open(projectDirectory);
  const projectId = "g-p-6a87fafd6d948191ab3338e485c07c39";
  const projectUrl = url.replace("/c/", `/g/${projectId}/c/`);
  await context.registerRalphConversation(projectUrl, { title: "Observed project task" });
  await projectRegistry.register(projectUrl, completionRegistrations.at(-1));
  await projectRegistry.setProjects([projectId]);
  await context.registerRalphConversation(projectUrl, { title: "Observed project task" });
  await projectRegistry.register(projectUrl, completionRegistrations.at(-1));
  assert.equal((await projectRegistry.due(Date.now() + 86400_000)).length, 1,
    "adding a project enrolls its observed chat while ordinary checks are off");
  assert.equal((await projectRegistry.threads())[0].manuallyRegistered, undefined,
    "automatic project enrollment cannot create a deliberate manual mark");
  await projectRegistry.setProjects([]);
  assert.deepEqual(await projectRegistry.threads(), [], "removing a project removes its automatic registrations");
  context.getSettings = async () => ({ threadSync: true, automationExecutor: false, ralph: true });
  await context.registerRalphConversation(url, { title: "Ordinary task" });
  await projectRegistry.register(url, completionRegistrations.at(-1));
  await projectRegistry.setProjects([projectId]);
  assert.equal((await projectRegistry.due(Date.now() + 86400_000)).length, 1,
    "changing project scope preserves ordinary setting-enrolled chats");
} finally { await rm(projectDirectory, { recursive: true, force: true }); }
console.log("RALPH lifecycle tests passed.");
