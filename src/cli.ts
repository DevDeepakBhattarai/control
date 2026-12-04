#!/usr/bin/env node
import { config } from "dotenv";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { geminiAccountIndexSchema, geminiThinkingLevelSchema, providerSchema } from "./providers.js";

const jobSchema = z.object({
	jobId: z.uuid(), state: z.enum(["pending", "complete", "cancelled"]),
	preparationError: z.string().optional(), result: z.string().nullable().optional(),
}).passthrough();
const installationDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
config({ path: path.join(installationDirectory, ".env"), quiet: true });

const HELP_TEXT = [
	"control-agent run --file spec.md [--provider chatgpt|gemini|claude-duet] [--target-url URL] [--channel-name NAME] [--gemini-account N] [--gemini-model NAME] [--gemini-thinking low|medium|high] [--session ID] [--request-id ID] [--parent-job-id JOB_ID]",
	"control-agent create --prompt TEXT|--file spec.md [--provider chatgpt|gemini|claude-duet] [--channel-name NAME] [--project-url URL] [--gemini-account N] [--gemini-model NAME] [--gemini-thinking low|medium|high] [--no-create-channel] [--ralph]",
	"control-agent send --target-url URL --prompt TEXT|--file spec.md [--stop-before-send] [--create-channel] [--channel-name NAME]",
	"control-agent inspect --target-url URL",
	"control-agent stop [--job-id JOB_ID | --target-url URL]",
	"control-agent wait JOB_ID",
	"control-agent status JOB_ID",
	"control-agent list [--session ID]",
	"control-agent voice configure CONVERSATION_URL",
	"control-agent voice status|start|stop|mute|unmute",
].join("\n");

async function main() {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: {
		prompt: { type: "string" }, file: { type: "string" }, session: { type: "string" },
		"request-id": { type: "string" }, "parent-job-id": { type: "string" },
		provider: { type: "string" }, "target-url": { type: "string" },
		"project-url": { type: "string" }, "channel-name": { type: "string" },
		"create-channel": { type: "boolean" }, "no-create-channel": { type: "boolean" },
		"stop-before-send": { type: "boolean" }, "job-id": { type: "string" },
		"gemini-account": { type: "string" }, "gemini-model": { type: "string" }, "gemini-thinking": { type: "string" },
		ralph: { type: "boolean" }, help: { type: "boolean" },
	} });
	const [command, arg1, arg2] = positionals;
	if (values.help || !command) {
		console.log(HELP_TEXT);
		return;
	}
	if (!["run", "wait", "status", "list", "voice", "create", "send", "inspect", "stop"].includes(command)) {
		throw new Error(`Unknown command: ${command}`);
	}

	const dataDirectory = path.resolve(installationDirectory, process.env.DATA_DIR ?? ".data");
	const token = (await readFile(path.join(dataDirectory, "support-extension-token"), "utf8")).trim();
	const port = process.env.THREAD_SYNC_PORT ?? 6002;
	const localOrigin = ["http:", "", `127.0.0.1:${port}`].join("/");
	const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

	if (command === "voice") {
		if (Object.keys(values).length) throw new Error("Voice commands do not accept assignment options.");
		if (!["configure", "status", "start", "stop", "mute", "unmute"].includes(arg1 ?? "") || positionals.length !== (arg1 === "configure" ? 3 : 2)) {
			throw new Error("Use voice configure CONVERSATION_URL, or voice status, start, stop, mute, or unmute.");
		}
		const base = `${localOrigin}/chatgpt-support/voice`;
		const response = await fetch(arg1 === "configure" ? base : `${base}/${arg1}`, {
			method: arg1 === "configure" ? "PUT" : "POST",
			headers: authHeaders,
			body: JSON.stringify(arg1 === "configure" ? { conversationUrl: arg2 } : {}),
			signal: AbortSignal.timeout(arg1 === "configure" ? 210_000 : 110_000),
		});
		const body: unknown = await response.json();
		console.log(JSON.stringify(body, null, 2));
		if (!response.ok) process.exitCode = 1;
		return;
	}

	const base = `${localOrigin}/agents`;
	if (values.prompt && values.file) throw new Error("Use --prompt or --file, not both.");
	const prompt = values.file ? await readFile(values.file, "utf8") : values.prompt;
	const provider = values.provider ? providerSchema.parse(values.provider) : undefined;
	const geminiAccount = values["gemini-account"] !== undefined ? geminiAccountIndexSchema.parse(Number(values["gemini-account"])) : undefined;
	const geminiModel = values["gemini-model"]?.trim() || undefined;
	const geminiThinkingLevel = values["gemini-thinking"] ? geminiThinkingLevelSchema.parse(values["gemini-thinking"].toLowerCase()) : undefined;

	if (command === "create") {
		if (positionals.length !== 1) throw new Error("create does not take positional arguments.");
		if (!prompt?.trim()) throw new Error("create requires --prompt or --file.");
		const createChannel = values["no-create-channel"] ? false : values["create-channel"];
		const response = await fetch(`${base}/create`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				prompt,
				...(provider ? { provider } : {}),
				...(values["project-url"] ? { projectUrl: values["project-url"] } : {}),
				...(values["channel-name"] ? { channelName: values["channel-name"] } : {}),
			...(geminiAccount !== undefined ? { geminiAccount } : {}),
			...(geminiModel ? { geminiModel } : {}),
			...(geminiThinkingLevel ? { geminiThinkingLevel } : {}),
				...(createChannel !== undefined ? { createChannel } : {}),
				...(values.ralph !== undefined ? { ralph: values.ralph } : {}),
				...(geminiAccount !== undefined ? { geminiAccount } : {}),
				...(geminiModel ? { geminiModel } : {}),
				...(geminiThinkingLevel ? { geminiThinkingLevel } : {}),
			}),
		});
		const body: unknown = await response.json();
		console.log(JSON.stringify(body, null, 2));
		if (!response.ok) process.exitCode = 1;
		return;
	}

	if (command === "send") {
		const targetUrl = values["target-url"] ?? arg1;
		if (!targetUrl) throw new Error("send requires --target-url URL.");
		if (!prompt?.trim()) throw new Error("send requires --prompt or --file.");
		const response = await fetch(`${base}/message`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				targetUrl,
				prompt,
				...(values["stop-before-send"] !== undefined ? { stopBeforeSend: values["stop-before-send"] } : {}),
				...(values["create-channel"] !== undefined ? { createChannel: values["create-channel"] } : {}),
				...(values["channel-name"] ? { channelName: values["channel-name"] } : {}),
			}),
		});
		const body: unknown = await response.json();
		console.log(JSON.stringify(body, null, 2));
		if (!response.ok) process.exitCode = 1;
		return;
	}

	if (command === "inspect") {
		const targetUrl = values["target-url"] ?? arg1;
		if (!targetUrl) throw new Error("inspect requires --target-url URL.");
		const response = await fetch(`${base}/inspect`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ targetUrl }),
		});
		const body: unknown = await response.json();
		console.log(JSON.stringify(body, null, 2));
		if (!response.ok) process.exitCode = 1;
		return;
	}

	if (command === "stop") {
		const jobId = values["job-id"] ?? (arg1 && z.uuid().safeParse(arg1).success ? arg1 : undefined);
		const targetUrl = values["target-url"] ?? (arg1 && !jobId ? arg1 : undefined);
		if (!jobId && !targetUrl) throw new Error("stop requires --job-id UUID or --target-url URL.");
		const response = await fetch(`${base}/stop`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ ...(jobId ? { jobId } : {}), ...(targetUrl ? { targetUrl } : {}) }),
		});
		const body: unknown = await response.json();
		console.log(JSON.stringify(body, null, 2));
		if (!response.ok) process.exitCode = 1;
		return;
	}

	const jobId = arg1;
	const needsId = command === "wait" || command === "status";
	if (positionals.length !== (needsId ? 2 : 1)) throw new Error("Unexpected or missing positional argument.");
	if (needsId && !z.uuid().safeParse(jobId).success) throw new Error("A job UUID is required.");
	if (command !== "run" && (values.prompt || values.file || values["request-id"] || values["parent-job-id"] || values.provider || values["target-url"] || values["channel-name"])) {
		throw new Error("Assignment options require run.");
	}
	if (values["parent-job-id"] && !z.uuid().safeParse(values["parent-job-id"]).success) throw new Error("--parent-job-id must be a task UUID.");
	if (command === "run" && !prompt?.trim()) throw new Error("run requires --prompt or --file.");
	const workspace = await realpath(process.cwd());
	const session = values.session ?? process.env.CODEX_THREAD_ID ?? process.env.CODEX_SESSION_ID
		?? `local-${createHash("sha256").update(process.platform === "win32" ? workspace.toLowerCase() : workspace).digest("hex").slice(0, 32)}`;
	const url = command === "list" ? `${base}?session=${encodeURIComponent(session)}`
		: command === "run" ? base : `${base}/${jobId}${command === "wait" ? "/wait" : ""}`;
	const requestId = values["request-id"] ?? randomUUID();
	if (command === "run") console.error(`Assignment ${requestId}. Reuse this request ID if dispatch is interrupted.`);
	const response = await fetch(url, {
		method: command === "run" ? "POST" : "GET",
		headers: authHeaders,
		body: command === "run" ? JSON.stringify({
			prompt,
			session,
			requestId,
			parentJobId: values["parent-job-id"],
			...(provider ? { provider } : {}),
			...(values["target-url"] ? { targetUrl: values["target-url"] } : {}),
			...(values["channel-name"] ? { channelName: values["channel-name"] } : {}),
		}) : undefined,
	});
	const assignedId = response.headers.get("x-job-id");
	if (assignedId) console.error(`Task ${assignedId}. Recover an interrupted connection with: control-agent wait ${assignedId}`);
	const body: unknown = await response.json();
	console.log(JSON.stringify(body, null, 2));
	if (!response.ok) { process.exitCode = 1; return; }
	if (command === "run" || command === "wait") {
		const job = jobSchema.parse(body);
		if (job.state !== "complete" || !job.result?.trim() || job.preparationError || job.outcome === "failed" || job.outcome === "blocked") process.exitCode = 1;
	}
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
