/**
 * Tests the DeepSeek Harness Cordis plugin (src/plugins/dsh/index.js) against
 * a stub Cordis context covering agent/created, agent/pre-step, and subagent/start.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PLUGIN_ENTRY = path.join(ROOT, 'src', 'plugins', 'dsh', 'index.js');

async function loadPlugin(entryPath = PLUGIN_ENTRY, pluginConfig = {}, services = {}) {
  const mod = await import(`${pathToFileURL(entryPath).href}?v=${Date.now()}-${Math.random()}`);
  const handlers = new Map();
  const ctx = {
    on: (event, fn) => handlers.set(event, fn),
    get: (name) => services[name],
  };
  mod.apply(ctx, pluginConfig);
  return { mod, handlers };
}

test('caveman dsh-plugin handles agent/created, agent/pre-step mode switches, and subagent/start', async () => {
  const prevDefault = process.env.CAVEMAN_DEFAULT_MODE;
  process.env.CAVEMAN_DEFAULT_MODE = 'caveman';
  const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'caveman-dsh-work-'));

  try {
    const childInjected = [];
    const childAgent = { session: { id: 'child-1', header: { cwd: tmpWork } }, inject: (m) => childInjected.push(m) };
    const { mod, handlers } = await loadPlugin(PLUGIN_ENTRY, {}, {
      agents: new Map([['child-1', childAgent]]),
      workingDirectory: { get: () => tmpWork },
    });

    assert.equal(mod.name, 'caveman-dsh-hook');
    assert.deepEqual(mod.inject, []);
    assert.deepEqual([...handlers.keys()], ['agent/created', 'agent/pre-step', 'subagent/start']);

    // 1. SessionStart via agent/created
    const injected = [];
    const agent = { session: { id: 'sess-1', header: { cwd: tmpWork } }, inject: (m) => injected.push(m) };
    await handlers.get('agent/created')({ agent, source: 'startup' });
    assert.equal(injected.length, 1);
    assert.match(injected[0].content[0].text, /CAVEMAN MODE ACTIVE/);

    // 2. Switch to ultracave via agent/pre-step
    const sw = await handlers.get('agent/pre-step')(
      {
        agent,
        messages: [{ role: 'user', content: [{ type: 'text', text: '/ultracave' }] }],
      },
      async () => ({ kind: 'enter', messages: [] }),
    );
    assert.equal(sw.kind, 'enter');
    assert.equal(sw.messages.length, 1);
    assert.match(sw.messages[0].content[0].text, /ultracave/i);

    // 3. Compaction preserves live ultracave mode
    await handlers.get('agent/created')({ agent, source: 'compact' });
    assert.equal(injected.length, 2);
    assert.match(injected[1].content[0].text, /ultracave/i);

    // 4. Subagent inherits parent's live mode
    handlers.get('subagent/start')({ id: 'child-1', parentId: 'sess-1' });
    assert.equal(childInjected.length, 1);
    assert.match(childInjected[0].content[0].text, /ultracave/i);

    // 5. Status reports live mode without changing it
    const statusRes = await handlers.get('agent/pre-step')(
      {
        agent,
        messages: [{ role: 'user', content: [{ type: 'text', text: '/caveman status' }] }],
      },
      async () => ({ kind: 'enter', messages: [] }),
    );
    assert.match(statusRes.messages[0].content[0].text, /Caveman mode: ultracave/);

    // 6. Deactivation turns mode off
    const offRes = await handlers.get('agent/pre-step')(
      {
        agent,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'stop caveman' }] }],
      },
      async () => ({ kind: 'enter', messages: [] }),
    );
    assert.match(offRes.messages[0].content[0].text, /Caveman mode is now off/);
  } finally {
    fs.rmSync(tmpWork, { recursive: true, force: true });
    if (prevDefault === undefined) delete process.env.CAVEMAN_DEFAULT_MODE;
    else process.env.CAVEMAN_DEFAULT_MODE = prevDefault;
  }
});

test('installed standalone dsh plugin bundle works outside the repo tree', async () => {
  const prevDefault = process.env.CAVEMAN_DEFAULT_MODE;
  process.env.CAVEMAN_DEFAULT_MODE = 'caveman';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caveman-dsh-standalone-'));
  try {
    const bundleDir = path.join(tmpDir, 'plugins', 'caveman');
    fs.cpSync(path.join(ROOT, 'src', 'plugins', 'dsh'), bundleDir, { recursive: true });
    fs.mkdirSync(path.join(bundleDir, 'hooks'), { recursive: true });
    for (const file of ['package.json', 'caveman-config.js', 'caveman-parse.js']) {
      fs.copyFileSync(path.join(ROOT, 'src', 'hooks', file), path.join(bundleDir, 'hooks', file));
    }
    for (const id of ['caveman', 'ultracave', 'megacave']) {
      const dst = path.join(bundleDir, 'skills', id);
      fs.mkdirSync(dst, { recursive: true });
      fs.copyFileSync(path.join(ROOT, 'skills', id, 'SKILL.md'), path.join(dst, 'SKILL.md'));
    }

    const { handlers } = await loadPlugin(path.join(bundleDir, 'index.js'));
    const injected = [];
    const agent = { session: { id: 'standalone-1', header: { cwd: tmpDir } }, inject: (m) => injected.push(m) };
    await handlers.get('agent/created')({ agent, source: 'startup' });
    assert.equal(injected.length, 1);
    assert.match(injected[0].content[0].text, /CAVEMAN MODE ACTIVE/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevDefault === undefined) delete process.env.CAVEMAN_DEFAULT_MODE;
    else process.env.CAVEMAN_DEFAULT_MODE = prevDefault;
  }
});
