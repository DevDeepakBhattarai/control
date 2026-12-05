---
name: control-delegation
description: Use to delegate work to another AI chat (ChatGPT, Gemini, Claude Duet) through Control's thread tool, to message or check a task, or when you are a delegated worker writing a report.
---

# Delegating work through Control

Control's `thread` tool starts and manages conversations in ChatGPT, Gemini, and Claude Duet on the user's computer. The computer is the message board: every task's specification and report live there, so workers never need each other's chat history.

You own the result of the task you were given. Delegate only independent, bounded work that is cheaper to hand off than to do yourself, and judge every report you receive.

## Actions

| Action | Use it to | Key inputs |
| --- | --- | --- |
| `delegate` | Start a tracked worker job that ends with a report file | `message` (the specification), `provider`, `requestId` |
| `wait` | Wait up to 25 seconds for a job | `jobId`, optional `waitSeconds` |
| `inspect` | Read a job's status and full report, or a conversation's state | `jobId` or `targetUrl` |
| `message` | Send to an existing conversation | `targetUrl`, `message` |
| `create` | Start a separate conversation the user asked for | `message`, `provider` |
| `stop` | Stop a job or conversation you own | `jobId` or `targetUrl` |

`provider` is `chatgpt` (the default), `gemini`, or `claude-duet`.

## Write a bounded specification

A worker sees only your `message`. Include:

- The goal and what "done" looks like.
- The workspace path and, for code, the exact branch or commit.
- What the worker may change, and what it must not touch.
- The checks to run, or URLs to test.
- The report you need back.

Keep one writer per Git checkout. A reviewer reads and reports; it never edits the code it reviews.

## Retries and uncertain delivery

- Give every `delegate` call a unique `requestId`. To retry the same assignment after an error, reuse the same `requestId`; Control returns the existing job instead of starting a duplicate.
- If a result says delivery is uncertain, call `inspect` before sending anything new. Never resend a message that may already have arrived.
- A job with a `preparationError`, `deliveryUncertain: false`, and no `conversationUrl` reached no worker. Delegate again with a new `requestId`.
- A job has started once `inspect` shows a `conversationUrl`.

## Read reports critically

- Every report starts with `Outcome: passed`, `Outcome: failed`, or `Outcome: blocked`. A missing outcome means unreported, not passed.
- Job state `complete` only means a report arrived. Read the evidence before you rely on it, and re-run anything that matters.
- `wait` returning pending is normal. Wait again or do other work; it is not a failure.

## Conversations RALPH watches

Control's RALPH loop watches conversations you `create`; delegated jobs finish through their report instead. RALPH reads each reply's `RALPH_STATUS` line, sends `Continue` when work remains, and settles the conversation when it is finished, blocked, or no longer making progress: it will not load, Continue changes nothing, or the agent repeats itself. Do not poll a conversation RALPH watches. To resume a settled one, `message` it; new activity makes RALPH watch it again.

## Gemini accounts

New Gemini conversations rotate across the user's Google accounts (`gemini.google.com/u/<n>/app`) and start in the configured model and thinking level, Neon on high by default. Each conversation stays on its account. Do not move context between accounts; put everything a worker needs in its specification. Pass `geminiAccount` only when the user names an account.

## Nested delegation

A worker may delegate a bounded, independent subtask by passing its own job ID as `parentJobId`, up to three levels deep. Before using `parentJobId` from a chat, call `sync_current_thread` so Control knows which conversation is the worker. The parent stays responsible for the child's result.

## If you are the worker

Your assignment message gives you a job ID and a report path. Follow it exactly:

1. Do the work yourself. Delegate only a genuinely independent subtask.
2. Begin the report with `Outcome: passed`, `Outcome: failed`, or `Outcome: blocked`. Then list each check with its expected and observed result, evidence paths such as screenshots, and any blocker.
3. Write the report to the given `.tmp` path with `terminal`, then rename it to the final path. The rename is the completion signal.
4. Publish a report even when checks fail or access is blocked. A failed test or a missing login is a valid result.
5. End with `RALPH_STATUS: COMPLETE` only after the rename succeeds. If you stop earlier, for example at the tool-call limit, end with `RALPH_STATUS: CONTINUE`.

## Local coding agents

Coding agents in a terminal, such as Codex or Claude Code, use the `control-agent` command (or `node dist/cli.js` in the Control folder) instead of the chat tool:

```
control-agent run --provider gemini --file SPEC.md
control-agent run --provider chatgpt --file SPEC.md --parent-job-id JOB_ID
control-agent wait JOB_ID
```

Keep the command running until it returns. If the caller disconnects, recover with `wait JOB_ID`, or with the original request ID if no job ID was printed. Never retry an uncertain dispatch with a new ID.
