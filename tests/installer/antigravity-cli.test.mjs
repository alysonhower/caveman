// Antigravity CLI (`agy`), Codex, and DeepSeek Harness (`dsh`):
// installs the 9 classic local skills once into ~/.agents/skills/ (or
// ./.agents/skills/ with --project) so agents never report duplicate skill
// sources, keeps per-agent hooks/plugins in their own directories, and
// migrates off any legacy `agy plugin install caveman`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeStub, stubEnv } from '../../packages/cli/tests/harness/stub-bin.mjs';
import { isolatedEnv } from './_isolated-env.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const INSTALLER = path.join(ROOT, 'installer/install.js');
const SKILLS = ['caveman', 'ultracave', 'megacave', 'caveman-commit', 'caveman-review', 'caveman-help', 'caveman-stats', 'caveman-compress', 'cavecrew'];
const EXCLUDED_SKILLS = ['caveman-optimize', 'caveman-setup', 'caveman-explore', 'caveman-learn', 'surgical-patch'];

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caveman agy '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const log = path.join(dir, 'agy.log');
  const legacyMarker = path.join(dir, 'legacy-plugin');
  nodeStub(path.join(dir, 'bin'), 'agy', `
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(ARGV) + '\\n');
if (ARGV[1] === 'list') console.log(JSON.stringify({ imports: fs.existsSync(${JSON.stringify(legacyMarker)}) ? [{ name: 'caveman', source: 'antigravity' }] : null }, null, 2));
if (ARGV[1] === 'uninstall') fs.rmSync(${JSON.stringify(legacyMarker)}, { force: true });
`);
  // Only the stub (and node, which Windows shims need by name) on PATH.
  const env = stubEnv(isolatedEnv(home), path.join(dir, 'bin'));
  const run = (args, extra = {}) => spawnSync(process.execPath, [INSTALLER, ...args, '--non-interactive'], {
    encoding: 'utf8', cwd: dir, env: { ...env, ...extra },
  });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  const configDir = path.join(home, '.gemini', 'config');
  const sharedSkillsDir = path.join(home, '.agents', 'skills');
  return { dir, home, configDir, sharedSkillsDir, env, run, calls, legacyMarker };
}

test('installs global skills once into ~/.agents/skills, hook runtime in ~/.gemini/config, and preserves existing hooks', (t) => {
  const { home, configDir, sharedSkillsDir, run } = fixture(t);
  const hooksPath = path.join(configDir, 'hooks.json');
  const otherAgySkill = path.join(configDir, 'skills', 'impeccable', 'SKILL.md');
  const otherSharedSkill = path.join(sharedSkillsDir, 'impeccable', 'SKILL.md');
  fs.mkdirSync(path.dirname(otherAgySkill), { recursive: true });
  fs.mkdirSync(path.dirname(otherSharedSkill), { recursive: true });
  fs.writeFileSync(otherAgySkill, '# impeccable\n');
  fs.writeFileSync(otherSharedSkill, '# impeccable\n');
  fs.writeFileSync(hooksPath, JSON.stringify({
    'ai-memory': { SessionStart: [{ type: 'command', command: 'echo mem' }] },
  }, null, 2));

  // Run twice to verify idempotency.
  for (let i = 0; i < 2; i++) {
    const r = run(['--only', 'antigravity-cli']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }

  for (const id of SKILLS) {
    assert.ok(fs.existsSync(path.join(sharedSkillsDir, id, 'SKILL.md')), `${id} in ~/.agents/skills`);
    assert.equal(fs.existsSync(path.join(configDir, 'skills', id)), false, `${id} must not be duplicated in ~/.gemini/config/skills`);
  }
  for (const id of EXCLUDED_SKILLS) {
    assert.equal(fs.existsSync(path.join(sharedSkillsDir, id)), false, `${id} must not be installed`);
  }
  assert.ok(fs.existsSync(otherAgySkill), 'unrelated agy skills preserved');
  assert.ok(fs.existsSync(otherSharedSkill), 'unrelated shared skills preserved');
  const skillsManifest = JSON.parse(fs.readFileSync(path.join(configDir, 'skills.json'), 'utf8'));
  assert.equal(skillsManifest.entries.length, 1);
  assert.equal(skillsManifest.entries[0].path, sharedSkillsDir);
  assert.deepEqual(skillsManifest.entries[0].exclude, ['impeccable']);
  for (const file of ['package.json', 'caveman-antigravity.js', 'caveman-config.js', 'caveman-parse.js']) {
    assert.deepEqual(
      fs.readFileSync(path.join(configDir, 'caveman', 'hooks', file)),
      fs.readFileSync(path.join(ROOT, 'src', 'hooks', file)),
      file,
    );
  }
  for (const id of ['caveman', 'ultracave', 'megacave']) {
    assert.ok(fs.existsSync(path.join(configDir, 'caveman', 'skills', id, 'SKILL.md')), id);
  }

  const hooksManifest = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.ok(hooksManifest['ai-memory'], 'unrelated hooks preserved');
  assert.equal(hooksManifest.caveman.SessionStart.length, 1);
  assert.match(hooksManifest.caveman.SessionStart[0].command, /caveman-antigravity\.js"\s+"session-start"/);
  assert.equal(hooksManifest.caveman.PreInvocation.length, 1);
  assert.match(hooksManifest.caveman.PreInvocation[0].command, /caveman-antigravity\.js"\s+"pre-invocation"/);
  assert.equal(hooksManifest.caveman.PreToolUse.length, 1);
  assert.equal(hooksManifest.caveman.PreToolUse[0].matcher, 'swarm');
  assert.match(hooksManifest.caveman.PreToolUse[0].hooks[0].command, /caveman-antigravity\.js"\s+"pre-tool-use"/);

  // Verify the registered SessionStart hook executes cleanly on POSIX shells.
  if (fs.existsSync('/bin/sh')) {
    const hookRun = spawnSync('/bin/sh', ['-c', hooksManifest.caveman.SessionStart[0].command], {
      env: {
        PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: home,
        ANTIGRAVITY_CONVERSATION_ID: 'test-conv',
        ANTIGRAVITY_APP_DATA_DIR: path.join(home, '.gemini', 'antigravity-cli'),
      },
      input: JSON.stringify({ conversationId: 'test-conv', cwd: home, workspacePaths: [home] }),
      encoding: 'utf8',
    });
    assert.equal(hookRun.status, 0, hookRun.stderr);
    const out = JSON.parse(hookRun.stdout);
    assert.match(out.injectSteps[0].systemMessage.systemMessage, /CAVEMAN MODE ACTIVE/);
  }
});

test('`agy` on PATH is detected without --only', (t) => {
  const { dir, configDir, env } = fixture(t);
  // Keep macOS system apps (Cursor.app etc.) out of detection.
  const preload = path.join(dir, 'hide-system-apps.cjs');
  fs.writeFileSync(preload, `const fs = require('fs'); const exists = fs.existsSync; fs.existsSync = p => String(p).startsWith('/Applications/') ? false : exists(p);`);
  const r = spawnSync(process.execPath, ['--require', preload, INSTALLER, '--non-interactive'], { encoding: 'utf8', cwd: dir, env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const hooksManifest = JSON.parse(fs.readFileSync(path.join(configDir, 'hooks.json'), 'utf8'));
  assert.ok(hooksManifest.caveman);
});

test('refuses to touch malformed hooks.json and reports failure', (t) => {
  const { configDir, sharedSkillsDir, run } = fixture(t);
  const hooksPath = path.join(configDir, 'hooks.json');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(hooksPath, '{ broken json');
  const r = run(['--only', 'antigravity-cli']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /antigravity-cli/);
  assert.equal(fs.readFileSync(hooksPath, 'utf8'), '{ broken json');
  assert.equal(fs.existsSync(path.join(configDir, 'caveman')), false, 'no orphan payload written');
  assert.equal(fs.existsSync(path.join(sharedSkillsDir, 'caveman')), false, 'no orphan skills written');
});

test('migrates legacy agy plugin on install and uninstall removes only caveman files', (t) => {
  const { configDir, sharedSkillsDir, run, calls, legacyMarker } = fixture(t);
  const hooksPath = path.join(configDir, 'hooks.json');
  const otherSkill = path.join(sharedSkillsDir, 'ponytail', 'SKILL.md');
  fs.mkdirSync(path.dirname(otherSkill), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(otherSkill, '# ponytail\n');
  fs.writeFileSync(hooksPath, JSON.stringify({
    ponytail: { SessionStart: [{ type: 'command', command: 'echo ponytail' }] },
  }, null, 2));
  fs.writeFileSync(legacyMarker, '1');

  assert.equal(run(['--only', 'antigravity-cli']).status, 0);
  assert.deepEqual(calls().filter((argv) => argv[1] === 'uninstall'), [['plugin', 'uninstall', 'caveman']]);
  assert.equal(fs.existsSync(legacyMarker), false);

  assert.equal(run(['--uninstall']).status, 0);
  const after = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
  assert.ok(after.ponytail, 'unrelated hook preserved');
  assert.equal(after.caveman, undefined, 'caveman hook removed');
  assert.ok(fs.existsSync(otherSkill), 'unrelated skill preserved');
  assert.equal(fs.existsSync(path.join(configDir, 'caveman')), false);
  assert.equal(fs.existsSync(path.join(sharedSkillsDir, 'caveman')), false);
});

test('supports Impeccable-style `install --providers=codex,antigravity,dsh --global --yes` without duplicating skills', (t) => {
  const { dir, home, configDir, sharedSkillsDir, env } = fixture(t);
  const r = spawnSync(
    process.execPath,
    [INSTALLER, 'install', '--providers=codex,antigravity,dsh', '--global', '--yes'],
    { encoding: 'utf8', cwd: dir, env },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);

  // Only the 9 classic local skills exist, exclusively under ~/.agents/skills/
  assert.deepEqual(fs.readdirSync(sharedSkillsDir).sort(), [...SKILLS].sort());
  assert.equal(fs.existsSync(path.join(configDir, 'skills')), false);
  assert.equal(fs.existsSync(path.join(home, '.dsh', 'skills')), false);

  // Per-agent hooks and DSH plugin are cleanly separated
  assert.ok(JSON.parse(fs.readFileSync(path.join(configDir, 'hooks.json'), 'utf8')).caveman);
  assert.ok(fs.existsSync(path.join(home, '.codex', 'hooks.json')));
  const dshPluginDir = path.join(home, '.dsh', 'plugins', 'caveman');
  assert.ok(fs.existsSync(path.join(dshPluginDir, 'index.js')));
  assert.ok(fs.existsSync(path.join(dshPluginDir, 'hooks', 'caveman-config.js')));
  assert.ok(fs.existsSync(path.join(dshPluginDir, 'rules', 'caveman', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(dshPluginDir, 'rules', 'ultracave', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(dshPluginDir, 'rules', 'megacave', 'SKILL.md')));
});

test('supports --project scope and DeepSeek Harness (dsh) plugin without touching HOME', (t) => {
  const { dir, home, env } = fixture(t);
  const project = path.join(dir, 'project');
  fs.mkdirSync(project, { recursive: true });

  const r = spawnSync(
    process.execPath,
    [INSTALLER, 'install', '--providers=codex,antigravity,dsh', '--project', '--yes'],
    { encoding: 'utf8', cwd: project, env },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);

  // Shared project skills live once in .agents/skills/
  assert.deepEqual(fs.readdirSync(path.join(project, '.agents', 'skills')).sort(), [...SKILLS].sort());
  assert.equal(fs.existsSync(path.join(project, '.dsh', 'skills')), false);

  // Project Antigravity hooks
  assert.ok(fs.existsSync(path.join(project, '.agents', 'hooks.json')));
  const agyHooks = JSON.parse(fs.readFileSync(path.join(project, '.agents', 'hooks.json'), 'utf8'));
  assert.ok(agyHooks.caveman);

  // Project Codex hooks
  assert.ok(fs.existsSync(path.join(project, '.codex', 'hooks.json')));

  // Project DeepSeek Harness standalone plugin bundle under .dsh/plugins/caveman
  const dshPluginDir = path.join(project, '.dsh', 'plugins', 'caveman');
  assert.ok(fs.existsSync(path.join(dshPluginDir, 'index.js')));
  assert.ok(fs.existsSync(path.join(dshPluginDir, 'cordis.patch.yml')));
  assert.ok(fs.existsSync(path.join(dshPluginDir, 'hooks', 'caveman-config.js')));
  assert.ok(fs.existsSync(path.join(dshPluginDir, 'rules', 'ultracave', 'SKILL.md')));

  // HOME remains untouched for --project
  assert.equal(fs.existsSync(path.join(home, '.gemini')), false);
  assert.equal(fs.existsSync(path.join(home, '.dsh')), false);
  assert.equal(fs.existsSync(path.join(home, '.agents')), false);

  // Global DSH install
  const rGlobal = spawnSync(
    process.execPath,
    [INSTALLER, 'install', '--providers=deepseek-harness', '--global', '--yes'],
    { encoding: 'utf8', cwd: project, env },
  );
  assert.equal(rGlobal.status, 0, rGlobal.stdout + rGlobal.stderr);
  assert.ok(fs.existsSync(path.join(home, '.dsh', 'plugins', 'caveman', 'index.js')));
  assert.equal(fs.existsSync(path.join(home, '.dsh', 'skills')), false);

  // Project uninstall removes project files without touching global HOME
  const rUn = spawnSync(
    process.execPath,
    [INSTALLER, '--uninstall', '--project', '--yes'],
    { encoding: 'utf8', cwd: project, env },
  );
  assert.equal(rUn.status, 0, rUn.stdout + rUn.stderr);
  assert.equal(fs.existsSync(path.join(project, '.agents', 'caveman')), false);
  assert.equal(fs.existsSync(path.join(project, '.agents', 'skills', 'caveman')), false);
  assert.equal(fs.existsSync(path.join(project, '.codex', 'caveman')), false);
  assert.equal(fs.existsSync(path.join(project, '.dsh', 'plugins', 'caveman')), false);
  const agyHooksAfter = JSON.parse(fs.readFileSync(path.join(project, '.agents', 'hooks.json'), 'utf8'));
  assert.equal(agyHooksAfter.caveman, undefined);
  assert.ok(fs.existsSync(path.join(home, '.dsh', 'plugins', 'caveman', 'index.js')), 'global DSH preserved');
  assert.ok(fs.existsSync(path.join(home, '.agents', 'skills', 'caveman', 'SKILL.md')), 'global shared skills preserved');
});
