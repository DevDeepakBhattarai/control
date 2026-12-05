# Browser and desktop app control

Control drives the user's real Chrome profile and Electron desktop apps through one set of `browser_*` tools. The user is often signed in to the sites you open, so act as carefully as you would in their own browser.

## Pick the target

- `browser_tabs` lists Chrome tabs and Electron targets with `targetKind`, `targetId`, `tabId`, and, for Electron, `processId` and `appName`.
- If the task names a website, Chrome, or the browser, use `targetKind=chrome`. If it names a desktop or Electron app, use `targetKind=electron`. Switch kinds only when the workflow crosses apps, such as an Electron app opening sign-in in Chrome.

## Start each target exactly once

- New page: call `browser_open`. It starts Chrome if needed and returns a `tabId` that you already control. Never claim it.
- Existing tab or app window: call `browser_tabs`, then `browser_claim` with that target's exact `tabId`, title, and URL. Claim only targets whose `controlled` field is false.

## Work in the target

1. Call `browser_snapshot` before interacting. It returns visible text, fresh element refs, and a screenshot.
2. Call `browser_action` with a fresh ref from the latest snapshot. Refs go stale after the page changes; take a new snapshot instead of guessing.
3. Check the snapshot that `browser_action` returns to confirm the result before the next step.

The selected target is sticky, so you may omit `tabId` after `browser_open` or `browser_claim`. Pass `tabId` explicitly when you work across several targets.

Other tools:

- `browser_upload`: upload local files or one folder by absolute path. Do not open the native file picker first.
- `browser_download`: trigger, wait for, list, or cancel downloads.
- `browser_screenshot`: save evidence. In a delegated task, pass the task's `jobId`.
- `browser_recording`: record video when asked. Start before interacting, stop before releasing the tab, and report the video path.
- `browser_dialog`: accept or dismiss a JavaScript dialog.
- `browser_viewport`: resize the page to test a phone or tablet layout.
- `browser_evaluate`: run JavaScript for debugging, only when structured actions are not enough.

## Release what you used

`browser_release` is the last call for every tab you opened or claimed. It closes tabs you opened with `browser_open` and returns claimed tabs to the user without closing them. Never release a tab this task did not open or claim, and never use a tab after releasing it.

## Safety

- Do not submit forms that spend money, send messages, publish content, or change account settings unless the user asked for that exact action.
- Stop and ask when a page requests a password, a payment, or a two-factor code. End the turn with `RALPH_STATUS: BLOCKED`.
