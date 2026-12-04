import { z } from "zod";

export const providerSchema = z.enum(["chatgpt", "gemini", "claude-duet"]);
export type AgentProvider = z.infer<typeof providerSchema>;
export const geminiThinkingLevelSchema = z.enum(["low", "medium", "high"]);
export type GeminiThinkingLevel = z.infer<typeof geminiThinkingLevelSchema>;
export const geminiAccountIndexSchema = z.number().int().min(0).max(20);

export interface ParsedConversationUrl {
  provider: AgentProvider;
  threadId: string;
  projectId?: string;
  channelId?: string;
  conversationUrl: string;
}

const CHATGPT_ORIGIN = "https://chatgpt.com";
const GEMINI_ORIGIN = "https://gemini.google.com";
const CLAUDE_ORIGIN = "https://claude.ai";
const canonicalProjectPattern = /^(g-p-[0-9a-f]{32})(?:-[A-Za-z0-9_-]+)?$/i;

export function canonicalProjectId(value: string) {
  const known = value.match(canonicalProjectPattern);
  if (known) return known[1].toLowerCase();
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid ChatGPT project id.");
  return value;
}

export function defaultStartUrlForProvider(provider: AgentProvider, geminiAccount?: number): string {
  if (provider === "gemini") {
    if (geminiAccount !== undefined) {
      const account = geminiAccountIndexSchema.parse(geminiAccount);
      return `${GEMINI_ORIGIN}/u/${account}/app`;
    }
    return `${GEMINI_ORIGIN}/app`;
  }
  if (provider === "claude-duet") return `${CLAUDE_ORIGIN}/duet`;
  return `${CHATGPT_ORIGIN}/`;
}

export function inferProviderFromUrl(value: string): AgentProvider | undefined {
  try {
    const url = new URL(value);
    if (url.username || url.password) return undefined;
    if (url.origin === CHATGPT_ORIGIN) return "chatgpt";
    if (url.origin === GEMINI_ORIGIN) return "gemini";
    const lowerPath = url.pathname.toLowerCase();
    if (url.origin === CLAUDE_ORIGIN && (lowerPath === "/duet" || lowerPath.startsWith("/duet/"))) {
      return "claude-duet";
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function parseConversationUrl(value: string): ParsedConversationUrl {
  const url = new URL(value);
  if (url.username || url.password) {
    throw new Error("Expected a saved conversation URL without credentials.");
  }

  if (url.origin === CHATGPT_ORIGIN) {
    const match = url.pathname.match(/^(?:\/g\/([A-Za-z0-9_-]+))?\/c\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i);
    if (!match) {
      throw new Error("Expected a saved https://chatgpt.com conversation URL.");
    }
    const projectId = match[1] ? canonicalProjectId(match[1]) : undefined;
    const threadId = match[2].toLowerCase();
    const base = projectId
      ? `${CHATGPT_ORIGIN}/g/${projectId}/c/${threadId}`
      : `${CHATGPT_ORIGIN}/c/${threadId}`;
    return {
      provider: "chatgpt",
      threadId,
      ...(projectId ? { projectId } : {}),
      conversationUrl: base + (url.searchParams.get("temporary-chat") === "true" ? "?temporary-chat=true" : ""),
    };
  }

  if (url.origin === GEMINI_ORIGIN) {
    const match = url.pathname.match(/^(?:\/u\/(\d+))?\/app\/([A-Za-z0-9_-]{4,128})\/?$/i);
    if (!match) {
      throw new Error("Expected a saved Gemini conversation URL under /app/<id>.");
    }
    const accountIndex = match[1];
    const id = match[2];
    const conversationUrl = accountIndex
      ? `${GEMINI_ORIGIN}/u/${accountIndex}/app/${id}`
      : `${GEMINI_ORIGIN}/app/${id}`;
    return {
      provider: "gemini",
      threadId: `gemini:${id}`,
      conversationUrl,
    };
  }

  if (url.origin === CLAUDE_ORIGIN) {
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length === 2 && segments[0].toLowerCase() === "duet" && /^chan_[A-Za-z0-9_-]+$/i.test(segments[1])) {
      const channelId = segments[1];
      return {
        provider: "claude-duet",
        channelId,
        threadId: `claude-duet:${channelId}`,
        conversationUrl: `${CLAUDE_ORIGIN}/duet/${channelId}`,
      };
    }
    if (segments.length === 1 && segments[0].toLowerCase() === "duet") {
      return {
        provider: "claude-duet",
        channelId: "main",
        threadId: "claude-duet:main",
        conversationUrl: `${CLAUDE_ORIGIN}/duet`,
      };
    }
    throw new Error("Expected a Claude Duet URL (/duet or /duet/chan_<id>).");
  }

  throw new Error("Expected a saved ChatGPT, Gemini, or Claude Duet conversation URL.");
}

export function normalizeThreadTitle(value: string | undefined) {
  if (typeof value !== "string") return undefined;
  const title = value
    .trim()
    .replace(/\s+-\s+(?:ChatGPT|Google Gemini|Claude)$/i, "")
    .trim();
  if (!title) return undefined;
  if (/^(?:ChatGPT|Google Gemini|Gemini|Claude Duet|Claude)(?:\s+[\u002d\u2013\u2014]\s+.+)?$/i.test(title)) return undefined;
  const parts = title.split(/\s+[\u002d\u2013\u2014]\s+/).map((part) => part.trim());
  if (parts.some((part) => /^New chat$/i.test(part))) return undefined;
  return title.slice(0, 200);
}

export function defaultChannelNameForJob(jobId: string, prompt?: string) {
  const snippet = (prompt ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/, "");
  const suffix = jobId.slice(0, 6).toLowerCase();
  return snippet ? `task-${snippet}-${suffix}` : `task-${suffix}`;
}
