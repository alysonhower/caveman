// Tests for src/hooks/caveman-antigravity.js (SessionStart, PreInvocation, PreToolUse).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOOK = path.join(ROOT, 'src', 'hooks', 'caveman-antigravity.js');

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caveman-agy-hook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const pluginData = path.join(dir, 'plugin-data');
  const workspace = path.join(dir, 'workspace');
  const pluginRoot = path.join(dir, 'plugin');
  const hooksDir = path.join(pluginRoot, 'hooks');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });
  for (const file of ['package.json', 'caveman-antigravity.js', 'caveman-config.js', 'caveman-parse.js']) {
    fs.copyFileSync(path.join(ROOT, 'src', 'hooks', file), path.join(hooksDir, file));
  }
  for (const skill of ['caveman', 'ultracave', 'megacave']) {
    fs.cpSync(path.join(ROOT, 'skills', skill), path.join(pluginRoot, 'skills', skill), { recursive: true });
  }
  const hookPath = path.join(hooksDir, 'caveman-antigravity.js');
  const run = (event, payload, extraEnv = {}, rawInput = null) => {
    const r = spawnSync(process.execPath, [hookPath, event], {
      cwd: pluginRoot,
      input: rawInput !== null ? rawInput : JSON.stringify(payload),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        PLUGIN_DATA: pluginData,
        ...extraEnv,
      },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const writeTranscript = (name, steps) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
    return file;
  };
  return { dir, home, pluginData, workspace, pluginRoot, run, writeTranscript };
}

function injectedText(out) {
  return out.injectSteps?.[0]?.systemMessage?.systemMessage || '';
}

test('session-start activates default mode, persists session state, and respects workspace config', (t) => {
  const { workspace, pluginData, run } = makeFixture(t);
  const out = run('session-start', {
    conversationId: 'conv-1',
    workspacePaths: [workspace],
  });
  assert.match(injectedText(out), /CAVEMAN MODE ACTIVE — mode: caveman/);
  assert.match(injectedText(out), /Switch: \/caveman, \/ultracave, \/megacave/);
  assert.equal(
    fs.readFileSync(path.join(pluginData, '.caveman-sessions', 'conv-1.mode'), 'utf8'),
    'caveman',
  );

  // Repo opt-out read from workspacePaths[0], not the hook's pluginRoot cwd.
  fs.writeFileSync(path.join(workspace, '.caveman.json'), JSON.stringify({ defaultMode: 'off' }));
  const optedOut = run('session-start', {
    conversationId: 'conv-2',
    workspacePaths: [workspace],
  });
  assert.deepEqual(optedOut, {});
  assert.equal(
    fs.readFileSync(path.join(pluginData, '.caveman-sessions', 'conv-2.mode'), 'utf8'),
    'off',
  );
});

test('session-start continuation preserves switched mode and durable off, and subagents inherit parent', (t) => {
  const { workspace, run } = makeFixture(t);
  run('session-start', { conversationId: 'p1', workspacePaths: [workspace] });
  run('pre-invocation', {
    conversationId: 'p1',
    workspacePaths: [workspace],
    invocationNum: 0,
    lastUserInput: '/caveman ultracave',
  });
  const compacted = run('session-start', {
    conversationId: 'p1',
    source: 'compact',
    workspacePaths: [workspace],
  });
  assert.match(injectedText(compacted), /CAVEMAN MODE ACTIVE — mode: ultracave/);

  // Subagent inherits ultracave from parent.
  const sub = run('session-start', {
    conversationId: 'sub-1',
    rootConversationId: 'p1',
    workspacePaths: [workspace],
  });
  assert.match(injectedText(sub), /CAVEMAN MODE ACTIVE — mode: ultracave/);

  // Turn parent off; compact and new subagent stay silent.
  const turnedOff = run('pre-invocation', {
    conversationId: 'p1',
    workspacePaths: [workspace],
    invocationNum: 0,
    lastUserInput: 'stop caveman',
  });
  assert.match(injectedText(turnedOff), /Caveman mode is now off/);
  assert.deepEqual(
    run('session-start', { conversationId: 'p1', source: 'compact', workspacePaths: [workspace] }),
    {},
  );
  assert.deepEqual(
    run('session-start', { conversationId: 'sub-2', rootConversationId: 'p1', workspacePaths: [workspace] }),
    {},
  );
});

test('pre-invocation skips mid-turn calls and ignores stale lastUserInput after planner output', (t) => {
  const { workspace, run, writeTranscript } = makeFixture(t);
  run('session-start', { conversationId: 'c1', workspacePaths: [workspace] });

  // invocationNum > 0 is skipped immediately.
  assert.deepEqual(
    run('pre-invocation', {
      conversationId: 'c1',
      workspacePaths: [workspace],
      invocationNum: 1,
      lastUserInput: '/caveman off',
    }),
    {},
  );

  // Transcript ending with PLANNER_RESPONSE (even with trailing SYSTEM_MESSAGE) is not a fresh user turn.
  const stale = writeTranscript('stale.jsonl', [
    { type: 'USER_INPUT', content: '<USER_REQUEST>\n/caveman off\n</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', content: 'ok' },
    { type: 'SYSTEM_MESSAGE', content: 'hook notice' },
  ]);
  assert.deepEqual(
    run('pre-invocation', {
      conversationId: 'c1',
      workspacePaths: [workspace],
      invocationNum: 0,
      transcriptPath: stale,
      lastUserInput: '/caveman off',
    }),
    {},
  );

  // Fresh transcript ending with USER_INPUT + SYSTEM_MESSAGE unwraps T3 Code wrapper cleanly.
  const fresh = writeTranscript('fresh.jsonl', [
    { type: 'PLANNER_RESPONSE', content: 'previous' },
    {
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n<t3_code_instructions>\nbe brief\n</t3_code_instructions>\n<user_request>\n/caveman megacave\n</user_request>\n</USER_REQUEST>',
    },
    { type: 'SYSTEM_MESSAGE', content: 'restart notice' },
  ]);
  const switched = run('pre-invocation', {
    conversationId: 'c1',
    workspacePaths: [workspace],
    invocationNum: 0,
    transcriptPath: fresh,
    lastUserInput: 'ignored stale text',
  });
  assert.match(injectedText(switched), /CAVEMAN MODE ACTIVE — mode: megacave/);
  assert.match(injectedText(switched), /CAVEMAN MODE ACTIVE \(megacave\)/);

  // Status reports active mode verbatim without modifying it.
  const status = run('pre-invocation', {
    conversationId: 'c1',
    workspacePaths: [workspace],
    invocationNum: 0,
    lastUserInput: '/caveman status',
  });
  assert.match(injectedText(status), /Caveman mode: megacave/);
});

test('pre-invocation handles one-shot restore, stats, unresolved args, session isolation, and reinforce:false', (t) => {
  const { workspace, run } = makeFixture(t);
  run('session-start', { conversationId: 's1', workspacePaths: [workspace] });
  run('session-start', { conversationId: 's2', workspacePaths: [workspace] });

  // Switch s1 to ultracave; s2 stays on caveman.
  run('pre-invocation', { conversationId: 's1', workspacePaths: [workspace], invocationNum: 0, lastUserInput: '/caveman ultracave' });
  const s2Status = run('pre-invocation', { conversationId: 's2', workspacePaths: [workspace], invocationNum: 0, lastUserInput: '/caveman status' });
  assert.match(injectedText(s2Status), /Caveman mode: caveman/);

  // One-shot /caveman-commit on s1 does not emit prose reinforcement, then restores ultracave on next turn.
  const commitTurn = run('pre-invocation', { conversationId: 's1', workspacePaths: [workspace], invocationNum: 0, lastUserInput: '/caveman-commit' });
  assert.deepEqual(commitTurn, {});
  const restored = run('pre-invocation', { conversationId: 's1', workspacePaths: [workspace], invocationNum: 0, lastUserInput: 'fix bug' });
  assert.match(injectedText(restored), /CAVEMAN MODE ACTIVE \(ultracave\)/);

  // /caveman-stats gives honest Antigravity message without mutating state.
  const stats = run('pre-invocation', { conversationId: 's1', workspacePaths: [workspace], invocationNum: 0, lastUserInput: '/caveman-stats' });
  assert.match(injectedText(stats), /does not read Antigravity transcripts yet/);

  // Unresolved argument emits notice and keeps ultracave.
  const bad = run('pre-invocation', { conversationId: 's1', workspacePaths: [workspace], invocationNum: 0, lastUserInput: '/caveman nonsense' });
  assert.match(injectedText(bad), /not recognized/);
  assert.match(injectedText(bad), /CAVEMAN MODE ACTIVE \(ultracave\)/);

  // reinforce: false omits per-turn reminder while still sending full ruleset on switch.
  fs.writeFileSync(path.join(workspace, '.caveman.json'), JSON.stringify({ reinforce: false }));
  assert.deepEqual(
    run('pre-invocation', { conversationId: 's1', workspacePaths: [workspace], invocationNum: 0, lastUserInput: 'plain question' }),
    {},
  );
  const switchedNoReinforce = run('pre-invocation', {
    conversationId: 's1',
    workspacePaths: [workspace],
    invocationNum: 0,
    lastUserInput: '/caveman megacave',
  });
  assert.match(injectedText(switchedNoReinforce), /CAVEMAN MODE ACTIVE — mode: megacave/);
  assert.doesNotMatch(injectedText(switchedNoReinforce), /CAVEMAN MODE ACTIVE \(megacave\)/);

  // Turning off is silent on subsequent turns.
  run('pre-invocation', { conversationId: 's1', workspacePaths: [workspace], invocationNum: 0, lastUserInput: '/caveman off' });
  assert.deepEqual(
    run('pre-invocation', { conversationId: 's1', workspacePaths: [workspace], invocationNum: 0, lastUserInput: 'hello' }),
    {},
  );
});

test('pre-tool-use always allows and appends active ruleset only to fresh swarm worker briefs', (t) => {
  const { workspace, run } = makeFixture(t);

  // Before session starts (off/absent): still emits decision: allow.
  assert.deepEqual(
    run('pre-tool-use', {
      conversationId: 'w1',
      workspacePaths: [workspace],
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker', brief: 'do task' } },
    }),
    { decision: 'allow' },
  );

  run('session-start', { conversationId: 'w1', workspacePaths: [workspace] });
  const allowed = run('pre-tool-use', {
    conversationId: 'w1',
    workspacePaths: [workspace],
    toolCall: { name: 'swarm', args: { action: 'add', name: 'worker', brief: 'do task' } },
  });
  assert.equal(allowed.decision, 'allow');
  assert.match(allowed.overwrite.brief, /^do task\n\nCAVEMAN MODE ACTIVE — mode: caveman/);

  // Forked, bookkeeping, already-injected, and non-add calls are left unchanged.
  for (const args of [
    { action: 'add', name: 'worker', brief: 'do task', fork: 'coordinator' },
    { action: 'add', name: 'monitor', brief: 'watch' },
    { action: 'add', name: 'narrator-1', brief: 'narrate' },
    { action: 'add', name: 'worker', brief: 'hi\nCAVEMAN MODE ACTIVE — mode: caveman' },
    { action: 'status' },
  ]) {
    assert.deepEqual(
      run('pre-tool-use', { conversationId: 'w1', workspacePaths: [workspace], toolCall: { name: 'swarm', args } }),
      { decision: 'allow' },
    );
  }

  // Repo opt-out suppresses injection while keeping allow.
  fs.writeFileSync(path.join(workspace, '.caveman.json'), JSON.stringify({ defaultMode: 'off' }));
  assert.deepEqual(
    run('pre-tool-use', {
      conversationId: 'w1',
      workspacePaths: [workspace],
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker', brief: 'do task' } },
    }),
    { decision: 'allow' },
  );
});

test('handles BOM-prefixed and malformed stdin safely', (t) => {
  const { workspace, run } = makeFixture(t);
  const bomOut = run('session-start', null, {}, '\uFEFF' + JSON.stringify({ conversationId: 'b1', workspacePaths: [workspace] }));
  assert.match(injectedText(bomOut), /CAVEMAN MODE ACTIVE — mode: caveman/);
  assert.deepEqual(run('pre-tool-use', null, {}, '{not-json'), { decision: 'allow' });
  assert.deepEqual(run('pre-invocation', null, {}, '{not-json'), {});
  assert.ok(fs.existsSync(HOOK));
});
