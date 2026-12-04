#!/usr/bin/env node
// Prints the pending OAuth consent PIN and copies it to the clipboard.
// Usage: pnpm pin [-- --watch] [-- --no-copy]
import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
config({ path: path.join(root, ".env"), quiet: true });
const args = new Set(process.argv.slice(2).filter(argument => argument !== "--"));
for (const argument of args) {
  if (!["--watch", "--no-copy", "-h", "--help"].includes(argument)) throw new Error(`Unknown option: ${argument}`);
}
if (args.has("-h") || args.has("--help")) {
  console.log("Usage: pnpm pin [-- --watch] [-- --no-copy]\n\nShows the newest pending OAuth consent PIN and copies it to the clipboard.\n--watch keeps running and shows each new PIN as it appears.");
  process.exit(0);
}
const pinFile = path.resolve(root, process.env.DATA_DIR ?? ".data", "runtime", "oauth-consent-pin.json");

async function pendingPins() {
  let raw;
  try {
    raw = await readFile(pinFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (parsed?.version !== 1 || !Array.isArray(parsed.pending)) throw new Error(`Unrecognized PIN file: ${pinFile}`);
  const now = Date.now();
  return parsed.pending
    .filter(entry => typeof entry?.pin === "string" && /^\d{6}$/.test(entry.pin) && Number(entry.expiresAt) > now)
    .sort((left, right) => right.createdAt - left.createdAt);
}

function copyToClipboard(text) {
  const command = process.platform === "win32" ? ["clip.exe", []]
    : process.platform === "darwin" ? ["pbcopy", []]
      : ["xclip", ["-selection", "clipboard"]];
  return new Promise(resolve => {
    const child = spawn(command[0], command[1], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    child.once("error", () => resolve(false));
    child.once("exit", code => resolve(code === 0));
    child.stdin.end(text);
  });
}

async function show(entry) {
  const minutes = Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 60000));
  const copied = !args.has("--no-copy") && await copyToClipboard(entry.pin);
  console.log(`\n  OAuth consent PIN: ${entry.pin}${copied ? "   (copied to clipboard)" : ""}`);
  console.log(`  Requested by ${entry.platform} (${entry.client}), expires in about ${minutes} min.\n`);
}

const initial = await pendingPins();
if (!args.has("--watch")) {
  if (initial.length === 0) {
    console.log("No OAuth sign-in is waiting for a PIN. Start the connection in ChatGPT or Gemini, then run this again,\nor use `pnpm pin -- --watch` to wait for it.");
    process.exit(1);
  }
  await show(initial[0]);
  if (initial.length > 1) console.log(`  ${initial.length - 1} older pending request(s) also exist; the newest is shown.`);
  process.exit(0);
}

let lastShown = 0;
if (initial[0]) { await show(initial[0]); lastShown = initial[0].createdAt; }
else console.log("Waiting for an OAuth sign-in. Press Ctrl+C to stop.");
let lastMtime = 0;
setInterval(async () => {
  try {
    const mtime = (await stat(pinFile).catch(() => undefined))?.mtimeMs ?? 0;
    if (mtime === lastMtime) return;
    lastMtime = mtime;
    const [newest] = await pendingPins();
    if (newest && newest.createdAt > lastShown) { lastShown = newest.createdAt; await show(newest); }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
  }
}, 500);
