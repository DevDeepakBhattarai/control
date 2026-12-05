import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { Router, type Response } from "express";
import { z } from "zod";
import {
	normalizeSubagentProjectUrl,
	startSubagentJob,
	type SupportCommandBus,
	type RalphRegistry,
	type ThreadPreparationCoordinator,
} from "./chatgpt-support.js";
import {
	defaultChannelNameForJob,
	defaultStartUrlForProvider,
	geminiAccountIndexSchema,
	geminiThinkingLevelSchema,
	inferProviderFromUrl,
	parseConversationUrl,
	providerSchema,
	type AgentProvider,
} from "./providers.js";
import { SubagentAdmissionError, type SubagentJobRegistry } from "./subagent-jobs.js";
import { TURN_STATUS_PROTOCOL } from "./turn-status.js";

const startSchema = z.object({
	prompt: z.string().trim().min(1).max(180_000),
	session: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/).default("local"),
	requestId: z.string().min(1).max(100),
	parentJobId: z.string().uuid().optional(),
	provider: providerSchema.optional(),
	targetUrl: z.string().url().optional(),
	channelName: z.string().trim().min(1).max(120).optional(),
	geminiAccount: geminiAccountIndexSchema.optional(),
	geminiModel: z.string().trim().min(1).max(60).optional(),
	geminiThinkingLevel: geminiThinkingLevelSchema.optional(),
}).strict();

const createThreadSchema = z.object({
	prompt: z.string().trim().min(1).max(180_000),
	provider: providerSchema.default("chatgpt"),
	projectUrl: z.string().url().optional(),
	channelName: z.string().trim().min(1).max(120).optional(),
	createChannel: z.boolean().optional(),
	ralph: z.boolean().optional(),
	geminiAccount: geminiAccountIndexSchema.optional(),
	geminiModel: z.string().trim().min(1).max(60).optional(),
	geminiThinkingLevel: geminiThinkingLevelSchema.optional(),
}).strict();

const sendMessageSchema = z.object({
	targetUrl: z.string().url(),
	prompt: z.string().trim().min(1).max(180_000),
	stopBeforeSend: z.boolean().optional(),
	createChannel: z.boolean().optional(),
	channelName: z.string().trim().min(1).max(120).optional(),
}).strict();

const inspectThreadSchema = z.object({
	targetUrl: z.string().url(),
}).strict();

const stopTargetSchema = z.object({
	jobId: z.string().uuid().optional(),
	targetUrl: z.string().url().optional(),
}).strict().refine((value) => Boolean(value.jobId || value.targetUrl), {
	message: "Provide jobId or targetUrl.",
});

export function createAgentApi(input: {
	token: string;
	jobs: SubagentJobRegistry;
	commands: SupportCommandBus;
	registry: RalphRegistry;
	preparer: ThreadPreparationCoordinator;
	launchBrowser: () => Promise<void>;
	dataDirectory: string;
}) {
	const router = Router();
	const starting = new Set<string>();
	router.use((req, res, next) => {
		const provided = Buffer.from(req.get("authorization") ?? "");
		const expected = Buffer.from(`Bearer ${input.token}`);
		if (req.get("origin") || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
			res.status(401).json({ error: "Local API bearer token required. Browser-origin requests are not accepted." });
			return;
		}
		res.setHeader("Cache-Control", "no-store");
		next();
	});

	const readJob = async (job: NonNullable<Awaited<ReturnType<SubagentJobRegistry["job"]>>>) => {
		const directories = [
			path.resolve(input.dataDirectory, "recordings", job.jobId),
			path.resolve(input.dataDirectory, "electron", "recordings", job.jobId),
		];
		const groups = await Promise.all(directories.map(async directory => {
			const files = await readdir(directory).catch((error: unknown) => {
				if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
				throw error;
			});
			return files.map(file => path.join(directory, file));
		}));
		const files = groups.flat();
		return { ...job, result: job.state === "complete" ? await readFile(job.resultPath, "utf8") : null,
			videos: files.filter((file) => file.endsWith(".webm") && !file.endsWith(".partial.webm")),
			screenshots: files.filter((file) => file.endsWith(".png")) };
	};

	const wait = async (jobId: string, res: Response, returnStartupFailure: boolean) => {
		if (res.destroyed) return;
		const controller = new AbortController();
		const disconnected = () => controller.abort(new Error("Caller disconnected."));
		res.once("close", disconnected);
		res.setHeader("Content-Type", "application/json");
		res.setHeader("X-Job-Id", jobId);
		res.flushHeaders();
		// JSON whitespace keeps one response alive during a long assignment.
		const heartbeat = setInterval(() => res.write("\n"), 15_000);
		try {
			const job = await input.jobs.waitForResult(jobId, controller.signal, returnStartupFailure);
			if (job && !controller.signal.aborted) res.end(JSON.stringify(await readJob(job)));
		} catch (error) {
			if (!controller.signal.aborted) res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error), jobId }));
		} finally {
			clearInterval(heartbeat);
			res.off("close", disconnected);
		}
	};

	router.post("/", async (req, res) => {
		const parsed = startSchema.safeParse(req.body);
		if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
		const { prompt, session, requestId, parentJobId, channelName, geminiAccount, geminiModel, geminiThinkingLevel } = parsed.data;
		let requestedTargetUrl: string | undefined;
		try {
			requestedTargetUrl = parsed.data.targetUrl ? parseConversationUrl(parsed.data.targetUrl).conversationUrl : undefined;
		} catch (error) {
			res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
			return;
		}
		const provider: AgentProvider | undefined = parsed.data.provider ?? (requestedTargetUrl ? inferProviderFromUrl(requestedTargetUrl) : undefined);
		let job;
		try {
			job = await input.jobs.create({
				threadId: `api:${session}`, parentJobId, requestId,
				promptHash: createHash("sha256").update(prompt).digest("hex"), prompt,
				provider, channelName, requestedTargetUrl,
				geminiAccount, geminiModel, geminiThinkingLevel,
			});
		} catch (error) {
			res.status(error instanceof SubagentAdmissionError ? 429 : 409).json({ error: error instanceof Error ? error.message : String(error) });
			return;
		}
		if (job.state === "pending" && !job.childThreadId && !job.preparationError && !starting.has(job.jobId)) {
			starting.add(job.jobId);
			void startSubagentJob(job, prompt, input).catch((error: unknown) => console.error("[agents] Worker startup failed:", error))
				.finally(() => starting.delete(job.jobId));
		}
		await wait(job.jobId, res, true);
	});

	router.post("/create", async (req, res) => {
		const parsed = createThreadSchema.safeParse(req.body);
		if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
		const { prompt, provider, projectUrl, channelName, ralph, geminiAccount, geminiModel, geminiThinkingLevel } = parsed.data;
		try {
			const currentSettings = provider === "gemini" ? await input.registry.settings() : undefined;
			const resolvedGeminiAccount = provider === "gemini"
				? (geminiAccount ?? await input.registry.nextGeminiAccount())
				: undefined;
			const resolvedGeminiModel = provider === "gemini"
				? (geminiModel ?? currentSettings?.geminiModel)
				: undefined;
			const resolvedGeminiThinkingLevel = provider === "gemini"
				? (geminiThinkingLevel ?? currentSettings?.geminiThinkingLevel)
				: undefined;
			const targetUrl = projectUrl && provider === "chatgpt"
				? normalizeSubagentProjectUrl(projectUrl)
				: defaultStartUrlForProvider(provider, resolvedGeminiAccount);
			const continuation = ralph ?? (provider === "gemini");
			const createChannel = provider === "claude-duet" ? (parsed.data.createChannel ?? Boolean(channelName)) : false;
			const resolvedChannelName = createChannel ? (channelName ?? defaultChannelNameForJob(randomUUID(), prompt)) : undefined;
			await input.commands.ensureBrowser("threadMessaging", input.launchBrowser);
			const result = await input.commands.execute({
				feature: "threadMessaging",
				kind: "send_message",
				targetUrl,
				provider,
				...(createChannel ? { createChannel: true, channelName: resolvedChannelName } : {}),
				...(resolvedGeminiModel ? { geminiModel: resolvedGeminiModel } : {}),
				...(resolvedGeminiThinkingLevel ? { geminiThinkingLevel: resolvedGeminiThinkingLevel } : {}),
				// Threads with automatic continuation must report their turn status.
				message: continuation ? `${prompt.trim()}\n\n${TURN_STATUS_PROTOCOL}` : prompt,
			});
			if (!result.ok) { res.status(502).json({ error: result.error, deliveryUncertain: result.deliveryUncertain ?? true }); return; }
			if (result.kind !== "send_message") { res.status(500).json({ error: "Unexpected create result." }); return; }
			const saved = parseConversationUrl(result.result.conversationUrl);
			input.preparer.markPrepared(saved.conversationUrl);
			await input.registry.register(saved.conversationUrl, {
				manual: true,
				checkForCompletion: continuation,
				title: result.result.title,
			});
			res.json({
				status: "sent",
				provider: saved.provider,
				threadId: saved.threadId,
				conversationUrl: saved.conversationUrl,
				...(result.result.title ? { title: result.result.title } : {}),
			});
		} catch (error) {
			res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	router.post("/message", async (req, res) => {
		const parsed = sendMessageSchema.safeParse(req.body);
		if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
		try {
			const target = parseConversationUrl(parsed.data.targetUrl);
			const stopBeforeSend = parsed.data.stopBeforeSend ?? (target.provider === "gemini");
			const createChannel = target.provider === "claude-duet" && (parsed.data.createChannel === true || Boolean(parsed.data.channelName));
			const channelName = createChannel ? (parsed.data.channelName ?? defaultChannelNameForJob(randomUUID(), parsed.data.prompt)) : undefined;
			await input.commands.ensureBrowser("threadMessaging", input.launchBrowser);
			const result = await input.commands.execute({
				feature: "threadMessaging",
				kind: "send_message",
				targetUrl: target.conversationUrl,
				provider: target.provider,
				...(stopBeforeSend ? { stopBeforeSend: true } : {}),
				...(createChannel ? { createChannel: true, channelName } : {}),
				message: parsed.data.prompt,
			});
			if (!result.ok) { res.status(502).json({ error: result.error, deliveryUncertain: result.deliveryUncertain ?? true }); return; }
			if (result.kind !== "send_message") { res.status(500).json({ error: "Unexpected message result." }); return; }
			const saved = parseConversationUrl(result.result.conversationUrl);
			res.json({
				status: "sent",
				provider: saved.provider,
				threadId: saved.threadId,
				conversationUrl: saved.conversationUrl,
				...(result.result.title ? { title: result.result.title } : {}),
			});
		} catch (error) {
			res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	router.post("/inspect", async (req, res) => {
		const parsed = inspectThreadSchema.safeParse(req.body);
		if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
		try {
			const target = parseConversationUrl(parsed.data.targetUrl);
			await input.commands.ensureBrowser("threadMessaging", input.launchBrowser);
			const inspection = await input.commands.execute({
				feature: "threadMessaging",
				kind: "inspect_thread",
				conversationUrl: target.conversationUrl,
			});
			if (!inspection.ok) { res.status(502).json({ error: inspection.error }); return; }
			if (inspection.kind !== "inspect_thread") { res.status(500).json({ error: "Unexpected inspection result." }); return; }
			res.json({
				provider: target.provider,
				threadId: target.threadId,
				conversationUrl: target.conversationUrl,
				inspection: inspection.result,
			});
		} catch (error) {
			res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	router.post("/stop", async (req, res) => {
		const parsed = stopTargetSchema.safeParse(req.body);
		if (!parsed.success) { res.status(400).json({ error: parsed.error.message }); return; }
		try {
			if (parsed.data.jobId) {
				const job = await input.jobs.requestStop(parsed.data.jobId);
				if (job.state === "complete") {
					res.json({ ...(await readJob(job)), stopRequested: false });
					return;
				}
				if (job.childConversationUrl) {
					await input.commands.ensureBrowser("threadMessaging", input.launchBrowser);
					const stopped = await input.commands.execute({
						feature: "threadMessaging",
						kind: "stop_thread",
						targetUrl: job.childConversationUrl,
					});
					if (!stopped.ok) { res.status(502).json({ error: stopped.error }); return; }
				}
				await input.jobs.cancel(job.jobId);
				if (!job.childConversationUrl) input.commands.cancelTaskStartup(job.jobId);
				if (job.childThreadId) {
					input.commands.cancelThreadAutomation(job.childThreadId);
					await input.registry.recordComplete(job.childThreadId);
				}
				const latest = await input.jobs.job(job.jobId);
				res.json({ ...(latest ? await readJob(latest) : job), stopRequested: true });
				return;
			}
			const target = parseConversationUrl(parsed.data.targetUrl!);
			await input.commands.ensureBrowser("threadMessaging", input.launchBrowser);
			const stopped = await input.commands.execute({
				feature: "threadMessaging",
				kind: "stop_thread",
				targetUrl: target.conversationUrl,
			});
			if (!stopped.ok) { res.status(502).json({ error: stopped.error }); return; }
			res.json({
				provider: target.provider,
				threadId: target.threadId,
				conversationUrl: target.conversationUrl,
				status: stopped.kind === "stop_thread" ? stopped.result.status : "stopped",
			});
		} catch (error) {
			res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	router.get("/", async (req, res) => {
		const session = startSchema.shape.session.safeParse(req.query.session);
		if (!session.success) { res.status(400).json({ error: "Invalid session." }); return; }
		res.json({ jobs: await input.jobs.forParent(`api:${session.data}`) });
	});

	router.get("/:jobId/wait", async (req, res) => {
		const job = await input.jobs.job(req.params.jobId);
		if (!job) { res.status(404).json({ error: "API job not found." }); return; }
		await wait(job.jobId, res, false);
	});

	router.get("/:jobId", async (req, res) => {
		const job = await input.jobs.job(req.params.jobId);
		if (!job) { res.status(404).json({ error: "API job not found." }); return; }
		res.json(await readJob(job));
	});
	return router;
}
