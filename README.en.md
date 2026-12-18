# dsh-ponytail

Ponytail for the coding assistant (DSH) — **lazy senior dev mode**: the smallest
change that fully solves a code task.

Ported from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) 5.4.0 (MIT).

## What it does

On a turn that looks like code work, the plugin appends one short ruleset to the
step: the 7-rung YAGNI ladder, the never-cut safety boundary, and the wording of
the active intensity level. Questions, summaries and research are left alone.

The ruleset rides a **user message**, not the system prompt. Switching level
therefore appends to history instead of rewriting the system message, so the
KV-cache prefix survives every `/ponytail` switch.

It is injected **once per level**, and only when a previous notice is no longer
visible in the session surface — so a long session pays for it once, and a
compaction that removes it brings it back on the next code turn.

### What counts as a request

The code gate reads only messages that carry an actual request:

| Source kind | Treated as | Why |
|---|---|---|
| `user` | a request | a human turn in the composer |
| `agent-message` | a request | the task a parent hands a subagent |
| `agent-instructions` | context | AGENTS.md / workspace rules |
| `skill-catalog` | context | the skill list — full of words like "code" and "review" |
| `skill-invocation` | context | a loaded skill body |
| `ponytail` | context | ponytail's own notices |

Reading an injected message as the request would make every turn look like code
work, so the list is an explicit allowlist rather than a "anything but mine"
filter.

## Commands

| Command | What it does |
|---|---|
| `/ponytail` | Turn ponytail on at the default level, or report the current level. |
| `/ponytail lite\|full\|ultra` | Set the level for this session. |
| `/ponytail off` | Turn it off. `stop ponytail` / `normal mode` / `停止 ponytail` as a whole message do the same. |
| `/ponytail status` | Report level, origin (session vs default) and scope. |
| `/ponytail-review` | Review the current change: bugs, security, load, tests, speed, what to cut. |
| `/ponytail-audit` | The same review for the whole repo. |
| `/ponytail-debt` | Collect deferred `shortcut:` comments into a ledger. |
| `/ponytail-gain` | Upstream benchmark scoreboard. |
| `/ponytail-help` | Reference card. |
| `/ponytail-task-to-pr` | Take a task to a reviewed GitHub PR. Needs the `gh` CLI, signed in. |

Every entry above is registered both as a DSH **skill** and as a **command**, so
it appears in the composer palette. Running a command steers a real user message,
so the turn actually happens.

`ponytail-task-to-pr` is registered with `modelInvocable: false` — it pushes
branches and posts on GitHub, so only a human may start it. That matches
upstream's `disable-model-invocation: true`.

## Skills

`ponytail`, `ponytail-review`, `ponytail-audit`, `ponytail-debt`, `ponytail-gain`,
`ponytail-help`, `ponytail-task-to-pr` — registered through
`ctx.skills.register()`, no directory or path configuration needed.

## Configuration

The three options have defaults baked into the plugin's own `cordis.patch.yml`:

```yaml
- insert:
    - id: ponytail
      name: dsh-ponytail
      config:
        defaultMode: full    # off | lite | full | ultra
        codeOnly: true       # only inject on code turns
        autoActivate: true   # false = start off, arm with /ponytail
```

| Field | Default | Meaning |
|---|---|---|
| `defaultMode` | `full` | Level a new session starts at. `off` disables ponytail until `/ponytail`. |
| `codeOnly` | `true` | Inject only on turns that look like code work. `false` injects every turn. |
| `autoActivate` | `true` | Start enabled in a new session. |

Change the default level from the composer:

```
/ponytail default lite
```

It writes `ponytail-config.json` in the DSH profile, so it survives restarts.
The current session is unchanged; `/ponytail lite` switches it now.

**Sidebar panel** — the plugin ships a browser half (`client.js`): open the
Ponytail panel in the sidebar to edit all three options with buttons and
checkboxes. It reads and writes the same `ponytail-config.json` through
`/api/dsh-ponytail`.

## How the schema is loaded

DSH core packages live inside `resources/app.asar` and the profile's
`node_modules/@deepseek-ai` directory is empty, so a bare
`import '@deepseek-ai/schemastery'` fails from a profile plugin. The module file
itself *is* importable at runtime, so `schema.js` resolves it from
`process.resourcesPath` (falling back to `process.execPath`, then to a bare
specifier for a source checkout) and builds a real `Config` schema from that
exact module instance.

If no copy can be found, `Config` is `undefined`: the plugin still loads and its
options are read straight from the patch row, only without a Settings form.

## Install

```bash
cd ~/.dsh/profiles/desktop
pnpm add link:C:/Users/Yinguan/Desktop/dsh-ponytail
```

then add `dsh-ponytail` to `dsh.profile.bundles` in the profile `package.json`.
The bundle's own `cordis.patch.yml` inserts the row.

## Uninstall

1. Remove `"dsh-ponytail"` from `dsh.profile.bundles`.
2. `pnpm remove dsh-ponytail` in the profile directory.
3. Delete `ponytail-sessions.json` from the profile directory.

The plugin writes nothing outside the DSH profile and installs no global files.

## Files

| File | Purpose |
|---|---|
| `index.js` | Cordis plugin entry: skills, commands, pre-step injection. |
| `rules.js` | Level table, ladder text, deactivation phrases, code-work gate. |
| `skills.js` | The seven skill bodies, migrated from upstream `SKILL.md`. |
| `state.js` | Per-session level state and its atomic persistence. |
| `storage.js` | Shared atomic JSON writes for preferences and session state. |
| `schema.js` | Loads the host's `schemastery` and builds the `Config` schema. |
| `tools/smoke.mjs` | 51 checks over registration, grammar, injection and persistence (plain Node). |
| `tools/probe-host.mjs` | 8 checks that need the packaged runtime: schema bridge and Settings fields. |

## Checks

```bash
node --check index.js && node --check rules.js && node --check skills.js \
  && node --check state.js && node --check schema.js
node tools/smoke.mjs

# schema + Settings fields, inside the real runtime
$env:ELECTRON_RUN_AS_NODE = '1'
& "D:\Program Files\DeepSeek Harness\DeepSeek Harness.exe" --expose-internals tools/probe-host.mjs
```

## License

MIT. The Ponytail rules, skill texts and level design are Dietrich Gebert's work
upstream; this port keeps the MIT licence and only rewrites host-specific
instructions for DSH.
