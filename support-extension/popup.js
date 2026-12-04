const extensionApi = globalThis.browser ?? globalThis.chrome;
const config = globalThis.LOCAL_CODEX_THREAD_SYNC;
const DEFAULT_SETTINGS = {
  threadSync: true,
  automationExecutor: false,
  errorRecovery: true,
  ralph: true,
  threadMessaging: false,
  geminiAutoAllow: true,
};
const DEFAULT_RALPH_LOOP_INTERVAL_SECONDS = 3 * 60;
document.body.dataset.view = "sidepanel";

function validateLoopbackEndpoint(value, pathname) {
  const endpoint = new URL(value);
  if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || endpoint.pathname !== pathname ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error(`Control Support endpoint must be ${pathname} on configured IPv4 loopback.`);
  }
  return endpoint;
}

const ralphProjectsEndpoint = validateLoopbackEndpoint(config?.ralphProjectsUrl, "/chatgpt-support/ralph/projects");
const ralphRegisterEndpoint = validateLoopbackEndpoint(config?.ralphRegisterUrl, "/chatgpt-support/ralph/register");
const ralphSettingsEndpoint = validateLoopbackEndpoint(config?.ralphSettingsUrl, "/chatgpt-support/ralph/settings");
const ralphThreadsEndpoint = validateLoopbackEndpoint(config?.ralphThreadsUrl, "/chatgpt-support/ralph/threads");
const schedulesEndpoint = new URL("/chatgpt-support/schedules", ralphThreadsEndpoint);

function element(id) {
  return document.getElementById(id);
}

function setNote(node, message, tone) {
  node.textContent = message;
  if (tone === "error") node.dataset.tone = "error";
  else delete node.dataset.tone;
}

function errorMessage(error, fallback) {
  return error instanceof Error ? error.message : fallback;
}

async function callServer(endpoint, init, timeoutMs = 5000) {
  const response = await fetch(endpoint.href, {
    ...init,
    headers: { authorization: `Bearer ${config.extensionToken}`, ...init?.headers },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  // Express answers unknown routes with an HTML error page, so only trust a JSON content type.
  const data = response.headers.get("content-type")?.startsWith("application/json")
    ? await response.json()
    : undefined;
  if (response.status === 404) throw new Error("Control is running an older build. Restart it to enable this view.");
  if (!response.ok) throw new Error(data?.error || `Control returned ${response.status}.`);
  if (!data) throw new Error("Control returned an unexpected response.");
  return data;
}

function setConnection(state, label) {
  element("connection").dataset.state = state;
  element("connectionLabel").textContent = label;
}

/* Tabs */

let settingsLoaded = false;

function selectTab(tab) {
  for (const other of document.querySelectorAll(".tab")) {
    const selected = other === tab;
    other.setAttribute("aria-selected", String(selected));
    other.tabIndex = selected ? 0 : -1;
    element(other.dataset.panel).hidden = !selected;
  }
  tab.focus();
  element("threadToolbar").hidden = !["panel-threads", "panel-settled"].includes(tab.dataset.panel);
  if (tab.dataset.panel === "panel-schedules") void loadSchedules();
  if (tab.dataset.panel === "panel-settings" && !settingsLoaded) {
    settingsLoaded = true;
    void loadSettings().catch((error) => {
      settingsLoaded = false;
      setNote(element("ralphLoopIntervalStatus"), errorMessage(error, "Could not load settings."), "error");
    });
  }
}

for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => selectTab(tab));
  tab.addEventListener("keydown", (event) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const tabs = [...document.querySelectorAll(".tab")];
    selectTab(tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length]);
  });
}

/* RALPH threads */

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const TIME_UNITS = [["day", 86_400], ["hour", 3_600], ["minute", 60], ["second", 1]];
let loadedThreads = [];
let loadedTasks = [];
let currentConversationUrl;
let continuationEnabled = false;

function canonicalProjectId(value) {
  const known = value.match(/^(g-p-[0-9a-f]{32})(?:-[A-Za-z0-9_-]+)?$/i);
  return known ? known[1].toLowerCase() : value;
}

const CLAUDE_ORIGIN = ["https:", "", "claude.ai"].join("/");

function providerLabel(value) {
  if (typeof value !== "string") return "ChatGPT";
  if (value.startsWith("https://gemini.google.com/")) return "Gemini";
  if (value.startsWith(CLAUDE_ORIGIN + "/duet")) return "Claude Duet";
  return "ChatGPT";
}

function conversationUrl(value) {
  if (typeof value !== "string") return undefined;
  let url;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  if (url.origin === "https://chatgpt.com") {
    const match = url.pathname.match(/^(?:\/g\/([A-Za-z0-9_-]+))?\/c\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i);
    if (!match) return undefined;
    const threadId = match[2].toLowerCase();
    return (match[1]
      ? `https://chatgpt.com/g/${canonicalProjectId(match[1])}/c/${threadId}`
      : `https://chatgpt.com/c/${threadId}`) + (url.searchParams.get("temporary-chat") === "true" ? "?temporary-chat=true" : "");
  }
  if (url.origin === "https://gemini.google.com") {
    const match = url.pathname.match(/^(?:\/u\/(\d+))?\/app\/([A-Za-z0-9_-]{4,128})\/?$/i);
    if (!match) return undefined;
    return match[1]
      ? `https://gemini.google.com/u/${match[1]}/app/${match[2]}`
      : `https://gemini.google.com/app/${match[2]}`;
  }
  if (url.origin === CLAUDE_ORIGIN) {
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length === 2 && segments[0].toLowerCase() === "duet" && /^chan_[A-Za-z0-9_-]+$/i.test(segments[1])) {
      return `${CLAUDE_ORIGIN}/duet/${segments[1]}`;
    }
    if (segments.length === 1 && segments[0].toLowerCase() === "duet") {
      return `${CLAUDE_ORIGIN}/duet`;
    }
  }
  return undefined;
}

async function loadCurrentThread() {
  const button = element("markCurrentThread");
  const status = element("currentThreadStatus");
  const [tab] = await extensionApi.tabs.query({ active: true, currentWindow: true });
  currentConversationUrl = conversationUrl(tab?.url);
  button.disabled = !currentConversationUrl;
  document.querySelector(".current-thread").hidden = !continuationEnabled || !currentConversationUrl;
  setNote(status, currentConversationUrl
    ? currentConversationUrl
    : "Open a saved ChatGPT, Gemini, or Claude Duet thread in this tab.");
}

async function markCurrentThread() {
  const button = element("markCurrentThread");
  const status = element("currentThreadStatus");
  button.disabled = true;
  button.textContent = "Marking...";
  try {
    await loadCurrentThread();
    if (!currentConversationUrl) return;
    await callServer(ralphRegisterEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationUrl: currentConversationUrl, manual: true }),
    });
    setNote(status, "Marked for RALPH. The project filter will not remove this thread.");
    await loadThreads();
  } catch (error) {
    setNote(status, errorMessage(error, "Could not mark the current thread for RALPH."), "error");
  } finally {
    button.textContent = "Enable RALPH";
    button.disabled = !currentConversationUrl;
  }
}

function formatRelative(timestamp) {
  const deltaSeconds = (timestamp - Date.now()) / 1000;
  const [unit, size] = TIME_UNITS.find(([, seconds]) => Math.abs(deltaSeconds) >= seconds) ?? TIME_UNITS.at(-1);
  return relativeTime.format(Math.round(deltaSeconds / size), unit);
}

async function openConversation(conversation) {
  const tabs = await extensionApi.tabs.query({});
  const existing = tabs.find((tab) => Number.isInteger(tab.id) && conversationUrl(tab.url) === conversation);
  if (existing) {
    await extensionApi.tabs.update(existing.id, { active: true });
    if (Number.isInteger(existing.windowId) && extensionApi.windows?.update) {
      await extensionApi.windows.update(existing.windowId, { focused: true });
    }
  } else {
    await extensionApi.tabs.create({ url: conversation, active: true });
  }
}
function threadState(thread) {
  if (thread.state === "complete") return "complete";
  if (thread.paused) return "paused";
  if (thread.waitingForTask) return "waiting for task";
  if (thread.activity === "running") return "running";
  if (thread.activity === "blocked") return "needs attention";
  return thread.lastError ? "retrying" : "active";
}

function metaEntry(label, value) {
  const entry = document.createElement("span");
  entry.append(`${label} `, Object.assign(document.createElement("b"), { textContent: value }));
  return entry;
}

function renderThread(thread) {
  const item = document.createElement("li");
  const card = document.createElement("div");
  card.className = "thread";
  const link = document.createElement("a");
  link.className = "thread-link";
  link.target = "_blank";
  link.rel = "noreferrer";
  if (conversationUrl(thread.conversationUrl)) {
    link.href = thread.conversationUrl;
    link.addEventListener("click", (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      void openConversation(thread.conversationUrl);
    });
  }

  const state = threadState(thread);
  const head = document.createElement("div");
  head.className = "thread-head";
  const title = Object.assign(document.createElement("span"), {
    className: "thread-id",
    textContent: thread.title || `${providerLabel(thread.conversationUrl)} thread`,
  });
  if (!thread.title) title.dataset.placeholder = "true";
  head.append(title);
  const pill = document.createElement("span");
  pill.className = "pill";
  pill.dataset.state = state;
  pill.append(document.createElement("i"), state[0].toUpperCase() + state.slice(1));
  head.append(pill);

  const meta = document.createElement("p");
  meta.className = "thread-meta";
  const updatedAt = Date.parse(thread.attentionAt ?? thread.activityAt ?? thread.registeredAt);
  meta.append(Object.assign(document.createElement("span"), { textContent: formatRelative(updatedAt), title: new Date(updatedAt).toLocaleString() }));
  if (thread.lastContinuationAt) {
    meta.append(metaEntry("Continued", formatRelative(Date.parse(thread.lastContinuationAt))));
  } else if (thread.lastCheckedAt) {
    meta.append(metaEntry("Checked", formatRelative(Date.parse(thread.lastCheckedAt))));
  }
  if (thread.parentThreadId) meta.append(metaEntry("Parent", thread.parentThreadId.slice(0, 8)));
  if (thread.state === "active" && !thread.paused && !thread.waitingForTask && !thread.observedOnly && thread.activity !== "idle") meta.append(metaEntry("Next check", formatRelative(thread.nextCheckAt)));

  link.title = thread.conversationUrl;
  link.append(head, meta);

  if (thread.lastError) {
    link.append(Object.assign(document.createElement("p"), {
      className: "thread-error",
      textContent: thread.lastError,
    }));
  }

  card.append(link);
  if (thread.state === "complete") {
    item.append(card);
    return item;
  }
  const actions = document.createElement("div");
  actions.className = "thread-actions";
  const pauseButton = Object.assign(document.createElement("button"), { className: "button button-outline button-sm", type: "button", textContent: thread.paused ? "Resume" : "Pause" });
  pauseButton.title = thread.paused ? "Resume automatic checks and follow-up messages" : "Pause all automatic checks and follow-up messages";
  pauseButton.addEventListener("click", () => void pauseThread(thread, pauseButton));
  actions.append(pauseButton);
  if (continuationEnabled && thread.state === "active" && !thread.paused && !thread.waitingForTask) {
    const checkButton = document.createElement("button");
    checkButton.className = "button button-sm";
    checkButton.type = "button";
    checkButton.textContent = "Check now";
    checkButton.title = "Run the next RALPH check immediately";
    checkButton.addEventListener("click", () => void checkThreadNow(thread, checkButton));
    actions.append(checkButton);
  }
  const stateButton = document.createElement("button");
  stateButton.className = "button button-outline button-sm";
  stateButton.type = "button";
  stateButton.textContent = "Mark complete";
  stateButton.addEventListener("click", () => void setThreadState(thread, stateButton));
  actions.append(stateButton);
  card.append(actions);

  item.append(card);
  return item;
}

async function pauseThread(thread, button) {
  button.disabled = true;
  try {
    await callServer(ralphRegisterEndpoint, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationUrl: thread.conversationUrl, paused: !thread.paused }) });
    await loadThreads();
  } catch (error) {
    setNote(element("threadsStatus"), errorMessage(error, "Could not change thread pause."), "error");
  } finally { button.disabled = false; }
}

function threadStateEndpoint(threadId, state) {
  const endpoint = new URL(ralphThreadsEndpoint.href);
  endpoint.pathname = `${endpoint.pathname}/${encodeURIComponent(threadId)}/${state}`;
  return endpoint;
}

async function checkThreadNow(thread, button) {
  button.disabled = true;
  button.textContent = "Starting...";
  try {
    await callServer(threadStateEndpoint(thread.threadId, "check"), { method: "PUT" });
    await loadThreads();
    setNote(element("threadsStatus"), `Started the next RALPH check for ${thread.threadId.slice(0, 8)}.`);
  } catch (error) {
    button.disabled = false;
    button.textContent = "Check now";
    setNote(element("threadsStatus"), errorMessage(error, "Could not start the RALPH check."), "error");
  }
}

async function setThreadState(thread, button) {
  const nextState = "complete";
  if (nextState === "complete" &&
      !globalThis.confirm(`Mark RALPH thread ${thread.threadId.slice(0, 8)} as complete? Control will stop checking it.`)) return;
  button.disabled = true;
  button.textContent = "Marking...";
  try {
    await callServer(threadStateEndpoint(thread.threadId, nextState), { method: "PUT" });
    await loadThreads();
  } catch (error) {
    button.disabled = false;
    button.textContent = "Mark complete";
    setNote(element("threadsStatus"), errorMessage(error, `Could not mark the RALPH thread ${nextState}.`), "error");
  }
}

function renderEmptyState(message = "No threads", description = "Completed threads appear in Settled.") {
  const item = document.createElement("li");
  const empty = document.createElement("div");
  empty.className = "empty";
  empty.append(Object.assign(document.createElement("strong"), { textContent: message }),
    description);
  item.append(empty);
  return item;
}

function renderThreadList(list, threads) {
  list.replaceChildren();
  if (threads.length === 0) {
    list.append(renderEmptyState());
    return;
  }
  const ordered = [...threads].sort((left, right) =>
    Date.parse(right.attentionAt ?? right.lastCheckedAt ?? right.registeredAt) - Date.parse(left.attentionAt ?? left.lastCheckedAt ?? left.registeredAt));
  list.append(...ordered.map(renderThread));
}

function renderThreads() {
  const search = element("threadSearch").value.trim().toLowerCase();
  const matches = item => !search || (item.title ?? "").toLowerCase().includes(search);
  const childIds = new Set(loadedTasks.map(job => job.childThreadId));
  const regular = loadedThreads.filter(thread => !thread.parentThreadId && !childIds.has(thread.threadId) && matches(thread));
  const active = regular.filter(thread => thread.state !== "complete");
  const working = active.filter(thread => !thread.paused && (thread.activity === "running" || thread.waitingForTask));
  const ready = active.filter(thread => !working.includes(thread));
  const settled = regular.filter(thread => thread.state === "complete");
  renderThreadList(element("threadList"), ready);
  element("activeSection").hidden = ready.length === 0;
  element("activeCount").textContent = String(ready.length);
  element("workingSection").hidden = working.length === 0;
  element("workingCount").textContent = String(working.length);
  renderThreadList(element("workingList"), working);
  element("settledCount").textContent = String(settled.length);
  renderThreadList(element("settledList"), settled);
  const section = element("subagentThreadsSection");
  const tasks = loadedTasks.filter(job => job.state === "pending" && matches(job));
  section.hidden = tasks.length === 0;
  element("threadsEmpty").hidden = active.length > 0 || tasks.length > 0;
  element("subagentCount").textContent = String(tasks.length);
  const list = element("subagentThreadList");
  list.replaceChildren(...tasks.map(renderTask));
  const history = loadedTasks.filter(job => job.state !== "pending" && matches(job))
    .sort((a, b) => Date.parse(b.completedAt ?? b.cancelledAt ?? b.createdAt) -
      Date.parse(a.completedAt ?? a.cancelledAt ?? a.createdAt))
    .slice(0, 20);
  element("taskHistorySection").hidden = history.length === 0;
  element("taskHistoryCount").textContent = String(history.length);
  element("taskHistoryList").replaceChildren(...history.map(renderTask));
}

function taskLabel(job) {
  return job.state === "cancelled" ? ["Cancelled", "complete"]
    : job.state === "complete" ? job.outcome === "passed" ? ["Report: passed", "finished"]
      : job.outcome === "failed" ? ["Report: failed", "needs attention"]
      : job.outcome === "blocked" ? ["Report: blocked", "needs attention"]
      : ["Report received (unverified)", "finished"]
    : job.paused ? ["Paused", "paused"] : job.preparationError ? ["Needs attention", "needs attention"]
    : ["Task in progress", "running"];
}

function renderTask(job) {
  const item = document.createElement("li");
  const card = Object.assign(document.createElement("div"), { className: "thread task-card" });
  const [label, state] = taskLabel(job);
  const url = conversationUrl(job.childConversationUrl);
  const preview = Object.assign(document.createElement(url ? "a" : "div"), { className: "thread-link task-preview" });
  if (url) {
    preview.href = url;
    preview.target = "_blank";
    preview.rel = "noreferrer";
    preview.title = "Open task chat";
    preview.addEventListener("click", event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      void openConversation(url);
    });
  }
  const title = Object.assign(document.createElement("span"), { className: "thread-id", textContent: job.title || "Worker startup" });
  const pill = Object.assign(document.createElement("span"), { className: "pill" });
  pill.dataset.state = state;
  pill.append(document.createElement("i"), label);
  const head = Object.assign(document.createElement("div"), { className: "thread-head" });
  head.append(title, pill);
  preview.append(head);
  if (job.preparationError) preview.append(Object.assign(document.createElement("p"), { className: "thread-error", textContent: job.preparationError }));
  if (!url) preview.append(Object.assign(document.createElement("p"), { className: "thread-meta", textContent: "No task conversation yet." }));
  card.append(preview);
  const actions = Object.assign(document.createElement("div"), { className: "thread-actions" });
  const parentUrl = conversationUrl(job.parentConversationUrl);
  if (parentUrl) {
    const parent = Object.assign(document.createElement("a"), { className: "button button-outline button-sm", textContent: "Open parent chat", href: parentUrl, target: "_blank", rel: "noreferrer" });
    parent.addEventListener("click", event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      void openConversation(parentUrl);
    });
    actions.append(parent);
  }
  if (job.state === "pending") {
    const pause = Object.assign(document.createElement("button"), { className: "button button-outline button-sm", type: "button", textContent: job.paused ? "Resume task" : "Pause task" });
    pause.addEventListener("click", () => void changeReview(job, job.paused ? "resume" : "pause", pause));
    const cancel = Object.assign(document.createElement("button"), { className: "button button-outline button-sm button-danger", type: "button", textContent: "Cancel task" });
    cancel.addEventListener("click", () => void changeReview(job, "cancel", cancel));
    actions.append(pause, cancel);
  } else {
    const dismiss = Object.assign(document.createElement("button"), { className: "button button-outline button-sm", type: "button", textContent: "Dismiss" });
    dismiss.title = "Hide this result from the sidebar. Its saved report is kept.";
    dismiss.addEventListener("click", () => void changeReview(job, "dismiss", dismiss));
    actions.append(dismiss);
  }
  if (actions.childElementCount) card.append(actions);
  item.append(card);
  return item;
}

async function changeReview(job, action, button) {
  if (action === "cancel" && !globalThis.confirm(job.childConversationUrl
    ? "Cancel this task and stop its automatic follow-up messages?"
    : "Inspect the automation browser first. Confirm that any worker created by this startup has stopped, then cancel the saved job?")) return;
  button.disabled = true;
  const label = button.textContent;
  button.textContent = action === "dismiss" ? "Dismissing..." : "Updating...";
  try {
    const endpoint = new URL(ralphThreadsEndpoint.href);
    endpoint.pathname = `/chatgpt-support/tasks/${encodeURIComponent(job.jobId)}`;
    await callServer(endpoint, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, confirmedStopped: action === "cancel" }) }, 10_000);
    await loadThreads();
  } catch (error) {
    setNote(element("threadsStatus"), errorMessage(error, "Task action failed."), "error");
  } finally { button.disabled = false; button.textContent = label; }
}

let loadingThreads = false;
let renderedSnapshot;
async function loadThreads() {
  if (loadingThreads) return;
  loadingThreads = true;
  const button = element("refreshThreads");
  const status = element("threadsStatus");
  button.disabled = true;
  try {
    const { threads, tasks = [], continuationEnabled: enabled, automationPausedUntil = 0 } = await callServer(ralphThreadsEndpoint);
    continuationEnabled = enabled === true;
    for (const node of document.querySelectorAll("[data-legacy-continuation]")) node.hidden = !continuationEnabled;
    document.querySelector(".current-thread").hidden = !continuationEnabled || !currentConversationUrl;
    loadedThreads = threads;
    loadedTasks = tasks;
    const snapshot = JSON.stringify([threads, tasks, continuationEnabled]);
    if (snapshot !== renderedSnapshot) {
      renderThreads();
      renderedSnapshot = snapshot;
    }
    const paused = automationPausedUntil > Date.now();
    setNote(status, paused ? `ChatGPT could not load a conversation. Tasks stay queued. Automation resumes at ${new Date(automationPausedUntil).toLocaleTimeString()}.` : "");
    setConnection(paused ? "paused" : "online", paused ? "Paused" : "Connected");
  } catch (error) {
    setNote(status, errorMessage(error, "Could not reach Control."), "error");
    setConnection("offline", "Offline");
  } finally {
    button.disabled = false;
    loadingThreads = false;
  }
}

/* Settings */

let loadingSchedules = false;
let scheduleSnapshot;
let editingSchedule;
const repeatUnits = [[86400, "day"], [3600, "hour"], [60, "minute"], [1, "second"]];
element("scheduleTimezone").textContent = `Your time zone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}.`;
function updateRepeatFields() {
  const enabled = element("scheduleRepeat").checked;
  element("scheduleInterval").hidden = !enabled;
  element("scheduleIntervalValue").disabled = !enabled;
  element("scheduleIntervalUnit").disabled = !enabled;
  const unit = Number(element("scheduleIntervalUnit").value);
  element("scheduleIntervalValue").min = String(Math.ceil(60 / unit));
  element("scheduleIntervalValue").max = String(Math.floor(31_536_000 / unit));
}
element("scheduleRepeat").addEventListener("change", updateRepeatFields);
element("scheduleIntervalUnit").addEventListener("change", updateRepeatFields);

const formatDate = value => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

async function loadSchedules() {
  if (loadingSchedules) return;
  loadingSchedules = true;
  try {
    const { tasks } = await callServer(schedulesEndpoint);
    const snapshot = JSON.stringify(tasks);
    if (snapshot === scheduleSnapshot) return;
    const items = [...tasks].sort((a, b) => Date.parse(b.runAt) - Date.parse(a.runAt)).map(task => {
      const item = document.createElement("li");
      const card = Object.assign(document.createElement("div"), { className: "thread schedule" });
      const prompt = Object.assign(document.createElement("p"), { className: "schedule-prompt", textContent: task.prompt });
      const labels = { pending: "Scheduled", sending: "Starting", sent: "Started", failed: "Failed", missed: "Missed", cancelled: "Cancelled" };
      const pill = Object.assign(document.createElement("span"), { className: "pill" });
      pill.dataset.state = task.state;
      pill.append(document.createElement("i"), labels[task.state] ?? task.state);
      const head = Object.assign(document.createElement("div"), { className: "thread-head" });
      head.append(pill, Object.assign(document.createElement("span"), { className: "schedule-time", textContent: formatDate(task.runAt) }));
      card.append(head, prompt);
      if (task.repeatIntervalSeconds) {
        const seconds = task.repeatIntervalSeconds;
        const [size, unit] = repeatUnits.find(([size]) => seconds % size === 0);
        const amount = seconds / size;
        card.append(Object.assign(document.createElement("p"), { className: "thread-meta",
          textContent: `Every ${amount} ${unit}${amount === 1 ? "" : "s"}${task.state === "pending" ? " · Next run shown above" : ""}` }));
        if (task.lastRunAt) card.append(Object.assign(document.createElement("p"), { className: "thread-meta",
          textContent: `Last run: ${task.lastRunState ? labels[task.lastRunState] : "Starting"} · ${formatDate(task.lastRunAt)}` }));
      }
      if (task.error) card.append(Object.assign(document.createElement("p"), { className: "thread-error", textContent: task.error }));
      const actions = Object.assign(document.createElement("div"), { className: "thread-actions" });
      if (conversationUrl(task.conversationUrl)) {
        const link = Object.assign(document.createElement("a"), { className: "inspect-task button button-outline button-sm", textContent: "Open chat", href: task.conversationUrl });
        link.addEventListener("click", event => { event.preventDefault(); void openConversation(task.conversationUrl); });
        actions.append(link);
      }
      if (task.state === "pending") {
        const edit = Object.assign(document.createElement("button"), { className: "button button-outline button-sm", type: "button", textContent: "Edit" });
        edit.addEventListener("click", () => editSchedule(task));
        actions.append(edit);
      }
      const canCancel = task.state === "pending" || (task.state === "sending" && task.repeatIntervalSeconds);
      if (task.state !== "sending" || canCancel) {
        const button = Object.assign(document.createElement("button"), { className: `button button-sm ${canCancel ? "button-outline button-danger" : "button-ghost"}`,
          type: "button", textContent: canCancel ? task.repeatIntervalSeconds ? "Stop repeating" : "Cancel schedule" : "Remove" });
        if (canCancel && task.repeatIntervalSeconds) button.title = "Cancel future runs. A prompt already being sent can finish delivery.";
        button.addEventListener("click", () => {
          button.disabled = true;
          const endpoint = new URL(`${schedulesEndpoint.pathname}/${encodeURIComponent(task.id)}${canCancel ? "/cancel" : ""}`, schedulesEndpoint);
          void callServer(endpoint, { method: canCancel ? "PUT" : "DELETE" })
            .then(() => { setNote(element("scheduleStatus"), ""); return loadSchedules(); })
            .catch(error => { button.disabled = false; setNote(element("scheduleStatus"), errorMessage(error, "Could not update the schedule."), "error"); });
        });
        actions.append(button);
      }
      if (actions.childElementCount) card.append(actions);
      item.append(card);
      return item;
    });
    element("scheduleList").replaceChildren(...(items.length ? items : [renderEmptyState("No scheduled tasks", "Add a prompt and a future date above.")]));
    scheduleSnapshot = snapshot;
  } catch (error) {
    setNote(element("scheduleStatus"), errorMessage(error, "Could not load schedules."), "error");
  } finally { loadingSchedules = false; }
}

function resetScheduleForm() {
  editingSchedule = undefined;
  element("scheduleForm").reset();
  element("scheduleFormTitle").textContent = "Schedule a task";
  element("saveSchedule").textContent = "Schedule task";
  element("cancelScheduleEdit").hidden = true;
  updateRepeatFields();
}

function editSchedule(task) {
  if (element("saveSchedule").disabled) return;
  element("scheduleFormTitle").textContent = "Edit scheduled task";
  element("saveSchedule").textContent = "Save changes";
  element("cancelScheduleEdit").hidden = false;
  element("schedulePrompt").value = task.prompt;
  const date = new Date(task.runAt);
  element("scheduleAt").value = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
  editingSchedule = { id: task.id, runAt: task.runAt, localTime: element("scheduleAt").value };
  element("scheduleRepeat").checked = Boolean(task.repeatIntervalSeconds);
  const seconds = task.repeatIntervalSeconds ?? 60;
  const [unit] = repeatUnits.find(([size]) => seconds % size === 0);
  element("scheduleIntervalValue").value = String(seconds / unit);
  element("scheduleIntervalUnit").value = String(unit);
  updateRepeatFields();
  setNote(element("scheduleStatus"), "");
  element("scheduleForm").scrollIntoView({ block: "start" });
  element("schedulePrompt").focus({ preventScroll: true });
}

element("cancelScheduleEdit").addEventListener("click", () => {
  resetScheduleForm();
  setNote(element("scheduleStatus"), "");
  element("schedulePrompt").focus();
});

element("scheduleForm").addEventListener("submit", event => {
  event.preventDefault();
  const localTime = element("scheduleAt").value;
  const date = new Date(editingSchedule && localTime === editingSchedule.localTime ? editingSchedule.runAt : localTime);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) {
    setNote(element("scheduleStatus"), "Choose a future date and time.", "error");
    return;
  }
  const repeatIntervalSeconds = element("scheduleRepeat").checked
    ? Number(element("scheduleIntervalValue").value) * Number(element("scheduleIntervalUnit").value) : undefined;
  if (repeatIntervalSeconds !== undefined && (!Number.isInteger(Number(element("scheduleIntervalValue").value)) ||
      repeatIntervalSeconds < 60 || repeatIntervalSeconds > 31_536_000)) {
    setNote(element("scheduleStatus"), "Choose a whole-number interval between one minute and 365 days.", "error");
    return;
  }
  const button = element("saveSchedule");
  button.disabled = true;
  element("cancelScheduleEdit").disabled = true;
  const editing = Boolean(editingSchedule);
  const endpoint = editing ? new URL(schedulesEndpoint.pathname + "/" + encodeURIComponent(editingSchedule.id), schedulesEndpoint) : schedulesEndpoint;
  void callServer(endpoint, { method: editing ? "PUT" : "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: element("schedulePrompt").value, runAt: date.toISOString(), repeatIntervalSeconds }) })
    .then(async () => {
      resetScheduleForm();
      setNote(element("scheduleStatus"), editing ? "Schedule updated." : "Task scheduled.");
      await loadSchedules();
    })
    .catch(error => setNote(element("scheduleStatus"), errorMessage(error, "Could not save the schedule."), "error"))
    .finally(() => { button.disabled = false; element("cancelScheduleEdit").disabled = false; });
});
element("refreshSchedules").addEventListener("click", () => void loadSchedules());

async function loadSettings() {
  const settings = await extensionApi.storage.local.get({
    ...DEFAULT_SETTINGS,
  });
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    element(key).checked = Boolean(settings[key]);
  }
  await Promise.all([loadRalphProjects(), loadRalphSettings()]);
}

async function notifySettingsChanged() {
  await extensionApi.runtime.sendMessage({ type: "local-codex-support/settings-changed" }).catch(() => undefined);
}

async function saveSettings() {
  const settings = {};
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    settings[key] = element(key).checked;
  }
  await extensionApi.storage.local.set(settings);
  await notifySettingsChanged();
}

async function loadRalphSettings() {
  const status = element("ralphLoopIntervalStatus");
  try {
    const settings = await callServer(ralphSettingsEndpoint);
    element("ralphLoopIntervalSeconds").value = String(settings.loopIntervalSeconds);
    element("ralphMinWorkedSeconds").value = String(settings.minWorkedSeconds ?? 1800);
    if (element("geminiAccounts")) {
      element("geminiAccounts").value = Array.isArray(settings.geminiAccounts) ? settings.geminiAccounts.join(", ") : "1, 2";
    }
    if (element("geminiModel")) {
      element("geminiModel").value = settings.geminiModel || "Neon";
    }
    if (element("geminiThinkingLevel")) {
      element("geminiThinkingLevel").value = settings.geminiThinkingLevel || "high";
    }
  } catch (error) {
    element("ralphLoopIntervalSeconds").value = String(DEFAULT_RALPH_LOOP_INTERVAL_SECONDS);
    element("ralphMinWorkedSeconds").value = "1800";
    setNote(status, errorMessage(error, "Could not load Control Support settings."), "error");
  }
}

async function saveRalphLoopInterval() {
  const button = element("saveRalphLoopInterval");
  const input = element("ralphLoopIntervalSeconds");
  const status = element("ralphLoopIntervalStatus");
  const loopIntervalSeconds = Number(input.value);
  if (!Number.isInteger(loopIntervalSeconds) || loopIntervalSeconds < 120 || loopIntervalSeconds > 86_400) {
    setNote(status, "Enter a whole number from 120 to 86400 seconds.", "error");
    return;
  }

  button.disabled = true;
  try {
    const settings = await callServer(ralphSettingsEndpoint, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ loopIntervalSeconds }),
    });
    input.value = String(settings.loopIntervalSeconds);
    setNote(status, `Saved ${settings.loopIntervalSeconds} second${settings.loopIntervalSeconds === 1 ? "" : "s"}. Active threads now use this interval for repeated checks.`);
    await loadThreads();
  } catch (error) {
    setNote(status, errorMessage(error, "Could not save the RALPH check interval."), "error");
  } finally {
    button.disabled = false;
  }
}

async function saveRalphMinWorkedSeconds() {
  const button = element("saveRalphMinWorkedSeconds");
  const input = element("ralphMinWorkedSeconds");
  const status = element("ralphMinWorkedStatus");
  const minWorkedSeconds = Number(input.value);
  if (!Number.isInteger(minWorkedSeconds) || minWorkedSeconds < 0 || minWorkedSeconds > 86_400) {
    setNote(status, "Enter a whole number from 0 to 86400 seconds.", "error");
    return;
  }
  button.disabled = true;
  try {
    const settings = await callServer(ralphSettingsEndpoint, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ minWorkedSeconds }),
    });
    input.value = String(settings.minWorkedSeconds);
    setNote(status, `Final responses must have worked longer than ${settings.minWorkedSeconds} seconds before an inspector check.`);
  } catch (error) {
    setNote(status, errorMessage(error, "Could not save the worked duration."), "error");
  } finally {
    button.disabled = false;
  }
}

async function loadRalphProjects() {
  const status = element("ralphProjectsStatus");
  try {
    const { projects } = await callServer(ralphProjectsEndpoint);
    element("ralphProjects").value = projects.join("\n");
    setNote(status, "These projects are registered automatically. Manual registrations and workers are also retained.");
  } catch (error) {
    setNote(status, errorMessage(error, "Could not load RALPH projects."), "error");
  }
}

async function saveRalphProjects() {
  const button = element("saveRalphProjects");
  const status = element("ralphProjectsStatus");
  const projects = element("ralphProjects").value
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean);
  button.disabled = true;
  try {
    const data = await callServer(ralphProjectsEndpoint, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projects }),
    });
    element("ralphProjects").value = data.projects.join("\n");
    setNote(status, `Saved ${data.projects.length} RALPH project${data.projects.length === 1 ? "" : "s"}.`);
    await notifySettingsChanged();
    await loadThreads();
  } catch (error) {
    setNote(status, errorMessage(error, "Could not save RALPH projects."), "error");
  } finally {
    button.disabled = false;
  }
}

for (const key of Object.keys(DEFAULT_SETTINGS)) {
  element(key).addEventListener("change", () => void saveSettings());
}
element("saveRalphLoopInterval").addEventListener("click", () => void saveRalphLoopInterval());
async function saveGeminiSettings() {
  const status = element("geminiSettingsStatus");
  const button = element("saveGeminiSettings");
  const rawAccounts = (element("geminiAccounts")?.value ?? "").trim();
  const accounts = rawAccounts.split(",").map((part) => Number(part.trim())).filter((n) => Number.isInteger(n) && n >= 0 && n <= 20);
  if (!accounts.length) {
    setNote(status, "Enter at least one account index (e.g. 1, 2).", "error");
    return;
  }
  const geminiModel = (element("geminiModel")?.value ?? "").trim() || "Neon";
  const geminiThinkingLevel = element("geminiThinkingLevel")?.value || "high";
  button.disabled = true;
  button.textContent = "Saving...";
  try {
    const saved = await callServer(ralphSettingsEndpoint, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ geminiAccounts: accounts, geminiModel, geminiThinkingLevel }),
    });
    element("geminiAccounts").value = saved.geminiAccounts.join(", ");
    element("geminiModel").value = saved.geminiModel;
    element("geminiThinkingLevel").value = saved.geminiThinkingLevel;
    setNote(status, `Saved: /u/${saved.geminiAccounts.join(", /u/")} (${saved.geminiModel} ? ${saved.geminiThinkingLevel}).`);
  } catch (error) {
    setNote(status, errorMessage(error, "Could not save Gemini settings."), "error");
  } finally {
    button.disabled = false;
    button.textContent = "Save Gemini settings";
  }
}

element("saveRalphMinWorkedSeconds").addEventListener("click", () => void saveRalphMinWorkedSeconds());
element("saveGeminiSettings")?.addEventListener("click", () => void saveGeminiSettings());
element("saveRalphProjects").addEventListener("click", () => void saveRalphProjects());
element("markCurrentThread").addEventListener("click", () => void markCurrentThread());
element("refreshThreads").addEventListener("click", () => void loadThreads());
element("threadSearch").addEventListener("input", renderThreads);
const refreshTimer = setInterval(() => {
  if (document.hidden) return;
  void loadCurrentThread();
  void loadThreads();
  if (!element("panel-schedules").hidden) void loadSchedules();
}, 3000);
window.addEventListener("unload", () => clearInterval(refreshTimer), { once: true });
void Promise.all([loadCurrentThread(), loadThreads()]);
