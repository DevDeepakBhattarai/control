import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const { SubagentJobRegistry } = await import(process.argv[2] ? pathToFileURL(process.argv[2]).href : new URL('../dist/subagent-jobs.js', import.meta.url).href);
const directory = await mkdtemp(path.join(os.tmpdir(), 'report-restart-'));
let registry;
try {
  registry = await SubagentJobRegistry.open(directory);
  const parent = await registry.create({ threadId: 'local-parent' });
  await registry.assignChild(parent.jobId, { threadId: 'worker-parent', conversationUrl: 'https://chatgpt.com/c/11111111-1111-4111-8111-111111111111' });
  const child = await registry.create({ threadId: 'worker-parent' });
  await registry.close();
  registry = undefined;
  await writeFile(parent.resultPath, 'Outcome: passed\nParent report arrived before the child finished.');
  registry = await SubagentJobRegistry.open(directory);
  assert.equal((await registry.job(parent.jobId)).state, 'pending');
  assert.equal((await registry.job(child.jobId)).state, 'pending');
  await registry.complete(child.jobId, 'Outcome: passed\nChild finished.');
  await registry.collectReport(parent.jobId);
  assert.equal((await registry.job(parent.jobId)).state, 'complete');
  console.log('PASS: startup preserves a parent report with active children and collects it after they finish.');
} finally {
  await registry?.close();
  await rm(directory, { recursive: true, force: true });
}
