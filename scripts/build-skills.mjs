#!/usr/bin/env node
// Packages skills/<name>/ into uploadable zips for each AI platform.
//
// Layouts follow each platform's upload documentation:
// - Claude (claude.ai): the zip holds the skill folder, <name>/SKILL.md. A SKILL.md at the zip root is rejected.
// - ChatGPT: zip the top-level skill folder, <name>/SKILL.md, as OpenAI's skills docs describe.
// - Gemini (gemini.google.com): SKILL.md must sit in the zip's main (root) folder.
import { mkdir, readdir, readFile, rm, stat, writeFile, copyFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceDirectory = path.join(root, "skills");
const outputDirectory = path.resolve(root, process.argv[2] ?? "dist/skills");
const REQUIRED_STATUS_LINES = ["RALPH_STATUS: COMPLETE", "RALPH_STATUS: CONTINUE", "RALPH_STATUS: BLOCKED", "RALPH_STATUS: WAIT_CI"];
// The strictest published limits across the three platforms.
const MAX_DESCRIPTION = 200;
const MAX_SKILL_LINES = 500;
const ALLOWED_EXTENSIONS = new Set([".md", ".txt"]);

async function listFiles(directory, prefix = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue; // Hidden files such as .DS_Store break Gemini uploads.
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(path.join(directory, entry.name), relative));
    else files.push(relative);
  }
  return files.sort();
}

function parseFrontmatter(text, skillName) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) throw new Error(`${skillName}: SKILL.md must start with --- frontmatter.`);
  const fields = Object.fromEntries(match[1].split(/\r?\n/).map((line) => {
    const index = line.indexOf(":");
    return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
  }));
  return fields;
}

async function validateSkill(name) {
  const directory = path.join(sourceDirectory, name);
  const skillText = await readFile(path.join(directory, "SKILL.md"), "utf8");
  const { name: declaredName, description } = parseFrontmatter(skillText, name);
  if (declaredName !== name) throw new Error(`${name}: frontmatter name "${declaredName}" must match its folder name.`);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) {
    throw new Error(`${name}: names use lowercase letters, numbers, and single hyphens, up to 64 characters.`);
  }
  if (!description) throw new Error(`${name}: description is required.`);
  if (description.length > MAX_DESCRIPTION) {
    throw new Error(`${name}: description is ${description.length} characters; keep it at ${MAX_DESCRIPTION} or fewer.`);
  }
  if (/[<>]/.test(description)) throw new Error(`${name}: description must not contain angle brackets.`);
  const lineCount = skillText.split(/\r?\n/).length;
  if (lineCount > MAX_SKILL_LINES) throw new Error(`${name}: SKILL.md has ${lineCount} lines; keep it under ${MAX_SKILL_LINES}.`);
  const files = await listFiles(directory);
  for (const file of files) {
    if (!ALLOWED_EXTENSIONS.has(path.extname(file))) throw new Error(`${name}: ${file} is not a Markdown or text file.`);
    const referenced = file === "SKILL.md" || skillText.includes(file);
    if (!referenced) throw new Error(`${name}: ${file} is never mentioned in SKILL.md, so the model would not know to open it.`);
  }
  for (const match of skillText.matchAll(/`(references\/[^`]+)`/g)) {
    if (!files.includes(match[1])) throw new Error(`${name}: SKILL.md points to ${match[1]}, which does not exist.`);
  }
  return { name, description, directory, files };
}

// Minimal zip writer (deflate) so packaging needs no extra dependency.
function zip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const dosTime = 0; // 00:00:00
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1; // 2026-01-01, fixed for reproducible archives
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const isDirectory = name.endsWith("/");
    const content = isDirectory ? Buffer.alloc(0) : data;
    const compressed = isDirectory ? content : deflateRawSync(content, { level: 9 });
    const method = isDirectory ? 0 : 8;
    const checksum = isDirectory ? 0 : crc32(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum >>> 0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum >>> 0, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(isDirectory ? 0x10 : 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function directoriesOf(files, prefix) {
  const directories = new Set(prefix ? [prefix] : []);
  for (const file of files) {
    const parts = file.split("/").slice(0, -1);
    for (let index = 1; index <= parts.length; index += 1) {
      directories.add(`${prefix}${parts.slice(0, index).join("/")}/`);
    }
  }
  return [...directories].sort();
}

const skillNames = (await readdir(sourceDirectory, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
const skills = await Promise.all(skillNames.map(validateSkill));
const core = await readFile(path.join(sourceDirectory, "control-connector", "SKILL.md"), "utf8");
for (const line of REQUIRED_STATUS_LINES) {
  if (!core.includes(line)) throw new Error(`control-connector must document ${line}.`);
}
const customInstructions = await readFile(path.join(sourceDirectory, "custom-instructions.txt"), "utf8");
for (const line of REQUIRED_STATUS_LINES) {
  if (!customInstructions.includes(line)) throw new Error(`custom-instructions.txt must include ${line}.`);
}
if (customInstructions.length > 1500) {
  throw new Error(`custom-instructions.txt is ${customInstructions.length} characters; ChatGPT's field holds 1500.`);
}

await rm(outputDirectory, { recursive: true, force: true });
const layouts = { claude: "folder", chatgpt: "folder", gemini: "root" };
const written = [];
for (const [platform, layout] of Object.entries(layouts)) {
  const platformDirectory = path.join(outputDirectory, platform);
  await mkdir(platformDirectory, { recursive: true });
  for (const skill of skills) {
    const prefix = layout === "folder" ? `${skill.name}/` : "";
    const entries = [
      ...directoriesOf(skill.files, prefix).map((name) => ({ name })),
      ...await Promise.all(skill.files.map(async (file) => ({
        name: `${prefix}${file}`,
        data: await readFile(path.join(skill.directory, file)),
      }))),
    ];
    const target = path.join(platformDirectory, `${skill.name}.zip`);
    await writeFile(target, zip(entries));
    written.push({ platform, skill: skill.name, bytes: (await stat(target)).size, entries: entries.map((entry) => entry.name) });
  }
}
await copyFile(path.join(sourceDirectory, "custom-instructions.txt"), path.join(outputDirectory, "custom-instructions.txt"));

for (const item of written) console.log(`${item.platform}/${item.skill}.zip  ${item.bytes} bytes  [${item.entries.join(", ")}]`);
console.log(`custom-instructions.txt  ${customInstructions.length} characters`);
console.log(`Output: ${outputDirectory}`);
