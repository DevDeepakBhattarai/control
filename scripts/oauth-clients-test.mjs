// End-to-end OAuth checks for Gemini (web app and CLI) and Claude (hosted apps and Claude Code) against the real server.
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";

const cwd = process.cwd();
const probe = createServer();
await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const baseUrl = `http://127.0.0.1:${port}`;
const mcpUrl = `${baseUrl}/mcp`;
const dataDir = path.join(cwd, ".audit-backup", `gemini-oauth-data-${port}`);
const pinFile = path.join(dataDir, "runtime", "oauth-consent-pin.json");
await rm(dataDir, { recursive: true, force: true });

const child = spawn(process.execPath, ["dist/server.js"], {
  cwd,
  env: {
    ...process.env,
    PORT: String(port),
    BROWSER_BRIDGE_PORT: String(port + 1),
    ELECTRON_BRIDGE_PORT: String(port + 3),
    HOST: "127.0.0.1",
    PUBLIC_BASE_URL: baseUrl,
    MCP_PUBLIC_URL: mcpUrl,
    AUTH_ISSUER: baseUrl,
    DATA_DIR: dataDir,
    OAUTH_STORE_PATH: path.join(dataDir, "oauth-store.json"),
    LOCAL_CODEX_ELECTRON_BRIDGE_DESCRIPTOR: path.join(dataDir, "electron-descriptor.json"),
    BROWSER_BRIDGE_ENABLED: "false",
    THREAD_SYNC_ENABLED: "false",
    // Mirror a hardened deployment pinned to one ChatGPT connector.
    ALLOWED_REDIRECT_URIS: "https://chatgpt.com/connector/oauth/test-connector",
    REQUIRE_EXACT_REDIRECT_URIS: "true",
    ALLOW_GEMINI_REDIRECTS: "",
    ALLOW_CLAUDE_REDIRECTS: "",
    MAX_OAUTH_CLIENTS: "5",
    REFRESH_ROTATION_GRACE_SECONDS: "10",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
child.stderr.setEncoding("utf8").on("data", chunk => { output += chunk; });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const form = values => new URLSearchParams(values).toString();
function assert(condition, message) {
  if (!condition) throw new Error(`${message}\nserver output:\n${output.slice(-4000)}`);
}
async function waitFor(check, label, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    assert(child.exitCode === null, `Server exited while waiting for ${label}.`);
    const value = await check().catch(() => undefined);
    if (value) return value;
    await sleep(50);
  }
  assert(false, `Timed out waiting for ${label}.`);
}
async function readPins() {
  try { return JSON.parse(await readFile(pinFile, "utf8")).pending; }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
// Registration is limited to 10 per hour per client IP; give each call its own forwarded IP.
let registrationCount = 0;
const register = body => fetch(`${baseUrl}/oauth/register`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-forwarded-for": `198.51.100.${++registrationCount}` },
  body: JSON.stringify(body),
});

async function authorize(clientId, redirectUri, state) {
  const verifier = randomBytes(48).toString("base64url");
  const url = new URL(`${baseUrl}/oauth/authorize`);
  url.search = form({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", scope: "mcp:control", resource: mcpUrl, state,
  });
  const pageResponse = await fetch(url);
  const page = await pageResponse.text();
  assert(pageResponse.status === 200, `Consent page failed: ${pageResponse.status} ${page.slice(0, 300)}`);
  const transactionId = page.match(/name="auth_tx" value="([^"]+)"/)?.[1];
  assert(transactionId, "Consent page did not render a transaction.");
  const pins = await waitFor(async () => { const list = await readPins(); return list.length ? list : undefined; }, "PIN file");
  const consoleMatches = [...output.matchAll(/OAUTH CONSENT PIN:\s*(\d{6})/g)];
  assert(pins[0].pin === consoleMatches.at(-1)?.[1], "PIN file does not match the console PIN.");
  assert(pins[0].expiresAt > Date.now(), "PIN file entry is already expired.");

  const wrong = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ auth_tx: transactionId, consent_pin: pins[0].pin === "000000" ? "111111" : "000000", action: "authorize" }),
  });
  assert(wrong.status === 403, "A wrong PIN was accepted.");
  assert((await readPins()).length === 1, "A wrong PIN removed the pending PIN.");

  const approved = await fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({ auth_tx: transactionId, consent_pin: pins[0].pin, action: "authorize" }),
  });
  const html = await approved.text();
  const callback = new URL(html.match(/href="([^"]+)"/)[1].replaceAll("&amp;", "&"));
  assert(callback.origin + callback.pathname === redirectUri, "Callback went to an unexpected URI.");
  assert(callback.searchParams.get("state") === state, "State was not preserved.");
  assert(callback.searchParams.get("iss") === baseUrl, "RFC 9207 iss was not included.");
  await waitFor(async () => (await stat(pinFile).catch(() => undefined)) ? undefined : true, "PIN file removal after approval");
  return { page, html, code: callback.searchParams.get("code"), verifier, pin: pins[0] };
}

async function token(body) {
  const response = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form(body),
  });
  return { status: response.status, body: await response.json() };
}

try {
  await waitFor(async () => (await fetch(`${baseUrl}/health`)).ok, "server health", 30000);

  const metadata = await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json();
  assert(metadata.authorization_response_iss_parameter_supported === true, "Metadata does not advertise RFC 9207 support.");

  // Gemini CLI probes the MCP URL with HEAD and follows WWW-Authenticate.
  const head = await fetch(mcpUrl, { method: "HEAD" });
  assert(head.status === 401 && head.headers.get("www-authenticate")?.includes("resource_metadata="), "HEAD /mcp did not expose OAuth discovery.");

  // Gemini web registers six user-bound callbacks in one request.
  const id = "user_bound_custom-mcp-1234567890abcdef-mcp_example_com";
  const geminiRedirects = ["oauth-redirect", "oauth-redirect-sandbox", "oauth-redirect-test"]
    .flatMap(host => ["r", "a"].map(prefix => `https://${host}.googleusercontent.com/${prefix}/${id}`));
  const geminiRegistration = await register({ client_name: "Gemini", redirect_uris: geminiRedirects, token_endpoint_auth_method: "none" });
  const geminiText = await geminiRegistration.text();
  assert(geminiRegistration.status === 201, `Gemini registration failed: ${geminiRegistration.status} ${geminiText}`);
  const geminiClient = JSON.parse(geminiText);

  for (const rejected of [
    "https://oauth-redirect.googleusercontent.com/x/abc",
    "https://oauth-redirect.googleusercontent.com/r/abc/extra",
    "https://oauth-redirect.googleusercontent.com/r/abc?next=https://evil.test",
    "https://evil.googleusercontent.com/r/abc",
    "https://oauth-redirect.googleusercontent.com:444/r/abc",
    "https://chatgpt.com/connector/oauth/other-connector",
    "https://claude.ai/api/mcp/auth_callback?next=https://evil.test",
    "https://claude.ai/api/mcp/other_callback",
    "https://evil.claude.ai/api/mcp/auth_callback",
  ]) {
    const response = await register({ client_name: "Bad", redirect_uris: [rejected] });
    assert(response.status === 400, `Unexpected redirect URI was accepted: ${rejected}`);
  }

  const longState = randomBytes(6000).toString("base64url").slice(0, 8000);
  const gemini = await authorize(geminiClient.client_id, geminiRedirects[0], longState);
  assert(gemini.page.includes("started it from Gemini"), "Consent page does not name Gemini.");
  assert(gemini.html.includes("Continue to Gemini"), "Callback page does not name Gemini.");
  assert(gemini.pin.platform === "Gemini", "PIN file does not name Gemini.");

  const issued = await token({ grant_type: "authorization_code", code: gemini.code, redirect_uri: geminiRedirects[0], client_id: geminiClient.client_id, code_verifier: gemini.verifier, resource: mcpUrl });
  assert(issued.status === 200 && issued.body.refresh_token, `Gemini token exchange failed: ${JSON.stringify(issued.body)}`);

  // Persistent linking: the refresh token must survive refreshes, even past the reuse grace window.
  const firstRefresh = await token({ grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: geminiClient.client_id });
  assert(firstRefresh.status === 200 && firstRefresh.body.refresh_token === issued.body.refresh_token, "Gemini refresh token was rotated.");
  await sleep(11000);
  const laterRefresh = await token({ grant_type: "refresh_token", refresh_token: issued.body.refresh_token, client_id: geminiClient.client_id });
  assert(laterRefresh.status === 200 && laterRefresh.body.access_token, `Gemini refresh failed after the grace window: ${JSON.stringify(laterRefresh.body)}`);

  // Gemini CLI uses a loopback callback with a random port.
  const cliRedirect = `http://localhost:${port + 7}/oauth/callback`;
  const cliRegistration = await register({ client_name: "Gemini CLI MCP Client", redirect_uris: [cliRedirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", scope: "" });
  const cliText = await cliRegistration.text();
  assert(cliRegistration.status === 201, `Gemini CLI registration failed: ${cliText}`);
  const cliClient = JSON.parse(cliText);
  const cli = await authorize(cliClient.client_id, cliRedirect, "cli-state");
  assert(cli.page.includes("started it from Gemini CLI"), "Consent page does not name Gemini CLI.");
  const cliToken = await token({ grant_type: "authorization_code", code: cli.code, redirect_uri: cliRedirect, client_id: cliClient.client_id, code_verifier: cli.verifier, resource: mcpUrl });
  assert(cliToken.status === 200, `Gemini CLI token exchange failed: ${JSON.stringify(cliToken.body)}`);
  const cliRefresh = await token({ grant_type: "refresh_token", refresh_token: cliToken.body.refresh_token, client_id: cliClient.client_id });
  assert(cliRefresh.status === 200 && cliRefresh.body.refresh_token !== cliToken.body.refresh_token, "Non-Gemini-web clients must keep refresh token rotation.");

  const tools = await fetch(mcpUrl, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json", authorization: `Bearer ${cliRefresh.body.access_token}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "gemini-cli-mcp-client", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } } }),
  });
  const toolsText = await tools.text();
  assert(tools.status === 200 && toolsText.includes("terminal"), `tools/list failed for a Gemini token: ${tools.status} ${toolsText.slice(0, 300)}`);

  // Hosted Claude apps (claude.ai, Desktop, mobile, Duet) share one callback and expect rotation.
  const claudeRedirect = "https://claude.ai/api/mcp/auth_callback";
  const claudeRegistration = await register({ client_name: "Claude", redirect_uris: [claudeRedirect, "https://claude.com/api/mcp/auth_callback"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" });
  const claudeText = await claudeRegistration.text();
  assert(claudeRegistration.status === 201, `Claude registration failed: ${claudeRegistration.status} ${claudeText}`);
  const claudeClient = JSON.parse(claudeText);
  const claude = await authorize(claudeClient.client_id, claudeRedirect, "claude-state");
  assert(claude.page.includes("started it from Claude"), "Consent page does not name Claude.");
  assert(claude.html.includes("Continue to Claude"), "Callback page does not name Claude.");
  const claudeToken = await token({ grant_type: "authorization_code", code: claude.code, redirect_uri: claudeRedirect, client_id: claudeClient.client_id, code_verifier: claude.verifier, resource: mcpUrl });
  assert(claudeToken.status === 200 && claudeToken.body.refresh_token, `Claude token exchange failed: ${JSON.stringify(claudeToken.body)}`);
  const claudeRefresh = await token({ grant_type: "refresh_token", refresh_token: claudeToken.body.refresh_token, client_id: claudeClient.client_id });
  assert(claudeRefresh.status === 200 && claudeRefresh.body.refresh_token !== claudeToken.body.refresh_token, "Claude refresh tokens must rotate.");

  // Claude Code registers one loopback port, then signs in later on another (RFC 8252 section 7.3).
  const codeRegistered = `http://localhost:${port + 11}/callback`;
  const codeRedirect = `http://localhost:${port + 13}/callback`;
  const codeRegistration = await register({ client_name: "Claude Code (local-codex)", redirect_uris: [codeRegistered], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" });
  const codeText = await codeRegistration.text();
  assert(codeRegistration.status === 201, `Claude Code registration failed: ${codeText}`);
  const codeClient = JSON.parse(codeText);
  const claudeCode = await authorize(codeClient.client_id, codeRedirect, "claude-code-state");
  assert(claudeCode.page.includes("started it from Claude Code"), "Consent page does not name Claude Code.");
  const codeToken = await token({ grant_type: "authorization_code", code: claudeCode.code, redirect_uri: codeRedirect, client_id: codeClient.client_id, code_verifier: claudeCode.verifier, resource: mcpUrl });
  assert(codeToken.status === 200, `Claude Code token exchange failed: ${JSON.stringify(codeToken.body)}`);
  const wrongPath = await fetch(`${baseUrl}/oauth/authorize?${form({ response_type: "code", client_id: codeClient.client_id, redirect_uri: `http://localhost:${port + 13}/other`, code_challenge: "x".repeat(43), code_challenge_method: "S256", resource: mcpUrl, state: "s" })}`);
  assert(wrongPath.status === 400, "A loopback callback with a different path was accepted.");

  // A full client table drops the oldest unused registration instead of refusing new ones.
  for (let index = 0; index < 3; index += 1) {
    const extra = await register({ client_name: `Unused ${index}`, redirect_uris: [`http://127.0.0.1:${port + 20 + index}/cb`] });
    assert(extra.status === 201, `Registration ${index} was refused at the client limit: ${extra.status} ${await extra.text()}`);
  }
  const stillLinked = await token({ grant_type: "refresh_token", refresh_token: claudeRefresh.body.refresh_token, client_id: claudeClient.client_id });
  assert(stillLinked.status === 200, `A connected client was evicted: ${JSON.stringify(stillLinked.body)}`);

  console.log("PASS: Claude hosted-app callback with rotation, Claude Code loopback on a new port, unused-client eviction, Gemini web DCR with six callbacks, 8 KiB state, RFC 9207 iss, stable Gemini refresh tokens, Gemini CLI loopback flow, HEAD discovery, PIN file lifecycle, strict redirect rejection.");
} finally {
  child.kill();
  await new Promise(resolve => child.once("exit", resolve));
  await rm(dataDir, { recursive: true, force: true });
}
