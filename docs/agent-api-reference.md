# Local agent API

The support listener exposes `/agents` on `127.0.0.1`, at `THREAD_SYNC_PORT`, default 6002. Requests require `Authorization: Bearer TOKEN`. The token is in `<DATA_DIR>/support-extension-token`. Requests with an Origin header receive 401. `THREAD_SYNC_ENABLED=false` disables this listener.

| Request | Response |
| --- | --- |
| `POST /agents` | One held response until a report, cancellation, or startup error |
| `GET /agents/JOB_ID/wait` | One held response for the existing assignment |
| `GET /agents/JOB_ID` | Current job, report, and saved video and screenshot paths |
| `GET /agents?session=local` | Jobs for the session, default `local` |

`POST /agents` accepts these JSON fields:

| Field | Meaning |
| --- | --- |
| `prompt` | Required specification, 1 to 180000 characters after trimming |
| `session` | Caller grouping, default `local`. Letters, numbers, underscores, and hyphens, up to 100 characters |
| `requestId` | Required retry identifier, 1 to 100 characters, scoped to the session |
| `parentJobId` | Optional assigned job UUID for a worker delegating a child. The parent must be active and have a known worker conversation. Retry IDs are scoped to that worker. |

The held response has HTTP status 200 and an `X-Job-Id` header. JSON whitespace keeps the connection alive every 15 seconds. The response body ends with one JSON object. Client disconnection releases that request's listener while the worker continues. A repeated request ID with the same prompt reuses the assignment. A different prompt returns 409.

There is no cap on concurrent children per parent or on active jobs overall. Delegation is limited to three generations, and exceeding that returns 429. Malformed input returns 400. Unknown jobs return 404. Sessions group work within one trusted local operator and are not separate authentication identities. Authenticated status and recovery reads support root and nested jobs, including jobs started through the thread tool.

The CLI supplies `session` from `--session`, `CODEX_THREAD_ID`, or `CODEX_SESSION_ID`, in that order. Without those values, it uses `local-` followed by a hash of the canonical current workspace directory. Windows directory names are case-insensitive for this hash. The CLI generates `requestId` unless `--request-id` is supplied. These identifiers require no conversation binding or callback to the caller.

A job has `jobId`, `state`, `resultPath`, `createdAt`, and `parentThreadId`. New assignments have `specPath`. Local parents use `api:SESSION`. Confirmed startup adds `childThreadId` and `childConversationUrl`. Failed or uncertain startup sets `preparationError`. Interrupted startup remains reserved across restarts and is never resent automatically.

`deliveryUncertain` is false when startup failed before dispatch or the executor confirmed that it did not send the task. A recovery wait returns that saved failure. Unknown delivery remains reserved, and recovery waits for a report or operator cancellation.

`state` is `pending`, `complete`, or `cancelled`. Result responses add `result`, `videos`, and `screenshots`. `result` is null until completion. The worker publishes a nonempty report of at most 200000 characters by renaming its temporary file to `resultPath`. The service watches the directory and persists completion. Startup scans collect reports published while the service was stopped. The default worker recovery interval is 1800 seconds. An idle worker without a report receives a continuation message and remains pending. The service closes the owned worker tab after completion.

Complete means that a report is available, not that checks passed. The optional `outcome` is `passed`, `failed`, or `blocked`, parsed from the report's first `Outcome:` line without case sensitivity. An absent outcome is unreported. The CLI exits nonzero for failed and blocked reports. A pending `stopping` flag prevents new children, report collection, and automatic recovery while the remote stop is unresolved. Stopping is retryable through the thread tool. Stop and pause are also available in the Support extension. No parent callback is sent; callers wait or inspect the existing assignment. The computer MCP connector rejects clients that identify themselves as Codex, which use the local CLI.

## Multi-provider endpoints and CLI

All task and messaging endpoints support `chatgpt` (default), `gemini`, and `claude-duet`.

| Request | Purpose |
| --- | --- |
| `POST /agents` | Start a tracked worker on `provider` (`chatgpt`, `gemini`, or `claude-duet`), optional `targetUrl` and `channelName`, holding until report rename completion |
| `POST /agents/create` | Create a new conversation or Claude Duet channel (`provider`, `prompt`, optional `channelName`, `createChannel`, `ralph`) |
| `POST /agents/message` | Send a direct message to `targetUrl` (`stopBeforeSend` defaults to `true` on Gemini because Gemini cannot queue messages) |
| `POST /agents/inspect` | Inspect current `loading`, `running`, or `idle` state for `targetUrl` |
| `POST /agents/stop` | Stop an active `jobId` or `targetUrl` |

### Provider behavior

- **Gemini**: `RalphController` bypasses ChatGPT's `workedSeconds` threshold so Gemini threads hitting per-turn tool-call limits automatically receive `Continue`. Sending to an active Gemini thread stops generation first (`stopBeforeSend: true`), waits for idle, then sends the new message.
- **Claude Duet**: Delegating to `claude-duet` without a specific `/duet/chan_<id>` target automatically creates a fresh channel (using `channelName` or a generated `task-...` name), sends the assignment there, and tracks completion via atomic report-file rename without requiring DOM message scraping.
