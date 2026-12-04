import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SubagentJobRegistry } from "../dist/subagent-jobs.js";
import { RalphRegistry, SupportCommandBus, registerChatGptAgents } from "../dist/chatgpt-support.js";

const directory = await mkdtemp(path.join(os.tmpdir(), "thread-tool-"));
const jobs = await SubagentJobRegistry.open(directory);
const registry = await RalphRegistry.open(directory);
const commands = new SupportCommandBus(undefined, 0, 0);
const handlers = new Map();
const definitions = new Map();
const ownerThreadId = randomUUID();
const ownerUrl = "https://chatgpt.com/c/" + ownerThreadId;
let boundWorkerId;
const bindings = {
  async binding({ sessionId }) {
    if (sessionId === "root") return { threadId: ownerThreadId, conversationUrl: ownerUrl };
    if (sessionId === "worker-bound" && boundWorkerId) return {
      threadId: boundWorkerId, conversationUrl: "https://chatgpt.com/c/" + boundWorkerId,
    };
    return undefined;
  },
};
const preparer = { markPrepared() {} };
registerChatGptAgents({ registerTool(name, def, handler) {
  definitions.set(name, def); handlers.set(name, handler);
} }, commands, bindings, jobs, registry, preparer, async () => {}, "test-owner");
const call = (args, id = randomUUID(), session = "root") =>
  handlers.get("thread")(args, { mcpReq: { id, _meta: { "openai/session": session } } });
const claim = () => commands.claim("browser", ["threadMessaging"], 1_000);
const deliver = (command, url) => commands.complete({
  commandId: command.id, browserId: "browser", kind: "send_message", ok: true,
  result: { status: "sent", conversationUrl: url },
});
const publish = async (jobId, result) => {
  const job = await jobs.job(jobId);
  await writeFile(job.resultPath + ".tmp", result);
  await rename(job.resultPath + ".tmp", job.resultPath);
  await jobs.collectReport(jobId);
};
try {
  assert.deepEqual([...handlers.keys()], ["thread"], "one thread surface");
  assert.deepEqual(definitions.get("thread").inputSchema.action.options,
    ["create", "delegate", "message", "inspect", "wait", "stop"]);

  const delegate = await call({ action: "delegate", message: "Inspect login and report evidence.", requestId: "one" });
  assert.equal(delegate.isError, undefined);
  const rootJobId = delegate.structuredContent.jobId;
  const unauthorizedInspect = await call({ action: "inspect", jobId: rootJobId }, randomUUID(), "other");
  assert.equal(unauthorizedInspect.isError, true, "cross-session inspection is denied");
  const unauthorizedStop = await call({ action: "stop", jobId: rootJobId }, randomUUID(), "other");
  assert.equal(unauthorizedStop.isError, true, "cross-session task cancellation is denied");
  const workerSend = await claim();
  assert.match(workerSend.message, /Outcome: passed/);
  assert.match(workerSend.message, /--parent-job-id/);
  const workerId = randomUUID();
  const workerUrl = "https://chatgpt.com/c/" + workerId;
  deliver(workerSend, workerUrl);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal((await jobs.job(rootJobId)).childThreadId, workerId);
  boundWorkerId = workerId;
  const unauthorizedUrlStop = await call({ action: "stop", targetUrl: workerUrl }, randomUUID(), "other");
  assert.equal(unauthorizedUrlStop.isError, true, "cross-session URL stopping is denied");
  const untracked = await call({ action: "create",
    message: "A worker must not create an untracked subtask" }, randomUUID(), "worker-bound");
  assert.equal(untracked.isError, true, "worker threads cannot bypass task ancestry via create");
  assert.match(untracked.content[0].text, /delegate tracked subtasks/);

  const reused = await call({ action: "delegate", message: "Inspect login and report evidence.", requestId: "one" });
  assert.equal(reused.structuredContent.jobId, rootJobId);
  assert.equal(reused.structuredContent.reused, true);
  assert.equal(await commands.claim("browser", ["threadMessaging"], 0), undefined, "no duplicate dispatch");
  const unboundChild = await call({ action: "delegate", message: "Cannot attach unbound session",
    parentJobId: rootJobId, requestId: "unbound" }, randomUUID(), "other");
  assert.equal(unboundChild.isError, true, "unbound MCP sessions cannot spoof parentage");
  const child = await call({ action: "delegate", message: "Independently verify input handling.",
    parentJobId: rootJobId, requestId: "child" }, randomUUID(), "worker-bound");
  assert.equal(child.isError, undefined);
  const childJobId = child.structuredContent.jobId;
  assert.equal((await jobs.job(childJobId)).parentThreadId, workerId);
  const forged = await call({ action: "delegate", parentJobId: rootJobId,
    message: "Try stealing a different worker's parentage", requestId: "forged" }, randomUUID(), "root");
  assert.equal(forged.isError, true, "a bound root cannot impersonate an existing worker");
  assert.match(forged.content[0].text, /bound worker conversation/);
  const childSend = await claim();
  const childId = randomUUID();
  deliver(childSend, "https://chatgpt.com/c/" + childId);
  await new Promise(resolve => setTimeout(resolve, 15));
  await assert.rejects(jobs.cancel(rootJobId), /active child tasks/,
    "all cancellation entrypoints honor pending descendants atomically");
  const parentStop = await call({ action: "stop", jobId: rootJobId });
  assert.equal(parentStop.isError, true);
  const parentStopEffect = await commands.claim("browser", ["threadMessaging"], 0);
  assert.equal(parentStopEffect, undefined,
    "a rejected parent stop must not stop its conversation before checking active children");
  const tooEarly = await jobs.complete(rootJobId, "Outcome: passed\nCannot finish with pending child").catch(e => e);
  assert.match(tooEarly.message, /active child tasks/);
  await publish(childJobId, "Outcome: failed\nA tested input failed.");
  const inspectedChild = await call({ action: "inspect", jobId: childJobId });
  assert.equal(inspectedChild.structuredContent.outcome, "failed");
  assert.equal(inspectedChild.structuredContent.state, "complete");
  assert.match(inspectedChild.structuredContent.result, /tested input failed/);
  const retryAfterChildCompletes = await call({ action: "delegate",
    message: "Independently verify input handling.", parentJobId: rootJobId,
    requestId: "child" }, randomUUID(), "worker-bound");
  assert.equal(retryAfterChildCompletes.structuredContent.jobId, childJobId,
    "an already delivered child remains idempotent after its own completion");
  await publish(rootJobId, "Outcome: blocked\nChild failed; author needs fix.");
  const waited = await call({ action: "wait", jobId: rootJobId, waitSeconds: 1 });
  assert.equal(waited.structuredContent.outcome, "blocked");
  const lateChild = await call({ action: "delegate",
    message: "Do not start after parent has completed", parentJobId: rootJobId,
    requestId: "late" }, randomUUID(), "worker-bound");
  assert.equal(lateChild.isError, true, "a completed parent cannot launch new children");
  const inferredLateChild = await call({ action: "delegate",
    message: "Cannot start through inferred worker identity after completion" }, randomUUID(), "worker-bound");
  assert.equal(inferredLateChild.isError, true,
    "implicit delegation checks completed ancestors, not only explicit parentJobId");
  const retryAfterParentCompletes = await call({ action: "delegate",
    message: "Independently verify input handling.", parentJobId: rootJobId,
    requestId: "child" }, randomUUID(), "worker-bound");
  assert.equal(retryAfterParentCompletes.structuredContent.jobId, childJobId,
    "reconnecting a previously completed child remains idempotent even after its parent completes");

  const stoppable = await call({ action: "delegate",
    message: "A stoppable worker", requestId: "stoppable" });
  const stoppableId = stoppable.structuredContent.jobId;
  const stoppableSend = await claim();
  const stoppableUrl = "https://chatgpt.com/c/" + randomUUID();
  deliver(stoppableSend, stoppableUrl);
  await new Promise(resolve => setTimeout(resolve, 15));
  const failedStop = call({ action: "stop", jobId: stoppableId });
  const failedStopCommand = await claim();
  assert.equal(failedStopCommand.kind, "stop_thread");
  commands.complete({ commandId: failedStopCommand.id, browserId: "browser",
    kind: "stop_thread", ok: false, error: "Browser refused the stop" });
  assert.equal((await failedStop).isError, true);
  assert.equal((await jobs.job(stoppableId)).state, "pending",
    "failed remote stopping must not mark local task cancelled");
  await assert.rejects(jobs.create({ threadId: new URL(stoppableUrl).pathname.split("/").at(-1),
    prompt: "Race a new child with a pending stop" }), /stopp/i,
    "stop admission prevents new descendants while a remote stop is unresolved");
  const retryStop = call({ action: "stop", jobId: stoppableId });
  const retryStopCommand = await claim();
  commands.complete({ commandId: retryStopCommand.id, browserId: "browser",
    kind: "stop_thread", ok: true, result: { status: "stopped", conversationUrl: stoppableUrl } });
  assert.equal((await retryStop).structuredContent.remoteStop, "acknowledged");
  assert.equal((await jobs.job(stoppableId)).state, "cancelled");
  const urlStopped = await call({ action: "delegate", message: "Stop using the conversation URL",
    requestId: "url-stop" });
  const urlStoppedId = urlStopped.structuredContent.jobId;
  const urlStoppedSend = await claim();
  const urlStoppedUrl = "https://chatgpt.com/c/" + randomUUID();
  deliver(urlStoppedSend, urlStoppedUrl);
  await new Promise(resolve => setTimeout(resolve, 15));
  const stopByUrl = call({ action: "stop", targetUrl: urlStoppedUrl });
  const stopByUrlCommand = await claim();
  commands.complete({ commandId: stopByUrlCommand.id, browserId: "browser", kind: "stop_thread",
    ok: true, result: { status: "stopped", conversationUrl: urlStoppedUrl } });
  assert.equal((await stopByUrl).isError, undefined);
  assert.equal((await jobs.job(urlStoppedId)).state, "cancelled",
    "stopping by URL settles the tracked task so recovery does not restart it");
  const message = call({ action: "message", targetUrl: ownerUrl, message: "Please inspect." }, "replay");
  const sent = await claim();
  assert.equal(sent.targetUrl, ownerUrl);
  deliver(sent, ownerUrl);
  assert.equal((await message).structuredContent.conversationUrl, ownerUrl);
  const replayed = await call({ action: "message", targetUrl: ownerUrl, message: "Please inspect." }, "replay");
  assert.equal(replayed.structuredContent.conversationUrl, ownerUrl);
  assert.equal(await commands.claim("browser", ["threadMessaging"], 0), undefined);

  const manual = call({ action: "create", message: "User requested a separate conversation." }, "create-one");
  const manualSend = await claim();
  assert.equal(manualSend.targetUrl, "https://chatgpt.com/");
  const manualUrl = "https://chatgpt.com/c/" + randomUUID();
  deliver(manualSend, manualUrl);
  assert.equal((await manual).isError, undefined);
  const manualRecord = (await registry.threads()).find(t => t.conversationUrl === manualUrl);
  assert.equal(manualRecord?.manuallyRegistered, true, "human-started conversations appear in Threads");
  assert.equal(manualRecord?.observedOnly, true, "manual thread creation does not silently enable continuation");
  const stopping = call({ action: "stop", targetUrl: manualUrl });
  const stopCommand = await claim();
  assert.equal(stopCommand.kind, "stop_thread");
  commands.complete({ commandId: stopCommand.id, browserId: "browser", kind: "stop_thread",
    ok: true, result: { status: "stopped", conversationUrl: manualUrl } });
  assert.equal((await stopping).structuredContent.status, "stopped");
  const invalid = await call({ action: "message", targetUrl: "https://chatgpt.com/project/test",
    message: "Bad destination." });
  assert.equal(invalid.isError, true);

  const unbound = await call({ action: "delegate", message: "Verify an unbound session survives restart.",
    requestId: "unbound-restart" }, randomUUID(), "unbound-root");
  assert.equal(unbound.isError, undefined);
  const unboundSend = await claim();
  const unboundWorkerId = randomUUID();
  deliver(unboundSend, "https://chatgpt.com/c/" + unboundWorkerId);
  await new Promise(resolve => setTimeout(resolve, 15));
  const restarted = await RalphRegistry.open(directory);
  const unboundThreads = await restarted.subagents("mcp:test-owner:unbound-root");
  assert.equal(unboundThreads.length, 1, "unbound MCP parent identities load after restart");
  assert.equal(unboundThreads[0].threadId, unboundWorkerId, "restart preserves the task's parent relationship");
  console.log("Thread tool passed: unified API, nested delegation, report outcome, waiting, lifecycle, and replay protection.");
} finally {
  commands.close();
  await jobs.close();
  await rm(directory, { recursive: true, force: true });
}
