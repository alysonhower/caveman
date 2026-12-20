#!/usr/bin/env node
// caveman — Antigravity (agy CLI, IDE, Desktop) lifecycle hooks
//
//   node hooks/caveman-antigravity.js session-start
//   node hooks/caveman-antigravity.js pre-invocation
//   node hooks/caveman-antigravity.js pre-tool-use
//
// Reuses caveman-config.js and caveman-parse.js from the same directory so mode
// resolution, per-session storage, and command/phrase parsing stay in sync with
// Claude Code and OpenCode.
//
// Antigravity hook contract:
//   - SessionStart / PreInvocation inject context via:
//     {"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}
//     and emit {} when silent.
//   - PreToolUse denies tool calls on empty stdout or {}, so it always emits:
//     {"decision":"allow"} (optionally with {"overwrite":{"brief":"..."}}).
//   - Plugin hooks run with cwd set to the plugin folder, so workspace config
//     resolves from stdin's cwd / workspacePaths[0].
//   - PreInvocation runs before every model call in a turn (0-based
//     invocationNum); skip mid-turn calls and read the transcript tail so a
//     stale lastUserInput never replays a command or consumes a one-shot mode.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const cfg = require('./caveman-config');
const { parseModeChange, INDEPENDENT_MODES } = require('./caveman-parse');

const PAYLOAD_WATCHDOG_MS = 2000;
const TRANSCRIPT_TAIL_BYTES = 65536;
const RESET_SOURCES = new Set(['startup', 'clear']);
const SWITCH_LINE = 'Switch: /caveman, /ultracave, /megacave. Off: "stop caveman" or "normal mode".';
const BOOKKEEPING_WORKER_RE = /^(?:monitor|narrator)(?:-\d+)?$/i;

function resolveStateDir() {
  return process.env.PLUGIN_DATA
    || process.env.ANTIGRAVITY_APP_DATA_DIR
    || path.join(os.homedir(), '.gemini', 'antigravity');
}

function resolveWorkspaceDir(data) {
  const roots = Array.isArray(data && data.workspacePaths) ? data.workspacePaths : [];
  return [data && data.cwd, roots[0]].find((v) => typeof v === 'string' && v) || os.homedir();
}

function resolveSessionIds(data) {
  const convId = cfg.validateSessionId(
    (data && data.conversationId) || process.env.ANTIGRAVITY_CONVERSATION_ID
  );
  const rootId = cfg.validateSessionId(data && data.rootConversationId);
  return { sessionId: convId || rootId, rootId };
}

function readActiveMode(stateDir, sessionId) {
  if (sessionId) {
    const stored = cfg.readSessionModeRaw(stateDir, sessionId);
    return (!stored || stored === 'off') ? null : stored;
  }
  return cfg.resolveActiveMode(stateDir, null);
}

// Prefer the pinned skill copy bundled one level above hooks/ (avoids any
// leaked CLAUDE_PLUGIN_ROOT), then fall back to caveman-config's candidates
// and fallback ruleset.
function loadSkillBody(mode) {
  const id = cfg.canonicalMode(mode);
  if (!id || INDEPENDENT_MODES.has(id) || id === 'off') return null;
  try {
    return fs.readFileSync(path.join(__dirname, '..', 'skills', id, 'SKILL.md'), 'utf8')
      .replace(/^---[\s\S]*?---\s*/, '');
  } catch (e) {
    return cfg.loadRuleset(id, __dirname) || cfg.fallbackRuleset(id, __dirname);
  }
}

function buildRuleset(mode, includeSwitchLine) {
  const body = loadSkillBody(mode);
  if (!body) return null;
  return cfg.rulesetBanner(mode) + '\n\n' + body.trimEnd()
    + (includeSwitchLine ? '\n\n' + SWITCH_LINE : '');
}

function reinforcementForMode(mode) {
  return 'CAVEMAN MODE ACTIVE (' + mode + '). ' + cfg.thesisLine(mode, __dirname) +
    ' Answer only what was asked: no unrequested background, lists, examples,' +
    ' walkthroughs, or follow-up offers; give code, steps, or warnings when the' +
    ' task needs them. Security warnings, irreversible actions, multi-step order:' +
    ' normal prose. Technical terms, code, commands, paths, and errors stay exact.';
}

function unwrapUserRequest(text) {
  let raw = String(text || '');
  const outer = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (outer) raw = outer[1];
  // T3 Code / ACP sessions nest host instructions ahead of <user_request>.
  if (/<t3_code_instructions>/i.test(raw)) {
    const inner = raw.match(/<user_request>\s*([\s\S]*?)\s*<\/user_request>/);
    if (inner) raw = inner[1];
  }
  return raw.trim();
}

function readTranscriptTail(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.allocUnsafe(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    if (start > 0) {
      const trimmed = text.trimEnd();
      const nl = trimmed.indexOf('\n');
      if (nl === -1) return null;
      return trimmed.slice(nl + 1);
    }
    return text;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function extractAntigravityPrompt(data) {
  if (typeof data.invocationNum === 'number' && data.invocationNum > 0) {
    return { fresh: false, prompt: '' };
  }
  if (data.transcriptPath) {
    try {
      const tail = readTranscriptTail(data.transcriptPath);
      if (tail === null) return { fresh: false, prompt: '' };
      const lines = tail.trim().split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]) continue;
        let step;
        try { step = JSON.parse(lines[i]); } catch (e) { continue; }
        // Ignore hook-injected steps and server-restart notices so only
        // PLANNER_RESPONSE / tool output ends the fresh-turn scan.
        if (step.type === 'SYSTEM_MESSAGE') continue;
        if (step.type === 'USER_INPUT') {
          return { fresh: true, prompt: unwrapUserRequest(step.content) };
        }
        return { fresh: false, prompt: '' };
      }
    } catch (e) {
      // Unreadable transcript: fall back to lastUserInput below.
    }
  }
  if (typeof data.lastUserInput === 'string' && data.lastUserInput.trim()) {
    return { fresh: true, prompt: unwrapUserRequest(data.lastUserInput) };
  }
  return { fresh: false, prompt: '' };
}

function writeJson(obj) {
  try {
    process.stdout.write(JSON.stringify(obj));
  } catch (e) {
    // Silent fail — stdout closed/EPIPE must not surface as a hook failure.
  }
}

function writeInjectSteps(context) {
  writeJson(context ? { injectSteps: [{ systemMessage: { systemMessage: context } }] } : {});
}

function writePreToolUse(overwrite) {
  writeJson(overwrite ? { decision: 'allow', overwrite } : { decision: 'allow' });
}

function parsePayload(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (e) {
    return {};
  }
}

function handleSessionStart(data, timedOut) {
  const stateDir = resolveStateDir();
  const workspaceDir = resolveWorkspaceDir(data);
  const { sessionId, rootId } = resolveSessionIds(data);
  const source = typeof data.source === 'string'
    ? data.source
    : (timedOut ? 'unknown' : 'startup');

  const inheritFromRoot = () => {
    if (!rootId || rootId === sessionId) return null;
    const parentRaw = cfg.readSessionModeRaw(stateDir, rootId);
    if (!parentRaw || !cfg.VALID_MODES.includes(parentRaw)) return null;
    return INDEPENDENT_MODES.has(parentRaw) ? 'off' : parentRaw;
  };

  let mode;
  if (RESET_SOURCES.has(source)) {
    cfg.gcSessionStore(stateDir);
    mode = inheritFromRoot() || cfg.getDefaultMode(workspaceDir);
  } else {
    const stored = sessionId ? cfg.readSessionModeRaw(stateDir, sessionId) : null;
    if (stored && cfg.VALID_MODES.includes(stored)) {
      mode = stored;
    } else {
      mode = inheritFromRoot() || cfg.getDefaultMode(workspaceDir);
    }
  }

  if (mode === 'off' || mode === 'manual') {
    cfg.recordModeChange(stateDir, null, sessionId);
    cfg.writeSessionMode(stateDir, sessionId, null);
    writeInjectSteps('');
    return;
  }

  cfg.recordModeChange(stateDir, mode, sessionId);
  cfg.writeSessionMode(stateDir, sessionId, mode);

  if (INDEPENDENT_MODES.has(mode)) {
    writeInjectSteps('CAVEMAN MODE ACTIVE — mode: ' + mode + '. Behavior defined by /caveman-' + mode + ' skill.');
    return;
  }
  writeInjectSteps(buildRuleset(mode, true));
}

function handlePreInvocation(data) {
  const { fresh, prompt: rawPrompt } = extractAntigravityPrompt(data);
  if (!fresh || !rawPrompt) {
    writeInjectSteps('');
    return;
  }

  const stateDir = resolveStateDir();
  const workspaceDir = resolveWorkspaceDir(data);
  const { sessionId } = resolveSessionIds(data);
  const normalized = rawPrompt.toLowerCase().replace(/\s+/g, ' ');

  // Antigravity stores transcripts outside Claude Code's JSONL layout.
  if (/^\/caveman(?::caveman)?-stats(?:\s+(.*))?$/.test(normalized)) {
    writeInjectSteps(
      'Print this verbatim without changing mode:\n\n'
      + 'Antigravity CLI: caveman-stats does not read Antigravity transcripts yet.\n'
      + 'Caveman savings: unknown.'
    );
    return;
  }

  const change = parseModeChange(rawPrompt, {
    getDefaultMode: () => cfg.getDefaultMode(workspaceDir),
  });

  if (change && change.action === 'status') {
    const active = readActiveMode(stateDir, sessionId);
    writeInjectSteps('Report this status verbatim without changing mode: Caveman mode: ' + (active || 'off'));
    return;
  }

  let notice = null;
  if (change && change.action === 'unresolved') {
    if (change.independentMode) {
      notice = 'Tell the user ' + change.independentMode + ' mode is set with its own command, '
        + '/caveman-' + change.independentMode + ', not /caveman ' + change.independentMode
        + '. The mode is unchanged.';
    } else {
      notice = 'Tell the user their /caveman argument was not recognized and the mode is '
        + 'unchanged. Modes: /caveman, /ultracave, /megacave. Use /caveman off to deactivate.';
    }
  }

  const modeBeforeChange = (change && (change.action === 'set' || change.action === 'clear'))
    ? readActiveMode(stateDir, sessionId)
    : null;

  let setIndependentThisTurn = false;
  let switchedToMode = null;
  let switchedOff = false;

  if (change && change.action === 'set') {
    const mode = change.mode;
    if (INDEPENDENT_MODES.has(mode)) {
      if (modeBeforeChange && !INDEPENDENT_MODES.has(modeBeforeChange)) {
        cfg.writeSessionPrev(stateDir, sessionId, modeBeforeChange);
      } else if (!modeBeforeChange) {
        cfg.writeSessionPrev(stateDir, sessionId, 'off');
      }
      setIndependentThisTurn = true;
    } else if (mode !== modeBeforeChange) {
      switchedToMode = mode;
    }
    cfg.recordModeChange(stateDir, mode, sessionId);
    cfg.writeSessionMode(stateDir, sessionId, mode);
  } else if (change && change.action === 'clear') {
    switchedOff = modeBeforeChange !== null;
    cfg.recordModeChange(stateDir, null, sessionId);
    cfg.writeSessionMode(stateDir, sessionId, null);
    cfg.clearSessionPrev(stateDir, sessionId);
  }

  let activeMode = readActiveMode(stateDir, sessionId);

  if (activeMode && INDEPENDENT_MODES.has(activeMode) && !setIndependentThisTurn) {
    const prev = cfg.readSessionPrev(stateDir, sessionId);
    cfg.clearSessionPrev(stateDir, sessionId);
    if (prev && !INDEPENDENT_MODES.has(prev) && prev !== 'off') {
      cfg.recordModeChange(stateDir, prev, sessionId);
      cfg.writeSessionMode(stateDir, sessionId, prev);
      activeMode = prev;
    } else {
      cfg.recordModeChange(stateDir, null, sessionId);
      cfg.writeSessionMode(stateDir, sessionId, null);
      activeMode = null;
    }
  }

  const prose = !!activeMode && !INDEPENDENT_MODES.has(activeMode)
    && cfg.getDefaultMode(workspaceDir) !== 'off';
  const reinforce = prose && cfg.getReinforce(workspaceDir)
    ? reinforcementForMode(activeMode)
    : null;
  const ruleset = (switchedToMode && prose) ? buildRuleset(switchedToMode, false) : null;
  const offNote = switchedOff
    ? 'Caveman mode is now off. Return to normal prose for this and following replies.'
    : null;

  writeInjectSteps([notice, offNote, ruleset, reinforce].filter(Boolean).join('\n\n'));
}

function handlePreToolUse(data) {
  const stateDir = resolveStateDir();
  const workspaceDir = resolveWorkspaceDir(data);
  const { sessionId } = resolveSessionIds(data);
  const mode = readActiveMode(stateDir, sessionId);

  if (!mode || INDEPENDENT_MODES.has(mode) || cfg.getDefaultMode(workspaceDir) === 'off') {
    writePreToolUse(null);
    return;
  }

  // Antigravity /swarm worker sessions skip SessionStart hooks; append the
  // active ruleset to fresh worker briefs via PreToolUse overwrite.
  const call = (data && data.toolCall) || {};
  const args = (call.args && typeof call.args === 'object') ? call.args : {};
  const name = String(args.name || '').trim();
  const brief = typeof args.brief === 'string' ? args.brief : '';
  const shouldInject = (!call.name || call.name === 'swarm')
    && args.action === 'add'
    && brief.trim() !== ''
    && !(typeof args.fork === 'string' && args.fork.trim())
    && !BOOKKEEPING_WORKER_RE.test(name)
    && !brief.includes('CAVEMAN MODE ACTIVE');

  if (!shouldInject) {
    writePreToolUse(null);
    return;
  }

  const ruleset = buildRuleset(mode, false);
  writePreToolUse(ruleset ? { brief: brief + '\n\n' + ruleset } : null);
}

function dispatch(raw, timedOut) {
  const event = process.argv[2];
  try {
    const data = parsePayload(raw);
    if (event === 'session-start') handleSessionStart(data, timedOut);
    else if (event === 'pre-invocation') handlePreInvocation(data);
    else if (event === 'pre-tool-use') handlePreToolUse(data);
    else writeJson({});
  } catch (e) {
    if (event === 'pre-tool-use') writePreToolUse(null);
    else writeJson({});
  }
}

process.stdout.on('error', () => process.exit(0));
process.stderr.on('error', () => {});

if (process.stdin.isTTY) {
  dispatch('', false);
} else {
  let input = '';
  let done = false;
  const finish = (timedOut) => {
    if (done) return;
    done = true;
    clearTimeout(watchdog);
    try { process.stdin.pause(); } catch (e) {}
    try { process.stdin.unref(); } catch (e) {}
    dispatch(input, timedOut === true);
  };
  const watchdog = setTimeout(() => finish(true), PAYLOAD_WATCHDOG_MS);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    input += chunk;
    try { JSON.parse(input.replace(/^\uFEFF/, '')); } catch (e) { return; }
    finish(false);
  });
  process.stdin.on('error', () => finish(true));
  process.stdin.on('end', () => finish(false));
}
