import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import { chromium } from "playwright-core";
import { createAgentApi } from "../dist/agent-api.js";
import { SubagentJobRegistry } from "../dist/subagent-jobs.js";
import {
  RalphController,
  RalphRegistry,
  SubagentResultController,
  SupportCommandBus,
  ThreadPreparationCoordinator,
} from "../dist/chatgpt-support.js";
import {
  defaultStartUrlForProvider,
  inferProviderFromUrl,
  parseConversationUrl,
} from "../dist/providers.js";

const CHATGPT_ORIGIN = ["https:", "", "chatgpt.com"].join("/");
const GEMINI_ORIGIN = ["https:", "", "gemini.google.com"].join("/");
const CLAUDE_ORIGIN = ["https:", "", "claude.ai"].join("/");
const LOCAL_HOST = ["http:", "", "127.0.0.1"].join("/");

// 1. Provider URL parsing & normalization
{
  const chatgpt = parseConversationUrl(`${CHATGPT_ORIGIN}/c/11111111-1111-4111-8111-111111111111`);
  assert.equal(chatgpt.provider, "chatgpt");
  assert.equal(chatgpt.threadId, "11111111-1111-4111-8111-111111111111");

  const gemini = parseConversationUrl(`${GEMINI_ORIGIN}/app/e4b43d9aaebb7a08?pli=1`);
  assert.equal(gemini.provider, "gemini");
  assert.equal(gemini.threadId, "gemini:e4b43d9aaebb7a08");
  assert.equal(gemini.conversationUrl, `${GEMINI_ORIGIN}/app/e4b43d9aaebb7a08`);

  const geminiAccount = parseConversationUrl(`${GEMINI_ORIGIN}/u/1/app/abc12345?pli=1`);
  assert.equal(geminiAccount.provider, "gemini");
  assert.equal(geminiAccount.threadId, "gemini:abc12345");
  assert.equal(geminiAccount.conversationUrl, `${GEMINI_ORIGIN}/u/1/app/abc12345`);

  const duetMain = parseConversationUrl(`${CLAUDE_ORIGIN}/duet`);
  assert.equal(duetMain.provider, "claude-duet");
  assert.equal(duetMain.channelId, "main");
  assert.equal(duetMain.threadId, "claude-duet:main");

  const duetChan = parseConversationUrl(`${CLAUDE_ORIGIN}/duet/chan_0172nebisPhTtUh6f4c41NH3`);
  assert.equal(duetChan.provider, "claude-duet");
  assert.equal(duetChan.channelId, "chan_0172nebisPhTtUh6f4c41NH3");
  assert.equal(duetChan.threadId, "claude-duet:chan_0172nebisPhTtUh6f4c41NH3");

  assert.equal(defaultStartUrlForProvider("gemini"), `${GEMINI_ORIGIN}/app`);
  assert.equal(defaultStartUrlForProvider("claude-duet"), `${CLAUDE_ORIGIN}/duet`);
  assert.equal(inferProviderFromUrl(`${GEMINI_ORIGIN}/app`), "gemini");
  assert.equal(inferProviderFromUrl(`${CLAUDE_ORIGIN}/duet`), "claude-duet");
}

// 2. Gemini RALPH loop + Multi-provider Agent API & SubagentResultController
const directory = await mkdtemp(path.join(os.tmpdir(), "multi-provider-test-"));
const jobs = await SubagentJobRegistry.open(directory);
const registry = await RalphRegistry.open(directory, 60_000);
const commands = new SupportCommandBus(undefined, undefined, 0);
const preparer = new ThreadPreparationCoordinator(commands, { hasThread: async () => true }, async () => {});
const ralph = new RalphController({
  registry,
  commands,
  model: "gpt-5.4-mini",
  auditLogPath: path.join(directory, "ralph-audit.jsonl"),
  checkEveryMs: 60_000,
  jobs,
});
const resultController = new SubagentResultController(jobs, commands, async () => {}, registry, 60_000);

const app = express();
app.use(express.json());
app.use("/agents", createAgentApi({
  token: "test-token",
  jobs,
  registry,
  commands,
  preparer,
  dataDirectory: directory,
  launchBrowser: async () => {},
}));
const server = await new Promise((resolve) => {
  const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
});
const baseUrl = `${LOCAL_HOST}:${server.address().port}/agents`;
const headers = { authorization: "Bearer test-token", "content-type": "application/json" };

try {
  // 2-pre. Gemini round-robin across [1, 2] and dynamic family expansion
  assert.deepEqual((await registry.settings()).geminiAccounts, [1, 2]);
  assert.equal((await registry.settings()).geminiModel, "Neon");
  assert.equal((await registry.settings()).geminiThinkingLevel, "high");
  assert.equal(await registry.nextGeminiAccount(), 1);
  assert.equal(await registry.nextGeminiAccount(), 2);
  assert.equal(await registry.nextGeminiAccount(), 1);
  await registry.setGeminiSettings({ geminiAccounts: [1, 2, 3] });
  const createA = fetch(`${baseUrl}/create`, {
    method: "POST", headers, body: JSON.stringify({ provider: "gemini", prompt: "Task A" }),
  });
  const cmdA = await commands.claim("ext", ["threadMessaging"], 2_000);
  assert.equal(cmdA?.targetUrl, `${GEMINI_ORIGIN}/u/2/app`);
  assert.equal(cmdA?.geminiModel, "Neon");
  assert.equal(cmdA?.geminiThinkingLevel, "high");
  commands.complete({ commandId: cmdA.id, browserId: "ext", kind: "send_message", ok: true,
    result: { status: "sent", conversationUrl: `${GEMINI_ORIGIN}/u/2/app/rr0001` } });
  assert.equal((await createA).status, 200);

  const createB = fetch(`${baseUrl}/create`, {
    method: "POST", headers, body: JSON.stringify({ provider: "gemini", prompt: "Task B" }),
  });
  const cmdB = await commands.claim("ext", ["threadMessaging"], 2_000);
  assert.equal(cmdB?.targetUrl, `${GEMINI_ORIGIN}/u/3/app`);
  commands.complete({ commandId: cmdB.id, browserId: "ext", kind: "send_message", ok: true,
    result: { status: "sent", conversationUrl: `${GEMINI_ORIGIN}/u/3/app/rr0002` } });
  assert.equal((await createB).status, 200);
  await registry.setGeminiSettings({ geminiAccounts: [1, 2] });

    // 2a. Gemini RALPH checkpoint continuation bypasses ChatGPT workedSeconds gate and sets stopBeforeSend
  const geminiThreadUrl = `${GEMINI_ORIGIN}/app/testralph001`;
  await registry.register(geminiThreadUrl, { manual: true, checkForCompletion: true });
  await registry.scheduleNow("gemini:testralph001");
  const tickPromise = ralph.tick();
  const inspectCmd = await commands.claim("ext", ["ralph", "threadMessaging"], 2_000);
  assert.equal(inspectCmd?.kind, "inspect_thread");
  assert.equal(inspectCmd?.conversationUrl, geminiThreadUrl);
  commands.complete({
    commandId: inspectCmd.id,
    browserId: "ext",
    kind: "inspect_thread",
    ok: true,
    result: {
      status: "idle",
      title: "Gemini Coding Task",
      workedSeconds: null,
      users: [{ id: "u1", text: "Implement feature X" }],
      assistant: {
        synthetic: false,
        text: "Finished step 1, hit tool call limit.\nRALPH_STATUS: CONTINUE",
      },
    },
  });
  const continueCmd = await commands.claim("ext", ["ralph", "threadMessaging"], 2_000);
  assert.equal(continueCmd?.kind, "send_message");
  assert.equal(continueCmd?.targetUrl, geminiThreadUrl);
  assert.equal(continueCmd?.stopBeforeSend, true);
  commands.complete({
    commandId: continueCmd.id,
    browserId: "ext",
    kind: "send_message",
    ok: true,
    result: { status: "sent", conversationUrl: geminiThreadUrl, title: "Gemini Coding Task" },
  });
  await tickPromise;

  // 2b. Claude Duet delegated job auto-creates channel and completes via report file rename
  const duetReqPromise = fetch(baseUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      prompt: "Review PR changes in repo",
      provider: "claude-duet",
      channelName: "pr-review-123",
      requestId: "duet-req-1",
    }),
  });
  const duetCmd = await commands.claim("ext", ["threadMessaging"], 2_000);
  assert.equal(duetCmd?.kind, "send_message");
  assert.equal(duetCmd?.provider, "claude-duet");
  assert.equal(duetCmd?.createChannel, true);
  assert.equal(duetCmd?.channelName, "pr-review-123");
  assert.equal(duetCmd?.targetUrl, `${CLAUDE_ORIGIN}/duet`);
  const createdChannelUrl = `${CLAUDE_ORIGIN}/duet/chan_01TESTCHANNEL0001`;
  commands.complete({
    commandId: duetCmd.id,
    browserId: "ext",
    kind: "send_message",
    ok: true,
    result: { status: "sent", conversationUrl: createdChannelUrl, title: "Duet: pr-review-123" },
  });

  // Wait for job child assignment then publish report via atomic rename
  let duetJob;
  for (let i = 0; i < 40; i++) {
    const list = await jobs.all();
    duetJob = list.find((entry) => entry.requestId === "duet-req-1");
    if (duetJob?.childConversationUrl) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(duetJob?.childConversationUrl, createdChannelUrl);
  assert.equal(duetJob?.childThreadId, "claude-duet:chan_01TESTCHANNEL0001");
  await writeFile(duetJob.resultPath + ".tmp", "Outcome: passed\nAll checks verified.\n");
  await rename(duetJob.resultPath + ".tmp", duetJob.resultPath);

  const duetResponse = await duetReqPromise;
  assert.equal(duetResponse.status, 200);
  const duetBody = await duetResponse.json();
  assert.equal(duetBody.state, "complete");
  assert.equal(duetBody.outcome, "passed");
  assert.equal(duetBody.childConversationUrl, createdChannelUrl);

  // 2c. Direct /agents/message to Gemini defaults to stopBeforeSend=true
  const directMsgPromise = fetch(`${baseUrl}/message`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      targetUrl: geminiThreadUrl,
      prompt: "Run the build check now",
    }),
  });
  const directCmd = await commands.claim("ext", ["threadMessaging"], 2_000);
  assert.equal(directCmd?.kind, "send_message");
  assert.equal(directCmd?.provider, "gemini");
  assert.equal(directCmd?.stopBeforeSend, true);
  commands.complete({
    commandId: directCmd.id,
    browserId: "ext",
    kind: "send_message",
    ok: true,
    result: { status: "sent", conversationUrl: geminiThreadUrl },
  });
  const directRes = await directMsgPromise;
  assert.equal(directRes.status, 200);
  const directJson = await directRes.json();
  assert.equal(directJson.provider, "gemini");
  assert.equal(directJson.conversationUrl, geminiThreadUrl);

  // 3. Real DOM Playwright tests for Gemini & Claude Duet content scripts
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    // 3a. Gemini DOM test: new chat + stop-before-send + inspect
    const geminiPage = await browser.newPage();
    await geminiPage.route(`${GEMINI_ORIGIN}/**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html>
        <title>New chat - Google Gemini</title>
        <main id="history"></main>
        <input-area-v2>
          <rich-textarea><div class="ql-editor ql-blank" contenteditable="true" role="textbox" aria-label="Enter a prompt for Gemini"><p><br></p></div></rich-textarea>
          <button data-test-id="bard-mode-menu-button" aria-label="Open mode picker, currently Hydrogen Low">Hydrogen</button>
          <button class="send-button" aria-label="Send message" disabled>Send</button>
        </input-area-v2>
        <div id="mode-overlay"></div>`,
      }),
    );
    await geminiPage.goto(`${GEMINI_ORIGIN}/app`);
    await geminiPage.evaluate(() => {
      globalThis.chrome = {
        runtime: {
          sendMessage: async () => ({ ok: true }),
          onMessage: { addListener(fn) { globalThis.geminiListener = fn; } },
        },
        storage: {
          local: { get: async () => ({}) },
          onChanged: { addListener() {} },
        },
      };
      globalThis.stopClicks = 0;
      globalThis.sendClicks = 0;
      globalThis.selectedModel = "Hydrogen";
      globalThis.selectedThinking = "low";
      const modeBtn = document.querySelector('button[data-test-id="bard-mode-menu-button"]');
      const modeOverlay = document.getElementById("mode-overlay");
      const renderModeMenu = () => {
        modeOverlay.innerHTML = `<gem-menu role="menu" data-test-id="gem-mode-menu">
          <gem-menu-item role="menuitemradio" data-test-id="bard-mode-option-h" aria-checked="${globalThis.selectedModel === "Hydrogen"}"><span class="label">Hydrogen</span></gem-menu-item>
          <gem-menu-item role="menuitemradio" data-test-id="bard-mode-option-neon" aria-checked="${globalThis.selectedModel === "Neon"}"><span class="label">Neon</span></gem-menu-item>
          <gem-menu-item role="menuitem" aria-expanded="true">Thinking level</gem-menu-item>
          <gem-menu-item role="menuitemradio" aria-checked="${globalThis.selectedThinking === "low"}"><span class="label">Low</span> Fast and efficient</gem-menu-item>
          <gem-menu-item role="menuitemradio" aria-checked="${globalThis.selectedThinking === "high"}"><span class="label">High</span> Extra thorough</gem-menu-item>
        </gem-menu>`;
        modeOverlay.querySelector('[data-test-id="bard-mode-option-neon"]').addEventListener("click", () => {
          globalThis.selectedModel = "Neon";
          modeBtn.setAttribute("aria-label", `Open mode picker, currently ${globalThis.selectedModel} ${globalThis.selectedThinking}`);
          modeOverlay.innerHTML = "";
        });
        [...modeOverlay.querySelectorAll('gem-menu-item[role="menuitemradio"]')].find((el) => el.textContent.includes("High")).addEventListener("click", () => {
          globalThis.selectedThinking = "high";
          modeBtn.setAttribute("aria-label", `Open mode picker, currently ${globalThis.selectedModel} ${globalThis.selectedThinking}`);
          modeOverlay.innerHTML = "";
        });
      };
      modeBtn.addEventListener("click", renderModeMenu);
      const editor = document.querySelector(".ql-editor");
      const btn = document.querySelector("button.send-button");
      const syncBtn = () => {
        if (btn.classList.contains("stop")) return;
        btn.disabled = !(editor.textContent || "").trim();
      };
      editor.addEventListener("input", syncBtn);
      // Chrome splits a multi-line insertText into segments and reports each line break as an insertText
      // input with null data. Gemini's Quill editor then re-renders with only the first line, as seen live.
      editor.addEventListener("input", (event) => {
        if (event.inputType !== "insertText" || event.data !== null) return;
        setTimeout(() => {
          const [first] = editor.childNodes;
          editor.replaceChildren(first ?? document.createElement("p"));
        }, 0);
      });
      const composerText = () => {
        const paragraphs = [...editor.childNodes];
        return (paragraphs.length ? paragraphs.map((p) => p.textContent).join("\n") : editor.textContent || "").trim();
      };
      btn.addEventListener("click", () => {
        if (btn.classList.contains("stop")) {
          globalThis.stopClicks += 1;
          btn.classList.remove("stop");
          btn.setAttribute("aria-label", "Send message");
          btn.textContent = "Send";
          syncBtn();
          return;
        }
        globalThis.sendClicks += 1;
        const text = composerText();
        if (location.pathname === "/app") {
          history.pushState({}, "", "/app/gem1234567890abcd");
          document.title = "Gemini Task - Google Gemini";
        }
        const turn = document.createElement("div");
        turn.className = "conversation-container";
        turn.id = "turn-" + globalThis.sendClicks;
        turn.innerHTML = `<user-query><div class="query-text"></div></user-query><model-response><message-content id="msg-${globalThis.sendClicks}"><div class="markdown"></div></message-content></model-response>`;
        // Gemini renders each prompt line as p.query-text-line behind a screen-reader label, and marks a
        // single-line prompt aria-hidden because the label already repeats it.
        const queryText = turn.querySelector(".query-text");
        const label = document.createElement("h5");
        label.className = "cdk-visually-hidden screen-reader-user-query-label";
        label.textContent = "You said " + text.slice(0, 40);
        queryText.appendChild(label);
        const lines = text.split("\n");
        for (const line of lines) {
          const p = document.createElement("p");
          p.className = "query-text-line";
          if (lines.length === 1) p.setAttribute("aria-hidden", "true");
          p.textContent = line;
          queryText.appendChild(p);
        }
        turn.querySelector(".markdown").textContent = "Reply to: " + text;
        document.getElementById("history").appendChild(turn);
        editor.innerHTML = "<p><br></p>";
        // Simulate active streaming after first send so stop-before-send is exercised!
        if (globalThis.sendClicks === 1) {
          btn.classList.add("stop");
          btn.setAttribute("aria-label", "Stop response");
          btn.textContent = "Stop";
          btn.disabled = false;
        } else {
          syncBtn();
        }
      });
    });
    await geminiPage.addScriptTag({ content: await readFile("support-extension/gemini-content-script.js", "utf8") });

    const runGeminiCmd = (command) =>
      geminiPage.evaluate(
        (cmd) => new Promise((resolve) => globalThis.geminiListener({ type: "local-codex-support/automation-v1", command: cmd }, {}, resolve)),
        command,
      );

    const firstSend = await runGeminiCmd({ kind: "send_message", message: "Start Gemini task", geminiModel: "Neon", geminiThinkingLevel: "high" });
    assert.equal(firstSend.ok, true, firstSend.error);
    assert.equal(firstSend.result.conversationUrl, `${GEMINI_ORIGIN}/app/gem1234567890abcd`);
    assert.equal(await geminiPage.evaluate(() => globalThis.selectedModel), "Neon");
    assert.equal(await geminiPage.evaluate(() => globalThis.selectedThinking), "high");

    // Now Gemini is streaming (Stop button visible). Verify inspect reports running!
    const runningCheck = await runGeminiCmd({ kind: "inspect_thread" });
    assert.equal(runningCheck.ok, true);
    assert.equal(runningCheck.result.status, "running");

    // Send second message with stopBeforeSend — must click Stop first, wait idle, then send!
    const secondSend = await runGeminiCmd({ kind: "send_message", message: "Follow-up instruction", stopBeforeSend: true });
    assert.equal(secondSend.ok, true, secondSend.error);
    assert.equal(await geminiPage.evaluate(() => globalThis.stopClicks), 1, "Gemini must click Stop before sending");
    assert.equal(await geminiPage.evaluate(() => globalThis.sendClicks), 2);

    const idleCheck = await runGeminiCmd({ kind: "inspect_thread" });
    assert.equal(idleCheck.ok, true, idleCheck.error);
    assert.equal(idleCheck.result.status, "idle");
    assert.equal(idleCheck.result.users.length, 2);
    assert.equal(idleCheck.result.users[1].text, "Follow-up instruction");
    assert.equal(idleCheck.result.assistant.text, "Reply to: Follow-up instruction");
    assert.deepEqual(idleCheck.result.transcript?.map(entry => entry.role), ["user", "assistant", "user", "assistant"],
      "Gemini inspection returns the whole conversation in page order for the fallback judge");
    assert.equal(idleCheck.result.transcript[0].text, "Start Gemini task");
    assert.equal(idleCheck.result.transcript.at(-1).text, "Reply to: Follow-up instruction");

    // Multi-line prompts must arrive whole. Quill keeps only the first line of a single multi-line insertText.
    const multiLine = "Paragraph one.\n\nParagraph two.\nRALPH_STATUS: CONTINUE";
    const thirdSend = await runGeminiCmd({ kind: "send_message", message: multiLine });
    assert.equal(thirdSend.ok, true, thirdSend.error);
    const multiLineCheck = await runGeminiCmd({ kind: "inspect_thread" });
    assert.equal(multiLineCheck.ok, true, multiLineCheck.error);
    assert.equal(multiLineCheck.result.users.at(-1).text, multiLine, "Gemini receives every line of a multi-line prompt");
    assert.equal(multiLineCheck.result.transcript.at(-2).text, multiLine);

    // 3a-ii. Gemini auto-allow clicks "Always allow" on remy-confirmation-card-v2 automatically
    await geminiPage.evaluate(() => {
      globalThis.autoAllowClicks = 0;
      const card = document.createElement("remy-confirmation-card-v2");
      card.innerHTML = '<div class="header-text">Control</div><div class="button-group"><gem-button class="secondary-button"><button type="button">Allow once</button></gem-button><gem-button class="primary-button"><button type="button" id="always-allow-btn">Always allow</button></gem-button></div>';
      card.querySelector("#always-allow-btn").addEventListener("click", () => {
        globalThis.autoAllowClicks += 1;
        card.remove();
      });
      document.body.appendChild(card);
    });
    await geminiPage.waitForFunction(() => globalThis.autoAllowClicks === 1, null, { timeout: 5_000 });
    assert.equal(await geminiPage.evaluate(() => globalThis.autoAllowClicks), 1, "Gemini auto-allow must click Always allow");

    // 3a-iii. A finished reply whose typewriter animation stalled in a hidden tab is recovered by a reload.
    const stalledPage = await browser.newPage();
    await stalledPage.route(`${GEMINI_ORIGIN}/**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html>
        <title>Stalled - Google Gemini</title>
        <main><div class="conversation-container">
          <user-query><div class="query-text"><p class="query-text-line">Question</p></div></user-query>
          <model-response><message-content><div class="markdown animate" aria-busy="true">Partial ans</div></message-content></model-response>
        </div></main>
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox" aria-label="Enter a prompt for Gemini"><p><br></p></div></rich-textarea>
          <button class="send-button" aria-label="Send message" disabled>Send</button>
        </input-area-v2>`,
      }),
    );
    await stalledPage.goto(`${GEMINI_ORIGIN}/app/stalled1234567890`);
    const installStalledPage = async (visibility) => {
      await stalledPage.evaluate((state) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
        globalThis.chrome = {
          runtime: {
            sendMessage: async () => ({ ok: true }),
            onMessage: { addListener(fn) { globalThis.geminiListener = fn; } },
          },
          storage: { local: { get: async () => ({}) }, onChanged: { addListener() {} } },
        };
      }, visibility);
      await stalledPage.addScriptTag({ content: await readFile("support-extension/gemini-content-script.js", "utf8") });
    };
    const inspectStalled = () => stalledPage.evaluate(() => new Promise((resolve) =>
      globalThis.geminiListener({ type: "local-codex-support/automation-v1", command: { kind: "inspect_thread" } }, {}, resolve)));
    await installStalledPage("visible");
    const visibleCheck = await inspectStalled();
    assert.equal(visibleCheck.result.status, "running", "A visible page is still animating, so it is reported running");
    await stalledPage.reload();
    await installStalledPage("hidden");
    const reloaded = stalledPage.waitForEvent("load");
    const stalledCheck = await inspectStalled();
    assert.equal(stalledCheck.ok, true, stalledCheck.error);
    assert.equal(stalledCheck.result.status, "loading", "A hidden page with no Stop button and no progress is reloaded");
    await reloaded;
    await stalledPage.close();

    // 3b. Claude Duet DOM test: channel creation + message delivery
    const duetPage = await browser.newPage();
    await duetPage.route(`${CLAUDE_ORIGIN}/duet**`, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html>
        <title>Claude Duet - Claude</title>
        <aside id="sidebar">
          <div id="rooms"></div>
          <button type="button" data-part="room-new" aria-label="New channel or group">New channel</button>
        </aside>
        <!-- Hidden automation tabs never finish exit animations, so a closed menu from an earlier attempt lingers. -->
        <div id="stale"><div role="menu" data-closed="" data-ending-style=""><div role="menuitem">New channel</div></div></div>
        <div id="portal"></div>
        <div data-cds="ChatComposer" data-testid="messages-composer">
          <textarea data-cds="ChatComposerEditor" aria-label="Message Claude Duet"></textarea>
          <button type="button" id="action-btn" aria-label="Talk with Claude">Talk</button>
        </div>`,
      }),
    );
    await duetPage.goto(`${CLAUDE_ORIGIN}/duet`);
    await duetPage.evaluate(() => {
      globalThis.chrome = {
        runtime: {
          sendMessage: async () => ({ ok: true }),
          onMessage: { addListener(fn) { globalThis.duetListener = fn; } },
        },
        storage: {
          local: { get: async () => ({}) },
          onChanged: { addListener() {} },
        },
      };
      globalThis.sentMessages = [];
      const editor = document.querySelector('textarea[data-cds="ChatComposerEditor"]');
      const actionBtn = document.getElementById("action-btn");
      editor.addEventListener("input", () => {
        const hasText = Boolean(editor.value.trim());
        actionBtn.setAttribute("aria-label", hasText ? "Send" : "Talk with Claude");
        actionBtn.textContent = hasText ? "Send" : "Talk";
      });
      actionBtn.addEventListener("click", () => {
        if (actionBtn.getAttribute("aria-label") !== "Send") return;
        globalThis.sentMessages.push({ path: location.pathname, text: editor.value });
        editor.value = "";
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
      document.querySelector('button[data-part="room-new"]').addEventListener("click", () => {
        const portal = document.getElementById("portal");
        portal.innerHTML = `<div role="menu"><div role="menuitem" id="menu-new-channel">New channel</div><div role="menuitem">New group</div></div>`;
        document.getElementById("menu-new-channel").addEventListener("click", () => {
          portal.innerHTML = `<div role="dialog" data-open="" data-starting-style="" style="opacity: 0"><input placeholder="Q4 planning" /><button type="button">Cancel</button><button type="submit" disabled>Create</button></div>`;
          const input = portal.querySelector("input");
          const createBtn = portal.querySelector('button[type="submit"]');
          input.addEventListener("input", () => { createBtn.disabled = !input.value.trim(); });
          createBtn.addEventListener("click", () => {
            const id = "chan_01CREATED999";
            const a = document.createElement("a");
            a.setAttribute("data-part", "room-row");
            a.setAttribute("data-room-id", id);
            a.href = "/duet/" + id;
            a.textContent = input.value.trim();
            document.getElementById("rooms").appendChild(a);
            history.pushState({}, "", "/duet/" + id);
            portal.innerHTML = "";
          });
        });
      });
    });
    await duetPage.addScriptTag({ content: await readFile("support-extension/claude-duet-content-script.js", "utf8") });

    const runDuetCmd = (command) =>
      duetPage.evaluate(
        (cmd) => new Promise((resolve) => globalThis.duetListener({ type: "local-codex-support/automation-v1", command: cmd }, {}, resolve)),
        command,
      );

    const duetSend = await runDuetCmd({
      kind: "send_message",
      createChannel: true,
      channelName: "code-review-bot",
      message: "Review latest git diff and write report.",
    });
    assert.equal(duetSend.ok, true, duetSend.error);
    assert.equal(duetSend.result.conversationUrl, `${CLAUDE_ORIGIN}/duet/chan_01CREATED999`);
    assert.equal(duetSend.result.title, "Duet: code-review-bot");

    const delivered = await duetPage.evaluate(() => globalThis.sentMessages);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].path, "/duet/chan_01CREATED999");
    assert.equal(delivered[0].text, "Review latest git diff and write report.");
  } finally {
    await browser.close();
  }

  console.log("Multi-provider test passed: URL parsing, Gemini RALPH loop + stop-before-send DOM, Claude Duet channel creation + messaging DOM, and file-based completion.");
} finally {
  ralph.close();
  resultController.close();
  server.close();
  await jobs.close();
  await rm(directory, { recursive: true, force: true });
}
