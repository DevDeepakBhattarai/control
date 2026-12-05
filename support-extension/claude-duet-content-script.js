(() => {
  const handlerKey = "__localCodexClaudeDuetSupportInstalled";
  const contentScriptVersion = "1.24.1";
  if (globalThis[handlerKey]?.version === contentScriptVersion) return;
  globalThis[handlerKey] = { version: contentScriptVersion };

  const extensionApi = globalThis.browser ?? globalThis.chrome;
  if (!extensionApi?.runtime?.sendMessage || !extensionApi?.runtime?.onMessage) return;

  const CLAUDE_ORIGIN = ["https:", "", "claude.ai"].join("/");
  const AUTOMATION_TYPE = "local-codex-support/automation-v1";
  const TITLE_OBSERVED_TYPE = "local-codex-support/title-observed-v1";

  const SEND_SETTLE_MS = 500;
  const READY_TIMEOUT_MS = 2 * 60_000;
  const CHANNEL_CREATE_TIMEOUT_MS = 30_000;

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
      if (parsed.origin !== CLAUDE_ORIGIN) return null;
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (segments.length === 2 && segments[0].toLowerCase() === "duet" && /^chan_[A-Za-z0-9_-]+$/i.test(segments[1])) {
        return `${CLAUDE_ORIGIN}/duet/${segments[1]}`;
      }
      if (segments.length === 1 && segments[0].toLowerCase() === "duet") {
        return `${CLAUDE_ORIGIN}/duet`;
      }
      return null;
    } catch {
      return null;
    }
  }

  function channelIdFromUrl(url = location) {
    const normalized = conversationUrl(url);
    if (!normalized) return null;
    const segments = new URL(normalized).pathname.split("/").filter(Boolean);
    return segments[1] ?? "main";
  }

  function activeChannelTitle() {
    const id = channelIdFromUrl();
    if (id && id !== "main") {
      const link = document.querySelector(`a[data-part="room-row"][data-room-id="${id}"]`);
      const name = link?.textContent?.trim();
      if (name) return `Duet: ${name}`.slice(0, 200);
    }
    const raw = document.title?.trim().replace(/\s+-\s+Claude$/i, "").trim();
    if (raw && !/^Claude(?:\s+Duet)?$/i.test(raw)) return raw.slice(0, 200);
    return id && id !== "main" ? `Duet: ${id}` : "Claude Duet";
  }

  function isVisible(element) {
    if (!element) return false;
    if (!element.getClientRects?.().length) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  }

  // Claude's menus and dialogs fade in from opacity 0 and stay mounted while they fade out, and both steps
  // wait for animation frames. Automation tabs are hidden, so an opening dialog can stay at opacity 0 and a
  // closed menu can linger. Treat an overlay as present when it is laid out and not closing, at any opacity.
  function isOpenOverlayElement(element) {
    if (!element?.getClientRects?.().length) return false;
    if (element.closest('[data-closed], [data-ending-style]')) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden";
  }

  function isActionableButton(button) {
    return Boolean(
      button &&
      isVisible(button) &&
      !button.disabled &&
      button.getAttribute?.("aria-disabled") !== "true",
    );
  }

  function assertDuetAccessible() {
    const bodyText = document.body?.innerText ?? "";
    if (/Claude Duet isn[\u2019']t available on this account yet/i.test(bodyText)) {
      throw new Error("CLAUDE_DUET_UNAVAILABLE: The signed-in Claude account does not have Claude Duet access.");
    }
  }

  function getComposer() {
    const editor =
      document.querySelector('textarea[data-cds="ChatComposerEditor"]') ??
      document.querySelector('[data-testid="messages-composer"] textarea') ??
      document.querySelector('textarea[aria-label*="Message"]');
    if (!editor || !isVisible(editor)) return null;
    const composer =
      editor.closest('[data-cds="ChatComposer"]') ??
      editor.closest('[data-testid="messages-composer"]') ??
      editor.closest("form") ??
      document.body;
    return { composer, editor };
  }

  function getSendButton(composer = document) {
    const candidates = [
      ...composer.querySelectorAll('button[aria-label="Send"], button[aria-label*="Send message" i], button[type="submit"]'),
    ];
    return candidates.find((button) => {
      const label = (button.getAttribute("aria-label") ?? button.textContent ?? "").trim().toLowerCase();
      if (/feedback|stop|cancel|close/.test(label)) return false;
      return isActionableButton(button);
    }) ?? null;
  }

  function getStopButton(root = document) {
    const scope = getComposer()?.composer ?? root;
    const candidates = [
      ...scope.querySelectorAll('button[aria-label*="Stop" i], button[data-testid*="stop" i]'),
    ];
    return candidates.find((button) => isActionableButton(button)) ?? null;
  }

  function setNativeInputValue(element, value) {
    element.focus();
    const proto = element.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function triggerPointerClick(element) {
    element.focus?.();
    element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
    element.click();
  }

  async function sleep(ms) {
    await waitForAutomationResume();
    await new Promise((resolve) => setTimeout(resolve, ms));
    await waitForAutomationResume();
  }

  async function waitFor(predicate, timeoutMs) {
    const deadline = timeoutMs === undefined ? Infinity : automationNow() + timeoutMs;
    while (automationNow() < deadline) {
      assertDuetAccessible();
      const value = predicate();
      if (value) return value;
      await sleep(75);
    }
    return null;
  }

  function listChannelIds() {
    return new Set(
      [...document.querySelectorAll('a[data-part="room-row"][data-room-id]')]
        .map((el) => el.getAttribute("data-room-id"))
        .filter(Boolean),
    );
  }

  async function createChannel(rawName) {
    const name = (rawName || `task-${Date.now().toString(36)}`).trim().slice(0, 80);
    const existingIds = listChannelIds();
    const startingUrl = conversationUrl();

    // Ensure sidebar is expanded if hidden.
    let newBtn = document.querySelector('button[data-part="room-new"], button[aria-label="New channel or group"]');
    if (!newBtn || !isVisible(newBtn)) {
      const showSidebar = document.querySelector('button[aria-label="Show sidebar"]');
      if (showSidebar && isActionableButton(showSidebar)) {
        triggerPointerClick(showSidebar);
        await sleep(300);
      }
      newBtn = await waitFor(
        () => {
          const btn = document.querySelector('button[data-part="room-new"], button[aria-label="New channel or group"]');
          return btn && isVisible(btn) ? btn : null;
        },
        CHANNEL_CREATE_TIMEOUT_MS,
      );
    }
    if (!newBtn) throw new Error("Claude Duet 'New channel' button did not become available.");

    // Open the menu and select "New channel".
    triggerPointerClick(newBtn);
    const menuItem = await waitFor(
      () => {
        const items = [...document.querySelectorAll('[role="menuitem"]')];
        const menuMatch = items.find((el) => isOpenOverlayElement(el) && /^New channel$/i.test((el.textContent ?? "").trim()));
        if (menuMatch) return menuMatch;
        return [...document.querySelectorAll('[role="menu"] button, [data-base-ui-portal] button')]
          .find((el) => el !== newBtn && !el.matches('[data-part="room-new"]') && isOpenOverlayElement(el) && /^New channel$/i.test((el.textContent ?? "").trim()));
      },
      10_000,
    );
    if (menuItem) {
      triggerPointerClick(menuItem);
    }

    // Fill out the New channel dialog.
    const dialogState = await waitFor(() => {
      const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(isOpenOverlayElement);
      for (const dialog of dialogs) {
        const input = dialog.querySelector("input");
        const submit = [...dialog.querySelectorAll('button[type="submit"], button')].find((btn) =>
          /^Create$/i.test((btn.textContent ?? "").trim()),
        );
        if (input && submit) return { dialog, input, submit };
      }
      return null;
    }, 10_000);
    if (!dialogState) throw new Error("Claude Duet 'New channel' dialog did not open.");

    setNativeInputValue(dialogState.input, name);
    await sleep(250);

    const enabledSubmit = await waitFor(() => {
      const btn = [...dialogState.dialog.querySelectorAll('button[type="submit"], button')].find((el) =>
        /^Create$/i.test((el.textContent ?? "").trim()) && isOpenOverlayElement(el) && !el.disabled &&
          el.getAttribute("aria-disabled") !== "true",
      );
      return btn ?? null;
    }, 10_000);
    if (!enabledSubmit) throw new Error("Claude Duet 'Create' channel button did not become enabled.");
    enabledSubmit.click();

    // Wait for URL navigation to the newly created /duet/chan_<id> channel, or discover it in the sidebar.
    const createdUrl = await waitFor(() => {
      const current = conversationUrl();
      if (current && current !== startingUrl && /\/duet\/chan_/i.test(current)) {
        return current;
      }
      const links = [...document.querySelectorAll('a[data-part="room-row"][data-room-id]')];
      const fresh = links.find((link) => {
        const id = link.getAttribute("data-room-id");
        return id && !existingIds.has(id);
      });
      if (fresh) {
        const id = fresh.getAttribute("data-room-id");
        if (channelIdFromUrl() !== id) fresh.click();
        return `${CLAUDE_ORIGIN}/duet/${id}`;
      }
      return null;
    }, CHANNEL_CREATE_TIMEOUT_MS);

    if (!createdUrl) {
      throw new Error(`Claude Duet did not finish creating channel ${JSON.stringify(name)}.`);
    }

    // Wait until location actually reflects the created channel and its composer is ready.
    await waitFor(() => conversationUrl() === createdUrl && getComposer(), CHANNEL_CREATE_TIMEOUT_MS);
    await sleep(400);
    return { conversationUrl: createdUrl, title: `Duet: ${name}` };
  }

  async function sendMessage(message, options = {}) {
    let sendClicked = false;
    try {
      assertDuetAccessible();
      if (typeof message !== "string" || !message.trim()) {
        throw new Error("A non-empty Claude Duet message is required.");
      }

      const initialReady = await waitFor(() => getComposer() || document.querySelector('button[data-part="room-new"]'), READY_TIMEOUT_MS);
      if (!initialReady) throw new Error("Claude Duet did not finish loading.");

      let createdTitle;
      if (options.createChannel) {
        const created = await createChannel(options.channelName);
        createdTitle = created.title;
      }

      const ready = await waitFor(() => getComposer(), READY_TIMEOUT_MS);
      if (!ready) throw new Error("Claude Duet message composer did not become available.");

      setNativeInputValue(ready.editor, message);
      await sleep(SEND_SETTLE_MS);

      const sendButton = await waitFor(() => getSendButton(ready.composer), 15_000);
      if (!sendButton) throw new Error("Claude Duet Send button did not become actionable.");

      sendClicked = true;
      sendButton.click();
      await sleep(SEND_SETTLE_MS);

      const cleared = await waitFor(() => {
        const current = getComposer();
        return current ? !(current.editor.value ?? "").trim() : false;
      }, 30_000);
      if (!cleared) {
        throw new Error("Delivery uncertain after Send: Claude Duet composer did not clear after clicking Send.");
      }

      const savedUrl = conversationUrl() ?? `${CLAUDE_ORIGIN}/duet`;
      const title = createdTitle ?? activeChannelTitle();
      return { status: "sent", conversationUrl: savedUrl, ...(title ? { title } : {}) };
    } catch (error) {
      if (!sendClicked && error instanceof Error) error.retryable = true;
      if (sendClicked && error instanceof Error && !error.message.startsWith("Delivery uncertain after Send:")) {
        throw new Error(`Delivery uncertain after Send: ${error.message}`);
      }
      throw error;
    }
  }

  async function stopThread() {
    assertDuetAccessible();
    const currentUrl = conversationUrl() ?? `${CLAUDE_ORIGIN}/duet`;
    const stopButton = getStopButton();
    if (!stopButton) return { status: "idle", conversationUrl: currentUrl };
    stopButton.click();
    await waitFor(() => !getStopButton(), 15_000);
    return { status: "stopped", conversationUrl: currentUrl };
  }

  async function inspectThread() {
    assertDuetAccessible();
    const title = activeChannelTitle();
    const ready = await waitFor(() => getComposer(), 8_000);
    if (!ready) return { status: "loading", ...(title ? { title } : {}) };
    if (getStopButton()) return { status: "running", ...(title ? { title } : {}) };
    return {
      status: "idle",
      ...(title ? { title } : {}),
      workedSeconds: null,
      users: [],
      assistant: {
        synthetic: true,
        hasMedia: false,
        text: "[Claude Duet channel ready; delegated task completion is tracked via report file.]",
      },
    };
  }

  function pageHealth() {
    assertDuetAccessible();
    return { status: "ok" };
  }

  // Periodically report observed channel titles.
  let lastReportedUrl = null;
  let lastReportedTitle = null;
  const titleTimer = setInterval(() => {
    if (globalThis[handlerKey]?.version !== contentScriptVersion) return;
    const url = conversationUrl();
    const title = activeChannelTitle();
    if (url && title && (url !== lastReportedUrl || title !== lastReportedTitle)) {
      lastReportedUrl = url;
      lastReportedTitle = title;
      void Promise.resolve(extensionApi.runtime.sendMessage({
        type: TITLE_OBSERVED_TYPE,
        conversationUrl: url,
        title,
      })).catch(() => undefined);
    }
  }, 3000);
  if (typeof titleTimer.unref === "function") titleTimer.unref();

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
        createChannel: command.createChannel === true,
        channelName: command.channelName,
      });
    }
    if (command.kind === "inspect_thread") return await inspectThread();
    throw new Error(`Unsupported Claude Duet support command: ${command.kind}`);
  }
})();
