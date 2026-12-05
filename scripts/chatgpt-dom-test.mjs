import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

// Captured ChatGPT markup, October 2026. Exercise the content script in a real DOM.
const browser = await chromium.launch({ channel: "chrome", headless: true });
let phase = "initial delivery";
const timeout = setTimeout(() => { console.error(`ChatGPT DOM test timed out during ${phase}.`); void browser.close(); }, 120_000);
try {
	const page = await browser.newPage();
	await page.route("https://chatgpt.com/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
		<title>DOM regression - ChatGPT</title><button aria-label="Temporary chat">Temporary</button>
		<main></main>
		<div data-composer-body><div contenteditable="true" data-composer-markdown></div><button aria-label="Add files and more">Add</button><button aria-label="Send">Send</button></div>` }));
	await page.goto("https://chatgpt.com/");
	await page.evaluate(() => {
		globalThis.chrome = { runtime: {
			sendMessage: async message => {
				if (message.activity && !globalThis.failedActivityReport) { globalThis.failedActivityReport = true; throw new Error("Extension context invalidated."); }
				(globalThis.observedActivity ??= []).push(message);
				return { ok: true };
			},
			onMessage: { addListener(listener) { globalThis.automationListener = listener; } },
		} };
		globalThis.sendClicks = 0;
		globalThis.temporaryClicks = 0;
		document.querySelector('button[aria-label="Temporary chat"]').onclick = event => {
			// The first click reaches the rendered control before its client handler is ready.
			if (++globalThis.temporaryClicks === 1) return;
			event.currentTarget.setAttribute("aria-label", "Turn off temporary chat");
			history.replaceState({}, "", "/?temporary-chat=true");
		};
		document.querySelector('button[aria-label="Add files and more"]').onclick = () => {
			const connector = document.createElement("button");
			connector.setAttribute("data-list-navigation-item", "true");
			connector.innerHTML = "<span>Codex</span><span>Helps you control my computer</span>";
			connector.onclick = () => {
				const oldEditor = document.querySelector('[data-composer-markdown]');
				const freshEditor = oldEditor.cloneNode(true);
				const mention = document.createElement("span");
				mention.setAttribute("app-mention-display-name", "Codex");
				mention.textContent = "Codex";
				freshEditor.appendChild(mention);
				oldEditor.replaceWith(freshEditor);
				connector.remove();
			};
			document.body.appendChild(connector);
		};
		const button = document.querySelector('button[aria-label="Send"]');
		globalThis.hostSend = () => {
			globalThis.sendClicks += 1;
			history.pushState({}, "", "/c/11111111-1111-4111-8111-111111111111" + location.search);
			const editor = document.querySelector('[data-composer-markdown]');
			editor.querySelector('[app-mention-display-name]')?.remove();
			const turn = document.createElement("div");
			turn.setAttribute("data-turn-key", "new");
			turn.innerHTML = '<div data-chatgpt-search-unit-key="fallback-turn-1:0:user" data-chatgpt-search-message-ids="new"><div data-user-message-bubble="true"><div class="whitespace-pre-wrap"></div><button>Show more</button></div></div>';
			turn.querySelector('[data-chatgpt-search-message-ids]').setAttribute("data-chatgpt-search-message-ids", globalThis.sendClicks === 1 ? "new" : `new-${globalThis.sendClicks}`);
			const text = turn.querySelector('.whitespace-pre-wrap');
			for (const line of editor.innerText.split("\n").filter(Boolean)) {
				const paragraph = document.createElement("p");
				paragraph.textContent = line;
				text.appendChild(paragraph);
			}
			const app = document.createElement("a");
			app.href = "/plugins/attached-app";
			app.textContent = "Codex";
			text.appendChild(app);
			if (globalThis.hideUser) turn.replaceChildren();
			document.querySelector("main").appendChild(turn);
			editor.textContent = "";
			button.setAttribute("aria-label", "Stop");
			button.onclick = () => {
				button.setAttribute("aria-label", "Send");
				button.onclick = globalThis.hostSend;
				const response = document.createElement("div");
				response.setAttribute("data-markdown-text-tone", "primary");
				response.textContent = "Stopped after the assigned check.";
				turn.appendChild(response);
			};
		};
		button.onclick = globalThis.hostSend;
	});
	const scriptPath = process.env.CHATGPT_CONTENT_SCRIPT ?? "support-extension/content-script.js";
	phase = "renewal reminder dismissal";
	await page.evaluate(() => { globalThis.renewalClicks = []; });
	const showRenewal = options => page.evaluate(options => {
		const dialog = document.createElement("div");
		dialog.dataset.renewalFixture = options.id;
		dialog.setAttribute("role", "dialog");
		dialog.innerHTML = `<h2>${options.title ?? "Renew your ChatGPT Plus plan"}</h2><p>Your last payment failed. Update your payment method to continue using ChatGPT Plus.</p>`;
		dialog.hidden = options.hidden === true;
		if (options.invisible) dialog.style.visibility = "hidden";
		for (const label of options.buttons ?? ["Close", "Pay now"]) {
			const button = document.createElement("button");
			button.textContent = label;
			if (options.icon && label === "Close") { button.textContent = ""; button.setAttribute("aria-label", "Close"); }
			button.disabled = options.disabled === true && label !== "Pay now";
			button.onclick = () => {
				globalThis.renewalClicks.push(`${options.id}:${label}`);
				if (label !== "Pay now") dialog.remove();
			};
			dialog.append(button);
		}
		if (options.quoted) {
			const quote = document.createElement("div");
			quote.setAttribute("data-message-author-role", "assistant");
			quote.append(dialog);
			document.querySelector("main").append(quote);
		} else document.body.append(dialog);
	}, options);
	await showRenewal({ id: "initial" });
	await page.addScriptTag({ content: await readFile(scriptPath, "utf8") });
	await page.waitForFunction(() => globalThis.renewalClicks.includes("initial:Close"), undefined, { timeout: 3000 });
	await showRenewal({ id: "later", buttons: ["Close", "Not now", "Pay now"] });
	await page.waitForFunction(() => globalThis.renewalClicks.includes("later:Not now"), undefined, { timeout: 3000 });
	await showRenewal({ id: "again", buttons: ["Not now", "Pay now"] });
	await page.waitForFunction(() => globalThis.renewalClicks.includes("again:Not now"), undefined, { timeout: 3000 });
	await showRenewal({ id: "icon", icon: true });
	await page.waitForFunction(() => globalThis.renewalClicks.includes("icon:Close"), undefined, { timeout: 3000 });
	await showRenewal({ id: "unrelated", title: "Manage your subscription" });
	await showRenewal({ id: "quoted", quoted: true });
	await showRenewal({ id: "hidden", hidden: true });
	await showRenewal({ id: "invisible", invisible: true });
	await showRenewal({ id: "disabled", disabled: true });
	await page.waitForTimeout(1200);
	assert.deepEqual(await page.evaluate(() => globalThis.renewalClicks), ["initial:Close", "later:Not now", "again:Not now", "icon:Close"],
		"only the renewal reminder is dismissed, without clicking payment, hidden, disabled, or quoted controls");
	await page.evaluate(() => { document.querySelector('[data-renewal-fixture="disabled"] button').disabled = false; });
	await page.waitForFunction(() => globalThis.renewalClicks.includes("disabled:Close"), undefined, { timeout: 3000 });
	await page.evaluate(() => {
		document.querySelectorAll("[data-renewal-fixture]").forEach(dialog => dialog.remove());
		document.querySelector("main").replaceChildren();
	});
	phase = "initial delivery";
	const execute = command => page.evaluate(command => new Promise(resolve => {
		globalThis.automationListener({ type: "local-codex-support/automation-v1", command }, {}, resolve);
	}), command);
	await page.evaluate(() => history.replaceState({}, "", "/?temporary-chat=true"));
	const temporaryRoot = await execute({ kind: "send_message", targetUrl: "https://chatgpt.com/", message: "Run a saved schedule." });
	assert.equal(temporaryRoot.ok, false, "new-chat delivery rejects temporary-chat mode");
	assert.match(temporaryRoot.error, /temporary/i);
	assert.equal(await page.evaluate(() => globalThis.sendClicks), 0, "temporary mode cannot click Send");
	await page.evaluate(() => history.replaceState({}, "", "/"));
	const sent = await execute({ kind: "send_message", temporary: true, connectorName: process.env.CHATGPT_DOM_SKIP_ATTACHMENT === "true" ? undefined : "Codex",
		message: "Run the assigned check.\n\nPublish its complete report." });
	assert.equal(sent.ok, true, sent.error);
	assert.equal(sent.result.status, "sent");
	assert.equal(sent.result.conversationUrl, "https://chatgpt.com/c/11111111-1111-4111-8111-111111111111", "worker creation uses a normal chat even when the server requests temporary mode");
	assert.equal(await page.evaluate(() => globalThis.sendClicks), 1);
	assert.equal(await page.evaluate(() => globalThis.temporaryClicks), 0, "startup leaves temporary chat disabled");
	const reusedChat = await execute({ kind: "send_message", targetUrl: "https://chatgpt.com/", message: "Run tomorrow's schedule." });
	assert.equal(reusedChat.ok, false, "new-chat delivery rejects a page already showing a conversation");
	assert.equal(await page.evaluate(() => globalThis.sendClicks), 1, "the rejected new-chat request never clicks Send");
	await page.evaluate(() => {
		const alert = document.createElement("div");
		alert.setAttribute("role", "alert");
		alert.textContent = "File upload failed";
		document.body.appendChild(alert);
	});
	assert.equal((await execute({ kind: "page_health" })).result.status, "ok", "An upload error cannot trigger response recovery or stop a healthy turn");
	await page.evaluate(() => document.querySelector('[role="alert"]').remove());
	assert.equal((await execute({ kind: "inspect_thread" })).result.status, "running");
	phase = "stop and recovery";
	const stopped = await execute({ kind: "stop_thread" });
	assert.equal(stopped.ok, true, stopped.error);
	assert.equal(stopped.result.status, "stopped");
	const idle = await execute({ kind: "inspect_thread" });
	assert.equal(idle.ok, true, idle.error);
	assert.equal(idle.result.status, "idle");
	assert.equal(idle.result.users.at(-1).id, "new");
	assert.equal(idle.result.users.at(-1).text, "Run the assigned check.\n\nPublish its complete report.");
	assert.equal(idle.result.assistant.text, "Stopped after the assigned check.");
	assert.equal(idle.result.transcript?.at(-1)?.role, "assistant", "ChatGPT inspection returns the conversation for the fallback judge");
	assert.equal(idle.result.transcript.at(-1).text, "Stopped after the assigned check.");
	assert.ok(idle.result.transcript.some(entry => entry.role === "user" && entry.text === "Run the assigned check.\n\nPublish its complete report."));
	await page.evaluate(() => {
		const final = [...document.querySelectorAll('[data-markdown-text-tone="primary"]')].at(-1);
		globalThis.originalFinalMarkup = final.innerHTML;
		final.innerHTML = '<img alt="Generated illustration" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=">';
	});
	const imageOnly = await execute({ kind: "inspect_thread" });
	assert.equal(imageOnly.result.assistant.synthetic, true);
	assert.equal(imageOnly.result.assistant.hasMedia, true, "an image-only final answer exists even without extracted text");
	await page.evaluate(() => {
		const final = [...document.querySelectorAll('[data-markdown-text-tone="primary"]')].at(-1);
		const image = final.querySelector("img");
		final.innerHTML = "";
		final.after(image);
		globalThis.besideFinalImage = image;
	});
	const imageBeside = await execute({ kind: "inspect_thread" });
	assert.equal(imageBeside.result.assistant.synthetic, true);
	assert.equal(imageBeside.result.assistant.hasMedia, true, "a generated image rendered beside the message text is a final answer");
	await page.evaluate(() => {
		globalThis.besideFinalImage.remove();
		const user = [...document.querySelectorAll('[data-chatgpt-search-unit-key$=":user"]')].at(-1);
		globalThis.uploadedImage = document.createElement("img");
		user.appendChild(globalThis.uploadedImage);
	});
	const userUpload = await execute({ kind: "inspect_thread" });
	assert.equal(userUpload.result.assistant.hasMedia, false, "an image the user uploaded is not an assistant answer");
	await page.evaluate(() => globalThis.uploadedImage.remove());
	await page.evaluate(() => {
		const final = [...document.querySelectorAll('[data-markdown-text-tone="primary"]')].at(-1);
		final.innerHTML = globalThis.originalFinalMarkup;
	});
	const wrongChatRecovery = await execute({ kind: "send_message", recovering: true,
		targetUrl: "https://chatgpt.com/c/22222222-2222-4222-8222-222222222222", message: "Continue" });
	assert.equal(wrongChatRecovery.ok, false, "Recovery dispatched to a different conversation is rejected in the page itself");
	assert.equal(await page.evaluate(() => globalThis.sendClicks), 1);
	await page.evaluate(() => {
		document.querySelector('[data-composer-markdown]').textContent = "My unsent note";
		const alert = document.createElement("div");
		alert.setAttribute("role", "alert");
		alert.textContent = "Something went wrong";
		document.body.appendChild(alert);
	});
	const preserveDraft = await execute({ kind: "send_message", recovering: true, recoveryContinuation: true,
		targetUrl: "https://chatgpt.com/c/11111111-1111-4111-8111-111111111111", message: "Continue" });
	assert.equal(preserveDraft.ok, true, preserveDraft.error);
	assert.equal(preserveDraft.result.status, "idle");
	assert.equal(await page.locator('[data-composer-markdown]').innerText(), "My unsent note", "Automatic continuation preserves a user draft");
	assert.equal(await page.evaluate(() => globalThis.sendClicks), 1);
	await page.evaluate(() => { document.querySelector('[data-composer-markdown]').textContent = ""; document.querySelector('[role="alert"]').remove(); });
	const attachChip = () => page.evaluate(() => {
		const chip = document.createElement("div");
		chip.dataset.testid = "attachment-chip";
		chip.textContent = "unsent-upload.pdf";
		document.querySelector('[data-composer-body]').appendChild(chip);
	});
	await attachChip();
	const pendingAttachment = await execute({ kind: "send_message", recovering: true, recoveryContinuation: true,
		targetUrl: "https://chatgpt.com/c/11111111-1111-4111-8111-111111111111", message: "Continue" });
	assert.equal(pendingAttachment.result.status, "idle", "attachment-only drafts block continuation before inserting text");
	assert.equal(await page.evaluate(() => globalThis.sendClicks), 1);
	await page.evaluate(() => document.querySelector('[data-testid="attachment-chip"]').remove());
	const delayedContinuation = execute({ kind: "send_message", recovering: true, recoveryContinuation: true,
		targetUrl: "https://chatgpt.com/c/11111111-1111-4111-8111-111111111111", message: "Continue" });
	await page.waitForFunction(() => document.querySelector('[data-composer-markdown]').textContent?.trim() === "Continue");
	await attachChip();
	const delayedAttachment = await delayedContinuation;
	assert.equal(delayedAttachment.result.status, "idle", "an attachment added during settling blocks the Send click");
	assert.equal(await page.evaluate(() => globalThis.sendClicks), 1);
	assert.equal(await page.locator('[data-composer-markdown]').innerText(), "", "cancelled recovery removes only its own text");
	assert.equal(await page.locator('[data-testid="attachment-chip"]').count(), 1, "the new attachment remains untouched");
	await page.evaluate(() => document.querySelector('[data-testid="attachment-chip"]').remove());
	const expiredRecovery = await execute({ kind: "send_message", recovering: true, recoveryContinuation: true,
		targetUrl: "https://chatgpt.com/c/11111111-1111-4111-8111-111111111111", message: "Continue", recoveryExpiresAt: Date.now() + 300 });
	assert.equal(expiredRecovery.ok, false);
	assert.match(expiredRecovery.error, /reservation expired/);
	assert.equal(await page.evaluate(() => globalThis.sendClicks), 1, "A reservation that expires while the page waits cannot click Send");
	await page.waitForFunction(() => globalThis.observedActivity.some(message => message.activity === "idle"));
	assert.ok(await page.evaluate(() => globalThis.observedActivity.some(message => message.activity === "running")), "modern composer activity reaches the extension");
	await page.evaluate(() => {
		const alert = document.createElement("div");
		alert.setAttribute("role", "alert");
		alert.textContent = "Something went wrong";
		const retry = document.createElement("button");
		retry.textContent = "Retry";
		retry.onclick = () => alert.remove();
		alert.appendChild(retry);
		document.body.appendChild(alert);
	});
	assert.equal((await execute({ kind: "recover_page" })).result.status, "recovery_started");
	assert.equal((await execute({ kind: "page_health" })).result.status, "ok");
	phase = "message delivery timeout notice";
	await page.evaluate(() => {
		const toast = document.createElement("div");
		toast.setAttribute("role", "alert");
		toast.innerHTML = '<span>Message delivery timed out. Please try again.</span><button>Retry</button>';
		document.body.appendChild(toast);
	});
	assert.deepEqual(await execute({ kind: "page_health" }).then(result => JSON.parse(JSON.stringify(result.result))),
		{ status: "recoverable_error", reloadBeforeRecovery: true }, "a timed-out delivery requests reload before Stop and Continue");
	await page.evaluate(() => document.querySelector('[role="alert"]').removeAttribute("role"));
	assert.equal((await execute({ kind: "page_health" })).result.reloadBeforeRecovery, true,
		"the Retry toast is detected even without an accessible alert role");
	const blocked = await execute({ kind: "inspect_thread" });
	assert.equal(blocked.ok, false, "other automation must not operate on a failed page");
	assert.match(blocked.error, /Message delivery timed out/);
	await page.evaluate(() => { document.querySelector('[data-composer-markdown]').textContent = "Keep this unsent draft"; });
	assert.equal((await execute({ kind: "page_health" })).result.reloadBeforeRecovery, undefined,
		"a typed draft prevents an automatic refresh");
	await page.evaluate(() => { document.querySelector('[data-composer-markdown]').textContent = ""; });
	await page.evaluate(() => {
		const editor = document.querySelector('[data-composer-markdown]');
		editor.remove();
		globalThis.detachedComposerEditor = editor;
	});
	assert.equal((await execute({ kind: "page_health" })).result.reloadBeforeRecovery, undefined,
		"the page cannot reload while the composer has not mounted");
	await page.evaluate(() => document.querySelector('[data-composer-body]').prepend(globalThis.detachedComposerEditor));
	await page.evaluate(() => {
		const chip = document.createElement("div");
		chip.dataset.testid = "attachment-chip";
		chip.textContent = "unsent-report.pdf";
		document.querySelector('[data-composer-body]').append(chip);
	});
	assert.equal((await execute({ kind: "page_health" })).result.reloadBeforeRecovery, undefined,
		"an attachment-only draft cannot be discarded by timeout recovery");
	await page.evaluate(() => document.querySelector('[data-testid="attachment-chip"]').remove());
	await page.evaluate(() => [...document.body.children].find(element => element.textContent?.includes("Message delivery timed out"))?.setAttribute("role", "alert"));
	await page.evaluate(() => document.querySelector('[role="alert"]').remove());
	await page.evaluate(() => {
		const status = document.createElement("div");
		status.setAttribute("role", "status");
		status.innerHTML = '<span class="text-chatgpt-recovery">Connection interrupted. Waiting for the complete answer</span>';
		document.body.appendChild(status);
	});
	assert.equal((await execute({ kind: "page_health" })).result.status, "connection_interrupted", "the exact supplied recovery notice is detected");
	await page.waitForFunction(() => globalThis.observedActivity.some(message => message.pageHealth === "connection_interrupted"));
	await page.evaluate(() => {
		const status = document.querySelector('[role="status"]');
		const button = document.querySelector('button[aria-label="Send"]');
		button.setAttribute("aria-label", "Stop");
		button.onclick = () => {
			button.setAttribute("aria-label", "Send");
			button.onclick = () => { status.remove(); globalThis.hostSend(); };
		};
	});
	const recovered = await execute({ kind: "resume_interrupted", message: "Continue the remaining assignment." });
	assert.equal(recovered.ok, true, recovered.error);
	assert.equal(recovered.result.status, "sent", "a stuck turn stops before continuation even while the recovery notice remains visible");
	assert.equal(await page.evaluate(() => globalThis.sendClicks), 2);
	assert.equal((await execute({ kind: "stop_thread" })).result.status, "stopped");
	await page.evaluate(() => {
		const alert = document.createElement("div");
		alert.setAttribute("role", "alert");
		alert.textContent = "Something went wrong";
		document.body.appendChild(alert);
		const button = document.querySelector('button[aria-label="Send"]');
		button.onclick = () => { alert.remove(); globalThis.hostSend(); };
	});
	await page.waitForFunction(() => globalThis.observedActivity.some(message => message.pageHealth === "recoverable_error"));
	const idleRecovery = await execute({ kind: "resume_interrupted", message: "Continue the existing task." });
	assert.equal(idleRecovery.ok, true, idleRecovery.error);
	assert.equal(idleRecovery.result.status, "sent", "an error on an already idle turn still receives continuation");
	assert.equal(await page.evaluate(() => globalThis.sendClicks), 3);
	assert.equal((await execute({ kind: "stop_thread" })).result.status, "stopped");
	await page.evaluate(() => {
		history.pushState({}, "", "/");
		document.querySelector("main").replaceChildren();
		globalThis.hideUser = true;
	});
	phase = "hidden user delivery";
	const hiddenUser = await execute({ kind: "send_message", message: "Run a new assignment whose user message stays hidden." });
	assert.equal(hiddenUser.ok, true, hiddenUser.error);
	assert.equal(hiddenUser.result.status, "sent");
	assert.equal(await page.evaluate(() => globalThis.sendClicks), 4);
	assert.equal((await execute({ kind: "inspect_thread" })).result.status, "running");
	assert.equal((await execute({ kind: "stop_thread" })).result.status, "stopped");
	const hiddenIdle = await execute({ kind: "inspect_thread" });
	assert.equal(hiddenIdle.result.status, "idle");
	assert.deepEqual(hiddenIdle.result.users, []);
	assert.equal(hiddenIdle.result.assistant.text, "Stopped after the assigned check.");
	await page.evaluate(() => {
		history.pushState({}, "", "/c/11111111-1111-4111-8111-111111111111");
		const heading = document.createElement("h2");
		heading.textContent = "Could not load this ChatGPT conversation";
		document.querySelector("main").appendChild(heading);
	});
	assert.equal((await execute({ kind: "page_health" })).result.status, "ok", "error text quoted beside loaded messages does not pause work");
	await page.evaluate(() => {
		document.querySelector("main").innerHTML = '<div><h2>Could not load this ChatGPT conversation</h2><button>Retry</button></div>';
		document.querySelector('[data-composer-body]').remove();
		globalThis.retryClicks = 0;
		document.querySelector("main button").onclick = () => { globalThis.retryClicks++; document.querySelector("main").replaceChildren(); };
	});
	assert.equal((await execute({ kind: "page_health" })).result.status, "conversation_unavailable", "the screenshot error is recognized without a composer or an alert role");
	await page.waitForFunction(() => globalThis.observedActivity.some(message => message.type === "local-codex-support/conversation-unavailable-v1"));
	assert.equal(await page.evaluate(() => globalThis.retryClicks), 0, "observing the error never clicks Retry");
	await page.evaluate(() => {
		history.pushState({}, "", "/c/22222222-2222-4222-8222-222222222222");
		document.querySelector("main").appendChild(document.createElement("div"));
	});
	await page.waitForFunction(() => globalThis.observedActivity.some(message => message.type === "local-codex-support/conversation-unavailable-v1" && message.conversationUrl.endsWith("22222222-2222-4222-8222-222222222222")));

	phase = "global pause";
	await page.clock.install();
	await page.evaluate(() => {
		globalThis.pauseUntil = Date.now() + 300_000;
		chrome.storage = { local: { async get() { return { automationPausedUntil: globalThis.pauseUntil }; } } };
		globalThis.recoveryResult = null;
		globalThis.automationListener({ type: "local-codex-support/automation-v1", command: { kind: "recover_page" } }, {}, result => { globalThis.recoveryResult = result; });
	});
	await page.clock.runFor(1000);
	assert.equal(await page.evaluate(() => globalThis.retryClicks), 0, "an already loaded content script honors the global pause before Retry");
	assert.equal(await page.evaluate(() => globalThis.recoveryResult), null);
	await page.clock.fastForward(299_000);
	await page.clock.runFor(1000);
	assert.notEqual(await page.evaluate(() => globalThis.recoveryResult), null);
	assert.equal(await page.evaluate(() => globalThis.recoveryResult.result.status), "recovery_started");
	assert.equal(await page.evaluate(() => globalThis.retryClicks), 1, "the same request resumes at five minutes without another command");
	console.log("ChatGPT DOM passed: visible and hidden user delivery, app links, running detection, stop confirmation, and idle inspection.");
} finally {
	clearTimeout(timeout);
	await browser.close();
}
