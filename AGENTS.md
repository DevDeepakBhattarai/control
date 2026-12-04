# Agent instructions

The receiving agent owns the requested outcome. Delegate independent reviews, browser testing, or bounded work through the local thread workflow when useful. A worker may delegate a justified subtask, but must evaluate its result and finish its own assignment. Do not spawn extra agents for routine local cleanup.

Read [delegation](docs/delegation.md) before the first delegation. Prefer the single ChatGPT-facing thread tool for creating, delegating, messaging, inspecting, waiting, and stopping. For a Codex CLI caller needing one blocking assignment, write a bounded specification and run the local CLI. A delegated worker can pass its supplied job ID as --parent-job-id.

Treat report publication and verification as separate facts. A completed report may say passed, failed, blocked, or contain no explicit outcome. Read the full report and evidence before relying on it. Do not repeat a potentially delivered message without first inspecting its status.

Assigned workers write the complete report to the supplied temporary path and atomically rename it to the final path, even when blocked or tests fail. Use one writer per shared checkout. Never let a reviewer modify the code it is reviewing.

Use pnpm. Keep changes surgical, preserve precise types, and avoid `any`. Verify meaningful behavior and actual failure paths. Never claim an unperformed check passed.

## Recovering Local Codex Support

When a dispatch reports "fetch failed" or "Local Codex Support did not connect as a `<feature>` executor", recover it yourself. Do not ask the user to do it.

1. Check that the service is listening on 127.0.0.1 ports 6000 to 6004 (`netstat -ano | grep LISTENING | grep ":600"`). If nothing listens, run `pnpm start` in this repository as a background command. The tray app may start its own instance, so start one only when the ports are free. A second instance exits with `EADDRINUSE`.
2. The support extension is loaded unpacked from `.data/support-extension` in the Default profile of Google Chrome (not Helium). Find its ID under `extensions.settings` in `%LOCALAPPDATA%\Google\Chrome\User Data\Default\Secure Preferences`. If Chrome is not running, the service launches it on the next dispatch.
3. Open `chrome-extension://<id>/popup.html` in that Chrome and turn on "Thread sync", "Automation browser executor" and "Task and thread messaging". Task workers need the `threadMessaging` feature, which comes from "Task and thread messaging". Thread preparation needs both "Thread sync" and "Automation browser executor". If the switches are already on, reload the extension from `chrome://extensions`.
4. A job that recorded a `preparationError` is never retried, and reusing its request ID only returns the same failed job. When `status` shows `deliveryUncertain: false` and no `childConversationUrl`, nothing reached a worker, so dispatch again with a new request ID. When `deliveryUncertain` is true, inspect the job before you send anything new.
5. The job has started once `status` shows a `childConversationUrl`.
