# ADR 0003: unified thread-facing delegation

Status: accepted for the 2026-10-25 delivery-system revision. Supersedes the ChatGPT-facing tool and nesting restrictions in ADR 0002. Retains explicit URL binding, browser ownership, authentication, transport deduplication, and file-backed reports.

## Decision

There is one ChatGPT-facing thread tool with create, delegate, message, inspect, wait, and stop actions. Human-created and delegated conversations use the same browser message transport. Delegated conversations add job metadata for parent-child ownership, report collection, recovery, and UI classification. They do not require a separate reviewer-specific MCP interface.

A human-created thread is registered in the Threads UI without silently enabling automatic continuation. An agent-delegated thread is registered under Tasks. Its child conversation may delegate another bounded child. A parent owns the acceptance decision, not the child or the existence of its report.

The registry does not cap concurrent children per parent or active jobs overall. It enforces only a maximum depth of three delegated generations, which stops runaway recursive delegation. Every task has a stable job ID. Retry IDs prevent duplicate logical assignments; uncertain messages are never replayed automatically. Reports use an atomic temporary-file rename and survive service restarts.

A report has two independent dimensions: lifecycle state (pending, complete, cancelled) and an optional explicit outcome (passed, failed, blocked). The unreported legacy case must never be presented as verified. The CLI exits nonzero on declared failed and blocked outcomes. Parent completion and cancellation are held when pending direct children exist. For a known worker URL, remote stop must be acknowledged before local task cancellation; a not-yet-known worker URL is a locally cancelled startup with an explicitly unknown remote-stop result.

The ChatGPT-facing tool limits inspect, wait, stop, and nested delegation to a bound conversation's own job ancestry; manually created conversations remember the creating session for explicit stop requests. A worker must bind its conversation before using parentJobId on the ChatGPT-facing tool. The terminal CLI and authenticated loopback API remain supported for coding agents and recoverable blocking waits. They now accept parentJobId to establish parentage for nested workers without relying on browser URL guessing. The local CLI/API deliberately trust any caller possessing the shared operator bearer token; they do not create per-agent OS or credential isolation. The server's Threads/Tasks display distinction remains presentation metadata. A history section shows up to twenty recent completed or cancelled task reports to make outcome badges discoverable.

## Bounded verification

Use an owner-led implementation, one meaningful cleanup pass, behavior and blast-radius testing, independent review, and targeted follow-up of accepted fixes. Judge subjective or consequential review findings when useful. Do not automatically start hillclimbing, a whole-repository audit, or repeated general reviews. Delivery ends at verified acceptance and the requested boundary, either merge-ready or post-merge verified.

## Compatibility and migration

Existing jobs and reports continue to load. Historical reports without Outcome remain unreported. start_thread and send_thread_message are replaced on the MCP tool surface; callers must use thread with create and message actions. Old job state is not deleted. Current extension and CLI task features remain valid.
