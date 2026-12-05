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
const REFRESH_MS = 3000;
const CONFIRM_MS = 4000;
const RESULT_LIMIT = 30;
document.body.dataset.view = new URLSearchParams(location.search).get("view") === "sidepanel" ? "sidepanel" : "popup";

/* Server access */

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

async function callServer(endpoint, init, timeoutMs = 8000) {
  const response = await fetch(endpoint.href, {
    ...init,
    headers: { authorization: `Bearer ${config.extensionToken}`, ...init?.headers },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  // Express answers unknown routes with an HTML error page, so only trust a JSON content type.
  const data = response.headers.get("content-type")?.startsWith("application/json") ? await response.json() : undefined;
  if (response.status === 404) throw new Error(data?.error || "Control is running an older build. Restart it to use this action.");
  if (!response.ok) throw new Error(data?.error || `Control returned ${response.status}.`);
  if (!data) throw new Error("Control returned an unexpected response.");
  return data;
}

const json = body => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const putJson = body => ({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const errorText = (error, fallback) => (error instanceof Error && error.message ? error.message : fallback);

function threadEndpoint(threadId, action) {
  const endpoint = new URL(ralphThreadsEndpoint.href);
  endpoint.pathname = `${endpoint.pathname}/${encodeURIComponent(threadId)}/${action}`;
  return endpoint;
}

function taskEndpoint(jobId) {
  const endpoint = new URL(ralphThreadsEndpoint.href);
  endpoint.pathname = `/chatgpt-support/tasks/${encodeURIComponent(jobId)}`;
  return endpoint;
}

/* Small DOM helpers */

const $ = id => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node && key !== "role") node[key] = value;
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  node.append(...children.flat().filter(child => child !== undefined && child !== null && child !== false));
  return node;
}

const ICONS = {
  pause: '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>',
  play: '<path d="m7 4 13 8-13 8z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
  parent: '<path d="M15 18H9a5 5 0 0 1-5-5V4"/><path d="m9 9-5-5-5 5" transform="translate(5 0)"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4z"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  open: '<path d="M14 3h7v7"/><path d="M10 14 21 3"/><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/>',
};

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = ICONS[name];
  return svg;
}

function iconButton(name, label, onClick, extra = {}) {
  return el("button", { className: "icon-button", type: "button", "aria-label": label, title: label, onclick: onClick, ...extra }, icon(name));
}

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "short" });
const TIME_UNITS = [["day", 86_400], ["hour", 3_600], ["minute", 60], ["second", 1]];
function formatRelative(timestamp) {
  if (!Number.isFinite(timestamp)) return "";
  const deltaSeconds = (timestamp - Date.now()) / 1000;
  const [unit, size] = TIME_UNITS.find(([, seconds]) => Math.abs(deltaSeconds) >= seconds) ?? TIME_UNITS.at(-1);
  return relativeTime.format(Math.round(deltaSeconds / size), unit);
}
const formatDate = value => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/* Conversations */

const CLAUDE_ORIGIN = ["https:", "", "claude.ai"].join("/");

function canonicalProjectId(value) {
  const known = value.match(/^(g-p-[0-9a-f]{32})(?:-[A-Za-z0-9_-]+)?$/i);
  return known ? known[1].toLowerCase() : value;
}

function conversationUrl(value) {
  if (typeof value !== "string") return undefined;
  let url;
  try { url = new URL(value); } catch { return undefined; }
  if (url.username || url.password) return undefined;
  if (url.origin === "https://chatgpt.com") {
    const match = url.pathname.match(/^(?:\/g\/([A-Za-z0-9_-]+))?\/c\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i);
    if (!match) return undefined;
    const threadId = match[2].toLowerCase();
    return (match[1] ? `https://chatgpt.com/g/${canonicalProjectId(match[1])}/c/${threadId}` : `https://chatgpt.com/c/${threadId}`) +
      (url.searchParams.get("temporary-chat") === "true" ? "?temporary-chat=true" : "");
  }
  if (url.origin === "https://gemini.google.com") {
    const match = url.pathname.match(/^(?:\/u\/(\d+))?\/app\/([A-Za-z0-9_-]{4,128})\/?$/i);
    if (!match) return undefined;
    return match[1] ? `https://gemini.google.com/u/${match[1]}/app/${match[2]}` : `https://gemini.google.com/app/${match[2]}`;
  }
  if (url.origin === CLAUDE_ORIGIN) {
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length === 2 && segments[0].toLowerCase() === "duet" && /^chan_[A-Za-z0-9_-]+$/i.test(segments[1])) return `${CLAUDE_ORIGIN}/duet/${segments[1]}`;
    if (segments.length === 1 && segments[0].toLowerCase() === "duet") return `${CLAUDE_ORIGIN}/duet`;
  }
  return undefined;
}

function providerLabel(value) {
  if (typeof value !== "string") return "ChatGPT";
  if (value.startsWith("https://gemini.google.com/")) return "Gemini";
  if (value.startsWith(`${CLAUDE_ORIGIN}/duet`)) return "Duet";
  return "ChatGPT";
}

async function openConversation(target) {
  const tabs = await extensionApi.tabs.query({});
  const existing = tabs.find(tab => Number.isInteger(tab.id) && conversationUrl(tab.url) === target);
  if (existing) {
    await extensionApi.tabs.update(existing.id, { active: true });
    if (Number.isInteger(existing.windowId) && extensionApi.windows?.update) await extensionApi.windows.update(existing.windowId, { focused: true });
  } else {
    await extensionApi.tabs.create({ url: target, active: true });
  }
}

function conversationLink(url, className, children) {
  const target = conversationUrl(url);
  if (!target) return el("div", { className }, children);
  return el("a", {
    className, href: target, target: "_blank", rel: "noreferrer", title: "Open chat",
    onclick: event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      void openConversation(target);
    },
  }, children);
}

/* State */

const state = {
  tab: "active",
  threads: [],
  tasks: [],
  continuationEnabled: false,
  automationPausedUntil: 0,
  selected: new Set(),
  expanded: new Set(),
  confirming: undefined,
  showFailedStartups: false,
  currentConversation: undefined,
  snapshot: undefined,
};

/* Toast */

let toastTimer;
function toast(message, { tone, action, duration = tone === "error" ? 8000 : 5000 } = {}) {
  clearTimeout(toastTimer);
  $("toastText").textContent = message;
  if (tone) $("toast").dataset.tone = tone; else delete $("toast").dataset.tone;
  const button = $("toastAction");
  button.hidden = !action;
  button.onclick = null;
  if (action) {
    button.textContent = action.label;
    button.onclick = () => { $("toast").hidden = true; void action.run(); };
  }
  $("toast").hidden = false;
  toastTimer = setTimeout(() => { $("toast").hidden = true; }, duration);
}

/* Classification */

function partition() {
  const childIds = new Set(state.tasks.map(task => task.childThreadId).filter(Boolean));
  const regular = state.threads.filter(thread => !thread.parentThreadId && !childIds.has(thread.threadId));
  const active = regular.filter(thread => thread.state !== "complete");
  const done = regular.filter(thread => thread.state === "complete");
  // A startup that failed before any worker chat existed cannot be resumed; it only clutters the list.
  const failedStartups = state.tasks.filter(task => task.state === "pending" && task.preparationError && !conversationUrl(task.childConversationUrl));
  const running = state.tasks.filter(task => task.state === "pending" && !failedStartups.includes(task));
  const results = state.tasks.filter(task => task.state !== "pending")
    .sort((a, b) => Date.parse(b.completedAt ?? b.cancelledAt ?? b.createdAt) - Date.parse(a.completedAt ?? a.cancelledAt ?? a.createdAt))
    .slice(0, RESULT_LIMIT);
  return { active, done, failedStartups, running, results };
}

const SETTLED_STATUS = {
  blocked: ["Needs you", "amber"],
  stalled: ["Stopped", "gray"],
  unreachable: ["Unreachable", "gray"],
};
const isAutoStopped = thread => thread.settledKind === "stalled" || thread.settledKind === "unreachable";

function threadStatus(thread) {
  if (thread.state === "complete") return SETTLED_STATUS[thread.settledKind] ?? ["Done", "green"];
  if (thread.paused) return ["Paused", "gray"];
  if (thread.waitingForTask) return ["Waiting for task", "blue"];
  if (thread.activity === "running") return ["Working", "pulse"];
  if (thread.activity === "blocked") return ["Needs you", "amber"];
  if (thread.lastError) return ["Retrying", "amber"];
  if (thread.observedOnly) return ["Observed", "gray"];
  return ["Watching", "gray"];
}

function taskStatus(task) {
  if (task.state === "cancelled") return ["Cancelled", "gray"];
  if (task.state === "complete") {
    if (task.outcome === "passed") return ["Passed", "green"];
    if (task.outcome === "failed") return ["Failed", "red"];
    if (task.outcome === "blocked") return ["Blocked", "amber"];
    return ["Report received", "blue"];
  }
  if (task.paused) return ["Paused", "gray"];
  if (task.preparationError) return conversationUrl(task.childConversationUrl) ? ["Needs attention", "amber"] : ["Failed to start", "red"];
  return ["Running", "pulse"];
}

const threadKey = thread => `thread:${thread.threadId}`;
const taskKey = task => `task:${task.jobId}`;
const searchText = () => $("search").value.trim().toLowerCase();
const matches = (title, query) => !query || (title ?? "").toLowerCase().includes(query);

/* Rows */

function statusBadge(label, tone) {
  return el("span", { className: "status", dataset: { tone } }, label);
}

function row({ key, title, placeholder, url, meta, details, detailsLabel, actions }) {
  const selected = state.selected.has(key);
  const checkbox = el("input", {
    type: "checkbox", checked: selected, "aria-label": `Select ${title || placeholder}`,
    onchange: event => { toggleSelection(key, event.target.checked); },
  });
  const titleNode = el("span", { className: "row-title", textContent: title || placeholder, title: title || placeholder });
  if (!title) titleNode.dataset.placeholder = "true";
  const metaNode = el("span", { className: "row-meta" }, meta);
  if (details) {
    const open = state.expanded.has(key);
    metaNode.append(el("button", {
      className: "details-toggle", type: "button", "aria-expanded": String(open),
      textContent: open ? "Hide details" : (detailsLabel ?? "Details"),
      onclick: event => { event.preventDefault(); event.stopPropagation(); toggleExpanded(key); },
    }));
  }
  const item = el("li", { className: `row${selected ? " selected" : ""}`, dataset: { key } },
    el("label", { className: "check" }, checkbox),
    conversationLink(url, "row-main", [titleNode, metaNode]),
    el("div", { className: "row-actions" }, actions ?? []));
  if (details && state.expanded.has(key)) item.append(el("p", { className: "details", textContent: details }));
  return item;
}

function confirmButton(key, label, confirmLabel, run, iconName) {
  if (state.confirming === key) {
    return el("button", { className: "icon-button confirm", type: "button", textContent: confirmLabel, title: confirmLabel,
      onclick: () => { state.confirming = undefined; void run(); } });
  }
  return iconButton(iconName, label, () => {
    state.confirming = key;
    render();
    setTimeout(() => { if (state.confirming === key) { state.confirming = undefined; render(); } }, CONFIRM_MS);
  }, { "data-danger": true });
}

function threadRow(thread) {
  const [label, tone] = threadStatus(thread);
  const updated = Date.parse(thread.attentionAt ?? thread.activityAt ?? thread.lastCheckedAt ?? thread.registeredAt);
  const meta = [
    el("span", { className: "provider", textContent: providerLabel(thread.conversationUrl) }),
    statusBadge(label, tone),
    el("span", { textContent: formatRelative(updated), title: Number.isFinite(updated) ? new Date(updated).toLocaleString() : "" }),
  ];
  if (thread.lastContinuationAt && thread.state !== "complete") meta.push(el("span", { textContent: `continued ${formatRelative(Date.parse(thread.lastContinuationAt))}` }));
  // A retrying chat says when RALPH will look again, so a quiet row does not look stuck.
  if (thread.state !== "complete" && !thread.paused && thread.lastError && Number.isFinite(thread.nextCheckAt) && thread.nextCheckAt > Date.now()) {
    meta.push(el("span", { textContent: `next try ${formatRelative(thread.nextCheckAt)}` }));
  }
  const actions = [];
  if (thread.state === "complete") {
    actions.push(iconButton("undo", "Reopen", () => void bulkThreads([thread], "reopen")));
  } else {
    actions.push(thread.paused
      ? iconButton("play", "Resume", () => void bulkThreads([thread], "resume"))
      : iconButton("pause", "Pause", () => void bulkThreads([thread], "pause")));
    if (state.continuationEnabled && !thread.paused && !thread.waitingForTask) {
      actions.push(iconButton("refresh", "Check now", () => void bulkThreads([thread], "check")));
    }
    actions.push(iconButton("check", "Mark complete", () => void bulkThreads([thread], "complete")));
  }
  const complete = thread.state === "complete";
  return row({
    key: threadKey(thread), title: thread.title, placeholder: `${providerLabel(thread.conversationUrl)} chat`,
    url: thread.conversationUrl, meta, actions,
    details: complete ? thread.settledReason : thread.lastError,
    detailsLabel: complete ? "Why" : undefined,
  });
}

function taskRow(task) {
  const [label, tone] = taskStatus(task);
  const when = Date.parse(task.completedAt ?? task.cancelledAt ?? task.createdAt);
  const meta = [
    el("span", { className: "provider", textContent: providerLabel(task.childConversationUrl) }),
    statusBadge(label, tone),
    el("span", { textContent: formatRelative(when) }),
  ];
  const actions = [];
  const parent = conversationUrl(task.parentConversationUrl);
  if (parent) actions.push(iconButton("parent", "Open parent chat", () => void openConversation(parent)));
  if (task.state === "pending" && !(task.preparationError && !conversationUrl(task.childConversationUrl))) {
    actions.push(task.paused
      ? iconButton("play", "Resume task", () => void bulkTasks([task], "resume"))
      : iconButton("pause", "Pause task", () => void bulkTasks([task], "pause")));
    actions.push(confirmButton(`cancel:${task.jobId}`, "Cancel task", "Cancel?", () => bulkTasks([task], "cancel"), "stop"));
  } else if (task.state === "pending") {
    actions.push(iconButton("trash", "Clear", () => void bulkTasks([task], "clear")));
  } else {
    actions.push(iconButton("x", "Dismiss", () => void bulkTasks([task], "dismiss")));
  }
  return row({
    key: taskKey(task), title: task.title, placeholder: "Task", url: task.childConversationUrl, meta,
    details: task.preparationError, detailsLabel: "Why", actions,
  });
}

function group(label, items) {
  if (items.length === 0) return [];
  return [el("div", { className: "group-label" }, label, el("span", { className: "count", textContent: String(items.length) })), el("ul", { className: "rows" }, items)];
}

function emptyState(title, text) {
  return el("div", { className: "empty" }, el("strong", { textContent: title }), text);
}

const byRecent = (a, b) => Date.parse(b.attentionAt ?? b.activityAt ?? b.lastCheckedAt ?? b.registeredAt) - Date.parse(a.attentionAt ?? a.activityAt ?? a.lastCheckedAt ?? a.registeredAt);

/* Render */

let visibleItems = [];

function render() {
  const query = searchText();
  const parts = partition();
  $("count-active").textContent = String(parts.active.length);
  $("count-tasks").textContent = String(parts.running.length);
  $("count-done").textContent = String(parts.done.length);
  visibleItems = [];

  if (state.tab === "active") {
    const shown = parts.active.filter(thread => matches(thread.title, query)).sort(byRecent);
    const working = shown.filter(thread => !thread.paused && (thread.activity === "running" || thread.waitingForTask));
    const attention = shown.filter(thread => !thread.paused && !working.includes(thread) && (thread.activity === "blocked" || thread.lastError));
    const paused = shown.filter(thread => thread.paused);
    const watching = shown.filter(thread => !working.includes(thread) && !attention.includes(thread) && !paused.includes(thread));
    visibleItems = shown.map(thread => ({ key: threadKey(thread), kind: "thread", item: thread }));
    $("panel-active").replaceChildren(...(shown.length === 0
      ? [emptyState(query ? "No matches" : "Nothing active", query ? "Try another search." : "Chats you open and tasks you start appear here.")]
      : [...group("Working", working.map(threadRow)), ...group("Needs attention", attention.map(threadRow)),
        ...group("Watching", watching.map(threadRow)), ...group("Paused", paused.map(threadRow))]));
  }

  if (state.tab === "tasks") {
    const running = parts.running.filter(task => matches(task.title, query));
    const results = parts.results.filter(task => matches(task.title, query));
    const failed = parts.failedStartups;
    visibleItems = [...running, ...results, ...(state.showFailedStartups ? failed : [])]
      .map(task => ({ key: taskKey(task), kind: "task", item: task }));
    const nodes = [];
    if (failed.length) {
      nodes.push(el("div", { className: "notice" },
        el("span", { textContent: `${failed.length} task${failed.length === 1 ? "" : "s"} failed to start. Nothing reached a worker.` }),
        el("button", { className: "link-button", type: "button", textContent: state.showFailedStartups ? "Hide" : "Show",
          onclick: () => { state.showFailedStartups = !state.showFailedStartups; render(); } }),
        el("button", { className: "link-button", type: "button", textContent: "Clear all", onclick: () => void bulkTasks(failed, "clear") })));
      if (state.showFailedStartups) nodes.push(el("ul", { className: "rows" }, failed.map(taskRow)));
    }
    nodes.push(...group("Running", running.map(taskRow)));
    if (results.length) {
      nodes.push(el("div", { className: "group-label" }, "Recent results", el("span", { className: "count", textContent: String(results.length) }),
        el("span", { style: "flex:1" }),
        el("button", { className: "link-button", type: "button", textContent: "Dismiss all", onclick: () => void bulkTasks(results, "dismiss") })));
      nodes.push(el("ul", { className: "rows" }, results.map(taskRow)));
    }
    if (!running.length && !results.length && !failed.length) nodes.push(emptyState(query ? "No matches" : "No tasks", query ? "Try another search." : "Delegated tasks appear here while they run."));
    $("panel-tasks").replaceChildren(...nodes);
  }

  if (state.tab === "done") {
    const shown = parts.done.filter(thread => matches(thread.title, query)).sort(byRecent);
    const needsYou = shown.filter(thread => thread.settledKind === "blocked");
    const stopped = shown.filter(isAutoStopped);
    const finished = shown.filter(thread => !needsYou.includes(thread) && !stopped.includes(thread));
    visibleItems = [...needsYou, ...stopped, ...finished].map(thread => ({ key: threadKey(thread), kind: "thread", item: thread }));
    $("panel-done").replaceChildren(...(shown.length
      ? [...group("Needs you", needsYou.map(threadRow)), ...group("Stopped automatically", stopped.map(threadRow)),
        ...group("Finished", finished.map(threadRow))]
      : [emptyState(query ? "No matches" : "Nothing finished yet", query ? "Try another search." : "Completed chats move here.")]));
  }

  // Keep the selection to rows that still exist in this tab.
  const visibleKeys = new Set(visibleItems.map(entry => entry.key));
  for (const key of state.selected) if (!visibleKeys.has(key)) state.selected.delete(key);
  renderSelection();
  renderCurrentTab(parts.active);
}

function renderSelection() {
  const count = state.selected.size;
  const selectable = visibleItems.length;
  $("selectAll").checked = selectable > 0 && count === selectable;
  $("selectAll").indeterminate = count > 0 && count < selectable;
  $("selectAll").disabled = selectable === 0;
  document.body.classList.toggle("selecting", count > 0);
  document.body.classList.toggle("has-bulk", count > 0);
  for (const node of document.querySelectorAll(".row[data-key]")) {
    const on = state.selected.has(node.dataset.key);
    node.classList.toggle("selected", on);
    const box = node.querySelector(".check input");
    if (box) box.checked = on;
  }
  $("bulkBar").hidden = count === 0;
  if (count === 0) return;
  $("bulkCount").textContent = `${count} selected`;
  const chosen = visibleItems.filter(entry => state.selected.has(entry.key)).map(entry => entry.item);
  const actions = [];
  if (state.tab === "active") {
    actions.push(["Complete", () => bulkThreads(chosen, "complete")]);
    if (chosen.some(thread => !thread.paused)) actions.push(["Pause", () => bulkThreads(chosen.filter(thread => !thread.paused), "pause")]);
    if (chosen.some(thread => thread.paused)) actions.push(["Resume", () => bulkThreads(chosen.filter(thread => thread.paused), "resume")]);
    if (state.continuationEnabled) {
      const checkable = chosen.filter(thread => !thread.paused && !thread.waitingForTask);
      if (checkable.length) actions.push(["Check now", () => bulkThreads(checkable, "check")]);
    }
  } else if (state.tab === "done") {
    actions.push(["Reopen", () => bulkThreads(chosen, "reopen")]);
  } else if (state.tab === "tasks") {
    const failed = chosen.filter(task => task.state === "pending" && task.preparationError && !conversationUrl(task.childConversationUrl));
    const running = chosen.filter(task => task.state === "pending" && !failed.includes(task));
    const finished = chosen.filter(task => task.state !== "pending");
    if (running.some(task => !task.paused)) actions.push(["Pause", () => bulkTasks(running.filter(task => !task.paused), "pause")]);
    if (running.some(task => task.paused)) actions.push(["Resume", () => bulkTasks(running.filter(task => task.paused), "resume")]);
    if (running.length) actions.push([state.confirming === "bulk-cancel" ? "Confirm cancel" : "Cancel", () => {
      if (state.confirming !== "bulk-cancel") {
        state.confirming = "bulk-cancel";
        renderSelection();
        setTimeout(() => { if (state.confirming === "bulk-cancel") { state.confirming = undefined; renderSelection(); } }, CONFIRM_MS);
        return Promise.resolve();
      }
      state.confirming = undefined;
      return bulkTasks(running, "cancel");
    }, true]);
    if (finished.length) actions.push(["Dismiss", () => bulkTasks(finished, "dismiss")]);
    if (failed.length) actions.push(["Clear", () => bulkTasks(failed, "clear")]);
  }
  $("bulkActions").replaceChildren(...actions.map(([label, run, danger]) => el("button", {
    type: "button", textContent: label, "data-danger": danger || undefined,
    onclick: event => { event.currentTarget.disabled = true; void run(); },
  })));
  // Keep the toast above the bulk bar, whatever its height.
  document.body.style.setProperty("--bulk-height", `${$("bulkBar").offsetHeight}px`);
}

function toggleSelection(key, on) {
  if (on) state.selected.add(key); else state.selected.delete(key);
  renderSelection();
}

function toggleExpanded(key) {
  if (state.expanded.has(key)) state.expanded.delete(key); else state.expanded.add(key);
  render();
}

/* Bulk operations */

async function runAll(items, operation) {
  const results = await Promise.allSettled(items.map(operation));
  const failures = results.filter(result => result.status === "rejected");
  return { done: results.length - failures.length, failures };
}

function reportOutcome(verb, { done, failures }, action) {
  if (failures.length) {
    toast(`${verb} ${done} of ${done + failures.length}. ${errorText(failures[0].reason, "Some items failed.")}`, { tone: "error" });
  } else if (done) {
    toast(`${verb} ${done} item${done === 1 ? "" : "s"}.`, { action });
  }
}

async function bulkThreads(threads, action) {
  if (!threads.length) return;
  const operations = {
    complete: thread => callServer(threadEndpoint(thread.threadId, "complete"), { method: "PUT" }),
    reopen: thread => callServer(threadEndpoint(thread.threadId, "active"), { method: "PUT" }),
    check: thread => callServer(threadEndpoint(thread.threadId, "check"), { method: "PUT" }),
    pause: thread => callServer(ralphRegisterEndpoint, json({ conversationUrl: thread.conversationUrl, paused: true })),
    resume: thread => callServer(ralphRegisterEndpoint, json({ conversationUrl: thread.conversationUrl, paused: false })),
  };
  const verbs = { complete: "Completed", reopen: "Reopened", check: "Started a check for", pause: "Paused", resume: "Resumed" };
  const outcome = await runAll(threads, operations[action]);
  for (const thread of threads) state.selected.delete(threadKey(thread));
  const undo = action === "complete" && outcome.done
    ? { label: "Undo", run: async () => { reportOutcome("Reopened", await runAll(threads, operations.reopen)); await loadThreads(true); } }
    : undefined;
  reportOutcome(verbs[action], outcome, undo);
  await loadThreads(true);
}

async function bulkTasks(tasks, action) {
  if (!tasks.length) return;
  const send = (task, body) => callServer(taskEndpoint(task.jobId), putJson(body), 10_000);
  const operations = {
    pause: task => send(task, { action: "pause" }),
    resume: task => send(task, { action: "resume" }),
    cancel: task => send(task, { action: "cancel", confirmedStopped: true }),
    dismiss: task => send(task, { action: "dismiss" }),
    // A failed startup is cancelled, then hidden. Nothing reached a worker, so nothing else needs stopping.
    clear: async task => { await send(task, { action: "cancel", confirmedStopped: true }); await send(task, { action: "dismiss" }); },
  };
  const verbs = { pause: "Paused", resume: "Resumed", cancel: "Cancelled", dismiss: "Dismissed", clear: "Cleared" };
  const outcome = await runAll(tasks, operations[action]);
  for (const task of tasks) state.selected.delete(taskKey(task));
  reportOutcome(verbs[action], outcome);
  await loadThreads(true);
}

/* Current tab */

async function loadCurrentTab() {
  try {
    const [tab] = await extensionApi.tabs.query({ active: true, currentWindow: true });
    state.currentConversation = conversationUrl(tab?.url) ? { url: conversationUrl(tab.url), title: tab.title } : undefined;
  } catch {
    state.currentConversation = undefined;
  }
}

function renderCurrentTab(active) {
  const current = state.currentConversation;
  const watched = current && active.some(thread => conversationUrl(thread.conversationUrl) === current.url);
  const show = state.continuationEnabled && current && !watched && state.tab === "active";
  $("currentTab").hidden = !show;
  if (show) $("currentTabTitle").textContent = current.title || current.url;
}

$("watchCurrentTab").addEventListener("click", async () => {
  const current = state.currentConversation;
  if (!current) return;
  $("watchCurrentTab").disabled = true;
  try {
    await callServer(ralphRegisterEndpoint, json({ conversationUrl: current.url, manual: true }));
    toast("Watching this chat.");
    await loadThreads(true);
  } catch (error) {
    toast(errorText(error, "Could not watch this chat."), { tone: "error" });
  } finally {
    $("watchCurrentTab").disabled = false;
  }
});

/* Loading */

function setConnection(stateName, label) {
  $("connection").dataset.state = stateName;
  $("connectionLabel").textContent = label;
}

function setBanner(message, tone) {
  $("banner").hidden = !message;
  $("banner").textContent = message ?? "";
  if (tone) $("banner").dataset.tone = tone; else delete $("banner").dataset.tone;
}

// Tells the user when RALPH settles a chat on its own while the sidebar is open, so it does not just vanish
// from Active. The user's own Mark complete is not announced.
function announceSettled(previous, next) {
  if (!previous.length) return;
  const wasActive = new Set(previous.filter(thread => thread.state !== "complete").map(thread => thread.threadId));
  const settled = next.filter(thread => thread.state === "complete" && wasActive.has(thread.threadId) &&
    !thread.parentThreadId && thread.settledKind && thread.settledKind !== "manual");
  if (!settled.length) return;
  const [first] = settled;
  const name = first.title ? `“${first.title}”` : `A ${providerLabel(first.conversationUrl)} chat`;
  const outcome = {
    finished: "is finished",
    blocked: "needs you",
    stalled: "stopped making progress, so RALPH stopped watching it",
    unreachable: "could not be opened, so RALPH stopped watching it",
  }[first.settledKind] ?? "is finished";
  const message = settled.length === 1 ? `${name} ${outcome}.` : `${settled.length} chats moved to Done.`;
  toast(message, { action: { label: "Show", run: async () => { selectTab("done"); render(); } } });
}

let loading = false;
async function loadThreads(force = false) {
  if (loading && !force) return;
  loading = true;
  $("refresh").classList.add("spinning");
  try {
    const data = await callServer(ralphThreadsEndpoint);
    announceSettled(state.threads, data.threads ?? []);
    state.threads = data.threads ?? [];
    state.tasks = data.tasks ?? [];
    state.continuationEnabled = data.continuationEnabled === true;
    state.automationPausedUntil = data.automationPausedUntil ?? 0;
    $("projectsGroup").hidden = !state.continuationEnabled;
    const paused = state.automationPausedUntil > Date.now();
    setConnection(paused ? "paused" : "online", paused ? "Paused" : "Connected");
    setBanner(paused ? `Automation paused until ${new Date(state.automationPausedUntil).toLocaleTimeString()}. Queued work resumes then.` : undefined);
    const snapshot = JSON.stringify([state.threads, state.tasks, state.continuationEnabled, state.currentConversation?.url]);
    if (force || snapshot !== state.snapshot) {
      state.snapshot = snapshot;
      if (state.tab !== "schedules") render();
    }
  } catch (error) {
    setConnection("offline", "Offline");
    setBanner(errorText(error, "Could not reach Control. Start it from the Start menu."), "error");
  } finally {
    $("refresh").classList.remove("spinning");
    loading = false;
  }
}

/* Tabs */

function selectTab(name, focus = false) {
  state.tab = name;
  state.selected.clear();
  state.confirming = undefined;
  for (const tab of document.querySelectorAll(".tab")) {
    const on = tab.dataset.tab === name;
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    $(`panel-${tab.dataset.tab}`).hidden = !on;
    if (on && focus) tab.focus();
  }
  $("listToolbar").hidden = name === "schedules";
  if (name === "schedules") {
    renderSelection();
    $("currentTab").hidden = true;
    void loadSchedules();
  } else {
    render();
  }
}

for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => selectTab(tab.dataset.tab));
  tab.addEventListener("keydown", event => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const tabs = [...document.querySelectorAll(".tab")];
    selectTab(tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length].dataset.tab, true);
  });
}

$("search").addEventListener("input", () => render());
$("selectAll").addEventListener("change", event => {
  state.selected = event.target.checked ? new Set(visibleItems.map(entry => entry.key)) : new Set();
  renderSelection();
});
$("bulkClear").addEventListener("click", () => { state.selected.clear(); renderSelection(); });
$("refresh").addEventListener("click", () => {
  void loadThreads(true);
  if (state.tab === "schedules") void loadSchedules(true);
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && state.selected.size) { state.selected.clear(); renderSelection(); }
});

/* Schedules */

let loadingSchedules = false;
let scheduleSnapshot;
let editingSchedule;
const repeatUnits = [[86400, "day"], [3600, "hour"], [60, "minute"], [1, "second"]];
const scheduleLabels = { pending: ["Scheduled", "blue"], sending: ["Starting", "pulse"], sent: ["Started", "green"], failed: ["Failed", "red"], missed: ["Missed", "amber"], cancelled: ["Cancelled", "gray"] };
$("scheduleTimezone").textContent = `Time zone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`;

function updateRepeatFields() {
  const enabled = $("scheduleRepeat").checked;
  $("scheduleInterval").hidden = !enabled;
  $("scheduleIntervalValue").disabled = !enabled;
  $("scheduleIntervalUnit").disabled = !enabled;
  const unit = Number($("scheduleIntervalUnit").value);
  $("scheduleIntervalValue").min = String(Math.ceil(60 / unit));
  $("scheduleIntervalValue").max = String(Math.floor(31_536_000 / unit));
}
$("scheduleRepeat").addEventListener("change", updateRepeatFields);
$("scheduleIntervalUnit").addEventListener("change", updateRepeatFields);

function setScheduleStatus(message, tone) {
  $("scheduleStatus").textContent = message;
  if (tone) $("scheduleStatus").dataset.tone = tone; else delete $("scheduleStatus").dataset.tone;
}

function cadence(seconds) {
  const [size, unit] = repeatUnits.find(([candidate]) => seconds % candidate === 0);
  const amount = seconds / size;
  return `Every ${amount} ${unit}${amount === 1 ? "" : "s"}`;
}

function scheduleRow(task) {
  const [label, tone] = scheduleLabels[task.state] ?? [task.state, "gray"];
  const meta = [statusBadge(label, tone), el("span", { textContent: formatDate(task.runAt) })];
  if (task.repeatIntervalSeconds) meta.push(el("span", { textContent: cadence(task.repeatIntervalSeconds) }));
  const actions = [];
  if (conversationUrl(task.conversationUrl)) actions.push(iconButton("open", "Open chat", () => void openConversation(conversationUrl(task.conversationUrl))));
  if (task.state === "pending") actions.push(iconButton("edit", "Edit", () => editSchedule(task)));
  const canCancel = task.state === "pending" || (task.state === "sending" && task.repeatIntervalSeconds);
  if (canCancel) {
    actions.push(iconButton("stop", task.repeatIntervalSeconds ? "Stop repeating" : "Cancel schedule", () => void changeSchedule(task, "cancel"), { "data-danger": true }));
  } else if (task.state !== "sending") {
    actions.push(iconButton("trash", "Remove", () => void changeSchedule(task, "remove"), { "data-danger": true }));
  }
  const lines = [el("span", { className: "row-title schedule-prompt", textContent: task.prompt, title: task.prompt }), el("span", { className: "row-meta" }, meta)];
  const item = el("li", { className: "row", dataset: { schedule: task.id } },
    el("span", { className: "check" }), el("div", { className: "row-main" }, lines), el("div", { className: "row-actions" }, actions));
  const note = task.error ?? (task.lastRunAt ? `Last run: ${task.lastRunState ? scheduleLabels[task.lastRunState]?.[0] ?? task.lastRunState : "Starting"} · ${formatDate(task.lastRunAt)}` : undefined);
  if (note) item.append(el("p", { className: "details", textContent: note }));
  return item;
}

async function changeSchedule(task, action) {
  try {
    const endpoint = new URL(`${schedulesEndpoint.pathname}/${encodeURIComponent(task.id)}${action === "cancel" ? "/cancel" : ""}`, schedulesEndpoint);
    await callServer(endpoint, { method: action === "cancel" ? "PUT" : "DELETE" });
    toast(action === "cancel" ? (task.repeatIntervalSeconds ? "Stopped repeating." : "Schedule cancelled.") : "Schedule removed.");
    await loadSchedules(true);
  } catch (error) {
    toast(errorText(error, "Could not update the schedule."), { tone: "error" });
  }
}

async function loadSchedules(force = false) {
  if (loadingSchedules) return;
  loadingSchedules = true;
  try {
    const { tasks } = await callServer(schedulesEndpoint);
    const snapshot = JSON.stringify(tasks);
    if (!force && snapshot === scheduleSnapshot) return;
    scheduleSnapshot = snapshot;
    const items = [...tasks].sort((a, b) => Date.parse(b.runAt) - Date.parse(a.runAt)).map(scheduleRow);
    $("scheduleList").replaceChildren(...(items.length ? items : [el("li", {}, emptyState("No schedules", "Use New schedule to run a prompt later or on repeat."))]));
  } catch (error) {
    setScheduleStatus(errorText(error, "Could not load schedules."), "error");
  } finally {
    loadingSchedules = false;
  }
}

function openScheduleForm(title, submitLabel) {
  $("scheduleForm").hidden = false;
  $("newSchedule").hidden = true;
  $("scheduleFormTitle").textContent = title;
  $("saveSchedule").textContent = submitLabel;
  setScheduleStatus("");
}

function closeScheduleForm() {
  editingSchedule = undefined;
  $("scheduleForm").reset();
  $("scheduleForm").hidden = true;
  $("newSchedule").hidden = false;
  updateRepeatFields();
}

function editSchedule(task) {
  if ($("saveSchedule").disabled) return;
  openScheduleForm("Edit schedule", "Save changes");
  $("schedulePrompt").value = task.prompt;
  const date = new Date(task.runAt);
  $("scheduleAt").value = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
  editingSchedule = { id: task.id, runAt: task.runAt, localTime: $("scheduleAt").value };
  $("scheduleRepeat").checked = Boolean(task.repeatIntervalSeconds);
  const seconds = task.repeatIntervalSeconds ?? 60;
  const [unit] = repeatUnits.find(([size]) => seconds % size === 0);
  $("scheduleIntervalValue").value = String(seconds / unit);
  $("scheduleIntervalUnit").value = String(unit);
  updateRepeatFields();
  $("schedulePrompt").focus();
}

$("newSchedule").addEventListener("click", () => {
  editingSchedule = undefined;
  $("scheduleForm").reset();
  updateRepeatFields();
  openScheduleForm("New schedule", "Schedule");
  $("schedulePrompt").focus();
});
$("cancelScheduleEdit").addEventListener("click", closeScheduleForm);

$("scheduleForm").addEventListener("submit", event => {
  event.preventDefault();
  const localTime = $("scheduleAt").value;
  const date = new Date(editingSchedule && localTime === editingSchedule.localTime ? editingSchedule.runAt : localTime);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) {
    setScheduleStatus("Choose a future date and time.", "error");
    return;
  }
  const repeatIntervalSeconds = $("scheduleRepeat").checked ? Number($("scheduleIntervalValue").value) * Number($("scheduleIntervalUnit").value) : undefined;
  if (repeatIntervalSeconds !== undefined && (!Number.isInteger(Number($("scheduleIntervalValue").value)) ||
      repeatIntervalSeconds < 60 || repeatIntervalSeconds > 31_536_000)) {
    setScheduleStatus("Choose a whole-number interval between one minute and 365 days.", "error");
    return;
  }
  const button = $("saveSchedule");
  button.disabled = true;
  const editing = Boolean(editingSchedule);
  const endpoint = editing ? new URL(`${schedulesEndpoint.pathname}/${encodeURIComponent(editingSchedule.id)}`, schedulesEndpoint) : schedulesEndpoint;
  void callServer(endpoint, { method: editing ? "PUT" : "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: $("schedulePrompt").value, runAt: date.toISOString(), repeatIntervalSeconds }) })
    .then(async () => {
      closeScheduleForm();
      toast(editing ? "Schedule updated." : "Scheduled.");
      await loadSchedules(true);
    })
    .catch(error => setScheduleStatus(errorText(error, "Could not save the schedule."), "error"))
    .finally(() => { button.disabled = false; });
});

/* Settings */

let settingsLoaded = false;

function setStatus(id, message, tone) {
  $(id).textContent = message;
  if (tone) $(id).dataset.tone = tone; else delete $(id).dataset.tone;
}

async function openSettings() {
  $("mainView").hidden = true;
  $("settingsView").hidden = false;
  $("closeSettings").focus();
  if (settingsLoaded) return;
  settingsLoaded = true;
  try {
    await loadSettings();
  } catch (error) {
    settingsLoaded = false;
    setStatus("continuationStatus", errorText(error, "Could not load settings."), "error");
  }
}

function closeSettings() {
  $("settingsView").hidden = true;
  $("mainView").hidden = false;
  $("openSettings").focus();
}

$("openSettings").addEventListener("click", () => void openSettings());
$("closeSettings").addEventListener("click", closeSettings);

async function loadSettings() {
  const stored = await extensionApi.storage.local.get({ ...DEFAULT_SETTINGS });
  for (const key of Object.keys(DEFAULT_SETTINGS)) $(key).checked = Boolean(stored[key]);
  const settings = await callServer(ralphSettingsEndpoint);
  $("ralphLoopIntervalSeconds").value = String(settings.loopIntervalSeconds);
  $("ralphMinWorkedSeconds").value = String(settings.minWorkedSeconds ?? 1800);
  $("ralphFallbackIdleSeconds").value = String(settings.fallbackIdleSeconds ?? 600);
  $("geminiAccounts").value = Array.isArray(settings.geminiAccounts) ? settings.geminiAccounts.join(", ") : "";
  $("geminiModel").value = settings.geminiModel || "Neon";
  $("geminiThinkingLevel").value = settings.geminiThinkingLevel || "high";
  if (state.continuationEnabled) {
    const { projects } = await callServer(ralphProjectsEndpoint);
    $("ralphProjects").value = projects.join("\n");
  }
}

for (const key of Object.keys(DEFAULT_SETTINGS)) {
  $(key).addEventListener("change", async () => {
    const settings = {};
    for (const name of Object.keys(DEFAULT_SETTINGS)) settings[name] = $(name).checked;
    await extensionApi.storage.local.set(settings);
    await extensionApi.runtime.sendMessage({ type: "local-codex-support/settings-changed" }).catch(() => undefined);
  });
}

// Numbers save on their own when the value changes, so there is no separate Save button.
for (const input of document.querySelectorAll("input[data-setting]")) {
  input.addEventListener("change", async () => {
    const key = input.dataset.setting;
    const value = Number(input.value);
    const min = Number(input.min);
    const max = Number(input.max);
    if (!Number.isInteger(value) || value < min || value > max) {
      setStatus("continuationStatus", `Enter a whole number from ${min} to ${max}.`, "error");
      return;
    }
    try {
      const saved = await callServer(ralphSettingsEndpoint, putJson({ [key]: value }));
      input.value = String(saved[key]);
      setStatus("continuationStatus", "Saved.", "ok");
    } catch (error) {
      setStatus("continuationStatus", errorText(error, "Could not save."), "error");
    }
  });
}

async function saveGemini() {
  const accounts = $("geminiAccounts").value.split(/[\s,]+/).filter(Boolean).map(Number);
  if (!accounts.length || accounts.some(value => !Number.isInteger(value) || value < 0 || value > 20)) {
    setStatus("geminiStatus", "Enter account numbers from 0 to 20, such as 0, 4, 8.", "error");
    return;
  }
  try {
    const saved = await callServer(ralphSettingsEndpoint, putJson({
      geminiAccounts: accounts,
      geminiModel: $("geminiModel").value.trim() || "Neon",
      geminiThinkingLevel: $("geminiThinkingLevel").value || "high",
    }));
    $("geminiAccounts").value = saved.geminiAccounts.join(", ");
    $("geminiModel").value = saved.geminiModel;
    $("geminiThinkingLevel").value = saved.geminiThinkingLevel;
    setStatus("geminiStatus", "Saved.", "ok");
  } catch (error) {
    setStatus("geminiStatus", errorText(error, "Could not save Gemini settings."), "error");
  }
}
for (const id of ["geminiAccounts", "geminiModel", "geminiThinkingLevel"]) $(id).addEventListener("change", () => void saveGemini());

$("saveRalphProjects").addEventListener("click", async () => {
  const projects = $("ralphProjects").value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  $("saveRalphProjects").disabled = true;
  try {
    const data = await callServer(ralphProjectsEndpoint, putJson({ projects }));
    $("ralphProjects").value = data.projects.join("\n");
    setStatus("projectsStatus", `Saved ${data.projects.length} project${data.projects.length === 1 ? "" : "s"}.`, "ok");
    await extensionApi.runtime.sendMessage({ type: "local-codex-support/settings-changed" }).catch(() => undefined);
    await loadThreads(true);
  } catch (error) {
    setStatus("projectsStatus", errorText(error, "Could not save projects."), "error");
  } finally {
    $("saveRalphProjects").disabled = false;
  }
});

/* Start */

updateRepeatFields();
const refreshTimer = setInterval(() => {
  if (document.hidden) return;
  void loadCurrentTab().then(() => loadThreads());
  if (state.tab === "schedules" && $("scheduleForm").hidden) void loadSchedules();
}, REFRESH_MS);
window.addEventListener("unload", () => clearInterval(refreshTimer), { once: true });
void loadCurrentTab().then(() => loadThreads(true));
