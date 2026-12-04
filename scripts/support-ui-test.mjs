import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 380, height: 700 }, timezoneId: "Asia/Katmandu" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const url = id => `https://chatgpt.com/c/${id}`;
  const parentId = "11111111-1111-4111-8111-111111111111";
  const reviewId = "22222222-2222-4222-8222-222222222222";
  const baseThread = { registeredAt: new Date().toISOString(), nextCheckAt: Date.now() + 1800_000 };
  const parent = { ...baseThread, threadId: parentId, conversationUrl: url(parentId), title: "Implement feature", state: "active", waitingForTask: true };
  const active = { ...baseThread, threadId: "33333333-3333-4333-8333-333333333333", conversationUrl: url("33333333-3333-4333-8333-333333333333"), title: "Check remaining work", state: "active", activity: "idle" };
  const legacyActive = { ...active, threadId: "44444444-4444-4444-8444-444444444444", title: "Legacy active with settlement", settledAt: new Date().toISOString() };
  const complete = Array.from({ length: 24 }, (_, index) => ({ ...baseThread,
    threadId: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
    conversationUrl: url(`00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`),
    title: `Completed task ${index}`, state: "complete", activity: "idle", lastCheckedAt: new Date(Date.now() - index * 60_000).toISOString(),
  }));
  const task = { jobId: reviewId, childThreadId: reviewId, childConversationUrl: url(reviewId) + "?temporary-chat=true", parentThreadId: parentId, parentConversationUrl: url(parentId), title: "Independent review", state: "pending", createdAt: new Date().toISOString() };
  const startup = { jobId: "55555555-5555-4555-8555-555555555555", parentThreadId: parentId, parentConversationUrl: url(parentId), title: "Worker startup", state: "pending", preparationError: "The dedicated Voice conversation is protected from thread automation.", createdAt: new Date().toISOString() };
  const tasks = [task];
  let settingsRequests = 0;
  const ralphSettings = { loopIntervalSeconds: 180, minWorkedSeconds: 1800 };
  let cancelled = false;
  let automationPausedUntil = 0;
  let schedules = [];
  let scheduleRequests = 0;
  let scheduleUpdates = 0;
  let rejectScheduleEdits = false;
  let rejectDismissal = false;
  const installExtensionFixture = () => {
    globalThis.closedViews = 0;
    globalThis.openedChats = [];
    globalThis.activatedChats = [];
    globalThis.existingTabs = [{ id: 7, windowId: 3, url: "https://example.com" }];
    globalThis.close = () => { globalThis.closedViews += 1; };
    globalThis.chrome = {
      storage: { local: { async get(defaults) { return defaults; }, async set() {}, async remove() {} } },
      runtime: { async sendMessage() {} },
      tabs: { async query() { return globalThis.existingTabs; },
        async create(options) { globalThis.openedChats.push(options.url); }, async update(id) { globalThis.activatedChats.push(id); } },
    };
  };
  await page.addInitScript(installExtensionFixture);
  const serveSidebar = async route => {
    const pathname = new URL(route.request().url()).pathname;
    let data;
    if (pathname === "/chatgpt-support/ralph/threads") data = { threads: [parent, active, legacyActive, ...complete], tasks: tasks.filter(task => !task.dismissedAt), continuationEnabled: true, automationPausedUntil };
    else if (pathname === "/chatgpt-support/ralph/register") {
      const input = route.request().postDataJSON();
      const thread = [parent, active, legacyActive].find(thread => thread.conversationUrl === input.conversationUrl);
      if (thread && typeof input.paused === "boolean") thread.paused = input.paused;
      data = { status: input.paused ? "paused" : "resumed" };
    }
    else if (pathname === "/chatgpt-support/ralph/settings") {
      settingsRequests += 1;
      if (route.request().method() === "PUT") Object.assign(ralphSettings, route.request().postDataJSON());
      data = ralphSettings;
    }
    else if (pathname === "/chatgpt-support/ralph/projects") data = { projects: [] };
    else if (pathname === "/chatgpt-support/schedules") {
      if (route.request().method() === "POST") {
        scheduleRequests++;
        const input = route.request().postDataJSON();
        schedules.push({ ...input, id: "99999999-9999-4999-8999-999999999999", state: "pending" });
        data = { task: schedules.at(-1) };
      } else data = { tasks: schedules };
    } else if (pathname.startsWith("/chatgpt-support/schedules/") && route.request().method() === "PUT" && !pathname.endsWith("/cancel")) {
      scheduleUpdates++;
      if (rejectScheduleEdits) { await route.fulfill({ status: 409, json: { error: "A run that has started cannot be changed." } }); return; }
      const input = route.request().postDataJSON();
      delete schedules[0].repeatIntervalSeconds;
      Object.assign(schedules[0], input);
      data = { task: schedules[0] };
    } else if (pathname.endsWith("/cancel") && pathname.startsWith("/chatgpt-support/schedules/")) {
      schedules[0].state = "cancelled";
      data = { task: schedules[0] };
    } else if (pathname.startsWith("/chatgpt-support/schedules/") && route.request().method() === "DELETE") {
      schedules = []; data = { status: "removed" };
    } else if (pathname.startsWith("/chatgpt-support/tasks/")) {
      const target = tasks.find(job => pathname.endsWith(job.jobId));
      const action = route.request().postDataJSON().action;
      if (action === "dismiss") {
        if (rejectDismissal) { await route.fulfill({ status: 409, json: { error: "Could not save task dismissal." } }); return; }
        target.dismissedAt = new Date().toISOString();
      } else if (action === "pause" || action === "resume") target.paused = action === "pause";
      else {
        assert.equal(action, "cancel");
        cancelled = true;
        target.state = "cancelled";
        parent.waitingForTask = false;
        parent.activity = "running";
      }
      data = { status: "accepted" };
    }
    if (data) { await route.fulfill({ json: data }); return; }
    if (pathname === "/config.js") {
      const endpoint = suffix => `http://127.0.0.1:19999/chatgpt-support/ralph/${suffix}`;
      await route.fulfill({ contentType: "text/javascript", body: `globalThis.LOCAL_CODEX_THREAD_SYNC = ${JSON.stringify({ extensionToken: "test-token", ralphProjectsUrl: endpoint("projects"), ralphRegisterUrl: endpoint("register"), ralphSettingsUrl: endpoint("settings"), ralphThreadsUrl: endpoint("threads") })};` });
      return;
    }
    const file = pathname.slice(1);
    if (!["popup.html", "popup.js", "popup.css"].includes(file)) { await route.abort(); return; }
    await route.fulfill({ contentType: file.endsWith("html") ? "text/html" : file.endsWith("css") ? "text/css" : "text/javascript", body: await readFile(`support-extension/${file}`, "utf8") });
  };
  await page.route("http://127.0.0.1:19999/**", serveSidebar);
  await page.goto("http://127.0.0.1:19999/popup.html?view=sidepanel");
  await page.locator("#activeCount").getByText("2", { exact: true }).waitFor();
  assert.deepEqual(await page.locator("#threadList .thread-id").allTextContents(), ["Check remaining work", "Legacy active with settlement"]);
  assert.equal(await page.locator("#workingSection").getAttribute("open"), "", "working chats are visible on opening the sidebar");
  assert.equal(await page.locator("#workingCount").textContent(), "1");
  assert.equal(await page.locator("#settledCount").textContent(), "24");
  assert.equal(await page.locator("#panel-threads").getByText("Completed task 0", { exact: true }).count(), 0, "completed chats cannot crowd active work");
  assert.equal(await page.getByRole("button", { name: "Run continuously", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Sidebar", exact: true }).count(), 0);
  assert.equal(settingsRequests, 0);
  const taskLink = page.locator("#subagentThreadList .task-preview");
  assert.equal(await taskLink.getAttribute("href"), task.childConversationUrl);
  await taskLink.click();
  assert.deepEqual(await page.evaluate(() => globalThis.openedChats), [task.childConversationUrl], "one click opens the task conversation");
  assert.equal(await page.locator("#panel-threads").isVisible(), true, "opening a task keeps the thread list visible");
  await page.evaluate(chatUrl => { globalThis.existingTabs.push({ id: 9, windowId: 3, url: chatUrl }); }, task.childConversationUrl);
  await taskLink.focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => globalThis.activatedChats), [9], "keyboard opening reuses an existing task tab");
  assert.deepEqual(await page.evaluate(() => globalThis.openedChats), [task.childConversationUrl], "reopening does not create a duplicate tab");
  assert.equal(await page.evaluate(() => globalThis.closedViews), 0);
  await page.getByRole("tab", { name: /Settled/ }).click();
  assert.equal(await page.getByRole("button", { name: "Mark active", exact: true }).count(), 0, "settled cards offer no contradictory active action");
  await page.locator("#settledList .thread-id").last().scrollIntoViewIfNeeded();
  assert.equal(await page.locator("#settledList .thread-id").last().isVisible(), true, "long completed lists remain scrollable");
  assert.ok(await page.locator("main").evaluate(node => node.scrollTop > 0));
  await page.getByRole("searchbox", { name: "Search threads" }).fill("Completed task 23");
  assert.equal(await page.locator("#settledList .thread-id").count(), 1);
  await page.getByRole("searchbox", { name: "Search threads" }).fill("");
  await page.getByRole("tab", { name: "Threads", exact: true }).click();
  const activeCard = page.locator(".thread").filter({ hasText: active.title });
  await activeCard.getByRole("button", { name: "Pause", exact: true }).click();
  await activeCard.getByRole("button", { name: "Resume", exact: true }).waitFor();
  assert.equal(active.paused, true);
  assert.equal(await activeCard.getByRole("button", { name: "Check now", exact: true }).count(), 0);
  await activeCard.getByRole("button", { name: "Resume", exact: true }).click();
  await activeCard.getByRole("button", { name: "Pause", exact: true }).waitFor();
  assert.equal(active.paused, false);
  await page.getByRole("button", { name: "Pause task", exact: true }).click();
  await page.getByRole("button", { name: "Resume task", exact: true }).waitFor();
  assert.equal(task.paused, true);
  await page.getByRole("button", { name: "Resume task", exact: true }).click();
  await page.getByRole("button", { name: "Pause task", exact: true }).waitFor();
  assert.equal(task.paused, false);
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Cancel task", exact: true }).click();
  await page.locator("#subagentThreadsSection").waitFor({ state: "hidden" });
  assert.equal(cancelled, true);
  const failedTask = { ...task, jobId: "66666666-6666-4666-8666-666666666666",
    title: "Review found regression", state: "complete", outcome: "failed",
    completedAt: new Date().toISOString() };
  tasks.push(failedTask);
  await page.locator("#refreshThreads").click();
  await page.locator("#taskHistorySection").waitFor({ state: "visible" });
  assert.equal(await page.locator("#taskHistoryList .task-card").filter({ hasText: "Review found regression" }).count(), 1,
    "completed failures remain findable in recent task history");
  await page.locator("#taskHistorySection summary").click();
  const historicalCard = page.locator("#taskHistoryList .task-card").filter({ hasText: "Review found regression" });
  assert.match(await historicalCard.textContent(), /Report: failed/);
  await historicalCard.locator(".task-preview").click();
  assert.deepEqual(await page.evaluate(() => globalThis.activatedChats), [9, 9], "recent task results open the conversation directly");
  const orphaned = { ...startup, jobId: "77777777-7777-4777-8777-777777777777",
    title: "Worker startup without a chat", state: "cancelled", paused: true, parentConversationUrl: undefined,
    preparationError: "Chrome is running, but Local Codex Support did not connect as a threadMessaging executor. Reload the support extension and enable the automation executor." };
  tasks.push(orphaned);
  await page.locator("#refreshThreads").click();
  const orphanedCard = page.locator("#taskHistoryList .task-card").filter({ hasText: orphaned.title });
  assert.equal(await orphanedCard.locator(".pill").textContent(), "Cancelled",
    "terminal task status takes priority over stale errors and pause flags");
  assert.equal(await orphanedCard.getByRole("link").count(), 0);
  await page.setViewportSize({ width: 360, height: 700 });
  await orphanedCard.scrollIntoViewIfNeeded();
  assert.equal(await orphanedCard.getByRole("button", { name: "Dismiss", exact: true }).isVisible(), true,
    "a failed startup with no parent or worker chat still has an action");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "actions fit a narrow sidebar");
  await mkdir(".data/runtime", { recursive: true });
  await page.screenshot({ path: ".data/runtime/task-history-actions.png" });
  rejectDismissal = true;
  await orphanedCard.getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.locator("#threadsStatus").getByText("Could not save task dismissal.", { exact: true }).waitFor();
  assert.equal(await orphanedCard.isVisible(), true, "a failed request leaves the task available");
  await orphanedCard.getByRole("button", { name: "Dismiss", exact: true }).waitFor();
  rejectDismissal = false;
  await orphanedCard.getByRole("button", { name: "Dismiss", exact: true }).focus();
  await page.keyboard.press("Enter");
  await orphanedCard.waitFor({ state: "detached" });
  await page.reload();
  await page.locator("#connectionLabel").getByText("Connected", { exact: true }).waitFor();
  assert.equal(await orphanedCard.count(), 0, "dismissed results stay hidden after reopening the sidebar");
  await page.setViewportSize({ width: 380, height: 700 });
  tasks.push(startup);
  await page.locator("#refreshThreads").click();
  const startupCard = page.locator("#subagentThreadList .task-card").filter({ hasText: "Worker startup" });
  assert.equal(await startupCard.locator(".task-preview").getAttribute("href"), null, "a failed startup has no dead conversation link");
  assert.match(await startupCard.textContent(), /No task conversation yet/);
  assert.match(await startupCard.textContent(), /dedicated Voice conversation/);
  await startupCard.getByRole("link", { name: "Open parent chat" }).click();
  assert.deepEqual(await page.evaluate(() => globalThis.openedChats), [startup.parentConversationUrl],
    "the reloaded sidebar opens the parent chat without relying on pre-reload navigation state");
  await startupCard.getByRole("button", { name: "Pause task" }).click();
  await startupCard.getByRole("button", { name: "Resume task" }).waitFor();
  assert.equal(await page.locator("#panel-threads").isVisible(), true, "task actions keep the thread list visible");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await page.waitForFunction(() => document.getElementById("ralphLoopIntervalSeconds").value === "180");
  assert.equal(settingsRequests, 1);
  assert.equal(await page.getByLabel("Check unfinished chats", { exact: false }).isVisible(), true, "the continuation setting is available in Settings");
  assert.equal(await page.getByLabel("Recover interrupted chats").isChecked(), true, "In-place error recovery is enabled independently of the executor and RALPH toggles");
  assert.equal(await page.getByLabel("Minimum worked duration (seconds)").inputValue(), "1800");
  await page.getByLabel("Minimum worked duration (seconds)").fill("1900");
  await page.getByRole("button", { name: "Save duration", exact: true }).click();
  await page.getByText("Final responses must have worked longer than 1900 seconds before an inspector check.", { exact: true }).waitFor();
  assert.deepEqual(ralphSettings, { loopIntervalSeconds: 180, minWorkedSeconds: 1900 }, "saving the worked duration leaves the polling interval unchanged");
  await page.getByRole("tab", { name: "Threads", exact: true }).click();
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  assert.equal(settingsRequests, 2, "settings remain lazy and cached after saving the duration");
  await page.getByRole("tab", { name: "Schedules", exact: true }).click();
  assert.match(await page.locator("#scheduleTimezone").textContent(), /Asia\/(?:Katmandu|Kathmandu)/);
  await page.getByLabel("Prompt", { exact: true }).fill("Run my scheduled check");
  const localTime = await page.evaluate(() => {
    const date = new Date(Date.now() + 3600_000);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  });
  await page.getByLabel("Date and time", { exact: true }).fill(localTime);
  const expectedUtc = await page.evaluate(() => new Date(document.getElementById("scheduleAt").value).toISOString());
  await page.getByRole("button", { name: "Schedule task", exact: true }).click();
  await page.locator("#scheduleList").getByText("Run my scheduled check", { exact: true }).waitFor();
  assert.equal(schedules[0].runAt, expectedUtc, "the local time converts to the selected instant");
  assert.equal(scheduleRequests, 1);
  const scheduleId = schedules[0].id;
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  assert.equal(await page.getByLabel("Prompt", { exact: true }).inputValue(), "Run my scheduled check");
  assert.equal(await page.evaluate(() => new Date(document.getElementById("scheduleAt").value).toISOString()), expectedUtc, "editing preserves the local time conversion");
  await page.getByLabel("Prompt", { exact: true }).fill("Updated nightly check");
  await page.getByLabel("Repeat", { exact: true }).check();
  await page.getByLabel("Every", { exact: true }).fill("2");
  await page.getByLabel("Unit", { exact: true }).selectOption("86400");
  await page.locator("#refreshSchedules").click();
  assert.equal(await page.getByLabel("Prompt", { exact: true }).inputValue(), "Updated nightly check", "refresh does not discard an edit draft");
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await page.getByText("Schedule updated.", { exact: true }).waitFor();
  assert.equal(schedules.length, 1);
  assert.equal(schedules[0].id, scheduleId);
  assert.equal(schedules[0].prompt, "Updated nightly check");
  assert.equal(schedules[0].repeatIntervalSeconds, 172800);
  assert.equal(scheduleRequests, 1, "editing never creates a second schedule");
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  assert.equal(await page.getByLabel("Every", { exact: true }).inputValue(), "2");
  assert.equal(await page.getByLabel("Unit", { exact: true }).inputValue(), "86400");
  await page.getByLabel("Repeat", { exact: true }).uncheck();
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await page.getByRole("button", { name: "Schedule task", exact: true }).waitFor();
  assert.equal(schedules[0].repeatIntervalSeconds, undefined);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByLabel("Prompt", { exact: true }).fill("Keep this draft after a rejected edit");
  rejectScheduleEdits = true;
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await page.getByText("A run that has started cannot be changed.", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Prompt", { exact: true }).inputValue(), "Keep this draft after a rejected edit");
  await page.getByRole("button", { name: "Cancel editing", exact: true }).click();
  rejectScheduleEdits = false;
  assert.equal(await page.getByLabel("Prompt", { exact: true }).inputValue(), "");
  assert.equal(scheduleUpdates, 3);
  assert.equal(schedules[0].prompt, "Updated nightly check", "failed and cancelled editing leave the saved prompt intact");
  await page.getByRole("button", { name: "Cancel schedule", exact: true }).click();
  await page.locator("#scheduleList").getByText(/Cancelled/).waitFor();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await page.locator("#scheduleList .empty").waitFor();
  await page.getByLabel("Prompt", { exact: true }).fill("Do not run in the past");
  await page.getByLabel("Date and time", { exact: true }).fill("2000-01-01T12:00");
  await page.getByRole("button", { name: "Schedule task", exact: true }).click();
  await page.getByText("Choose a future date and time.", { exact: true }).waitFor();
  assert.equal(scheduleRequests, 1, "invalid past schedules never reach the API");
  for (const [amount, unit, seconds, cadence] of [[1, "60", 60, "Every 1 minute"], [1, "3600", 3600, "Every 1 hour"], [7, "60", 420, "Every 7 minutes"], [90, "1", 90, "Every 90 seconds"]]) {
    await page.getByLabel("Prompt", { exact: true }).fill("Recurring check");
    await page.getByLabel("Date and time", { exact: true }).fill(localTime);
    await page.getByLabel("Repeat", { exact: true }).check();
    await page.getByLabel("Every", { exact: true }).fill(String(amount));
    await page.getByLabel("Unit", { exact: true }).selectOption(unit);
    await page.getByRole("button", { name: "Schedule task", exact: true }).click();
    await page.locator("#scheduleList").getByText(cadence, { exact: false }).waitFor();
    assert.equal(schedules[0].repeatIntervalSeconds, seconds, "repeat interval reaches the server in seconds");
    assert.equal(await page.locator("#scheduleInterval").isVisible(), false, "successful save resets repeat controls");
    schedules[0].state = "sending";
    await page.getByRole("button", { name: "Refresh", exact: true }).last().click();
    await page.locator("#scheduleList").getByText(/^Starting/).waitFor();
    assert.equal(await page.getByRole("button", { name: "Edit", exact: true }).count(), 0, "runs being sent cannot be edited");
    await page.getByRole("button", { name: "Stop repeating", exact: true }).click();
    await page.locator("#scheduleList").getByText(/Cancelled/).waitFor();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await page.locator("#scheduleList .empty").waitFor();
  }
  assert.equal(scheduleRequests, 5);
  await page.getByRole("tab", { name: "Threads", exact: true }).click();
  active.state = "complete";
  await page.locator("#activeCount").getByText("1", { exact: true }).waitFor();
  assert.equal(await page.locator("#threadList .thread-id").textContent(), "Legacy active with settlement", "completion moves a chat without Refresh");
  automationPausedUntil = Date.now() + 300_000;
  await page.locator("#refreshThreads").click();
  await page.locator('#connection[data-state="paused"]').waitFor();
  await page.setViewportSize({ width: 320, height: 600 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await mkdir(".data", { recursive: true });
  await page.screenshot({ path: ".data/thread-sidebar.png", fullPage: true });
  await page.getByRole("tab", { name: "Schedules", exact: true }).click();
  await page.getByLabel("Repeat", { exact: true }).check();
  await page.screenshot({ path: ".data/schedule-sidebar.png", fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  const fallbackRunAt = "2026-11-01T06:30:00.123Z";
  schedules = [{ id: "88888888-8888-4888-8888-888888888888", prompt: "DST fallback check", state: "pending", runAt: fallbackRunAt }];
  const fallbackPage = await browser.newPage({ timezoneId: "America/New_York" });
  await fallbackPage.clock.setFixedTime(new Date("2026-10-26T00:00:00.000Z"));
  fallbackPage.on("pageerror", error => errors.push(error.message));
  await fallbackPage.addInitScript(installExtensionFixture);
  await fallbackPage.route("http://127.0.0.1:19999/**", serveSidebar);
  await fallbackPage.goto("http://127.0.0.1:19999/popup.html");
  await fallbackPage.getByRole("tab", { name: "Schedules", exact: true }).click();
  await fallbackPage.getByRole("button", { name: "Edit", exact: true }).click();
  assert.match(await fallbackPage.getByLabel("Date and time", { exact: true }).inputValue(), /^2026-11-01T01:30/);
  await fallbackPage.getByLabel("Prompt", { exact: true }).fill("Changed prompt without moving the later 1:30 AM");
  await fallbackPage.getByRole("button", { name: "Save changes", exact: true }).click();
  await fallbackPage.getByText("Schedule updated.", { exact: true }).waitFor();
  assert.equal(schedules[0].runAt, fallbackRunAt, "prompt-only edits preserve the UTC instant, including DST offset and milliseconds");
  await fallbackPage.getByRole("button", { name: "Edit", exact: true }).click();
  await fallbackPage.getByLabel("Date and time", { exact: true }).fill("2026-11-02T01:30");
  await fallbackPage.getByRole("button", { name: "Save changes", exact: true }).click();
  await fallbackPage.getByRole("button", { name: "Schedule task", exact: true }).waitFor();
  assert.equal(schedules[0].runAt, "2026-11-02T06:30:00.000Z", "explicit date changes use the selected local time");
  await fallbackPage.close();
  assert.deepEqual(errors, []);
  console.log("Support UI passed: active and settled separation, scrolling, working tasks, live completion, direct task navigation and tab reuse, schedule editing and conflict recovery, one-time and minute/hour/custom repeat schedules, cancellation during delivery, timezone conversion, narrow sidebar, and lazy settings. API responses were fixtures.");
} finally { await browser.close(); }
