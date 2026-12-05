# Control

Control is a local Model Context Protocol server that lets an authorized ChatGPT, Gemini, or Claude session operate a developer machine. It exposes terminal, process, file, image, browser, thread-sync and bounded task delegation while keeping the MCP server and browser bridges under the local user's control.

The server is designed for powerful local automation. Tool calls run with the permissions of the user who started the server, so access is protected by OAuth, a local consent PIN, loopback-only defaults, scoped browser bridges, and revocable grants.

```mermaid
graph TD
    GPT[ChatGPT] -->|HTTPS MCP + OAuth| Tunnel[HTTPS tunnel]
    Tunnel -->|loopback HTTP| Server[Local MCP server]

    Server --> Terminal[Terminal and processes]
    Server --> Files[Local files and images]
    Server --> BrowserBridge[Browser-control bridge]
    Server --> SupportBridge[ChatGPT support bridge]

    BrowserBridge --> Chrome[Chrome profile]
    SupportBridge --> ChatGPTTabs[ChatGPT tabs]

    Server --> Store[(.data OAuth and support state)]
```

## What the server provides

For a local parent agent, use `pnpm agent run --file spec.md`. Keep the command alive until it returns the report. The CLI supplies caller grouping and a request ID. See [the delegation workflow](docs/delegation.md) and [the API reference](docs/agent-api-reference.md).

To control Voice in Chrome, follow [the browser Voice setup](docs/browser-voice-controls.md). A wake reuses an open Voice tab or creates a fresh chat. The local CLI can inspect, start, mute, unmute, and end the call.

### Local computer tools

The core MCP server always exposes these tools:

- `terminal` runs one shell command. The default shell is PowerShell on Windows, `/bin/bash` on macOS, and `/bin/sh` on Linux. Calls have a 60-second maximum timeout.
- `analyze_image` reads a local PNG, JPEG, WebP, or GIF and returns native MCP image content. Images are limited to 20 MiB.
- `save_chatgpt_file` saves a file already present in the ChatGPT conversation to the local filesystem. Downloads are bounded by size, timeout, and redirect limits.
- `start_process` starts an executable with an argument array instead of shell interpolation. It can return immediately or wait up to 60 seconds for completion.

### Browser-control tools

When `BROWSER_BRIDGE_ENABLED` is not `false`, the server also exposes:

- `browser_tabs` lists Chrome tabs and dev-mode Electron renderers through the same interface.
- `browser_claim` selects and controls one listed target after checking its tab ID, title, and URL.
- `browser_release` ends control. It closes an agent-created tab and leaves a claimed user tab open.
- `browser_open` opens and controls a new tab or an explicitly requested window in Chrome. It starts Chrome when needed and reuses a running browser.
- `browser_snapshot` returns visible text, fresh element references, accessibility information, diagnostics, and an optional screenshot.
- `browser_action` navigates, clicks, types, presses keys, scrolls, waits, activates, reloads, or closes a controlled tab.
- `browser_upload` uploads up to 20 local files or one directory (for a `webkitdirectory` input) through an input or attachment button. It intercepts and resolves the chooser in Chrome or development Electron so no native Explorer/Finder dialog must stay open. Pass absolute paths; do not open the native picker separately before calling the tool.
- `browser_download` triggers, lists, waits for, or cancels browser downloads.
- `browser_evaluate` evaluates JavaScript through CDP for development and debugging cases where structured actions are not enough.

A normal browser workflow is `browser_open`, or `browser_tabs` followed by `browser_claim`, then `browser_snapshot` and actions, and finally `browser_release`.

Chrome can reject debugger commands for an ordinary website containing another extension's protected frame. The bridge then uses its existing main-frame content script for structured page control. It preserves the protected frame and adds no permissions. Snapshots identify this mode with `controlMode: "page"` and list its limits. Supported operations include main-document snapshots, ordinary form actions, navigation, visible-viewport screenshots, and uploads through actual file inputs up to 32 MiB. Arbitrary evaluation, debugger diagnostics, drag, viewport emulation, video, full-page screenshots, folder uploads, and native chooser-button uploads remain unavailable in this mode. Leaving the restricted page restores full debugger control. The generated Browser Bridge extension and controlled page must be reloaded after updating its content scripts.

In page mode, native caret movement works in text controls and option navigation works in single selects. Unsupported native shortcuts return an error. Locator waits require visibility. Pending page actions cancel when control ends or the extension worker disconnects. A top-level navigation, including a page link or form submission, probes debugger control again for the destination.

### Control an Electron app

Start this server, then run `pnpm --filter desktop dev:agent` in the ALLWEONE checkout. Regular desktop development does not connect the automation bridge. Packaged builds refuse the bridge even when an automation flag is set. Electron connects outward to an authenticated loopback WebSocket. No debugging port opens in the app.

Use the existing `browser_*` tools for both apps. List with `browser_tabs`, choose `targetKind=electron` for desktop work or `targetKind=chrome` for web work, then call `browser_claim` with the entry's `id`, title, and URL. Each Electron entry has `processId`, `rendererId`, `windowId`, `appName`, and a `targetId` such as `electron:1234:1`. Multiple Electron processes may use the same renderer ID without sharing a control target.

The selected target stays selected across calls in the same authenticated ChatGPT session. Omit `tabId` on subsequent inspection, input, screenshot, viewport, dialog, upload, or evaluation calls. Listing targets and changing OS focus do not change selection. When a renderer disconnects, its old target rejects commands. List and claim it again after restarting the app. To follow external OAuth, explicitly claim the Chrome tab, then explicitly select the Electron target when returning.

Electron screenshots and recordings restore and show the selected window so Electron can paint the captured image.

The server writes the Electron connection descriptor to `~/.control/electron-browser-bridge.json` (and mirrors it to the legacy `~/.win-codex/` path for Electron apps built before the rename). The app accepts an override through `LOCAL_CODEX_ELECTRON_BRIDGE_DESCRIPTOR`. `ELECTRON_BRIDGE_PORT` defaults to `BROWSER_BRIDGE_PORT + 2` and must differ from the HTTP, Chrome, and thread-sync ports. The Electron token is separate from the Chrome extension token.

Run `pnpm electron-test` with `ELECTRON_CONTROL_APP_DIR` set to the absolute ALLWEONE `apps/desktop` directory to test the real adapter against isolated Electron processes. Run `pnpm browser-test` for the Chrome integration suite.

### ChatGPT thread tools

When `THREAD_SYNC_ENABLED` is not `false`, the server exposes:

- `sync_current_thread` binds the ChatGPT conversation identifier supplied in request metadata to its URL once.
- `get_current_thread_url` finishes a pending binding.
- `thread` handles creating a requested conversation, delegating, messaging, inspecting or waiting for a task, and stopping a thread. Agent-created conversations appear as Tasks; human-requested conversations appear as Threads. Task reports distinguish passed, failed, blocked, and unreported.

Local agents delegate through [the blocking CLI or HTTP API](docs/agent-api.md). The request waits for the report. Include the revision in the specification. The CLI supplies a unique request ID, and retries with that ID reuse the saved job. Each caller group supports two pending assignments. The local caller requires no ChatGPT conversation binding.

State, specifications, and reports live under `<DATA_DIR>/tasks`. Legacy reviews and subagents migrate on first open. Workers use normal chats. Cancellation and uncertain-delivery recovery remain operator actions in the Support extension.

## OAuth and MCP flow

ChatGPT authenticates with OAuth 2.0 and PKCE. The server uses stateless MCP HTTP requests, so every `/mcp` request must carry a valid access token.

The server implements [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) with SDK v2. Each request carries `io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientInfo`, and `io.modelcontextprotocol/clientCapabilities` in `params._meta`. HTTP headers mirror the protocol version, method, and tool name. Clients can call tools without initialization. `server/discover` returns server information and instructions. The server creates a fresh MCP server for each request, issues no `Mcp-Session-Id`, and accepts only POST on `/mcp`.

The SDK also accepts stateless requests from supported 2025 clients so existing ChatGPT connectors can keep working. OAuth grants, conversation bindings, and saved task reports are application data. They do not create MCP transport sessions.

```mermaid
sequenceDiagram
    autonumber
    participant User
    participant GPT as ChatGPT
    participant Server as Local MCP server

    GPT->>Server: POST /oauth/register
    Server-->>GPT: client_id
    GPT->>Server: GET /oauth/authorize with PKCE challenge
    Server-->>User: Authorization page
    Note over Server: Prints a fresh 6-digit consent PIN locally
    User->>Server: Approve with consent PIN
    Server-->>GPT: Authorization code
    GPT->>Server: POST /oauth/token with PKCE verifier
    Server-->>GPT: Access token + refresh token
    GPT->>Server: POST /mcp with bearer token
    Server-->>GPT: MCP tool result
```

The default access-token lifetime is 600 seconds. Refresh tokens rotate on use. The server keeps a bounded set of parallel refresh-token branches per grant so concurrent ChatGPT requests do not invalidate each other unnecessarily.

## Install and configure

### Prerequisites

- Node.js 24 or newer is recommended. The repository intentionally has no `.nvmrc` or `engines` major-version pin.
- pnpm 11.8.0 is the package-manager version declared by `package.json`.
- PowerShell is required for the included management scripts. On macOS and Linux, use `pwsh` for those scripts.
- A public HTTPS tunnel is required when ChatGPT needs to reach the local MCP endpoint. Cloudflare Tunnel remains supported, and Tailscale Funnel can provide a stable `*.ts.net` URL without owning a domain.
- Google Chrome is required for the general browser-control bridge.

### Install dependencies

```powershell
pnpm install --frozen-lockfile
```

### Create `.env`

```powershell
Copy-Item .env.example .env
```

The main settings are:

```env
PORT=6000
HOST=localhost

PUBLIC_BASE_URL=https://mcp.example.com
MCP_PUBLIC_URL=https://mcp.example.com/mcp
AUTH_ISSUER=https://mcp.example.com

ALLOWED_REDIRECT_URIS=https://chatgpt.com/connector/oauth/your-connector-id
REQUIRE_EXACT_REDIRECT_URIS=true
ALLOW_NON_LOOPBACK_BIND=false

BROWSER_BRIDGE_ENABLED=true
# BROWSER_BRIDGE_PORT=6001

THREAD_SYNC_ENABLED=true
# THREAD_SYNC_PORT=6002

# Marked manual-thread continuation is enabled by default.
RALPH_ENABLED=true
# Required only for the marked manual-thread continuation classifier.
OPENAI_API_KEY=
# RALPH_MODEL=gpt-5.6-terra
```

Use `.env.example` as the complete reference. It also documents file-download limits, OAuth storage, terminal overrides, browser executable and profile overrides, token settings, and CORS settings.

`PUBLIC_BASE_URL`, `MCP_PUBLIC_URL`, and `AUTH_ISSUER` must use the same origin. For a public deployment with exact redirect matching enabled, `ALLOWED_REDIRECT_URIS` must contain the exact ChatGPT OAuth callback URI. Older connectors use `https://chatgpt.com/connector/oauth/<connector-id>`. Apps made with ChatGPT's "Create as a plugin" form use `https://chatgpt.com/connector_platform_oauth_redirect`. Separate several URIs with commas. If the callback is missing, ChatGPT reports "Some app settings were rejected" and the server logs `[oauth/register] Rejected registration` with the URI it refused.

Keep `HOST` on loopback. A public tunnel should forward to the local listener instead of exposing the Node process directly.

### Harden local state

```powershell
pnpm harden
```

The hardening script restricts access to `.env` and `.data`. On Windows it applies ACLs. On macOS and Linux it uses the available PowerShell management path and filesystem permissions.

### Build and start

```powershell
pnpm build
pnpm start
```

Plain `pnpm start` does not configure or change tunnel state. To have the application configure a public tunnel as it starts, pass a tunnel provider:

```powershell
# Stable public *.ts.net URL; no owned domain required.
pnpm start -- --tunnel tailscale

# Existing named Cloudflare tunnel support.
pnpm start -- --tunnel cloudflare --tunnel-name local
```

Tailscale mode reads the signed-in device's MagicDNS name, configures Funnel in background mode for `PORT`, overrides `PUBLIC_BASE_URL`, `MCP_PUBLIC_URL`, and `AUTH_ISSUER` only for that server process, and prints the public URL plus the MCP and OAuth endpoints. It does not rewrite `.env`, so an existing Cloudflare configuration remains intact. The first Tailscale Funnel use may require a one-time tailnet approval; if so, the start command prints the exact approval URL and exits instead of hanging. Once approved, rerun the same command. Funnel is configured with Tailscale background mode, so that routing state can persist independently of the Node process; use `tailscale funnel reset` intentionally if you later want to remove Funnel configuration.

For development:

```powershell
pnpm dev
```

## Set up browser control

The server generates a private unpacked extension under `.data/browser-extension`. The generated copy contains the loopback bridge endpoint and a random bridge token, so do not load the source `browser-extension` directory directly.

1. Start Control once so `.data/browser-extension` exists.
2. Open `chrome://extensions` in the Chrome profile that ChatGPT should control.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select `.data/browser-extension`.
5. Confirm that the extension connects to the local bridge.

The browser bridge listens only on loopback. It is separate from the public MCP listener.

Install the browser-control extension in the configured Chrome profile. Browser tools reuse connected Chrome and start it when closed. If Chrome is running but its extension is disconnected, the server waits for that connection and reports a setup error without launching another instance.

Controlled pages show visible control indicators. Element references returned by `browser_snapshot` are valid only for the latest page state. Navigation or document changes invalidate stale references.

## Set up the Local Codex Support extension

The support extension is separate from the general browser-control extension. It handles Thread Sync, RALPH, and agent thread messaging.

Generate the private extension:

```powershell
pnpm support:prepare
```

This writes `.data/support-extension` with the local support endpoint and private token. The support listener defaults to `127.0.0.1:6002`. Set `THREAD_SYNC_PORT` to change it or `THREAD_SYNC_ENABLED=false` to disable the feature.

Load `.data/support-extension` as an unpacked extension. Do not load the source `support-extension` directory.

The sidebar configures these browser responsibilities:

- Thread sync. This can be enabled in more than one compatible browser because binding is idempotent.
- Automation browser executor. Enable this only in the Chrome automation profile. It opens or reuses persistent thread tabs for active registered conversations.
- Recover interrupted chats. Enabled by default in each browser. Helium and Chrome recover errors in their own open tabs without enabling RALPH.
- RALPH automation for marked manual threads, visible when the server enables it.
- Agent thread messaging. Normally enable this in only one browser.

Automation commands are claimed atomically by one enabled browser instance. This prevents two support extensions from executing the same queued command.

See [support-extension/README.md](support-extension/README.md) for the exact support-extension behavior.

## Task result delivery

Workers write their complete report to the supplied temporary file and rename it to the final report path. The server watches the directory, persists completion, and returns the report through the waiting request. It collects reports published during downtime when it restarts. There are no completion tools, parent wake-up messages, or scheduled callbacks.

Safe failures before Send use bounded retry. Uncertain delivery after Send requires operator inspection. The Support extension shows saved errors and offers recovery controls. Recognized rate limits defer queued sends, while Stop remains available.

The service checks unfinished workers every 3 minutes by default, without classifier calls. It waits while a worker runs and resumes an idle worker until the worker publishes its report. Report collection releases the waiting parent and closes the owned worker tab. A chat answer alone never marks an assignment complete.

## Automatic continuation

`RALPH_ENABLED` defaults to true and controls continuation of enrolled threads. Enable **Check unfinished chats** in both Helium and Chrome to enroll ordinary chats. Keep **Automation browser executor** enabled only in Chrome. Every 180 seconds by default, Helium can report the chat's state, and Chrome confirms an idle state.

Agents end every reply with a turn status line, and RALPH reads it first:

| Last line | What RALPH does |
| --- | --- |
| `RALPH_STATUS: CONTINUE` | Sends `Continue` right away, once per turn |
| `RALPH_STATUS: COMPLETE` or `RALPH_STATUS: BLOCKED` | Settles the chat |
| `RALPH_STATUS: WAIT_CI` | Resumes the CI checkpoint after 5 minutes |

The server's MCP instructions, delegated task prompts, API-created RALPH threads, and the [agent skills](#agent-skills-and-always-on-instructions) all ask for this line. A finished turn without it is a fallback case: after the **Fallback judge delay** (600 seconds by default; 0 asks at once), the OpenAI judge reads the whole visible conversation and answers `COMPLETE` or `CONTINUE`. If the API call fails for any reason, such as missing credits, Control asks the same question once in a temporary ChatGPT chat in the automation browser, without tools, reads the one-word answer, and closes that chat. Web judges run one at a time. A stopped chat without a final response receives `Continue` without a judge call. For ChatGPT, only unmarked final responses with a worked duration above the **Minimum worked duration** (1800 seconds by default) reach the judge. Worker recovery uses task messaging, sends `Continue` to a worker that reported `CONTINUE`, and needs no judge API key.

### Automatic settling

RALPH also stops watching a chat on its own when checking it again would only reopen the same tab. Each settled chat moves to **Done** with a reason under **Why**. While the sidebar is open, a short notice names the chat.

| Situation | What RALPH does |
| --- | --- |
| The chat does not load, or every check fails | Waits twice as long after each miss, up to an hour. Settles as **Unreachable** after 6 misses in a row spanning at least an hour. |
| The automation browser's account cannot open the chat | Settles as **Unreachable** on the second try. |
| A sent `Continue` did not change the chat | Settles as **Stopped** after 3 checks. |
| The agent answers `Continue` with the same reply twice | Settles as **Stopped**. |
| 40 `Continue` messages in a row without a message from you | Settles as **Stopped**. Writing in the chat resets the count. |
| A reply still shows as in progress | Checks less often as it runs, up to every 30 minutes. Settles as **Stopped** after 6 hours. |
| `RALPH_STATUS: BLOCKED` | Settles under **Needs you**. |

New activity in a settled chat, or **Reopen** in the sidebar, makes it active again with fresh counts.

The extension detects visible stream interruptions, recognized response errors, and rate-limit notices in each browser. With **Recover interrupted chats** enabled, it stops the affected turn and sends `Continue` in the same tab. It scans open chats every 3 minutes as well as reacting to page changes, so a missed event or failed recovery gets another check. This includes user-opened Helium and Chrome chats. A rate limit waits ten minutes before dismissal and continuation. Recovery preserves temporary chats, protects the dedicated Voice chat, and stops if the tab navigates to another conversation. Error recovery does not start a RALPH loop.

## Desktop tray and sign-in startup

Build and configure the server, then start the desktop controls:

```sh
	pnpm build
	pnpm tray
```

On Windows, right-click the Local Codex icon in the system tray. On macOS, click the logo in the menu bar. Both menus have these controls:

- **Pause everything** stops the local server, Cloudflare tunnel, and supervisor checks.
- **Resume everything** starts the server and resumes checks. It starts Cloudflare unless you stopped the tunnel separately.
- **Stop Cloudflare tunnel** disconnects remote access while the local server continues to run. The same item starts the tunnel again.
- **Quit Local Codex and Cloudflare** stops both processes and closes the tray icon.
- **Open logs** opens `.data/runtime`.

To start the controls at sign-in, install the startup entry:

```sh
	pnpm startup:install
```

The default Cloudflare tunnel name is `local`. To use another name, run `pnpm tray my-tunnel` or `pnpm startup:install my-tunnel`. The tunnel must already have credentials and ingress configuration. ChatGPT and both generated extensions need their existing signed-in browser profile.

### Launch from Windows or Raycast

Run this script to start the tray, MCP server, browser support, and the `local` Cloudflare tunnel:

```powershell
	powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/start-app.ps1
```

The script resumes paused services and enables the tunnel. It reuses the running tray and waits up to 45 seconds for this installation's server to respond. Build the server and configure `.env` before the first launch.

To install a Start Menu launcher and start the app, run:

```powershell
	powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/start-app.ps1 -InstallShortcut
```

Search for **Control** in Raycast or the Windows Start Menu. You can also add this repository's `scripts` folder in Raycast's **Settings > Script Commands > Add Script Directory** to use **Start Control** as a script command.

To keep an existing Windows Tailscale startup configuration, use the provider-specific installer:

```powershell
	powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-startup.ps1 -TunnelProvider tailscale
```

This starts the tray with Tailscale Funnel and disables the Cloudflare-only menu item. Tailscale still requires its desktop service to be signed in and Funnel to have been enabled once. The installer prints the public URL and any required approval URL. Pausing stops the local server. Tailscale's background routing remains configured, as it does with plain server startup.

Windows installs a shortcut in your Startup folder. macOS builds `.data/runtime/Local Codex.app` and installs `~/Library/LaunchAgents/com.local-codex.menubar.plist`. The Mac app requires macOS 12 or newer and Xcode Command Line Tools. Run `xcode-select --install` if those tools are missing. Node.js and `cloudflared` must be on your terminal's `PATH` when you run the installer. The app records their absolute paths. Run the installer again after moving the repository or replacing those executables.

Pause and tunnel settings survive sign-in. Run `pnpm tray` after quitting to reopen the controls, then choose **Resume everything**. Quit does not trigger an immediate restart. Existing ChatGPT responses and browser windows remain open. The supervisor starts Chrome when needed and restarts its exited processes while running. It adopts an existing server after verifying its installation identifier, listening process, and Node executable. It also adopts the configured tunnel after verifying its executable. Pause and quit control adopted processes too. The tray preserves servers from other installations and reports an unchanged error once until recovery. An installation lock prevents duplicate supervisors.

To remove macOS sign-in startup, run these commands:

```sh
	launchctl bootout "gui/$(id -u)/com.local-codex.menubar"
	rm "$HOME/Library/LaunchAgents/com.local-codex.menubar.plist"
```

Run `pnpm tray:windows-test` on Windows or `pnpm tray:macos-test` on a Mac to check server and tunnel adoption, pause and resume, recovery, and isolation from another installation. The macOS check also compiles and validates the native app bundle. GitHub Actions runs both platform checks.

## Connect ChatGPT

Expose the local MCP listener through an HTTPS tunnel, then configure the ChatGPT connector to use:

- MCP URL: `https://your-domain.example/mcp`
- Authorization URL: `https://your-domain.example/oauth/authorize`
- Token URL: `https://your-domain.example/oauth/token`
- Scope: `mcp:control`, unless `REQUIRED_SCOPE` is changed

During authorization, enter the fresh six-digit consent PIN on the authorization page. See [Find the consent PIN](#find-the-consent-pin).

## Connect Gemini

The same server works with Gemini. Gemini discovers the OAuth endpoints and registers itself, so no client ID or secret is needed.

- **Gemini app** (gemini.google.com): open Settings → Connectors → **+ Custom**, enter `https://your-domain.example/mcp`, and leave the client ID and secret blank.
- **Gemini CLI**: add the server to `~/.gemini/settings.json`, then run `/mcp auth local-codex` in the CLI.

  ```json
  { "mcpServers": { "local-codex": { "httpUrl": "https://your-domain.example/mcp" } } }
  ```

Gemini's callbacks (`https://oauth-redirect*.googleusercontent.com/r/...` and `/a/...`, and the Gemini Enterprise callback) are accepted even when `REQUIRE_EXACT_REDIRECT_URIS=true` pins the ChatGPT callback. Set `ALLOW_GEMINI_REDIRECTS=false` to turn this off. The Gemini CLI uses a loopback callback, which is always allowed. Gemini's persistent linking expects its refresh token not to be rotated, so clients that use Google's callbacks keep the same refresh token. Every other client still gets rotating refresh tokens.

### Gemini accounts in more than one browser

Google account numbers (`/u/<n>`) are per browser. A Gemini conversation opened in another browser keeps that browser's number, which can belong to a different account in the automation browser. Set `GEMINI_ACCOUNT_ALIASES` to `other:automation` pairs, such as `1:0,6:4,2:8`. When a monitored conversation will not open, RALPH retries it once under the mapped account and remembers the URL that works.

## Connect Claude

The same server works with Claude. Claude discovers the OAuth endpoints and registers itself, so no client ID or secret is needed.

- **Claude apps** (claude.ai, Claude Desktop, mobile, and Claude Duet): open Settings → Connectors → **Add custom connector**, enter `https://your-domain.example/mcp`, and leave the OAuth client ID and secret blank. Claude Duet uses the connectors on your Claude account, so once the connector is added it is available in Duet too.
- **Claude Code**: run `claude mcp add --transport http local-codex https://your-domain.example/mcp`, then run `/mcp` in Claude Code and choose **Authenticate**.

Claude's hosted callback (`https://claude.ai/api/mcp/auth_callback`, plus the `claude.com` variant) is accepted even when `REQUIRE_EXACT_REDIRECT_URIS=true` pins the ChatGPT callback. Set `ALLOW_CLAUDE_REDIRECTS=false` to turn this off. Claude Code uses a loopback callback on a new port for each sign-in. Loopback callbacks are always allowed and match a registered loopback callback on any port. Claude clients get rotating refresh tokens.

When the client table reaches `MAX_OAUTH_CLIENTS`, a new registration replaces the oldest client that has no connection or sign-in in progress, so repeated sign-ins do not lock you out.

## Find the consent PIN

Each sign-in creates a fresh six-digit PIN that expires after 10 minutes. The quickest ways to get it:

- **Windows tray**: right-click the tray icon and choose **Copy OAuth sign-in PIN**, then paste it. The tray does not show a notification for sign-ins.
- **Any terminal**: run `pnpm pin`. It prints the newest pending PIN and copies it. Run `pnpm pin -- --watch` to wait for the next sign-in.
- **Server terminal**: the PIN is still printed in the `OAUTH CONSENT PIN` banner.

While a sign-in is pending, the PIN is also stored in `.data/runtime/oauth-consent-pin.json`. The file is removed once the request is approved, denied or expires, and whenever the server starts or stops.

## Security model

The important boundaries are:

- The main server binds to loopback unless `ALLOW_NON_LOOPBACK_BIND=true` is set.
- OAuth uses PKCE and a fresh local six-digit consent PIN for each authorization request. Pending PINs are only shown locally: in the server terminal, the tray, `pnpm pin`, and a file in the hardened `.data` directory.
- Access tokens are short-lived. Refresh tokens rotate, and stored refresh tokens are hashed.
- Public deployments can require exact OAuth redirect URIs.
- The browser-control bridge and ChatGPT support bridge use separate private loopback credentials stored under `.data`.
- Browser tab ownership is explicit. Existing tabs must be claimed from a fresh `browser_tabs` listing.
- Browser element references become stale when the page state changes.
- `start_process` executes an executable directly instead of interpolating a shell command.
- Child processes are launched with a restricted environment rather than inheriting authentication secrets.
- Rate limits protect sensitive OAuth and support endpoints.

Treat `.env` and `.data` as private host state.

## Revoke access

Run the interactive revocation tool:

```powershell
pnpm revoke
```

Examples:

```powershell
pnpm revoke -- -ClientId local_example
pnpm revoke -- -All
pnpm revoke -- -All -RemoveClients
```

## Verification

Type-check the project:

```powershell
pnpm check
```

Run the OAuth and tool smoke test against a running instance:

```powershell
pnpm smoke
```

Run the tunnel startup regression tests:

```powershell
pnpm tunnel-test
```

Run the Gemini and Claude OAuth regression test:

```powershell
pnpm oauth-clients-test
```

Run the security regression suite:

```powershell
pnpm security-test
```

Run browser bridge tests:

```powershell
pnpm browser-test
```

Run Thread Sync, support extension, reviewer, and RALPH tests:

```powershell
pnpm thread-sync-test
```

## Design docs

- [Blocking local delegation](docs/adr/0002-bounded-task-delegation.md)

- [Local Codex Support extension](support-extension/README.md)
- [ADR 0001: explicit ChatGPT URL binding and support automation](docs/adr/0001-explicit-chatgpt-url-binding.md)

## License

`package.json` declares the project license as MIT.


## Agent skills and always-on instructions

The `skills/` folder holds three skills that teach any AI platform how to use Control:

- `control-connector`: the turn status line, tool choice, images and files, browser control, and safety on the user's computer.
- `control-delegation`: the `thread` tool, specifications, retries, reports, and Gemini account rotation.
- `control-recovery`: what to do when Control or its extensions stop responding.

Run `pnpm skills:build` to validate them and write upload-ready zips to `dist/skills/<platform>/`. Each platform needs a different layout, and the script handles it:

| Platform | Where to upload | Zip layout |
| --- | --- | --- |
| Claude | Customize > Skills > Create skill > Upload a skill (code execution must be on) | `control-connector/SKILL.md` |
| ChatGPT | Skills > Create > Upload from your computer | `control-connector/SKILL.md` |
| Gemini | Customize > Skills > Create > Upload | `SKILL.md` at the zip root |

Skills load only when a request matches them, so a rule that must hold in every chat also goes into the platform's always-on instructions. Paste `dist/skills/custom-instructions.txt` (under ChatGPT's 1500-character limit) into ChatGPT's custom instructions, Claude's personal preferences, and Gemini's instructions. The MCP server also sends the turn status rule to every client in its instructions.

## Agent instructions

Repository agents follow [AGENTS.md](AGENTS.md) and [the delegation workflow](docs/delegation.md). Local parents call the blocking CLI and read the returned report. Workers publish reports through a file rename. Install the same delegation instructions in the shared agent files with `node scripts/install-agent-instructions.mjs`.

## Connector configuration in Codex

Codex supports a local setting for an individual connector in `~/.codex/config.toml`. This setting controls Codex without disconnecting the connector in ChatGPT. See the [OpenAI configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

For this installation, the connector ID is `asdk_app_6a87f9c260088191a43c50e76d4e03d7`:

```toml
	[apps.asdk_app_6a87f9c260088191a43c50e76d4e03d7]
	enabled = false
```

An existing conversation may retain previously loaded tool metadata. Start a new Codex conversation after changing the setting. The MCP endpoint also rejects requests whose client metadata identifies Codex. Connector setup and browser extensions belong to the service and worker environment. Local CLI callers need neither a browser extension nor a conversation binding.
