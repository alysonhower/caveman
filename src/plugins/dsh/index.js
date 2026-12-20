/**
 * Caveman lifecycle hook plugin for DeepSeek Harness (Cordis).
 *
 * Bridges three native DSH lifecycle seams directly to Caveman's config and
 * command parser in-process (no shell spawn or PATH dependency):
 *
 *  - `agent/created`  -> SessionStart (inject active default or resumed mode)
 *  - `agent/pre-step` -> UserPromptSubmit (/caveman*, one-shot, reinforce, off)
 *  - `subagent/start` -> SubagentStart (inject active ruleset into child agents)
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'caveman-dsh-hook';
export const inject = [];

const MAX_SESSIONS = 256;
const RESET_SOURCES = new Set(['startup', 'clear']);
const SWITCH_LINE = 'Switch: /caveman, /ultracave, /megacave. Off: "stop caveman" or "normal mode".';
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function loadCavemanModules() {
  const hookDirs = [join(PLUGIN_DIR, 'hooks'), join(PLUGIN_DIR, '..', '..', 'hooks')];
  const hooksDir = hookDirs.find((dir) => existsSync(join(dir, 'caveman-config.js')));
  if (!hooksDir) {
    throw new Error('caveman-dsh-hook: caveman-config.js not found beside plugin');
  }
  const cfg = require(join(hooksDir, 'caveman-config.js'));
  const parse = require(join(hooksDir, 'caveman-parse.js'));
  return { cfg, parse, hooksDir };
}

function loadSkillBody(cfg, hooksDir, mode, independentModes) {
  const id = cfg.canonicalMode(mode);
  if (!id || independentModes.has(id) || id === 'off') return null;
  const candidates = [
    join(PLUGIN_DIR, 'rules', id, 'SKILL.md'),
    join(PLUGIN_DIR, 'skills', id, 'SKILL.md'),
    ...(id === 'caveman'
      ? [join(PLUGIN_DIR, '..', 'SKILL.md'), join(PLUGIN_DIR, '..', '..', 'caveman', 'SKILL.md')]
      : [join(PLUGIN_DIR, '..', '..', id, 'SKILL.md')]),
    join(PLUGIN_DIR, '..', '..', '..', 'skills', id, 'SKILL.md'),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      return readFileSync(file, 'utf8').replace(/^---[\s\S]*?---\s*/, '');
    } catch {
      // Fall through to next candidate.
    }
  }
  return cfg.loadRuleset(id, hooksDir) || cfg.fallbackRuleset(id, hooksDir);
}

function buildRuleset(cfg, hooksDir, mode, independentModes, includeSwitchLine) {
  const body = loadSkillBody(cfg, hooksDir, mode, independentModes);
  if (!body) return null;
  return cfg.rulesetBanner(mode) + '\n\n' + body.trimEnd()
    + (includeSwitchLine ? '\n\n' + SWITCH_LINE : '');
}

function reinforcementForMode(cfg, hooksDir, mode) {
  return 'CAVEMAN MODE ACTIVE (' + mode + '). ' + cfg.thesisLine(mode, hooksDir) +
    ' Answer only what was asked: no unrequested background, lists, examples,' +
    ' walkthroughs, or follow-up offers; give code, steps, or warnings when the' +
    ' task needs them. Security warnings, irreversible actions, multi-step order:' +
    ' normal prose. Technical terms, code, commands, paths, and errors stay exact.';
}

function modelMessage(text) {
  return {
    role: 'user',
    id: randomUUID(),
    source: { kind: `plugin:${name}`, plugin: name, form: 'advisory' },
    content: [{ type: 'text', text }],
  };
}

function sessionIdOf(agent) {
  const id = agent?.session?.id;
  return id === undefined || id === null ? '' : String(id);
}

function cwdOf(ctx, agent) {
  try {
    const service = ctx.get?.('workingDirectory', false);
    const current = service?.get?.(agent?.session);
    if (typeof current === 'string' && current) return current;
  } catch {
    // Fall through to session header.
  }
  const cwd = agent?.session?.header?.cwd;
  return typeof cwd === 'string' && cwd ? cwd : process.cwd();
}

function extractPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const parts = [];
  for (const msg of messages) {
    if (!msg || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
  }
  return parts.join('\n').trim();
}

function remember(map, key, value) {
  if (!key) return;
  map.set(key, value);
  if (map.size > MAX_SESSIONS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function apply(ctx, pluginConfig = {}) {
  if (pluginConfig.enabled === false) return;

  const { cfg, parse, hooksDir } = loadCavemanModules();
  const { parseModeChange, INDEPENDENT_MODES } = parse;

  /** sessionId -> active mode string or 'off' */
  const sessions = new Map();
  /** sessionId -> previous non-independent mode before a one-shot command */
  const prevModes = new Map();
  let lastActiveMode = null;

  const setSessionMode = (sessionId, mode) => {
    const stored = mode && mode !== 'off' ? mode : 'off';
    remember(sessions, sessionId, stored);
    lastActiveMode = stored !== 'off' ? stored : null;
  };

  const getActiveMode = (sessionId) => {
    const mode = sessions.get(sessionId);
    return !mode || mode === 'off' ? null : mode;
  };

  ctx.on('agent/created', async ({ agent, source } = {}) => {
    try {
      const sessionId = sessionIdOf(agent);
      const cwd = cwdOf(ctx, agent);
      const src = typeof source === 'string' ? source : 'startup';
      const existing = sessions.get(sessionId);
      const mode = (!RESET_SOURCES.has(src) && existing)
        ? existing
        : cfg.getDefaultMode(cwd);

      if (!mode || mode === 'off' || mode === 'manual') {
        setSessionMode(sessionId, 'off');
        return;
      }

      setSessionMode(sessionId, mode);
      const text = INDEPENDENT_MODES.has(mode)
        ? 'CAVEMAN MODE ACTIVE — mode: ' + mode + '. Behavior defined by /caveman-' + mode + ' skill.'
        : buildRuleset(cfg, hooksDir, mode, INDEPENDENT_MODES, true);
      if (text && typeof agent?.inject === 'function') {
        agent.inject(modelMessage(text));
      }
    } catch {
      // Never block session creation.
    }
  });

  ctx.on('agent/pre-step', async ({ agent, messages } = {}, next) => {
    let forwarded = false;
    const pass = () => {
      forwarded = true;
      return next();
    };
    try {
      if (!Array.isArray(messages) || messages.length === 0) return pass();
      const rawPrompt = extractPrompt(messages);
      if (!rawPrompt) return pass();

      const sessionId = sessionIdOf(agent);
      const cwd = cwdOf(ctx, agent);
      const change = parseModeChange(rawPrompt, {
        getDefaultMode: () => cfg.getDefaultMode(cwd),
      });

      if (change && change.action === 'status') {
        const active = getActiveMode(sessionId);
        const text = 'Report this status verbatim without changing mode: Caveman mode: ' + (active || 'off');
        forwarded = true;
        const downstream = await next();
        if (!downstream || downstream.kind !== 'enter') return downstream;
        return { ...downstream, messages: [...(downstream.messages ?? []), modelMessage(text)] };
      }

      let notice = null;
      if (change && change.action === 'unresolved') {
        notice = change.independentMode
          ? 'Tell the user ' + change.independentMode + ' mode is set with its own command, /caveman-'
            + change.independentMode + ', not /caveman ' + change.independentMode + '. The mode is unchanged.'
          : 'Tell the user their /caveman argument was not recognized and the mode is unchanged. '
            + 'Modes: /caveman, /ultracave, /megacave. Use /caveman off to deactivate.';
      }

      const modeBefore = (change && (change.action === 'set' || change.action === 'clear'))
        ? getActiveMode(sessionId)
        : null;

      let setIndependentThisTurn = false;
      let switchedToMode = null;
      let switchedOff = false;

      if (change && change.action === 'set') {
        const mode = change.mode;
        if (INDEPENDENT_MODES.has(mode)) {
          remember(prevModes, sessionId, (modeBefore && !INDEPENDENT_MODES.has(modeBefore)) ? modeBefore : 'off');
          setIndependentThisTurn = true;
        } else if (mode !== modeBefore) {
          switchedToMode = mode;
        }
        setSessionMode(sessionId, mode);
      } else if (change && change.action === 'clear') {
        switchedOff = modeBefore !== null;
        setSessionMode(sessionId, 'off');
        prevModes.delete(sessionId);
      }

      let activeMode = getActiveMode(sessionId);
      if (activeMode && INDEPENDENT_MODES.has(activeMode) && !setIndependentThisTurn) {
        const prev = prevModes.get(sessionId);
        prevModes.delete(sessionId);
        if (prev && !INDEPENDENT_MODES.has(prev) && prev !== 'off') {
          setSessionMode(sessionId, prev);
          activeMode = prev;
        } else {
          setSessionMode(sessionId, 'off');
          activeMode = null;
        }
      }

      const prose = !!activeMode && !INDEPENDENT_MODES.has(activeMode) && cfg.getDefaultMode(cwd) !== 'off';
      const reinforce = prose && cfg.getReinforce(cwd)
        ? reinforcementForMode(cfg, hooksDir, activeMode)
        : null;
      const ruleset = (switchedToMode && prose)
        ? buildRuleset(cfg, hooksDir, switchedToMode, INDEPENDENT_MODES, false)
        : null;
      const offNote = switchedOff
        ? 'Caveman mode is now off. Return to normal prose for this and following replies.'
        : null;

      const reply = [notice, offNote, ruleset, reinforce].filter(Boolean).join('\n\n');
      if (!reply) return pass();

      forwarded = true;
      const downstream = await next();
      if (!downstream || downstream.kind !== 'enter') return downstream;
      return {
        ...downstream,
        messages: [...(downstream.messages ?? []), modelMessage(reply)],
      };
    } catch {
      return forwarded ? { kind: 'enter', messages: messages ?? [] } : pass();
    }
  });

  ctx.on('subagent/start', (info) => {
    try {
      const parentId = info?.parentId ? String(info.parentId) : '';
      const child = ctx.get?.('agents', false)?.get?.(info?.id);
      if (!child || typeof child.inject !== 'function') return;
      const cwd = cwdOf(ctx, child);
      const mode = (parentId && getActiveMode(parentId)) || lastActiveMode || cfg.getDefaultMode(cwd);
      if (!mode || mode === 'off' || mode === 'manual' || INDEPENDENT_MODES.has(mode)) return;
      const text = buildRuleset(cfg, hooksDir, mode, INDEPENDENT_MODES, false);
      if (text) child.inject(modelMessage(text));
    } catch {
      // Never block subagent creation.
    }
  });
}
