# Caveman hook for DeepSeek Harness

DeepSeek Harness has no external hook manifest, so Caveman ships as a native
DSH Cordis plugin bundle inside the `caveman` skill (`dsh-plugin/`).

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
2. Open **Plugins** in DeepSeek Harness, choose **Add plugin**, and select:
   - Global: `~/.dsh/skills/caveman/dsh-plugin` (or `$DSH_HOME/skills/caveman/dsh-plugin`)
   - Project: `<project>/.dsh/skills/caveman/dsh-plugin`
