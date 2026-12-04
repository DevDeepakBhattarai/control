import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(process.argv[2] ?? new URL('../support-extension/service-worker.js', import.meta.url), 'utf8');
const url = 'https://chatgpt.com/c/11111111-1111-4111-8111-111111111111';
const config = { extensionToken: 'x'.repeat(40) };
for (const [key, route] of Object.entries({ bindUrl: '/thread-sync/bind', commandClaimUrl: '/chatgpt-support/commands/claim',
  commandResultUrl: '/chatgpt-support/commands/result', threadObserveUrl: '/chatgpt-support/threads/observe',
  ralphRegisterUrl: '/chatgpt-support/ralph/register' })) config[key] = `http://127.0.0.1:6002${route}`;
const storage = { browserId: 'test-browser' };
let enabled = false;
let rejectedUpdates = 0;
let registered = false;
const context = {
  URL, AbortSignal, AbortController, crypto: globalThis.crypto, Response, console, setTimeout, clearTimeout,
  importScripts() {}, LOCAL_CODEX_THREAD_SYNC: config,
  browser: {
    runtime: { id: 'test', onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } },
    storage: { local: {
      async get(query) { return typeof query === 'string' ? { [query]: storage[query] } : { ...query, ...storage,
        threadSync: false, automationExecutor: enabled, threadMessaging: enabled, ralph: false, errorRecovery: false }; },
      async set(values) { Object.assign(storage, values); },
      async remove(key) { delete storage[key]; },
    } },
    tabs: { async query() { return []; } }, scripting: {},
  },
  async fetch(endpoint, options) {
    if (endpoint === config.ralphRegisterUrl) {
      rejectedUpdates++;
      return new Response(JSON.stringify({ error: 'Finish or cancel active child tasks before cancelling their parent.' }), { status: 400 });
    }
    assert.equal(endpoint, config.commandClaimUrl);
    const body = JSON.parse(options.body);
    if (body.features.includes('threadMessaging')) {
      registered = true;
      vm.runInContext('pollGeneration += 1', sandbox);
    }
    return new Response(null, { status: 204 });
  },
};
const sandbox = vm.createContext(context);
vm.runInContext(source, sandbox);
await new Promise(resolve => setImmediate(resolve));
storage['closedRalphTab:7'] = url;
enabled = true;
const polling = context.pollCommands(vm.runInContext('pollGeneration', sandbox));
try {
  await Promise.race([polling, new Promise(resolve => setTimeout(resolve, 250))]);
  assert.ok(rejectedUpdates > 0, 'the real closed-tab reporting path must encounter the rejected update');
  assert.ok(registered, 'a rejected closed-tab update must not prevent the messaging executor from registering');
  assert.equal(storage['closedRalphTab:7'], url, 'the failed update remains pending for retry');
  console.log('PASS: executor registers despite a rejected closed-tab update and preserves the pending update.');
} finally {
  vm.runInContext('pollGeneration += 1; pollController?.abort(); voicePollController?.abort();', sandbox);
  await polling;
}
