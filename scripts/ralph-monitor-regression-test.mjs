import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  RalphController, RalphRegistry, SupportCommandBus, geminiAccountAliases, geminiExecutorAlias, parseJudgeVerdict, webJudgePrompt,
} from "../dist/chatgpt-support.js";
import { CONTINUE_MESSAGE, formatTranscript, parseTurnStatus } from "../dist/turn-status.js";

const caseName = process.argv[2];

async function testStorageFailureRecovery() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ralph-storage-recovery-"));
  const unavailable = `${directory}-unavailable`;
  const registry = await RalphRegistry.open(directory);
  const commands = new SupportCommandBus();
  const controller = new RalphController({ registry, commands, apiKey: "fixture-key", model: "fixture-model",
    auditLogPath: path.join(directory, "audit.log"), checkEveryMs: 60_000 });
  const url = "https://chatgpt.com/c/55555555-5555-4555-8555-555555555555";
  const threadId = url.split("/c/")[1];
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(" ")); };
  const until = async (predicate) => {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("Monitor did not finish the storage failure or recovery check");
  };
  try {
    await registry.register(url, { manual: true });
    await registry.scheduleNow(threadId);
    await rename(directory, unavailable);
    await controller.tick();
    const failed = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
    assert.equal(failed.kind, "inspect_thread");
    commands.complete({ commandId: failed.id, browserId: "chrome", kind: failed.kind, ok: false, error: "Inspection failed" });
    await until(() => errors.some(error => error.includes("ENOENT")));
    await rename(unavailable, directory);
    await controller.tick();
    const recovered = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
    assert.equal(recovered.kind, "inspect_thread", "a failed write must release the in-flight check for recovery");
    commands.complete({ commandId: recovered.id, browserId: "chrome", kind: recovered.kind, ok: true,
      result: { status: "running", workedSeconds: null, users: [], assistant: { synthetic: true, text: "" } } });
    await until(async () => (await registry.threads())[0].activity === "running");
    assert.equal((await (await RalphRegistry.open(directory)).threads())[0].activity, "running",
      "monitoring resumes persistent updates after storage returns");
  } finally {
    controller.close();
    commands.close();
    console.error = originalError;
    await rm(directory, { recursive: true, force: true });
    await rm(unavailable, { recursive: true, force: true });
  }
}

async function testInlineStreamFailureDetection() {
  let automationListener;
  const stopButton = {};
  let running = true;
  const editor = {};
  const assistantMessage = { textContent: "Stream disconnected." };
  const assistantTurn = {
    dataset: { turn: "assistant" },
    querySelectorAll(selector) {
      if (selector === '[data-message-author-role="assistant"]') return [assistantMessage];
      return [];
    },
  };
  const userTurn = { dataset: { turn: "user" }, querySelector: () => null };
  const newerUserTurn = { dataset: { turn: "user" }, querySelector: () => null };
  let turns = [userTurn, assistantTurn];
  const composer = {
    querySelector(selector) {
      if (selector === '#prompt-textarea[contenteditable="true"]') return editor;
      if (selector === 'button[data-testid="stop-button"]') return running ? stopButton : null;
      return null;
    },
  };
  const document = {
    title: "Interrupted task - ChatGPT",
    readyState: "complete",
    querySelector(selector) {
      if (selector === 'form[data-type="unified-composer"]') return composer;
      if (selector === 'section[data-turn="user"]') return turns.filter(turn => turn.dataset.turn === "user").at(-1);
      if (selector.includes('button[data-testid="stop-button"]')) return running ? stopButton : null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'section[data-turn="user"]') return turns.filter(turn => turn.dataset.turn === "user");
      if (selector === 'section[data-turn="assistant"]') return turns.filter(turn => turn.dataset.turn === "assistant");
      if (selector === 'section[data-turn]') return turns;
      return [];
    },
  };
  const browser = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: { addListener(fn) { automationListener = fn; } },
    },
  };
  vm.runInNewContext(await readFile("support-extension/content-script.js", "utf8"), {
    window: { addEventListener() {} },
    location: new URL("https://chatgpt.com/c/11111111-1111-4111-8111-111111111111"),
    document,
    browser,
    setTimeout,
    clearTimeout,
  });
  const result = await new Promise(resolve => automationListener({
    type: "local-codex-support/automation-v1",
    command: { kind: "page_health" },
  }, {}, resolve));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.result.status, "recoverable_error",
    "an inline stream failure with Stop still visible must trigger recovery instead of looking like a healthy running turn");
  running = false;
  const stoppedResult = await new Promise(resolve => automationListener({
    type: "local-codex-support/automation-v1",
    command: { kind: "page_health" },
  }, {}, resolve));
  assert.equal(stoppedResult.result.status, "recoverable_error",
    "the same terminal stream failure must still trigger recovery when ChatGPT drops Stop by itself");
  turns = [userTurn, assistantTurn, newerUserTurn];
  running = true;
  const newTurnResult = await new Promise(resolve => automationListener({
    type: "local-codex-support/automation-v1",
    command: { kind: "page_health" },
  }, {}, resolve));
  assert.equal(newTurnResult.result.status, "ok",
    "a terminal error from an older assistant turn must not stop a newer run before its assistant output appears");
}

async function testIdleCompletionClassification() {
  for (const workedSeconds of [null, 60, 1800, 1801]) {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ralph-monitor-regression-"));
    const registry = await RalphRegistry.open(directory, 1);
    await registry.setFallbackIdleSeconds(0);
    const commands = new SupportCommandBus();
    const previousFetch = globalThis.fetch;
    let apiCalls = 0;
    globalThis.fetch = async () => {
      apiCalls += 1;
      return new Response(JSON.stringify({ output: [{ content: [{ type: "output_text", text: "CONTINUE" }] }] }),
        { headers: { "content-type": "application/json" } });
    };
    const controller = new RalphController({ registry, commands, apiKey: "fixture-key", model: "fixture-model",
      auditLogPath: path.join(directory, "audit.log"), checkEveryMs: 60_000 });
    try {
      const url = "https://chatgpt.com/c/22222222-2222-4222-8222-222222222222";
      const threadId = url.split("/c/")[1];
      await registry.register(url, { manual: true });
      await registry.scheduleNow(threadId);
      await controller.tick();
      const inspect = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
      assert.equal(inspect.kind, "inspect_thread");
      commands.complete({ commandId: inspect.id, browserId: "chrome", kind: inspect.kind, ok: true, result: {
        status: "idle", workedSeconds,
        users: [{ id: "u1", text: "Finish the task." }],
        assistant: { id: "a1", synthetic: false, text: "I stopped before finishing the task." },
      } });
      await new Promise(resolve => setTimeout(resolve, 25));
      if (workedSeconds === null || workedSeconds <= 1800) {
        assert.equal(apiCalls, 0, "only final responses above 30 minutes reach the inspector");
        assert.equal(await commands.claim("chrome", ["ralph"], 0), undefined, "short final responses receive no unsolicited continuation");
        continue;
      }
      assert.equal(apiCalls, 1, "a final response above 30 minutes reaches the inspector");
      const send = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
      assert.equal(send.kind, "send_message", "an unfinished idle turn receives a continuation");
      assert.equal(send.message, CONTINUE_MESSAGE);
      commands.complete({ commandId: send.id, browserId: "chrome", kind: send.kind, ok: true,
        result: { status: "sent", conversationUrl: url } });
      // Wait for the continuation to persist before teardown removes the store.
      const deadline = Date.now() + 2_000;
      let saved;
      while (Date.now() < deadline) {
        saved = (await registry.threads()).find(thread => thread.threadId === threadId);
        if (saved?.lastContinuationAt) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(saved?.lastContinuationAt, "a successful continuation is persisted");
      assert.equal(await registry.isActive(threadId), true, "unfinished work stays monitored");
    } finally {
      controller.close();
      commands.close();
      globalThis.fetch = previousFetch;
      await rm(directory, { recursive: true, force: true });
    }
  }
}

async function testMissingFinalResponseContinues() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ralph-monitor-regression-"));
  const registry = await RalphRegistry.open(directory, 1);
  const commands = new SupportCommandBus();
  const previousFetch = globalThis.fetch;
  let apiCalls = 0;
  globalThis.fetch = async () => { apiCalls += 1; throw new Error("Synthetic stopped turns must continue without classification."); };
  const controller = new RalphController({ registry, commands, apiKey: "fixture-key", model: "fixture-model",
    auditLogPath: path.join(directory, "audit.log"), checkEveryMs: 60_000 });
  try {
    const url = "https://chatgpt.com/c/33333333-3333-4333-8333-333333333333";
    const threadId = url.split("/c/")[1];
    await registry.register(url, { manual: true });
    await registry.scheduleNow(threadId);
    await controller.tick();
    const inspect = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
    commands.complete({ commandId: inspect.id, browserId: "chrome", kind: inspect.kind, ok: true, result: {
      status: "idle", workedSeconds: null,
      users: [{ id: "u1", text: "Finish the task." }],
      assistant: { synthetic: true, text: "[Thread stopped before a final assistant response was produced.]" },
    } });
    const send = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
    assert.equal(send.kind, "send_message");
    assert.equal(send.message, CONTINUE_MESSAGE);
    assert.equal(apiCalls, 0, "a stopped turn without a final response continues without calling the classifier");
    commands.complete({ commandId: send.id, browserId: "chrome", kind: send.kind, ok: true,
      result: { status: "sent", conversationUrl: url } });
    await new Promise(resolve => setTimeout(resolve, 10));
  } finally {
    controller.close();
    commands.close();
    globalThis.fetch = previousFetch;
    await rm(directory, { recursive: true, force: true });
  }
}

async function testImageOnlyResponseCompletes() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ralph-monitor-regression-"));
  const registry = await RalphRegistry.open(directory, 1);
  const commands = new SupportCommandBus();
  const previousFetch = globalThis.fetch;
  let apiCalls = 0;
  globalThis.fetch = async () => { apiCalls += 1; throw new Error("An image-only response must complete without classification."); };
  const controller = new RalphController({ registry, commands, apiKey: "fixture-key", model: "fixture-model",
    auditLogPath: path.join(directory, "audit.log"), checkEveryMs: 60_000 });
  try {
    const url = "https://chatgpt.com/c/44444444-4444-4444-8444-444444444444";
    const threadId = url.split("/c/")[1];
    await registry.register(url, { manual: true });
    await registry.scheduleNow(threadId);
    await controller.tick();
    const inspect = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
    commands.complete({ commandId: inspect.id, browserId: "chrome", kind: inspect.kind, ok: true, result: {
      status: "idle", workedSeconds: null,
      users: [{ id: "u1", text: "Generate an image of a lighthouse." }],
      assistant: { synthetic: true, hasMedia: true, text: "[Thread stopped before a final assistant response was produced.]" },
    } });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(await commands.claim("chrome", ["ralph"], 0), undefined, "a generated image never receives a Continue message");
    assert.equal(apiCalls, 0);
    assert.equal(await registry.isActive(threadId), false, "an image-only final response completes the thread");
  } finally {
    controller.close();
    commands.close();
    globalThis.fetch = previousFetch;
    await rm(directory, { recursive: true, force: true });
  }
}

function testTurnStatusParsing() {
  assert.equal(parseTurnStatus("Done.\nRALPH_STATUS: COMPLETE"), "COMPLETE");
  assert.equal(parseTurnStatus("Hit the limit.\n\n**RALPH_STATUS: CONTINUE**  "), "CONTINUE", "bold markdown is accepted");
  assert.equal(parseTurnStatus("Waiting.\n`RALPH_STATUS: WAIT_CI`"), "WAIT_CI", "inline code is accepted");
  assert.equal(parseTurnStatus("Need a login.\nralph_status: blocked."), "BLOCKED", "case and a trailing period are tolerated");
  assert.equal(parseTurnStatus("Summary\nRALPH_STATUS: CONTINUE\nCopy code"), "CONTINUE", "chat UI controls after the line are ignored");
  assert.equal(parseTurnStatus("I will end with RALPH_STATUS: CONTINUE when needed.\nAll done here."), undefined,
    "a quoted status earlier in the reply is not a status");
  assert.equal(parseTurnStatus("RALPH_STATUS: CONTINUE because more work remains"), undefined, "the line must be only the status");
  assert.equal(parseTurnStatus(""), undefined);
  // Observed live: Gemini ended a turn with the bare word instead of the full line.
  assert.equal(parseTurnStatus("Step 1 done.\n\nCONTINUE"), "CONTINUE", "a bare capitalized status word is accepted");
  assert.equal(parseTurnStatus("All set.\n**COMPLETE**"), "COMPLETE");
  assert.equal(parseTurnStatus("The migration is now\nComplete."), undefined, "an ordinary closing word is not a status");
  assert.equal(parseTurnStatus("Shall I continue?"), undefined);
  const long = formatTranscript([
    { role: "user", text: "ORIGINAL REQUEST" },
    ...Array.from({ length: 50 }, (_, index) => ({ role: index % 2 ? "user" : "assistant", text: `message ${index} `.repeat(200) })),
    { role: "assistant", text: "FINAL REPLY" },
  ], 20_000);
  assert.ok(long.length <= 20_000, "the transcript respects its size limit");
  assert.ok(long.startsWith("USER:\nORIGINAL REQUEST"), "the original request is always kept");
  assert.ok(long.endsWith("ASSISTANT:\nFINAL REPLY"), "the final reply is always kept");
  assert.match(long, /earlier messages omitted/);

  // Found by a Gemini council review of this module.
  assert.equal(parseTurnStatus("Done.\n**RALPH_STATUS**: COMPLETE"), "COMPLETE", "emphasis around the key alone is accepted");
  assert.equal(parseTurnStatus("Done.\n`RALPH_STATUS`: `CONTINUE`"), "CONTINUE");
  assert.equal(parseTurnStatus("Done.\n```\nRALPH_STATUS: COMPLETE\n```"), "COMPLETE", "a closing code fence is ignored");
  const pair = formatTranscript([
    { role: "user", text: `ORIGINAL ${"request ".repeat(2_000)}` },
    { role: "assistant", text: `${"reply ".repeat(2_000)}FINAL` },
  ], 4_000);
  assert.ok(pair.length <= 4_000);
  assert.ok(pair.startsWith("USER:\nORIGINAL"), "a two-message transcript still keeps the original request");
  assert.ok(pair.endsWith("FINAL"), "and the end of the latest reply");
  for (const limit of [0, 1, 50, 133]) {
    const tiny = formatTranscript([
      { role: "user", text: "first ".repeat(50) },
      { role: "assistant", text: "middle ".repeat(50) },
      { role: "assistant", text: "last ".repeat(50) },
    ], limit);
    assert.ok(tiny.length <= limit, `a ${limit}-character limit is never exceeded`);
  }
}

async function withController(name, run, { url: fixtureUrl, intervalMs = 1 } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), `ralph-${name}-`));
  const registry = await RalphRegistry.open(directory, intervalMs);
  const commands = new SupportCommandBus();
  const previousFetch = globalThis.fetch;
  const judgeRequests = [];
  let judgeAnswer = "CONTINUE";
  globalThis.fetch = async (_url, init) => {
    judgeRequests.push(JSON.parse(init.body));
    if (judgeAnswer === "FAIL") {
      return new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "No credits in this fixture." } }),
        { status: 429, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ output: [{ content: [{ type: "output_text", text: judgeAnswer }] }] }),
      { headers: { "content-type": "application/json" } });
  };
  const controller = new RalphController({ registry, commands, apiKey: "fixture-key", model: "fixture-model",
    auditLogPath: path.join(directory, "audit.log"), checkEveryMs: 60_000 });
  const url = fixtureUrl ?? "https://gemini.google.com/u/1/app/abc123def4567890";
  try {
    await registry.register(url, { manual: true, checkForCompletion: true });
    const threadId = (await registry.threads())[0].threadId;
    const inspectWith = async (outcome) => {
      await registry.scheduleNow(threadId);
      await controller.tick();
      const inspect = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
      assert.equal(inspect.kind, "inspect_thread");
      commands.complete({ commandId: inspect.id, browserId: "chrome", kind: inspect.kind, ...outcome });
      await new Promise(resolve => setTimeout(resolve, 40));
    };
    const inspectOnce = (result) => inspectWith({ ok: true, result });
    const inspectFail = (error) => inspectWith({ ok: false, error });
    await run({ registry, commands, url, threadId, inspectOnce, inspectFail, judgeRequests, setJudgeAnswer: (value) => { judgeAnswer = value; } });
  } finally {
    controller.close();
    commands.close();
    globalThis.fetch = previousFetch;
    await rm(directory, { recursive: true, force: true });
  }
}

const idleTurn = (text, extra = {}) => ({ status: "idle", workedSeconds: null,
  users: [{ id: "u1", text: "Build the feature and test it." }],
  assistant: { id: "a1", synthetic: false, text }, ...extra });

async function testStatusLineRouting() {
  await withController("status-continue", async ({ commands, url, threadId, registry, inspectOnce, judgeRequests }) => {
    await inspectOnce(idleTurn("Implemented half; tool-call limit reached.\nRALPH_STATUS: CONTINUE"));
    const send = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
    assert.equal(send?.kind, "send_message", "CONTINUE is resumed immediately, without waiting for the fallback delay");
    assert.equal(send.message, CONTINUE_MESSAGE);
    assert.equal(send.stopBeforeSend, true, "Gemini threads stop any active run before Continue is sent");
    commands.complete({ commandId: send.id, browserId: "chrome", kind: send.kind, ok: true, result: { status: "sent", conversationUrl: url } });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(judgeRequests.length, 0, "a status line never calls the judge");
    assert.equal(await registry.isActive(threadId), true);
    await inspectOnce(idleTurn("Implemented half; tool-call limit reached.\nRALPH_STATUS: CONTINUE"));
    assert.equal(await commands.claim("chrome", ["ralph"], 0), undefined, "the same CONTINUE turn is never resumed twice");
  });
  for (const status of ["COMPLETE", "BLOCKED"]) {
    await withController(`status-${status}`, async ({ commands, threadId, registry, inspectOnce, judgeRequests }) => {
      await inspectOnce(idleTurn(`Finished.\nRALPH_STATUS: ${status}`));
      assert.equal(await commands.claim("chrome", ["ralph"], 0), undefined, `${status} sends nothing`);
      assert.equal(judgeRequests.length, 0);
      assert.equal(await registry.isActive(threadId), false, `${status} stops monitoring`);
    });
  }
}

async function testFallbackJudgeWaitsForIdle() {
  await withController("fallback", async ({ commands, url, registry, inspectOnce, judgeRequests }) => {
    assert.equal((await registry.settings()).fallbackIdleSeconds, 600, "the default fallback delay is ten minutes");
    const unmarked = idleTurn("I ran out of tool calls partway through the tests.", {
      transcript: [
        { role: "user", text: "Build the feature and test it." },
        { role: "assistant", text: "Starting with the data model." },
        { role: "user", text: "Also update the docs." },
        { role: "assistant", text: "I ran out of tool calls partway through the tests." },
      ],
    });
    const before = Date.now();
    await inspectOnce(unmarked);
    assert.equal(judgeRequests.length, 0, "an unmarked turn is not judged before the fallback delay");
    assert.equal(await commands.claim("chrome", ["ralph"], 0), undefined);
    const waiting = (await registry.threads())[0];
    assert.ok(waiting.nextCheckAt >= before + 599_000, "the next check waits for the fallback delay");
    await registry.setFallbackIdleSeconds(1);
    await new Promise(resolve => setTimeout(resolve, 1_100));
    await inspectOnce(unmarked);
    assert.equal(judgeRequests.length, 0, "the delay already recorded for this turn is kept when the setting changes");
    // A new unmarked turn uses the new delay.
    const next = idleTurn("I ran out of tool calls partway through the docs.", {
      transcript: [...unmarked.transcript.slice(0, 3), { role: "assistant", text: "I ran out of tool calls partway through the docs." }],
    });
    await inspectOnce(next);
    assert.equal(judgeRequests.length, 0, "a new unmarked turn starts its own wait");
    await new Promise(resolve => setTimeout(resolve, 1_100));
    await inspectOnce(next);
    assert.equal(judgeRequests.length, 1, "the judge runs once the unmarked turn has stayed idle");
    const transcript = judgeRequests[0].input[1].content[0].text;
    assert.match(transcript, /Starting with the data model[\s\S]*Also update the docs[\s\S]*ran out of tool calls partway through the docs/,
      "the judge receives the whole conversation in order, including earlier assistant replies");
    const send = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
    assert.equal(send?.message, CONTINUE_MESSAGE, "a CONTINUE verdict sends Continue");
    commands.complete({ commandId: send.id, browserId: "chrome", kind: send.kind, ok: true, result: { status: "sent", conversationUrl: url } });
    await new Promise(resolve => setTimeout(resolve, 20));
    await inspectOnce(next);
    assert.equal(judgeRequests.length, 1, "a turn that already received Continue is not judged again");
  });
  await withController("fallback-complete", async ({ commands, registry, threadId, inspectOnce, judgeRequests, setJudgeAnswer }) => {
    await registry.setFallbackIdleSeconds(0);
    setJudgeAnswer("COMPLETE");
    await inspectOnce(idleTurn("Which database should I use, Postgres or SQLite?"));
    assert.equal(judgeRequests.length, 1);
    assert.equal(await commands.claim("chrome", ["ralph"], 0), undefined, "a COMPLETE verdict sends nothing");
    assert.equal(await registry.isActive(threadId), false);
  });
}

async function testWebJudgeFallback() {
  assert.equal(parseJudgeVerdict("COMPLETE"), "COMPLETE");
  assert.equal(parseJudgeVerdict("**CONTINUE**."), "CONTINUE");
  assert.equal(parseJudgeVerdict("Thinking...\n\nCOMPLETE"), "COMPLETE");
  assert.equal(parseJudgeVerdict("I am not sure."), undefined);
  assert.match(webJudgePrompt("USER:\nHi"), /Do not use any tools[\s\S]*USER:\nHi[\s\S]*exactly one word: CONTINUE or COMPLETE/);
  for (const verdict of ["COMPLETE", "CONTINUE"]) {
    await withController(`web-judge-${verdict}`, async ({ commands, url, threadId, registry, inspectOnce, judgeRequests, setJudgeAnswer }) => {
      await registry.setFallbackIdleSeconds(0);
      setJudgeAnswer("FAIL");
      await inspectOnce(idleTurn("I stopped partway; nothing says whether I am done."));
      assert.equal(judgeRequests.length, 1, "the API judge is tried first");
      const judgeChat = await commands.claim("chrome", ["threadMessaging"], 1000);
      assert.equal(judgeChat?.kind, "send_message", "an API failure asks a temporary ChatGPT chat instead");
      assert.equal(judgeChat.temporary, true);
      assert.equal(judgeChat.connectorName, undefined);
      assert.match(judgeChat.message, /Build the feature and test it\./);
      const judgeUrl = "https://chatgpt.com/c/77777777-7777-4777-8777-777777777777?temporary-chat=true";
      commands.complete({ commandId: judgeChat.id, browserId: "chrome", kind: "send_message", ok: true,
        result: { status: "sent", conversationUrl: judgeUrl } });
      const judgeRead = await commands.claim("chrome", ["threadMessaging"], 10_000);
      assert.equal(judgeRead?.kind, "inspect_thread");
      assert.equal(judgeRead.conversationUrl, judgeUrl);
      commands.complete({ commandId: judgeRead.id, browserId: "chrome", kind: "inspect_thread", ok: true, result: {
        status: "idle", workedSeconds: null, users: [{ id: "j1", text: "judge prompt" }],
        assistant: { id: "j2", synthetic: false, text: verdict },
      } });
      await new Promise(resolve => setTimeout(resolve, 40));
      if (verdict === "COMPLETE") {
        assert.equal(await registry.isActive(threadId), false, "a COMPLETE web verdict stops monitoring");
        assert.equal(await commands.claim("chrome", ["ralph"], 0), undefined);
      } else {
        const resume = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
        assert.equal(resume?.kind, "send_message", "a CONTINUE web verdict resumes the agent");
        assert.equal(resume.message, CONTINUE_MESSAGE);
        commands.complete({ commandId: resume.id, browserId: "chrome", kind: "send_message", ok: true,
          result: { status: "sent", conversationUrl: url } });
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    });
  }
}

async function testGeminiAccountAlias() {
  const aliases = geminiAccountAliases("1:0, 6:4,2:8, junk");
  assert.deepEqual([...aliases], [[1, 0], [6, 4], [2, 8]]);
  assert.equal(geminiExecutorAlias("https://gemini.google.com/u/2/app/abc123def4567890", aliases),
    "https://gemini.google.com/u/8/app/abc123def4567890");
  assert.equal(geminiExecutorAlias("https://gemini.google.com/u/4/app/abc123def4567890", aliases), undefined, "unmapped accounts stay");
  assert.equal(geminiExecutorAlias("https://gemini.google.com/app/abc123def4567890", aliases), undefined);
  assert.equal(geminiExecutorAlias("https://chatgpt.com/u/1/c/x", aliases), undefined);

  const previous = process.env.GEMINI_ACCOUNT_ALIASES;
  process.env.GEMINI_ACCOUNT_ALIASES = "1:0";
  try {
    await withController("gemini-alias", async ({ commands, url, threadId, registry }) => {
      const aliasUrl = url.replace("/u/1/", "/u/0/");
      await registry.scheduleNow(threadId);
      const controller = new RalphController({ registry, commands, apiKey: "fixture-key", model: "fixture-model",
        auditLogPath: path.join(os.tmpdir(), `ralph-alias-${Date.now()}.log`), checkEveryMs: 60_000 });
      try {
        await controller.tick();
        const first = await commands.claim("chrome", ["ralph"], 1000);
        assert.equal(first.conversationUrl, url);
        commands.complete({ commandId: first.id, browserId: "chrome", kind: "inspect_thread", ok: false,
          error: "CHATGPT_THREAD_INACCESSIBLE: Gemini redirected away from this saved conversation." });
        const second = await commands.claim("chrome", ["ralph"], 1000);
        assert.equal(second?.conversationUrl, aliasUrl, "a conversation from another browser is retried under the mapped account");
        commands.complete({ commandId: second.id, browserId: "chrome", kind: "inspect_thread", ok: true,
          result: idleTurn("Half done.\nRALPH_STATUS: CONTINUE") });
        const resume = await commands.claim("chrome", ["ralph"], 1000);
        assert.equal(resume?.kind, "send_message");
        assert.equal(resume.targetUrl, aliasUrl, "Continue goes to the conversation the automation browser can open");
        commands.complete({ commandId: resume.id, browserId: "chrome", kind: "send_message", ok: true,
          result: { status: "sent", conversationUrl: aliasUrl } });
        await new Promise(resolve => setTimeout(resolve, 40));
        const saved = (await registry.threads()).find(thread => thread.threadId === threadId);
        assert.equal(saved.executorUrl, aliasUrl, "the working URL is remembered");
        await registry.register(url, { checkForCompletion: true });
        assert.equal((await registry.threads()).find(thread => thread.threadId === threadId).executorUrl, aliasUrl,
          "a later registration from the other browser does not erase it");
      } finally {
        controller.close();
      }
    });
  } finally {
    if (previous === undefined) delete process.env.GEMINI_ACCOUNT_ALIASES;
    else process.env.GEMINI_ACCOUNT_ALIASES = previous;
  }
}

async function testSendsSkipBackgroundWork() {
  const commands = new SupportCommandBus();
  try {
    const background = [1, 2, 3].map(index => commands.execute({ feature: "ralph", kind: "inspect_thread",
      conversationUrl: `https://chatgpt.com/c/8888888${index}-8888-4888-8888-888888888888` }, 2_000));
    const stop = commands.execute({ feature: "threadMessaging", kind: "stop_thread",
      targetUrl: "https://chatgpt.com/c/99999999-9999-4999-8999-999999999999" }, 2_000);
    const later = [4, 5].map(index => commands.execute({ feature: "ralph", kind: "inspect_thread",
      conversationUrl: `https://chatgpt.com/c/8888888${index}-8888-4888-8888-888888888888` }, 2_000));
    const send = commands.execute({ feature: "threadMessaging", kind: "send_message", targetUrl: "https://chatgpt.com/",
      temporary: true, message: "Urgent task" }, 2_000);
    for (const pending of [...background, stop, ...later, send]) pending.catch(() => undefined);
    await new Promise(resolve => setImmediate(resolve));
    const order = [];
    for (let index = 0; index < 7; index += 1) {
      const command = await commands.claim("chrome", ["ralph", "threadMessaging"], 0);
      assert.ok(command, `command ${index + 1} is claimable`);
      order.push(command.kind === "send_message" ? "send" : command.kind === "stop_thread" ? "stop" : "inspect");
      const result = command.kind === "send_message"
        ? { status: "sent", conversationUrl: "https://chatgpt.com/c/12121212-1212-4121-8121-121212121212" }
        : command.kind === "stop_thread" ? { status: "idle", conversationUrl: command.targetUrl } : { status: "running" };
      commands.complete({ commandId: command.id, browserId: "chrome", kind: command.kind, ok: true, result });
    }
    assert.deepEqual(order, ["inspect", "inspect", "inspect", "stop", "send", "inspect", "inspect"],
      "a send waits for earlier interactive commands but skips queued background inspections");
  } finally {
    commands.close();
  }
}

/** Moves Date.now forward between checks; real timers keep running so the command bus still works. */
function withClock() {
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  return { advance: (ms) => { offset += ms; }, restore: () => { Date.now = realNow; } };
}

const thread0 = async (registry) => (await registry.threads())[0];
const MINUTE = 60_000;

async function testAutoSettleUnreachable() {
  const clock = withClock();
  try {
    await withController("settle-loading", async ({ registry, inspectOnce }) => {
      const loading = { status: "loading" };
      await inspectOnce(loading);
      let thread = await thread0(registry);
      assert.equal(thread.state, "active");
      assert.equal(thread.misses, 1);
      assert.equal(thread.lastError, undefined, "one slow load is not reported as a problem");
      const firstDelay = thread.nextCheckAt - Date.now();
      clock.advance(10 * MINUTE);
      await inspectOnce(loading);
      thread = await thread0(registry);
      assert.match(thread.lastError, /did not finish loading on the last 2 checks/);
      assert.ok(thread.nextCheckAt - Date.now() > firstDelay * 1.5, "each miss waits longer than the last instead of reopening the tab every interval");
      for (let index = 0; index < 3; index += 1) {
        clock.advance(10 * MINUTE);
        await inspectOnce(loading);
      }
      assert.equal((await thread0(registry)).state, "active", "five misses in 40 minutes is not enough to give up");
      clock.advance(30 * MINUTE);
      await inspectOnce(loading);
      thread = await thread0(registry);
      assert.equal(thread.state, "complete", "six misses over more than an hour settle the thread");
      assert.equal(thread.settledKind, "unreachable");
      assert.match(thread.settledReason, /did not finish loading on 6 checks in a row over/);
      assert.equal(thread.lastError, undefined, "a settled thread does not show as retrying");
      // Reopening starts over.
      await registry.recordActive(thread.threadId);
      thread = await thread0(registry);
      assert.equal(thread.state, "active");
      assert.equal(thread.settledKind, undefined);
      assert.equal(thread.misses, undefined);
    }, { intervalMs: 3 * MINUTE });
    await withController("settle-recovers", async ({ registry, inspectOnce }) => {
      await inspectOnce({ status: "loading" });
      await inspectOnce({ status: "loading" });
      assert.equal((await thread0(registry)).misses, 2);
      await inspectOnce({ status: "running", workedSeconds: null, users: [], assistant: { synthetic: true, text: "" } });
      const thread = await thread0(registry);
      assert.equal(thread.misses, undefined, "a readable check clears the miss count");
      assert.equal(thread.lastError, undefined);
    });
    await withController("settle-inaccessible", async ({ registry, inspectFail }) => {
      const error = "CHATGPT_THREAD_INACCESSIBLE: Gemini redirected away from the saved conversation.";
      const warn = console.warn;
      console.warn = () => {};
      try {
        await inspectFail(error);
        assert.equal((await thread0(registry)).state, "active");
        await inspectFail(error);
      } finally {
        console.warn = warn;
      }
      const thread = await thread0(registry);
      assert.equal(thread.state, "complete", "a chat the automation account cannot open is settled on the second try");
      assert.equal(thread.settledKind, "unreachable");
      assert.match(thread.settledReason, /cannot open this chat[\s\S]*Last error: CHATGPT_THREAD_INACCESSIBLE/);
    });
  } finally {
    clock.restore();
  }
}

async function testAutoSettleContinueLoops() {
  const sendAndFinish = async (commands, url) => {
    const send = await commands.claim("chrome", ["ralph"], 1000, undefined, [url]);
    assert.equal(send?.kind, "send_message");
    commands.complete({ commandId: send.id, browserId: "chrome", kind: send.kind, ok: true, result: { status: "sent", conversationUrl: url } });
    await new Promise(resolve => setTimeout(resolve, 20));
    return send;
  };
  const afterContinue = (text, id) => ({ status: "idle", workedSeconds: null,
    users: [{ id: "u1", text: "Build the feature." }, { id, text: CONTINUE_MESSAGE }],
    assistant: { id: `a-${id}`, synthetic: false, text } });

  await withController("settle-repeat", async ({ commands, url, registry, inspectOnce }) => {
    const reply = "Still working on the parser.\nRALPH_STATUS: CONTINUE";
    await inspectOnce(idleTurn(reply));
    await sendAndFinish(commands, url);
    assert.equal((await thread0(registry)).autoContinues, 1);
    await inspectOnce(afterContinue(reply, "c1"));
    await sendAndFinish(commands, url);
    assert.equal((await thread0(registry)).repeatedReplies, 1, "one identical reply still gets another Continue");
    await inspectOnce(afterContinue(reply, "c2"));
    assert.equal(await commands.claim("chrome", ["ralph"], 0), undefined, "a second identical reply sends nothing");
    const thread = await thread0(registry);
    assert.equal(thread.state, "complete");
    assert.equal(thread.settledKind, "stalled");
    assert.match(thread.settledReason, /same reply to Continue 2 times/);
  });

  await withController("settle-human-resets", async ({ commands, url, registry, inspectOnce }) => {
    await inspectOnce(idleTurn("Part one done.\nRALPH_STATUS: CONTINUE"));
    await sendAndFinish(commands, url);
    await inspectOnce(afterContinue("Part two done.\nRALPH_STATUS: CONTINUE", "c1"));
    await sendAndFinish(commands, url);
    assert.equal((await thread0(registry)).autoContinues, 2);
    await inspectOnce({ ...idleTurn("Part three done.\nRALPH_STATUS: CONTINUE"),
      users: [{ id: "u1", text: "Build the feature." }, { id: "c1", text: CONTINUE_MESSAGE }, { id: "u2", text: "Use SQLite instead." }] });
    await sendAndFinish(commands, url);
    assert.equal((await thread0(registry)).autoContinues, 1, "a message from the user starts the count over");
  });

  await withController("settle-cap", async ({ commands, url, registry, inspectOnce }) => {
    await inspectOnce(idleTurn("Step 0.\nRALPH_STATUS: CONTINUE"));
    await sendAndFinish(commands, url);
    for (let step = 1; step < 40; step += 1) {
      await inspectOnce(afterContinue(`Step ${step}.\nRALPH_STATUS: CONTINUE`, `c${step}`));
      await sendAndFinish(commands, url);
    }
    assert.equal((await thread0(registry)).autoContinues, 40);
    await inspectOnce(afterContinue("Step 40.\nRALPH_STATUS: CONTINUE", "c40"));
    assert.equal(await commands.claim("chrome", ["ralph"], 0), undefined, "the 41st automatic Continue is not sent");
    const thread = await thread0(registry);
    assert.equal(thread.settledKind, "stalled");
    assert.match(thread.settledReason, /40 Continue messages in a row without a message from you/);
  });

  await withController("settle-unchanged", async ({ commands, url, registry, inspectOnce }) => {
    const turn = idleTurn("Half done.\nRALPH_STATUS: CONTINUE");
    await inspectOnce(turn);
    await sendAndFinish(commands, url);
    await inspectOnce(turn);
    let thread = await thread0(registry);
    assert.equal(thread.misses, 1);
    assert.ok(thread.nextCheckAt > Date.now() + 30_000,
      "a chat that Continue did not change waits for the next interval instead of being reopened every second");
    await inspectOnce(turn);
    await inspectOnce(turn);
    thread = await thread0(registry);
    assert.equal(thread.state, "complete");
    assert.equal(thread.settledKind, "stalled");
    assert.match(thread.settledReason, /Continue did not change the chat on 3 checks/);
  }, { intervalMs: 3 * MINUTE });

  await withController("settle-status-reasons", async ({ registry, inspectOnce }) => {
    await inspectOnce(idleTurn("Need the API key.\nRALPH_STATUS: BLOCKED"));
    const thread = await thread0(registry);
    assert.equal(thread.settledKind, "blocked");
    assert.match(thread.settledReason, /BLOCKED/);
    await registry.recordActive(thread.threadId);
    await registry.recordComplete(thread.threadId, { kind: "manual", reason: "You marked it complete." });
    assert.equal((await thread0(registry)).settledKind, "manual");
  });
}

async function testAutoSettleLongRunning() {
  const clock = withClock();
  const running = { status: "running", workedSeconds: null, users: [], assistant: { synthetic: true, text: "" } };
  try {
    await withController("settle-running", async ({ registry, inspectOnce }) => {
      await inspectOnce(running);
      let thread = await thread0(registry);
      assert.ok(thread.generatingSince);
      assert.ok(thread.nextCheckAt - Date.now() <= 3 * MINUTE + 1_000, "a fresh reply is checked on the normal interval");
      clock.advance(2 * 60 * MINUTE);
      await inspectOnce(running);
      thread = await thread0(registry);
      assert.ok(thread.nextCheckAt - Date.now() >= 29 * MINUTE, "a reply running for hours is checked every 30 minutes, not every 3");
      clock.advance(4 * 60 * MINUTE + MINUTE);
      await inspectOnce(running);
      thread = await thread0(registry);
      assert.equal(thread.state, "complete", "a reply that shows as running for six hours is settled as stuck");
      assert.equal(thread.settledKind, "stalled");
      assert.match(thread.settledReason, /reply in progress after 6 hours/);
    }, { intervalMs: 3 * MINUTE });
  } finally {
    clock.restore();
  }
}

if (!caseName || caseName === "settle-unreachable") await testAutoSettleUnreachable();
if (!caseName || caseName === "settle-continue") await testAutoSettleContinueLoops();
if (!caseName || caseName === "settle-running") await testAutoSettleLongRunning();
if (!caseName || caseName === "web-judge") await testWebJudgeFallback();
if (!caseName || caseName === "gemini-alias") await testGeminiAccountAlias();
if (!caseName || caseName === "send-priority") await testSendsSkipBackgroundWork();
if (!caseName || caseName === "status-parse") testTurnStatusParsing();
if (!caseName || caseName === "status-routing") await testStatusLineRouting();
if (!caseName || caseName === "fallback") await testFallbackJudgeWaitsForIdle();

if (!caseName || caseName === "inline") await testInlineStreamFailureDetection();
if (!caseName || caseName === "image") await testImageOnlyResponseCompletes();
if (!caseName || caseName === "idle") await testIdleCompletionClassification();
if (!caseName || caseName === "synthetic") await testMissingFinalResponseContinues();
if (!caseName || caseName === "storage") await testStorageFailureRecovery();

async function testPageErrorRecoveryDispatch() {
  const source = await readFile("support-extension/service-worker.js", "utf8");
  const url = "https://chatgpt.com/c/44444444-4444-4444-8444-444444444444";
  const config = { extensionToken: "x".repeat(40) };
  for (const [key, route] of Object.entries({ bindUrl: "/thread-sync/bind", commandClaimUrl: "/chatgpt-support/commands/claim",
    commandResultUrl: "/chatgpt-support/commands/result", threadObserveUrl: "/chatgpt-support/threads/observe",
    ralphRegisterUrl: "/chatgpt-support/ralph/register" })) config[key] = `http://127.0.0.1:6002${route}`;
  const storage = {
    threadSync: false,
    automationExecutor: false,
    ralph: false,
    threadMessaging: false,
    automationThreadTabsV1: { [url]: 7 },
  };
  const calls = [];
  const tabs = new Map([[7, { id: 7, windowId: 1, url, status: "complete", active: false }]]);
  const context = {
    URL, AbortSignal, AbortController, crypto: globalThis.crypto, Response, console, setTimeout, clearTimeout,
    importScripts() {}, LOCAL_CODEX_THREAD_SYNC: config,
    browser: {
      sidePanel: { async setPanelBehavior() {} },
      runtime: { id: "support", onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } },
      storage: { local: {
        async get(query) { return typeof query === "string" ? { [query]: storage[query] } : { ...query, ...storage }; },
        async set(values) { Object.assign(storage, values); },
        async remove(keys) { for (const key of [keys].flat()) delete storage[key]; },
      } },
      scripting: { async executeScript() {} },
      tabs: {
        async query() { return [...tabs.values()]; },
        async get(id) { return tabs.get(id); },
        async sendMessage(id, { command }) {
          assert.equal(id, 7);
          calls.push(command.kind);
          if (command.kind === "page_health") return { ok: true, result: { status: "recoverable_error" } };
          if (command.kind === "stop_thread") return { ok: true, result: { status: "stopped" } };
          if (command.kind === "send_message") return { ok: true, result: { status: "sent" } };
          throw new Error(`Unexpected page command ${command.kind}`);
        },
      },
    },
    async fetch(endpoint, options) {
      const request = JSON.parse(options.body);
      if (request.recoveryReservation?.action === "acquire") {
        return new Response(JSON.stringify({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", expiresAt: Date.now() + 540_000 }));
      }
      if (endpoint === config.ralphRegisterUrl) {
        return new Response(JSON.stringify({ status: "registered" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(null, { status: 204 });
    },
  };
  vm.runInNewContext(source, context);
  await new Promise(resolve => setImmediate(resolve));
  storage.automationExecutor = true;
  storage.ralph = true;
  await context.reactivateRalphConversation({
    conversationUrl: url,
    activity: "blocked",
    completed: true,
    interrupted: false,
    pageHealth: "recoverable_error",
  }, { id: "support", frameId: 0, tab: { id: 7 } });
  for (let index = 0; index < 10 && calls.length < 3; index += 1) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.slice(-3), ["page_health", "stop_thread", "send_message"],
    "a reported response failure must stop the managed turn before sending one continuation");
}

if (!caseName || caseName === "recovery") await testPageErrorRecoveryDispatch();
console.log("RALPH monitor regression tests passed.");
