# Caveman hook for DeepSeek Harness

DeepSeek Harness has no external hook manifest, so Caveman ships as a standalone
DSH Cordis plugin bundle under `~/.dsh/plugins/caveman/` (or `./.dsh/plugins/caveman/`
with `--project`), keeping DSH's `skills/` scanner free of duplicates while the
9 classic skills live once in `~/.agents/skills/` (or `./.agents/skills/`).

It hooks three native DSH lifecycle events:

- **`agent/created`** (`SessionStart`): resolves the default mode from
  `CAVEMAN_DEFAULT_MODE`, `.caveman.json` / `.caveman/config.json`, or
  `~/.config/caveman/config.json`, preserves live mode on compaction, and
  injects the active ruleset.
- **`agent/pre-step`** (`UserPromptSubmit`): tracks `/caveman`, `/ultracave`,
  `/megacave`, `/caveman off`, `/caveman status`, `"stop caveman"`, one-shot
  modes, and optional per-turn reinforcement.
- **`subagent/start`** (`SubagentStart`): injects the active Caveman ruleset
  into newly spawned subagents.

## Install

1. Install Caveman skills and the DSH plugin bundle:
   ```bash
   npx -y github:alysonhower/caveman install --providers=dsh --global --yes
   # or for the current project:
   npx -y github:alysonhower/caveman install --providers=dsh --project --yes
   ```
2. Activate the plugin bundle once per profile:
   - **CLI profiles (`web`, `acp`, etc.):**
     ```bash
     dsh plugin --profile web add ~/.dsh/plugins/caveman
     dsh plugin --profile acp add ~/.dsh/plugins/caveman
     ```
     *(Use `./.dsh/plugins/caveman` for a `--project` install.)*
   - **Electron Desktop app (`desktop` profile):** managed exclusively by the app UI — open **Plugins → Add plugin** and select:
     - Global: `~/.dsh/plugins/caveman` (or `$DSH_HOME/plugins/caveman`)
     - Project: `<project>/.dsh/plugins/caveman`
   Future `npx` updates rewrite the linked folder in place, so you do not need to re-add the plugin.
