import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 380, height: 700 }, timezoneId: "Asia/Katmandu" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => { errors.push(`unexpected ${dialog.type()} dialog: ${dialog.message()}`); void dialog.dismiss(); });
  const url = id => `https://chatgpt.com/c/${id}`;
  const parentId = "11111111-1111-4111-8111-111111111111";
  const reviewId = "22222222-2222-4222-8222-222222222222";
  const baseThread = { registeredAt: new Date().toISOString(), nextCheckAt: Date.now() + 1800_000 };
  const parent = { ...baseThread, threadId: parentId, conversationUrl: url(parentId), title: "Implement feature", state: "active", waitingForTask: true };
  const active = { ...baseThread, threadId: "33333333-3333-4333-8333-333333333333", conversationUrl: url("33333333-3333-4333-8333-333333333333"), title: "Check remaining work", state: "active", activity: "idle" };
  const retrying = { ...active, threadId: "44444444-4444-4444-8444-444444444444", conversationUrl: url("44444444-4444-4444-8444-444444444444"),
    title: "Flaky chat", lastError: "Command failed: a very long stack trace that should stay out of the way until asked for." };
  const complete = Array.from({ length: 24 }, (_, index) => ({ ...baseThread,
    threadId: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
    conversationUrl: url(`00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`),
    title: `Completed task ${index}`, state: "complete", activity: "idle", lastCheckedAt: new Date(Date.now() - index * 60_000).toISOString(),
  }));
  const threads = [parent, active, retrying, ...complete];
  const task = { jobId: reviewId, childThreadId: reviewId, childConversationUrl: url(reviewId) + "?temporary-chat=true", parentThreadId: parentId, parentConversationUrl: url(parentId), title: "Independent review", state: "pending", createdAt: new Date().toISOString() };
  const startup = { jobId: "55555555-5555-4555-8555-555555555555", parentThreadId: parentId, parentConversationUrl: url(parentId), title: "Worker startup", state: "pending",
    preparationError: "ChatGPT support command timed out: send_message", createdAt: new Date().toISOString() };
  const failedResult = { ...task, jobId: "66666666-6666-4666-8666-666666666666", title: "Review found regression", state: "complete", outcome: "failed", completedAt: new Date().toISOString() };
  const tasks = [task];
  const taskActions = [];
  const ralphSettings = { loopIntervalSeconds: 180, minWorkedSeconds: 1800, fallbackIdleSeconds: 600, geminiAccounts: [0, 4, 8], geminiModel: "Neon", geminiThinkingLevel: "high" };
  let settingsRequests = 0;
  let automationPausedUntil = 0;
  let schedules = [];
  let scheduleRequests = 0;
  let rejectScheduleEdits = false;
  let rejectDismissal = false;
  const installExtensionFixture = () => {
    globalThis.openedChats = [];
    globalThis.activatedChats = [];
    globalThis.existingTabs = [{ id: 7, windowId: 3, url: "https://example.com" }];
    globalThis.chrome = {
      storage: { local: { async get(defaults) { return defaults; }, async set() {}, async remove() {} } },
      runtime: { async sendMessage() {} },
      tabs: { async query() { return globalThis.existingTabs; },
        async create(options) { globalThis.openedChats.push(options.url); }, async update(id) { globalThis.activatedChats.push(id); } },
    };
  };
  await page.addInitScript(installExtensionFixture);
  const serveSidebar = async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    let data;
    const threadAction = pathname.match(/^\/chatgpt-support\/ralph\/threads\/([^/]+)\/(complete|active|check)$/);
    if (pathname === "/chatgpt-support/ralph/threads") data = { threads, tasks: tasks.filter(job => !job.dismissedAt), continuationEnabled: true, automationPausedUntil };
    else if (threadAction) {
      const thread = threads.find(entry => entry.threadId === decodeURIComponent(threadAction[1]));
      if (threadAction[2] === "complete") thread.state = "complete";
      if (threadAction[2] === "active") thread.state = "active";
      data = { threadId: thread.threadId, state: thread.state };
    } else if (pathname === "/chatgpt-support/ralph/register") {
      const input = request.postDataJSON();
      const thread = threads.find(entry => entry.conversationUrl === input.conversationUrl);
      if (thread && typeof input.paused === "boolean") thread.paused = input.paused;
      data = { status: input.paused ? "paused" : "resumed" };
    } else if (pathname === "/chatgpt-support/ralph/settings") {
      settingsRequests += 1;
      if (request.method() === "PUT") Object.assign(ralphSettings, request.postDataJSON());
      data = ralphSettings;
    } else if (pathname === "/chatgpt-support/ralph/projects") data = { projects: [] };
    else if (pathname === "/chatgpt-support/schedules") {
      if (request.method() === "POST") {
        scheduleRequests++;
        schedules.push({ ...request.postDataJSON(), id: "99999999-9999-4999-8999-999999999999", state: "pending" });
        data = { task: schedules.at(-1) };
      } else data = { tasks: schedules };
    } else if (pathname.startsWith("/chatgpt-support/schedules/") && request.method() === "PUT" && !pathname.endsWith("/cancel")) {
      if (rejectScheduleEdits) { await route.fulfill({ status: 409, json: { error: "A run that has started cannot be changed." } }); return; }
      delete schedules[0].repeatIntervalSeconds;
      Object.assign(schedules[0], request.postDataJSON());
      data = { task: schedules[0] };
    } else if (pathname.endsWith("/cancel") && pathname.startsWith("/chatgpt-support/schedules/")) {
      schedules[0].state = "cancelled";
      data = { task: schedules[0] };
    } else if (pathname.startsWith("/chatgpt-support/schedules/") && request.method() === "DELETE") {
      schedules = [];
      data = { status: "removed" };
    } else if (pathname.startsWith("/chatgpt-support/tasks/")) {
      const target = tasks.find(job => pathname.endsWith(job.jobId));
      const { action, confirmedStopped } = request.postDataJSON();
      taskActions.push(`${target.jobId.slice(0, 2)}:${action}`);
      if (action === "dismiss") {
        if (rejectDismissal) { await route.fulfill({ status: 409, json: { error: "Could not save task dismissal." } }); return; }
        target.dismissedAt = new Date().toISOString();
      } else if (action === "pause" || action === "resume") target.paused = action === "pause";
      else {
        assert.equal(action, "cancel");
        assert.equal(confirmedStopped, true);
        target.state = "cancelled";
        if (target === task) { parent.waitingForTask = false; parent.activity = "running"; }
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
  const panel = name => page.locator(`#panel-${name}`);
  const rowFor = title => page.locator(".row").filter({ hasText: title });
  const refresh = () => page.locator("#refresh").click();

  // Active work is grouped; finished chats live in Done.
  await page.locator("#count-active").getByText("3", { exact: true }).waitFor();
  assert.equal(await page.locator("#count-done").textContent(), "24");
  assert.equal(await page.locator("#count-tasks").textContent(), "1");
  assert.deepEqual(await panel("active").locator(".group-label").allTextContents(), ["Working1", "Needs attention1", "Watching1"]);
  assert.equal(await panel("active").getByText("Completed task 0", { exact: true }).count(), 0, "completed chats never crowd active work");
  assert.equal(settingsRequests, 0, "settings load lazily");

  // Errors stay compact until asked for.
  const flaky = rowFor("Flaky chat");
  assert.match(await flaky.textContent(), /Retrying/);
  assert.match(await flaky.textContent(), /next try in 30 min/, "a retrying chat says when RALPH looks again");
  assert.equal(await flaky.locator(".details").count(), 0, "error text is hidden by default");
  await flaky.getByRole("button", { name: "Details" }).click();
  await flaky.locator(".details").getByText(/very long stack trace/).waitFor();
  await flaky.getByRole("button", { name: "Hide details" }).click();
  assert.equal(await flaky.locator(".details").count(), 0);

  // Bulk complete with undo, no confirmation dialog.
  await rowFor("Check remaining work").getByRole("checkbox").check();
  await flaky.getByRole("checkbox").check();
  await page.locator("#bulkCount").getByText("2 selected").waitFor();
  await page.locator("#bulkActions").getByRole("button", { name: "Complete", exact: true }).click();
  await page.locator("#toastText").getByText("Completed 2 items.").waitFor();
  assert.equal(active.state, "complete");
  assert.equal(retrying.state, "complete");
  await page.locator("#count-active").getByText("1", { exact: true }).waitFor();
  assert.equal(await page.locator("#bulkBar").isVisible(), false, "the selection clears after a bulk action");
  await page.locator("#toastAction").getByText("Undo").click();
  await page.locator("#count-active").getByText("3", { exact: true }).waitFor();
  assert.equal(active.state, "active", "Undo reopens completed chats");

  // Select all, then bulk pause and resume.
  await page.locator("#selectAll").check();
  await page.locator("#bulkCount").getByText("3 selected").waitFor();
  await page.locator("#bulkActions").getByRole("button", { name: "Pause", exact: true }).click();
  await page.locator("#toastText").getByText("Paused 3 items.").waitFor();
  assert.ok([parent, active, retrying].every(thread => thread.paused));
  await panel("active").locator(".group-label").getByText("Paused").waitFor();
  await rowFor("Check remaining work").hover();
  await rowFor("Check remaining work").getByRole("button", { name: "Resume", exact: true }).click();
  await page.locator("#toastText").getByText("Resumed 1 item.").waitFor();
  assert.equal(active.paused, false);
  await page.locator("#selectAll").check();
  await page.locator("#bulkActions").getByRole("button", { name: "Resume", exact: true }).click();
  await page.locator("#toastText").getByText("Resumed 2 items.").waitFor();
  assert.ok([parent, active, retrying].every(thread => !thread.paused));
  await page.keyboard.press("Escape");

  // Single-row complete is one click.
  await rowFor("Check remaining work").hover();
  await rowFor("Check remaining work").getByRole("button", { name: "Mark complete", exact: true }).click();
  await page.locator("#toastText").getByText("Completed 1 item.").waitFor();
  assert.equal(active.state, "complete");
  await page.locator("#toastAction").click();
  await page.locator("#count-active").getByText("3", { exact: true }).waitFor();

  // RALPH settling a chat on its own is announced, grouped, and explained.
  Object.assign(retrying, { state: "complete", settledKind: "unreachable", lastError: undefined,
    settledReason: "Stopped watching: the chat did not finish loading on 6 checks in a row over 70 minutes. Reopen it to watch it again." });
  Object.assign(active, { state: "complete", settledKind: "blocked", settledReason: "The agent ended with RALPH_STATUS: BLOCKED." });
  await refresh();
  await page.locator("#toastText").getByText("2 chats moved to Done.").waitFor();
  await page.locator("#toastAction").getByText("Show").click();
  assert.equal(await page.getByRole("tab", { name: /Done/ }).getAttribute("aria-selected"), "true", "Show opens Done");
  const doneGroups = await panel("done").locator(".group-label").allTextContents();
  assert.deepEqual(doneGroups.map(label => label.replace(/\d+$/, "")), ["Needs you", "Stopped automatically", "Finished"]);
  const settled = rowFor("Flaky chat");
  assert.match(await settled.textContent(), /Unreachable/);
  await settled.getByRole("button", { name: "Why" }).click();
  await settled.locator(".details").getByText(/did not finish loading on 6 checks/).waitFor();
  assert.match(await rowFor("Check remaining work").textContent(), /Needs you/);
  await page.screenshot({ path: ".data/runtime/sidebar-done.png" });
  for (const thread of [retrying, active]) {
    Object.assign(thread, { state: "active", settledKind: undefined, settledReason: undefined });
  }
  retrying.lastError = "Command failed: a very long stack trace that should stay out of the way until asked for.";
  await refresh();
  await page.locator("#count-active").getByText("3", { exact: true }).waitFor();
  // A manual Mark complete is never announced as automatic.
  Object.assign(active, { state: "complete", settledKind: "manual", settledReason: "You marked it complete." });
  await refresh();
  await page.locator("#count-active").getByText("2", { exact: true }).waitFor();
  assert.equal(await page.locator("#toastText").filter({ hasText: /moved to Done|is finished/ }).isVisible(), false);
  Object.assign(active, { state: "active", settledKind: undefined, settledReason: undefined });
  await refresh();
  await page.locator("#count-active").getByText("3", { exact: true }).waitFor();

  // Done: searchable, scrollable, reopenable.
  await page.getByRole("tab", { name: /Done/ }).click();
  await panel("done").locator(".row-title").last().scrollIntoViewIfNeeded();
  assert.ok(await page.locator("#listArea").evaluate(node => node.scrollTop > 0), "long lists scroll");
  await page.getByRole("searchbox", { name: "Search" }).fill("Completed task 23");
  assert.equal(await panel("done").locator(".row").count(), 1);
  await page.getByRole("searchbox", { name: "Search" }).fill("");

  // Tasks: open, pause, inline-confirmed cancel.
  await page.getByRole("tab", { name: /Tasks/ }).click();
  const taskRow = rowFor("Independent review");
  assert.equal(await taskRow.locator("a.row-main").getAttribute("href"), task.childConversationUrl);
  await taskRow.locator("a.row-main").click();
  assert.deepEqual(await page.evaluate(() => globalThis.openedChats), [task.childConversationUrl], "one click opens the task chat");
  await page.evaluate(chatUrl => { globalThis.existingTabs.push({ id: 9, windowId: 3, url: chatUrl }); }, task.childConversationUrl);
  await taskRow.locator("a.row-main").focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => globalThis.activatedChats), [9], "reopening reuses the existing tab");
  await taskRow.hover();
  await taskRow.getByRole("button", { name: "Pause task" }).click();
  await taskRow.getByRole("button", { name: "Resume task" }).waitFor();
  assert.equal(task.paused, true);
  await taskRow.getByRole("button", { name: "Resume task" }).click();
  await taskRow.getByRole("button", { name: "Pause task" }).waitFor();
  await taskRow.getByRole("button", { name: "Cancel task" }).click();
  assert.equal(task.state, "pending", "the first click only asks for confirmation");
  await taskRow.getByRole("button", { name: "Cancel?" }).click();
  await page.locator("#toastText").getByText("Cancelled 1 item.").waitFor();
  assert.equal(task.state, "cancelled");

  // A startup that never reached a worker does not clog the list and clears in one action.
  tasks.push(startup, failedResult);
  await refresh();
  await panel("tasks").getByText("1 task failed to start. Nothing reached a worker.").waitFor();
  assert.equal(await rowFor("Worker startup").count(), 0, "failed startups are folded away");
  await mkdir(".data/runtime", { recursive: true });
  await page.screenshot({ path: ".data/runtime/sidebar-tasks.png" });
  await panel("tasks").getByRole("button", { name: "Show" }).click();
  await rowFor("Worker startup").waitFor();
  assert.equal(await rowFor("Worker startup").locator("a.row-main").count(), 0, "a failed startup has no dead chat link");
  await panel("tasks").getByRole("button", { name: "Clear all" }).click();
  await page.locator("#toastText").getByText("Cleared 1 item.").waitFor();
  assert.deepEqual(taskActions.slice(-2), ["55:cancel", "55:dismiss"]);
  assert.equal(await panel("tasks").getByText(/failed to start/).count(), 0);

  // Results: visible with their outcome; a failed dismissal keeps the row.
  assert.match(await rowFor("Review found regression").textContent(), /Failed/);
  rejectDismissal = true;
  await rowFor("Review found regression").hover();
  await rowFor("Review found regression").getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.locator("#toastText").getByText(/Could not save task dismissal/).waitFor();
  assert.equal(await rowFor("Review found regression").isVisible(), true);
  rejectDismissal = false;
  await panel("tasks").getByRole("button", { name: "Dismiss all" }).click();
  await rowFor("Review found regression").waitFor({ state: "detached" });
  await page.reload();
  await page.locator("#connectionLabel").getByText("Connected", { exact: true }).waitFor();
  await page.getByRole("tab", { name: /Tasks/ }).click();
  assert.equal(await rowFor("Review found regression").count(), 0, "dismissed results stay hidden after reopening");

  // Settings: separate view, auto-saving fields.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.waitForFunction(() => document.getElementById("ralphLoopIntervalSeconds").value === "180");
  assert.equal(await page.getByLabel(/Check unfinished chats/).isChecked(), true);
  assert.equal(await page.getByLabel(/Recover interrupted chats/).isChecked(), true);
  assert.equal(await page.locator("#geminiAccounts").inputValue(), "0, 4, 8");
  await page.locator("#ralphMinWorkedSeconds").fill("1900");
  await page.locator("#ralphMinWorkedSeconds").press("Tab");
  await page.locator("#continuationStatus").getByText("Saved.").waitFor();
  assert.equal(ralphSettings.minWorkedSeconds, 1900);
  assert.equal(ralphSettings.loopIntervalSeconds, 180, "saving one field leaves the others unchanged");
  await page.locator("#ralphLoopIntervalSeconds").fill("30");
  await page.locator("#ralphLoopIntervalSeconds").press("Tab");
  await page.locator("#continuationStatus").getByText("Enter a whole number from 120 to 86400.").waitFor();
  assert.equal(ralphSettings.loopIntervalSeconds, 180, "invalid values never reach the server");
  await page.locator("#settingsView").screenshot({ path: ".data/runtime/sidebar-settings.png" }).catch(async () => {
    await mkdir(".data/runtime", { recursive: true });
    await page.locator("#settingsView").screenshot({ path: ".data/runtime/sidebar-settings.png" });
  });
  await page.getByRole("button", { name: "Back" }).click();

  // Schedules.
  await page.getByRole("tab", { name: "Schedules" }).click();
  assert.equal(await page.locator("#scheduleForm").isVisible(), false, "the form stays out of the way until needed");
  await page.getByRole("button", { name: "New schedule" }).click();
  assert.match(await page.locator("#scheduleTimezone").textContent(), /Asia\/(?:Katmandu|Kathmandu)/);
  await page.getByLabel("Prompt", { exact: true }).fill("Run my scheduled check");
  const localTime = await page.evaluate(() => {
    const date = new Date(Date.now() + 3600_000);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  });
  await page.getByLabel("Date and time", { exact: true }).fill(localTime);
  const expectedUtc = await page.evaluate(() => new Date(document.getElementById("scheduleAt").value).toISOString());
  await page.getByRole("button", { name: "Schedule", exact: true }).click();
  await page.locator("#scheduleList").getByText("Run my scheduled check", { exact: true }).waitFor();
  assert.equal(schedules[0].runAt, expectedUtc, "the local time converts to the chosen instant");
  const scheduleRow = page.locator("#scheduleList .row").first();
  await scheduleRow.hover();
  await scheduleRow.getByRole("button", { name: "Edit" }).click();
  assert.equal(await page.getByLabel("Prompt", { exact: true }).inputValue(), "Run my scheduled check");
  await page.getByLabel("Prompt", { exact: true }).fill("Updated nightly check");
  await page.getByLabel("Repeat", { exact: true }).check();
  await page.getByLabel("Every", { exact: true }).fill("2");
  await page.getByLabel("Unit", { exact: true }).selectOption("86400");
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.locator("#toastText").getByText("Schedule updated.").waitFor();
  assert.equal(schedules.length, 1);
  assert.equal(schedules[0].prompt, "Updated nightly check");
  assert.equal(schedules[0].repeatIntervalSeconds, 172800);
  assert.equal(scheduleRequests, 1, "editing never creates a second schedule");
  await page.locator("#scheduleList").getByText("Every 2 days").waitFor();
  await scheduleRow.hover();
  await scheduleRow.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Prompt", { exact: true }).fill("Keep this draft after a rejected edit");
  rejectScheduleEdits = true;
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.locator("#scheduleStatus").getByText("A run that has started cannot be changed.").waitFor();
  assert.equal(await page.getByLabel("Prompt", { exact: true }).inputValue(), "Keep this draft after a rejected edit");
  await page.locator("#cancelScheduleEdit").click();
  rejectScheduleEdits = false;
  assert.equal(schedules[0].prompt, "Updated nightly check", "a rejected edit leaves the saved prompt intact");
  await scheduleRow.hover();
  await scheduleRow.getByRole("button", { name: "Stop repeating" }).click();
  await page.locator("#scheduleList").getByText("Cancelled").waitFor();
  await scheduleRow.hover();
  await scheduleRow.getByRole("button", { name: "Remove" }).click();
  await page.locator("#scheduleList .empty").waitFor();
  await page.getByRole("button", { name: "New schedule" }).click();
  await page.getByLabel("Prompt", { exact: true }).fill("Do not run in the past");
  await page.getByLabel("Date and time", { exact: true }).fill("2000-01-01T12:00");
  await page.getByRole("button", { name: "Schedule", exact: true }).click();
  await page.getByText("Choose a future date and time.", { exact: true }).waitFor();
  assert.equal(scheduleRequests, 1, "past schedules never reach the API");
  await page.locator("#cancelScheduleEdit").click();

  // Live updates and global pause.
  await page.getByRole("tab", { name: /Active/ }).click();
  active.state = "complete";
  await page.locator("#count-active").getByText("2", { exact: true }).waitFor();
  automationPausedUntil = Date.now() + 300_000;
  await refresh();
  await page.locator('#connection[data-state="paused"]').waitFor();
  await page.locator("#banner").getByText(/Automation paused until/).waitFor();
  await page.setViewportSize({ width: 320, height: 600 });
  await rowFor("Flaky chat").getByRole("checkbox").check();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, "no horizontal scroll at 320px");
  await mkdir(".data/runtime", { recursive: true });
  await page.screenshot({ path: ".data/runtime/sidebar-active.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.locator("#toast").evaluate(node => { node.hidden = true; });
  await page.screenshot({ path: ".data/runtime/sidebar-dark.png" });
  await page.emulateMedia({ colorScheme: "light" });

  // DST: editing only the prompt keeps the exact instant.
  const fallbackRunAt = "2026-11-01T06:30:00.123Z";
  schedules = [{ id: "88888888-8888-4888-8888-888888888888", prompt: "DST fallback check", state: "pending", runAt: fallbackRunAt }];
  const fallbackPage = await browser.newPage({ timezoneId: "America/New_York" });
  await fallbackPage.clock.setFixedTime(new Date("2026-10-26T00:00:00.000Z"));
  fallbackPage.on("pageerror", error => errors.push(error.message));
  await fallbackPage.addInitScript(installExtensionFixture);
  await fallbackPage.route("http://127.0.0.1:19999/**", serveSidebar);
  await fallbackPage.goto("http://127.0.0.1:19999/popup.html");
  await fallbackPage.getByRole("tab", { name: "Schedules" }).click();
  const fallbackRow = fallbackPage.locator("#scheduleList .row").first();
  await fallbackRow.hover();
  await fallbackRow.getByRole("button", { name: "Edit" }).click();
  assert.match(await fallbackPage.getByLabel("Date and time", { exact: true }).inputValue(), /^2026-11-01T01:30/);
  await fallbackPage.getByLabel("Prompt", { exact: true }).fill("Changed prompt without moving the later 1:30 AM");
  await fallbackPage.getByRole("button", { name: "Save changes" }).click();
  await fallbackPage.locator("#toastText").getByText("Schedule updated.").waitFor();
  assert.equal(schedules[0].runAt, fallbackRunAt, "prompt-only edits preserve the UTC instant");
  await fallbackPage.close();

  assert.deepEqual(errors, []);
  console.log("Support UI passed: grouped active work, compact errors, bulk complete with undo, bulk pause and resume, one-click complete, Done search and scroll, task open and inline-confirmed cancel, folded failed startups with one-click clear, result dismissal, auto-saving settings, schedules, live updates, global pause, narrow layout, and no confirmation dialogs. API responses were fixtures.");
} finally { await browser.close(); }
