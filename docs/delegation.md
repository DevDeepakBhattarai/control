# Delegate with one thread workflow

The conversation receiving a task owns delivery. It may delegate independent work while keeping one writer per branch or checkout. A reviewer stays read-only and may ask a separate judge to examine difficult findings. A judge does not delegate another general review.

## ChatGPT-facing thread tool

Use the single thread tool.

- create: start a separate conversation when the user asks for one. It appears under Threads.
- delegate: start an independent assignment. Supply message and, for reliable retries, requestId. It appears under Tasks and returns a jobId immediately.
- inspect: read the latest status and full report for a task owned by this conversation or one of its descendants. For conversation inspection, use targetUrl.
- wait: wait up to 25 seconds for a task using jobId and optional waitSeconds. A pending response is not a failure or completion.
- message: send to an existing conversation identified by targetUrl. Inspect uncertain delivery before sending again.
- stop: stop an owned task using jobId or an owned conversation using targetUrl. Finish or cancel active children before their parent. A stop request blocks new children and automatic recovery until the remote stop is acknowledged. A failed remote stop remains pending and retryable. A startup with no known child URL reports local cancellation with an unknown remote-stop result.

For a worker delegating through the ChatGPT thread tool, sync its own conversation first; the supplied parentJobId must match that bound worker. When using the blocking local CLI, use the supplied --parent-job-id flag. The loopback CLI/API are trusted operator-level interfaces with a shared local bearer token, not per-worker security sandboxes. Do not share that token with untrusted processes or agents. The service also associates sessions that have an explicit thread binding. Workers can delegate up to depth 3. There is no cap on concurrent children per parent or on active workers. Report results and code review still need independent judgment. Do not delegate when direct work is cheaper.

The service uses a single ChatGPT thread transport for both cases. Task metadata tracks the parent, report, and lifecycle. Human-created conversations appear under Threads, and delegated conversations under Tasks. Those are UI classifications, not different message-delivery mechanisms.

A task report begins with one of Outcome: passed, Outcome: failed, or Outcome: blocked. The state complete only means that a report was collected. Missing outcome means unreported, not passed. Always read the evidence.

## Blocking CLI for local coding agents

`control-agent` is this package's CLI; `node dist/cli.js` in this folder is the same command. Write a bounded assignment specification with workspace, immutable revision when relevant, permitted changes, tests or URLs, and a required report. Run:

    control-agent run --request-id UNIQUE_ID --file ABSOLUTE_SPEC_PATH

A worker can delegate one of its own independent assignments:

    control-agent run --request-id UNIQUE_ID --file CHILD_SPEC_PATH --parent-job-id ASSIGNED_JOB_UUID

Keep the caller active while the CLI holds the request. The CLI prints job and request IDs. A disconnected caller recovers the same assignment with wait JOB_ID, or with the original request ID when the job ID was not received. Never retry an uncertain dispatch with a new ID. Reports are written to the supplied temporary filename and renamed to the final report path. A blocked or failed outcome makes the CLI exit nonzero; older reports without an explicit outcome are still readable for compatibility.

## Completion and recovery

Inspect the worker's report, observed checks, and blockers. Do not treat a report as acceptance. If the service restarts, it reloads job records and reports, and marks incomplete pre-send startups for inspection. A missing final file is not success. Cancellation does not undo code changes made by the worker. Preserve source and account state unless the assignment explicitly authorizes changes.

The Support extension displays working Tasks and up to twenty recent completed/cancelled task results separately, with badges for reported outcomes. A passed report still requires the caller's assessment. Human-started conversations remain under Threads. Stop or pause controls apply to the same underlying conversations. Direct CLI callers need access to the authenticated loopback API on this machine.

## Multi-provider CLI (ChatGPT, Gemini, Claude Duet)

Use `control-agent` (or `node dist/cli.js`) to delegate tracked jobs or message any of the three web apps directly from the CLI:

- Delegate a tracked worker with file-rename completion:
  - `node dist/cli.js run --provider gemini --file SPEC.md`
  - `node dist/cli.js run --provider claude-duet --channel-name pr-review --file SPEC.md`
  - `node dist/cli.js run --provider chatgpt --file SPEC.md`
- Direct programmatic thread/channel control:
  - `node dist/cli.js create --provider gemini --ralph --prompt "..."`
  - `node dist/cli.js create --provider claude-duet --channel-name coding-task --prompt "..."`
  - `node dist/cli.js send --target-url URL --prompt "..."` (stops active Gemini runs before sending)
  - `node dist/cli.js inspect --target-url URL`
  - `node dist/cli.js stop --job-id JOB_ID` or `node dist/cli.js stop --target-url URL`
