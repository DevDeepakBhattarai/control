(() => {
  const handlerKey = "__localCodexGeminiSupportInstalled";
  const contentScriptVersion = "1.22.0";
  if (globalThis[handlerKey]?.version === contentScriptVersion) return;
  globalThis[handlerKey] = { version: contentScriptVersion };

  const extensionApi = globalThis.browser ?? globalThis.chrome;
  if (!extensionApi?.runtime?.sendMessage || !extensionApi?.runtime?.onMessage) return;

  const AUTOMATION_TYPE = "local-codex-support/automation-v1";
  const REACTIVATE_RALPH_TYPE = "local-codex-support/ralph-reactivate-v1";
  const TITLE_OBSERVED_TYPE = "local-codex-support/title-observed-v1";
  const PAUSE_THREAD_TYPE = "local-codex-support/pause-thread-v1";

  const SEND_SETTLE_MS = 800;
  const SEND_READY_TIMEOUT_MS = 3 * 60_000;
  const SEND_NAVIGATION_TIMEOUT_MS = 60_000;
  const THREAD_SETTLE_MS = 2_500;
  const THREAD_UNCERTAIN_SETTLE_MS = 12_000;

  let pauseUntil = 0;
  let pauseStartedAt = 0;
  let pausedTime = 0;

  function updatePause(until) {
    if (!Number.isSafeInteger(until) || until < 0 || until === pauseUntil) return;
    if (pauseStartedAt) pausedTime += Math.max(0, Math.min(Date.now(), pauseUntil) - pauseStartedAt);
    pauseUntil = until;
    pauseStartedAt = until > Date.now() ? Date.now() : 0;
  }

  function automationNow() {
    return Date.now() - pausedTime - (pauseStartedAt ? Math.max(0, Math.min(Date.now(), pauseUntil) - pauseStartedAt) : 0);
  }

  async function waitForAutomationResume() {
    const stored = await extensionApi.storage?.local?.get("automationPausedUntil");
    updatePause(stored?.automationPausedUntil ?? 0);
    while (pauseUntil > Date.now()) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, pauseUntil - Date.now())));
      const latest = await extensionApi.storage?.local?.get("automationPausedUntil");
      updatePause(latest?.automationPausedUntil ?? pauseUntil);
    }
  }

  extensionApi.storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes.automationPausedUntil) {
      updatePause(changes.automationPausedUntil.newValue ?? 0);
    }
  });

  function conversationUrl(url = location) {
    try {
      const parsed = url instanceof URL ? url : new URL(typeof url === "string" ? url : url.href);
      if (parsed.origin !== "https://gemini.google.com") return null;
      const match = parsed.pathname.match(/^(?:\/u\/(\d+))?\/app\/([A-Za-z0-9_-]{4,128})\/?$/i);
      if (!match) return null;
      return match[1]
        ? `https://gemini.google.com/u/${match[1]}/app/${match[2]}`
        : `https://gemini.google.com/app/${match[2]}`;
    } catch {
      return null;
    }
  }

  function threadTitle() {
    const value = document.title?.trim();
    if (!value) return undefined;
    const title = value.replace(/\s+-\s+Google Gemini$/i, "").trim();
    if (!title || /^(?:Google Gemini|Gemini)(?:\s+[\u002d\u2013\u2014]\s+.+)?$/i.test(title)) return undefined;
    if (/^New chat$/i.test(title)) return undefined;
    return title.slice(0, 200);
  }

  function isVisible(element) {
    if (!element) return false;
    if (element.offsetParent === null && getComputedStyle(element).position !== "fixed") {
      if (!element.getClientRects?.().length) return false;
    }
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  }

  function isActionableButton(button) {
    return Boolean(
      button &&
      isVisible(button) &&
      !button.disabled &&
      button.getAttribute?.("aria-disabled") !== "true",
    );
  }

  function getComposer() {
    const container =
      document.querySelector("input-area-v2") ??
      document.querySelector(".input-area-container") ??
      document.querySelector("input-container") ??
      document.body;
    const candidates = [
      ...container.querySelectorAll(
        'rich-textarea .ql-editor[contenteditable="true"], ' +
        'div[aria-label*="Enter a prompt"][contenteditable="true"], ' +
        'div[role="textbox"][contenteditable="true"]:not(.ql-clipboard), ' +
        'textarea[aria-label*="prompt"]',
      ),
    ];
    const editor = candidates.find((el) => !el.classList?.contains("ql-clipboard") && isVisible(el));
    return editor ? { composer: container, editor } : null;
  }

  function getStopButton(root = document) {
    const scope = root.querySelector?.("input-area-v2") ?? root;
    const direct = [
      ...scope.querySelectorAll(
        'button[aria-label*="Stop" i], button[aria-label*="Cancel response" i], button.send-button.stop, button[data-test-id="stop-button"]',
      ),
    ].find((button) => isVisible(button));
    if (direct) return direct;

    const iconButton = [...scope.querySelectorAll("button")].find((button) => {
      if (!isVisible(button)) return false;
      const icon = button.querySelector('mat-icon, [fonticon], .stop-icon');
      if (!icon) return false;
      const iconName = (
        icon.getAttribute?.("fonticon") ??
        icon.getAttribute?.("data-mat-icon-name") ??
        icon.textContent ??
        ""
      ).trim().toLowerCase();
      return iconName === "stop" || iconName === "stop_circle" || icon.classList?.contains("stop-icon");
    });
    return iconButton ?? null;
  }

  function getSendButton(root = document) {
    const scope = root.querySelector?.("input-area-v2") ?? root;
    const candidates = [
      ...scope.querySelectorAll(
        'button.send-button:not(.stop), ' +
        'button[aria-label="Send message"], ' +
        'button[aria-label="Send"], ' +
        'button[data-test-id="send-button"]',
      ),
    ];
    const matched = candidates.find((button) => {
      const label = (button.getAttribute("aria-label") ?? "").toLowerCase();
      if (label.includes("stop")) return false;
      return isActionableButton(button);
    });
    if (matched) return matched;

    return [...scope.querySelectorAll("button")].find((button) => {
      if (!isActionableButton(button)) return false;
      const label = (button.getAttribute("aria-label") ?? "").toLowerCase();
      if (label.includes("stop")) return false;
      const icon = button.querySelector("mat-icon, [fonticon]");
      const iconName = (
        icon?.getAttribute?.("fonticon") ??
        icon?.getAttribute?.("data-mat-icon-name") ??
        ""
      ).trim().toLowerCase();
      return iconName === "send" || /^send(?:\s+message)?$/i.test(label);
    }) ?? null;
  }

  function isRunning() {
    if (getStopButton()) return true;
    const busy = document.querySelector(
      'model-response [aria-busy="true"], ' +
      'model-response .response-container-content.loading, ' +
      'bard-avatar[class*="thinking"], ' +
      '.loading-indicator[aria-busy="true"]',
    );
    return Boolean(busy && isVisible(busy));
  }

  function userQueries() {
    return [...document.querySelectorAll("user-query")];
  }

  function modelResponses() {
    return [...document.querySelectorAll("model-response")];
  }

  function extractText(element) {
    if (!element) return "";
    const clone = element.cloneNode(true);
    clone.querySelectorAll("button, script, style, svg, mat-icon, .cdk-visually-hidden, [aria-hidden='true']").forEach((node) => node.remove());
    const container = document.createElement("div");
    container.style.cssText = "position:fixed;left:-10000px;top:0;width:800px;opacity:0;pointer-events:none;";
    container.setAttribute("aria-hidden", "true");
    container.appendChild(clone);
    document.body.appendChild(container);
    const text = (container.innerText || clone.textContent || "").replace(/\u00a0/g, " ").trim();
    container.remove();
    return text;
  }

  function extractUserText(queryEl) {
    const inner =
      queryEl.querySelector(".query-text, .user-query-text, [data-test-id='user-query-text']") ??
      queryEl;
    return extractText(inner).replace(/^You said\s*/i, "").trim();
  }

  function extractAssistantText(responseEl) {
    if (!responseEl) return "";
    const content =
      responseEl.querySelector("message-content .markdown") ??
      responseEl.querySelector("message-content") ??
      responseEl.querySelector(".model-response-text") ??
      responseEl;
    return extractText(content).replace(/^Gemini said\s*/i, "").trim();
  }

  function hasAssistantMedia(responseEl) {
    if (!responseEl) return false;
    return Boolean(responseEl.querySelector("img, video, audio, canvas, generated-image"));
  }

  function insertMessage(editor, text) {
    editor.focus();
    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      const proto = editor.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(editor, text);
      else editor.value = text;
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      editor.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    selection?.removeAllRanges();
    selection?.addRange(range);

    let inserted = false;
    try {
      document.execCommand("delete", false);
      inserted = document.execCommand("insertText", false, text);
    } catch {
      inserted = false;
    }
    const normalizedExpected = text.replace(/\s+/g, " ").trim();
    const currentText = (editor.innerText || editor.textContent || "").replace(/\s+/g, " ").trim();
    if (!inserted || currentText !== normalizedExpected) {
      editor.replaceChildren();
      const lines = text.split("\n");
      for (const line of lines) {
        const p = document.createElement("p");
        if (line) p.textContent = line;
        else p.appendChild(document.createElement("br"));
        editor.appendChild(p);
      }
      editor.classList?.remove("ql-blank");
    }
    try {
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    } catch {
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    }
    editor.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function sleep(ms) {
    await waitForAutomationResume();
    await new Promise((resolve) => setTimeout(resolve, ms));
    await waitForAutomationResume();
  }

  async function waitFor(predicate, timeoutMs) {
    const deadline = timeoutMs === undefined ? Infinity : automationNow() + timeoutMs;
    while (automationNow() < deadline) {
      const value = predicate();
      if (value) return value;
      await sleep(75);
    }
    return null;
  }

  async function waitForStableStop(timeoutMs = 30_000) {
    const deadline = automationNow() + timeoutMs;
    let idleSince = 0;
    while (automationNow() < deadline) {
      if (isRunning()) {
        idleSince = 0;
      } else {
        if (!idleSince) idleSince = automationNow();
        if (automationNow() - idleSince >= 500) return true;
      }
      await sleep(100);
    }
    return false;
  }

  async function stopThread() {
    const currentUrl = conversationUrl() ?? location.href;
    const ready = await waitFor(() => getComposer() || getStopButton(), 15_000);
    if (!ready) throw new Error("Gemini page did not become ready for stop.");
    const stopButton = getStopButton();
    if (!stopButton) return { status: "idle", conversationUrl: currentUrl };
    stopButton.click();
    const stopped = await waitForStableStop(30_000);
    if (!stopped) throw new Error("Gemini did not confirm that the active response stopped.");
    return { status: "stopped", conversationUrl: conversationUrl() ?? currentUrl };
  }

  function pageHealth() {
    const alerts = [...document.querySelectorAll('[role="alert"], .error-banner, mat-snack-bar-container')];
    const rateLimit = alerts.find((el) =>
      isVisible(el) &&
      /too many requests|rate limit|quota exceeded|limit reached|try again later/i.test(el.textContent ?? ""),
    );
    if (rateLimit) return { status: "rate_limited", message: (rateLimit.textContent ?? "").trim().slice(0, 300) };
    return { status: "ok" };
  }

  async function inspectThread() {
    const title = threadTitle();
    const ready = await waitFor(() => getComposer(), 8_000);
    if (!ready) return { status: "loading", ...(title ? { title } : {}) };
    if (isRunning()) return { status: "running", ...(title ? { title } : {}) };

    // Wait briefly to confirm Gemini is genuinely idle and not between tool calls.
    let lastSignature = "";
    let stableSince = automationNow();
    const deadline = automationNow() + 20_000;
    while (automationNow() < deadline) {
      if (isRunning()) return { status: "running", ...(title ? { title } : {}) };
      const queries = userQueries();
      const responses = modelResponses();
      if (!queries.length) {
        if (automationNow() - stableSince >= 4_000) return { status: "loading", ...(title ? { title } : {}) };
        await sleep(150);
        continue;
      }
      const lastResponse = responses.at(-1);
      const signature = `${location.href}|q:${queries.length}|r:${responses.length}|${lastResponse?.textContent?.length ?? 0}`;
      if (signature !== lastSignature) {
        lastSignature = signature;
        stableSince = automationNow();
      }
      const hasResponseAfterLastUser = responses.length >= queries.length && Boolean(extractAssistantText(lastResponse));
      const requiredQuiet = hasResponseAfterLastUser ? THREAD_SETTLE_MS : THREAD_UNCERTAIN_SETTLE_MS;
      if (automationNow() - stableSince >= requiredQuiet) break;
      await sleep(150);
    }

    if (isRunning()) return { status: "running", ...(title ? { title } : {}) };

    const queries = userQueries();
    if (!queries.length) return { status: "loading", ...(title ? { title } : {}) };
    const users = queries.map((query, index) => ({
      id: query.closest(".conversation-container")?.id || `gemini-user-${index + 1}`,
      text: extractUserText(query),
    })).filter((entry) => entry.text.length > 0);

    const responses = modelResponses();
    const lastUser = queries.at(-1);
    const lastResponse = responses.at(-1);
    const responseFollowsUser = Boolean(
      lastResponse &&
      lastUser &&
      (lastUser.compareDocumentPosition(lastResponse) & Node.DOCUMENT_POSITION_FOLLOWING),
    );

    if (!responseFollowsUser) {
      return {
        status: "idle",
        ...(title ? { title } : {}),
        workedSeconds: null,
        users,
        assistant: {
          synthetic: true,
          hasMedia: false,
          text: "[Gemini turn stopped before an assistant response was produced.]",
        },
      };
    }

    const assistantText = extractAssistantText(lastResponse);
    const media = hasAssistantMedia(lastResponse);
    const messageId = lastResponse.querySelector("message-content")?.id ?? null;
    return {
      status: "idle",
      ...(title ? { title } : {}),
      workedSeconds: null,
      users,
      assistant: {
        synthetic: !assistantText,
        hasMedia: media,
        id: messageId,
        text: assistantText || "[Gemini turn stopped before a final assistant response was produced.]",
      },
    };
  }

  async function selectGeminiMode(preferredModel, preferredThinkingLevel) {
    if (!preferredModel && !preferredThinkingLevel) return;
    const modeButton = await waitFor(
      () => document.querySelector('button[data-test-id="bard-mode-menu-button"]'),
      5_000,
    );
    if (!modeButton || !isActionableButton(modeButton)) return;

    const currentLabel = (modeButton.getAttribute("aria-label") || modeButton.innerText || "").toLowerCase();
    const modelMatches = !preferredModel || currentLabel.includes(preferredModel.toLowerCase());
    const thinkingMatches = !preferredThinkingLevel || currentLabel.includes(preferredThinkingLevel.toLowerCase());
    if (modelMatches && thinkingMatches) return;

    const openMenu = async () => {
      const existing = document.querySelector('gem-menu[data-test-id="gem-mode-menu"], [data-test-id="bard-mode-desktop-gem-menu"] [role="menu"]');
      if (existing && isVisible(existing)) return existing;
      modeButton.click();
      return await waitFor(
        () => {
          const m = document.querySelector('gem-menu[data-test-id="gem-mode-menu"], [data-test-id="bard-mode-desktop-gem-menu"] [role="menu"]');
          return m && isVisible(m) ? m : null;
        },
        3_000,
      );
    };

    try {
      let menu = await openMenu();
      if (!menu) return;

      if (preferredModel) {
        const modelRegex = new RegExp("\\b" + preferredModel.replace(/[.*+?^${}()|[\]\\]/g, "\\  async function sendMessage(message, options = {}) {") + "\\b", "i");
        const modelItems = [...menu.querySelectorAll('gem-menu-item[role="menuitemradio"], [role="menuitemradio"]')];
        const targetModel = modelItems.find((item) => {
          const testId = item.getAttribute("data-test-id") || "";
          if (testId.includes("upsell_")) return false;
          const text = (item.innerText || item.textContent || "").replace(/\s+/g, " ").trim();
          return modelRegex.test(text);
        });
        if (targetModel && targetModel.getAttribute("aria-checked") !== "true") {
          targetModel.click();
          await sleep(300);
        }
      }

      if (preferredThinkingLevel) {
        menu = await openMenu();
        if (menu) {
          const levelRegex = new RegExp("^" + preferredThinkingLevel + "(?:\\s|$)", "i");
          const findLevelItem = () => {
            const items = [...document.querySelectorAll('gem-menu-item[role="menuitemradio"], [role="menuitemradio"]')];
            return items.find((item) => {
              if (!isVisible(item)) return false;
              const labelEl = item.querySelector(".label");
              const label = (labelEl?.textContent || item.innerText || item.textContent || "").replace(/\s+/g, " ").trim();
              return levelRegex.test(label);
            });
          };
          let targetLevel = findLevelItem();
          if (!targetLevel) {
            const thinkingTrigger = [...menu.querySelectorAll('gem-menu-item[role="menuitem"], [role="menuitem"]')].find((item) =>
              /thinking level/i.test((item.innerText || item.textContent || "").trim()),
            );
            if (thinkingTrigger) {
              thinkingTrigger.click();
              await sleep(250);
              targetLevel = findLevelItem();
            }
          }
          if (targetLevel && targetLevel.getAttribute("aria-checked") !== "true") {
            targetLevel.click();
            await sleep(250);
          }
        }
      }
    } finally {
      const stillOpen = document.querySelector('gem-menu[data-test-id="gem-mode-menu"]');
      if (stillOpen && isVisible(stillOpen)) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await sleep(150);
      }
    }
  }

  async function sendMessage(message, options = {}) {
    let sendClicked = false;
    try {
      if (typeof message !== "string" || !message.trim()) {
        throw new Error("A non-empty Gemini message is required.");
      }
      const existingConversationUrl = conversationUrl();
      const ready = await waitFor(() => getComposer(), SEND_READY_TIMEOUT_MS);
      if (!ready) throw new Error("Gemini composer did not become available.");

      // Gemini cannot queue messages: stop any active generation before sending.
      if (options.stopBeforeSend || existingConversationUrl) {
        const stopButton = getStopButton();
        if (stopButton || isRunning()) {
          if (stopButton) stopButton.click();
          const stopped = await waitForStableStop(30_000);
          if (!stopped) throw new Error("Gemini did not stop the active response before sending.");
          await sleep(400);
        }
      }

      if (!existingConversationUrl && (options.geminiModel || options.geminiThinkingLevel)) {
        await selectGeminiMode(options.geminiModel, options.geminiThinkingLevel);
      }

            const freshComposer = await waitFor(() => getComposer(), 15_000);
      if (!freshComposer) throw new Error("Gemini composer disappeared before typing.");
      const previousUserCount = userQueries().length;

      insertMessage(freshComposer.editor, message);
      await sleep(SEND_SETTLE_MS);

      const sendButton = await waitFor(() => getSendButton(), 15_000);
      sendClicked = true;
      if (sendButton) {
        sendButton.click();
      } else {
        freshComposer.editor.focus();
        freshComposer.editor.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        }));
      }

      await sleep(SEND_SETTLE_MS);

      const savedUrl = existingConversationUrl ?? await waitFor(() => conversationUrl(), SEND_NAVIGATION_TIMEOUT_MS);
      if (!savedUrl) {
        throw new Error("Gemini did not navigate to a saved /app/<id> conversation URL after sending.");
      }

      const confirmed = await waitFor(() => {
        if (userQueries().length > previousUserCount) return true;
        const current = getComposer();
        const editorEmpty = current && !(current.editor.innerText || current.editor.textContent || "").trim();
        if (editorEmpty && isRunning()) return true;
        return false;
      }, SEND_NAVIGATION_TIMEOUT_MS);
      if (!confirmed) {
        throw new Error("Delivery uncertain after Send: Gemini did not show the submitted prompt or start generating.");
      }

      const title = threadTitle();
      return { status: "sent", conversationUrl: savedUrl, ...(title ? { title } : {}) };
    } catch (error) {
      if (!sendClicked && error instanceof Error) error.retryable = true;
      if (sendClicked && error instanceof Error && !error.message.startsWith("Delivery uncertain after Send:")) {
        throw new Error(`Delivery uncertain after Send: ${error.message}`);
      }
      throw error;
    }
  }

  // Manual stop pauses RALPH on that thread.
  document.addEventListener("click", (event) => {
    if (!event.isTrusted || globalThis[handlerKey]?.version !== contentScriptVersion) return;
    const button = event.target?.closest?.("button");
    const url = conversationUrl();
    if (!button || !url) return;
    const stop = getStopButton();
    if (stop && (button === stop || stop.contains(button))) {
      void Promise.resolve(extensionApi.runtime.sendMessage({
        type: PAUSE_THREAD_TYPE,
        conversationUrl: url,
      })).catch(() => undefined);
    }
  }, true);

  // Observe Gemini activity & title for RALPH loop tracking.
  function installActivityObserver() {
    let lastUrl = null;
    let lastActivity = null;
    let lastTitle = null;
    const report = () => {
      if (globalThis[handlerKey]?.version !== contentScriptVersion) return;
      const url = conversationUrl();
      if (!url) {
        lastUrl = null;
        lastActivity = null;
        return;
      }
      const title = threadTitle();
      if (title && (title !== lastTitle || url !== lastUrl)) {
        lastTitle = title;
        void Promise.resolve(extensionApi.runtime.sendMessage({
          type: TITLE_OBSERVED_TYPE,
          conversationUrl: url,
          title,
        })).catch(() => undefined);
      }
      const activity = isRunning() ? "running" : (userQueries().length > 0 ? "idle" : null);
      if (!activity) return;
      if (url !== lastUrl || activity !== lastActivity) {
        lastUrl = url;
        lastActivity = activity;
        void Promise.resolve(extensionApi.runtime.sendMessage({
          type: REACTIVATE_RALPH_TYPE,
          conversationUrl: url,
          activity,
          ...(title ? { title } : {}),
        })).catch(() => undefined);
      }
    };
    const timer = setInterval(report, 1500);
    if (typeof timer.unref === "function") timer.unref();
    report();
  }

  installActivityObserver();

  // Folded Gemini Auto-Allow Tools (auto-clicks "Always allow" on remy-confirmation-card-v2 cards)
  function installGeminiAutoAllow() {
    const CARD_SELECTOR = [
      "remy-confirmation-card-v2",
      "remy-confirmation-card",
      'gem-banner[class*="remy-confirmation-card"]',
      'action-card [class*="confirmation-card"]',
    ].join(", ");
    const CLICK_DELAY_MS = 150;
    const RETRY_COOLDOWN_MS = 1500;
    const MAX_ATTEMPTS_PER_BUTTON = 3;

    let enabled = true;
    let targetPhrases = ["always allow"];
    let allowedConnectors = [];
    const buttonState = new WeakMap();
    let scanTimer = null;

    const normalizeText = (str) => String(str || "").replace(/\s+/g, " ").trim().toLowerCase();
    const parseCsv = (raw) => String(raw || "").split(",").map(normalizeText).filter(Boolean);

    const isClickable = (el) => {
      if (!el || !el.isConnected) return false;
      if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.pointerEvents === "none" || parseFloat(style.opacity) === 0) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const getButtonLabel = (btn) => normalizeText(btn.innerText || btn.textContent || btn.getAttribute("aria-label"));
    const matchesPhrase = (label) => Boolean(label) && targetPhrases.some((phrase) => label === phrase || label.startsWith(phrase + " "));

    const matchesConnector = (card) => {
      if (allowedConnectors.length === 0) return true;
      const connectorEl = card.querySelector(".header-text, [data-test-id='gem-banner-title-slot'] h3");
      const norm = normalizeText(connectorEl ? connectorEl.textContent : "");
      return allowedConnectors.some((f) => norm === f || norm.includes(f));
    };

    const findTargetButton = (card) => {
      const primaryBtns = card.querySelectorAll(
        ".button-group gem-button.primary-button button, .button-row gem-button.primary-button button",
      );
      for (const btn of primaryBtns) {
        if (isClickable(btn) && matchesPhrase(getButtonLabel(btn))) return btn;
      }
      const allBtns = card.querySelectorAll('button, [role="button"]');
      for (const btn of allBtns) {
        if (isClickable(btn) && matchesPhrase(getButtonLabel(btn))) return btn;
      }
      return null;
    };

    const scanCards = () => {
      if (globalThis[handlerKey]?.version !== contentScriptVersion) return;
      if (!enabled || targetPhrases.length === 0) return;
      const cards = document.querySelectorAll(CARD_SELECTOR);
      if (cards.length === 0) return;

      const now = Date.now();
      const seen = new Set();
      for (const card of cards) {
        if (!matchesConnector(card)) continue;
        const btn = findTargetButton(card);
        if (!btn || seen.has(btn)) continue;
        seen.add(btn);

        const state = buttonState.get(btn) || { attempts: 0, lastClick: 0, pending: false };
        if (state.pending || state.attempts >= MAX_ATTEMPTS_PER_BUTTON || now - state.lastClick < RETRY_COOLDOWN_MS) continue;

        state.pending = true;
        buttonState.set(btn, state);
        setTimeout(() => {
          state.pending = false;
          if (globalThis[handlerKey]?.version !== contentScriptVersion) return;
          if (!enabled || !isClickable(btn)) return;
          state.attempts += 1;
          state.lastClick = Date.now();
          buttonState.set(btn, state);
          btn.click();
        }, CLICK_DELAY_MS);
      }
    };

    const scheduleScan = () => {
      if (scanTimer) return;
      scanTimer = setTimeout(() => {
        scanTimer = null;
        scanCards();
      }, 80);
    };

    const applyStorage = (data) => {
      if (!data) return;
      if (data.geminiAutoAllow !== undefined) enabled = data.geminiAutoAllow !== false;
      if (typeof data.geminiAutoAllowPhrases === "string") {
        const parsed = parseCsv(data.geminiAutoAllowPhrases);
        targetPhrases = parsed.length ? parsed : ["always allow"];
      }
      if (typeof data.geminiAutoAllowConnectorFilter === "string") {
        allowedConnectors = parseCsv(data.geminiAutoAllowConnectorFilter);
      }
      if (enabled) scheduleScan();
    };

    void Promise.resolve(
      extensionApi.storage?.local?.get({
        geminiAutoAllow: true,
        geminiAutoAllowPhrases: "always allow",
        geminiAutoAllowConnectorFilter: "",
      }),
    ).then(applyStorage).catch(() => undefined);

    extensionApi.storage?.onChanged?.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.geminiAutoAllow) enabled = changes.geminiAutoAllow.newValue !== false;
      if (changes.geminiAutoAllowPhrases) {
        const parsed = parseCsv(changes.geminiAutoAllowPhrases.newValue);
        targetPhrases = parsed.length ? parsed : ["always allow"];
      }
      if (changes.geminiAutoAllowConnectorFilter) {
        allowedConnectors = parseCsv(changes.geminiAutoAllowConnectorFilter.newValue);
      }
      if (enabled) scheduleScan();
    });

    const startObserver = () => {
      if (!document.documentElement) {
        setTimeout(startObserver, 50);
        return;
      }
      const observer = new MutationObserver((mutations) => {
        if (!enabled || globalThis[handlerKey]?.version !== contentScriptVersion) return;
        for (const m of mutations) {
          if (m.addedNodes && m.addedNodes.length > 0) {
            scheduleScan();
            return;
          }
          if (m.type === "attributes" && m.target?.closest?.(CARD_SELECTOR)) {
            scheduleScan();
            return;
          }
        }
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["aria-disabled", "disabled", "class", "style"],
      });
      scheduleScan();
    };
    startObserver();

    // Runs in both foreground and background tabs so automated Gemini workers never stall on permission cards.
    const fallbackTimer = setInterval(() => {
      if (enabled && globalThis[handlerKey]?.version === contentScriptVersion) scanCards();
    }, 1000);
    if (typeof fallbackTimer.unref === "function") fallbackTimer.unref();
  }

  installGeminiAutoAllow();


  extensionApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (globalThis[handlerKey]?.version !== contentScriptVersion) return;
    if (message?.type !== AUTOMATION_TYPE || !message.command) return;
    void runAutomation(message.command).then(
      (result) => sendResponse({ ok: true, result }),
      (error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        retryable: error?.retryable === true,
      }),
    );
    return true;
  });

  async function runAutomation(command) {
    await waitForAutomationResume();
    if (command.kind === "page_health") return pageHealth();
    if (command.kind === "stop_thread") return await stopThread();
    if (command.kind === "send_message") {
      return await sendMessage(command.message, {
        stopBeforeSend: command.stopBeforeSend === true,
        geminiModel: command.geminiModel,
        geminiThinkingLevel: command.geminiThinkingLevel,
      });
    }
    if (command.kind === "inspect_thread") {
      const url = conversationUrl();
      const result = await inspectThread();
      if (url && url !== conversationUrl()) {
        throw new Error("The observed Gemini thread navigated away during inspection.");
      }
      return result;
    }
    throw new Error(`Unsupported Gemini support command: ${command.kind}`);
  }
})();
