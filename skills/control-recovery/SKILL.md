---
name: control-recovery
description: Use when a Control tool fails: "fetch failed", timeouts, "did not connect as an executor", a task stuck with a preparationError, or the browser extension not responding.
---

# Recovering Control

Control has three parts on the user's computer:

- **The Control server**: the connector you call. A tray supervisor keeps it running and restarts it if it stops.
- **Control Support**: a Chrome extension that sends messages to ChatGPT, Gemini, and Claude Duet, and runs delegated tasks.
- **Control Automation**: a Chrome extension that runs the `browser_*` tools.

Recover what you can yourself, then tell the user exactly what is left.

## No Control tool responds

If every Control tool fails, the server or its tunnel is down, and you cannot fix it from chat. Ask the user to open **Start Control** from the Start menu or Raycast, then wait a minute and retry. End the turn with `RALPH_STATUS: BLOCKED`.

## The browser or a task says Control Support is not connected

Messages such as "fetch failed" or "Control Support did not connect as a threadMessaging executor" mean the server is up but the Chrome extension is not attached.

1. The server launches Chrome on the next task if Chrome is closed. Retry once.
2. If it fails again, ask the user to open the Control Support side panel in Chrome and turn on **Thread sync**, **Automation browser executor**, and **Task and thread messaging**. Tasks need messaging; thread preparation needs thread sync and the executor.
3. If those switches are already on, ask the user to reload Control Support from `chrome://extensions`.

## A delegated task did not start

- A job with a `preparationError` is never retried. Reusing its request ID returns the same failed job.
- If `inspect` shows `deliveryUncertain: false` and no `conversationUrl`, nothing reached a worker. Delegate again with a new `requestId`.
- If `deliveryUncertain` is true, inspect the job and the conversation before you send anything new. Never resend a message that may already have arrived.

## A worker says it has no terminal or no connector

A worker chat can only do local work through the Control connector. If a report says the connector or `terminal` is unavailable, the chat never received it: in ChatGPT, Control attaches the connector by its display name (`CHATGPT_WORKER_CONNECTOR_NAME`, `Codex` by default), so that name must match the connector in ChatGPT's settings. In Gemini and Claude, the Control connector must be enabled for the account. Tell the user which one is missing; do not retry the task until it is fixed.

## A Gemini conversation reports loading or redirects

Google account numbers (`/u/<n>`) differ between browsers. A Gemini conversation opened in one browser can belong to a different account at the same number in the browser that runs automation. Control retries such a conversation under the mapped account when the user has set `GEMINI_ACCOUNT_ALIASES`. If it still does not load, tell the user which account number it uses and ask them to add that mapping, or start a new conversation through Control.

## Local coding agents with terminal access

An agent working directly in the Control folder, without going through the connector, can also:

- Check whether the server listens on ports 6000 to 6004 (Windows: `netstat -ano | findstr LISTENING | findstr :600`).
- Start it with `pnpm start` in the Control folder only when nothing is listening on those ports. A second instance exits with `EADDRINUSE`.
- Restart the running server by stopping only its `node dist/server.js` process. The tray supervisor starts a fresh one within about 15 seconds, so downtime stays short. Do not stop the tray supervisor itself.

Never restart Control from inside a Control tool call while other agents are working; that cuts off every connected agent. Ask the user first.
