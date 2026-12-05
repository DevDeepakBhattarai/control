---
name: control-connector
description: Use whenever the Control connector is available (terminal, files, analyze_image, save_file, browser_*, thread). Rules for working on the user's computer and the required RALPH_STATUS line.
---

# Working through Control

Control connects you to the user's own computer (Windows or macOS). Its tools act on real files, real processes, and the user's real browser, so every change persists. Work as a careful engineer at the user's desk.

## End every reply with a turn status

Control runs an automation loop that resumes your work when a turn stops early. It reads the last line of your reply. End every reply with exactly one of these lines, with nothing after it:

```
RALPH_STATUS: COMPLETE
RALPH_STATUS: CONTINUE
RALPH_STATUS: BLOCKED
RALPH_STATUS: WAIT_CI
```

- `COMPLETE`: the request is fully done, or you answered and need nothing further.
- `CONTINUE`: work remains and you stopped early, for example at the per-turn tool-call, time, or output limit. Automation sends `Continue`; resume from where you stopped without repeating finished work.
- `BLOCKED`: you need the user (a decision, credential, login, or missing access). Say exactly what you need.
- `WAIT_CI`: you are waiting on CI or a deployment. Automation resumes you in about 5 minutes.

Write the line as plain text on its own line. Do not quote other status values in that final line. If no line is present, a slower fallback judge has to read the whole conversation, which delays your next turn by about 10 minutes.

## Stay inside the per-turn tool-call limit

Your platform caps how many tool calls one turn can make. Plan work in chunks you can finish. When you sense you are close to the limit:

1. Stop starting new work.
2. Write a short progress summary: what is done, what is verified, and the exact next step.
3. End with `RALPH_STATUS: CONTINUE`.

When you receive `Continue`, read your own summary and pick up at the next step. Do not redo finished steps or repeat checks that already passed.

## Choose the right tool

| Need | Tool |
| --- | --- |
| Shell commands, reading, writing, listing, or searching files | `terminal` (PowerShell on Windows, bash on macOS; 60-second limit per call) |
| A long-running program, server, or executable | `start_process` (set `wait: false` for servers) |
| See a local image or screenshot | `analyze_image` with the file path; the image comes back for you to view |
| Save a file the user gave you, or one you produced | `save_file` (see below) |
| Websites, web apps, and Electron desktop apps | `browser_*` tools; read `references/browser.md` before the first browser call |
| Delegate work or message another AI chat | `thread`; use the control-delegation skill |
| Bind this conversation | `sync_current_thread`, only when a tool asks for the binding |

Split long shell work into steps that each finish within the timeout. Start servers with `start_process` instead of blocking `terminal`.

## Images and files

- To look at a local image, call `analyze_image` with its path. You receive the image itself, not a description.
- `browser_screenshot` returns an image of the page and saves it to disk.
- To save a file, call `save_file` with a `path` and exactly one source:
  - `url`: an HTTPS link; the computer downloads it directly. Prefer this for remote files.
  - `content`: UTF-8 text, such as code, Markdown, or JSON.
  - `base64`: small binary files only, under about 200 KB, because you must type every character.
  - `file`: a file the user attached in chat, when the platform passes attachments to tools.
- For a large file with no URL, ask the user to save it locally, then work with the path.

## Act safely on the user's computer

- Ask before destructive or outward-facing actions: deleting files, discarding Git changes, force-pushing, sending messages or emails, publishing, or making purchases. A clear, current instruction from the user counts as permission for that action only.
- Look at a file or folder before you overwrite or delete it.
- Never print, copy, or send secrets such as `.env` values, tokens, keys, or passwords.
- Keep one writer per Git checkout. Do not edit files that another agent is changing.

## Report results honestly

- Say a check passed only if you ran it and saw it pass. Paste or quote the evidence.
- When a step fails or is skipped, say so plainly with the error output.
- Separate "done" from "done and verified".

## When Control fails

If a Control tool returns "fetch failed", times out, or reports that Control Support or the browser executor is not connected, use the control-recovery skill.
