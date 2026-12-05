/**
 * Turn status protocol shared by every agent that works through Control.
 *
 * Each assistant turn ends with one machine-readable line. Control's RALPH loop reads that
 * line first: CONTINUE gets an automatic Continue message, COMPLETE and BLOCKED stop the loop,
 * and WAIT_CI resumes after a CI wait. Only a turn that stays idle without the line is handed to
 * the fallback judge.
 */
export const TURN_STATUSES = ["COMPLETE", "CONTINUE", "BLOCKED", "WAIT_CI"] as const;
export type TurnStatus = typeof TURN_STATUSES[number];

export const TURN_STATUS_PROTOCOL = [
  "Turn status (required): end every reply with exactly one final line, with nothing after it:",
  "RALPH_STATUS: COMPLETE - the request is fully done, or you answered and need nothing further.",
  "RALPH_STATUS: CONTINUE - work remains and you stopped early, for example because you reached the per-turn tool-call, time, or output limit. Automation will send Continue; resume from where you stopped without repeating finished work.",
  "RALPH_STATUS: BLOCKED - you cannot proceed without the user (a decision, credential, login, or missing access). Say exactly what you need.",
  "RALPH_STATUS: WAIT_CI - you are waiting on external CI or a deployment. Automation resumes you in about 5 minutes.",
  "When you sense you are near a tool-call limit, stop starting new work, summarize progress and the next step, and end with RALPH_STATUS: CONTINUE.",
].join("\n");

export const TURN_STATUS_REMINDER =
  "End your reply with exactly one final line: RALPH_STATUS: COMPLETE, CONTINUE, BLOCKED, or WAIT_CI.";

/** The message automation sends when a turn ended with RALPH_STATUS: CONTINUE or the judge decided work remains. */
export const CONTINUE_MESSAGE = `Continue.\n\n${TURN_STATUS_REMINDER}`;

const STATUS_WORDS = TURN_STATUSES.join("|");
// Markdown emphasis may wrap the key, the value, or the whole line, as in **RALPH_STATUS**: `COMPLETE`.
const STATUS_LINE = new RegExp(`^[\\s>*_\`~#-]*RALPH_STATUS[*_\`~]*\\s*[:=]\\s*[*_\`~]*\\s*(${STATUS_WORDS})\\b[\\s*_\`~.!]*$`, "i");
// Models sometimes drop the prefix and end with the bare status word. Only the exact capitalized word counts,
// so an ordinary closing word such as "Complete." is not mistaken for a status.
const BARE_STATUS_LINE = new RegExp(`^[\\s>*_\`~#-]*(${STATUS_WORDS})[\\s*_\`~.!]*$`);
// Chat UIs sometimes render controls such as "Copy" after a code block, and raw Markdown ends a fenced
// status line with a closing fence. Neither is the status.
const TRAILING_UI_NOISE = /^(?:copy|copy code|copied!?|plaintext|text|code|`{3,}|~{3,})$/i;

/**
 * Reads the status line from the end of an assistant message. Only the last meaningful line counts,
 * so quoting the protocol earlier in a reply is never mistaken for a status.
 */
export function parseTurnStatus(text: string): TurnStatus | undefined {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  while (lines.length > 0 && TRAILING_UI_NOISE.test(lines.at(-1)!)) lines.pop();
  const last = lines.at(-1);
  const match = last?.match(STATUS_LINE) ?? last?.match(BARE_STATUS_LINE);
  return match ? match[1]!.toUpperCase() as TurnStatus : undefined;
}

export interface TranscriptEntry {
  role: "user" | "assistant";
  text: string;
}

/**
 * Formats a conversation for the fallback judge. The first message (the original request) is always
 * kept; when the transcript is too long, the oldest middle messages are dropped.
 */
export function formatTranscript(entries: TranscriptEntry[], maxCharacters = 120_000): string {
  const limit = Math.max(0, Math.floor(maxCharacters));
  const rendered = entries.map((entry) => `${entry.role.toUpperCase()}:\n${entry.text.trim()}`);
  const joined = rendered.join("\n\n");
  if (joined.length <= limit) return joined;
  if (rendered.length === 1) return rendered[0]!.slice(0, limit);

  // Keep the start of the original request and as many of the newest messages as fit.
  const omittedMarker = (count: number) => `[${count} earlier messages omitted]`;
  const head = rendered[0]!.slice(0, Math.floor(limit / 4));
  let budget = limit - head.length - omittedMarker(rendered.length).length - 4;
  const tail: string[] = [];
  for (let index = rendered.length - 1; index > 0 && budget > 0; index -= 1) {
    const item = rendered[index]!;
    if (item.length + 2 > budget) {
      if (tail.length === 0) tail.unshift(item.slice(-budget));
      break;
    }
    tail.unshift(item);
    budget -= item.length + 2;
  }
  const omitted = rendered.length - 1 - tail.length;
  const parts = [head, ...(omitted > 0 ? [omittedMarker(omitted)] : []), ...tail];
  return parts.join("\n\n").slice(0, limit);
}
