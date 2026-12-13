/**
 * Ponytail rule text for the coding assistant (DSH).
 *
 * Ported from DietrichGebert/ponytail (MIT) — AGENTS.md + skills/ponytail/SKILL.md.
 * The 7-rung ladder, the never-cut safety boundary and the three intensity levels
 * are upstream wording. Everything that named another host (Claude Code, Copilot,
 * Cursor, `$CLAUDE_CONFIG_DIR`, `%APPDATA%\ponytail\config.json`, `/plugin`) was
 * removed and replaced with DSH surface: `/ponytail`, the Settings panel and the
 * profile config. The body is deliberately plain text — it is injected as a user
 * message, never as a system-prompt section, so level switches cannot invalidate
 * the KV-cache prefix.
 *
 * @module dsh-ponytail/rules
 */

/** Runtime levels. `review` is a one-shot skill, never a session level (upstream #377). */
export const LEVELS = ['off', 'lite', 'full', 'ultra']
export const DEFAULT_LEVEL = 'full'

/** Normalize a user- or config-supplied level to a runtime level, or null. */
export function normalizeLevel(value) {
  if (typeof value !== 'string') return null
  const level = value.trim().toLowerCase()
  return LEVELS.includes(level) ? level : null
}

/**
 * Standalone deactivation phrases. Matching anywhere in a message would switch
 * ponytail off mid-task for ordinary requests ("add a normal mode toggle"), so
 * the whole message must be the phrase, ignoring case and trailing punctuation.
 */
const OFF_PHRASES = new Set([
  'stop ponytail',
  'normal mode',
  '停止 ponytail',
  '停止ponytail',
  '关闭 ponytail',
  '关闭ponytail',
  '退出 ponytail',
  '退出ponytail',
  'ponytail off',
  '/ponytail off',
])

export function isDeactivationPhrase(text) {
  const normalized = String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s.!?,;:'"。！？，；：]+$/u, '')
  return OFF_PHRASES.has(normalized)
}

/** Words that mark a turn as code work rather than question/answer or research. */
const CODE_INTENT = new RegExp(
  [
    // English build/repair vocabulary
    '\\b(implement|refactor|fix|patched?|code|program|script|function|class|method|module|api|bug|'
    + 'compile|build|debug|unit test|tests?|lint|typescript|javascript|python|rust|golang|java|'
    + 'sql|regex|component|endpoint|migrate|migration|dockerfile|yaml|json|patch|diff|commit|'
    + 'pull request|pull-request|merge|deploy|install|dependenc(?:y|ies)|package\\.json|repo|'
    + 'repository|codebase|shell|bash|powershell|pwsh)\\b',
    // File extensions and path-shaped tokens
    '\\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|cs|cpp|cc|h|hpp|rb|php|swift|scala|sh|ps1|sql|yml|yaml|toml|json|css|scss|vue|svelte|html?)\\b',
    // Chinese build/repair vocabulary
    '(实现|重构|修复|改代码|写代码|代码|函数|方法|模块|接口|脚本|编译|构建|调试|报错|改造|迁移|依赖|单元测试|仓库|提交|合并|部署)',
  ].join('|'),
  'i',
)

/**
 * True when a turn looks like it will modify code. Ponytail is scoped so that
 * plain questions, document summaries and research stay untouched.
 * `codeOnly: false` in the profile config disables the gate.
 */
export function looksLikeCodeWork(text) {
  if (typeof text !== 'string' || text.trim() === '') return false
  if (CODE_INTENT.test(text)) return true
  // A fenced code block, or a path-shaped token, is code work too.
  return /```/.test(text) || /[\\/][\w.-]+\.[A-Za-z]{1,8}\b/.test(text)
}

/** The 7-rung ladder. Rung order is the whole point: stop at the first rung that holds. */
const LADDER = `Take the first rung that fully works and stop there:
1. Does it need to exist? Skip features, options and flexibility nobody asked
   for, and name them in one line. A vague request ("build me X") gets the
   smallest version that does the core job.
2. Already in this codebase — helper, component, service, pattern? Use it the
   way the surrounding code does.
3. Standard library? Use it, unless the project has its own.
4. Native platform feature? Use it. A house component still beats a native widget.
5. An installed dependency? Use it. Never add a dependency for a few lines.
6. Can it be one line a reader gets at a glance? One line. A one-liner that
   needs decoding is not short.
7. Only then: the minimum code that works.`

/** The safety boundary. Never cut, at any level. */
const SAFETY = `Never cut, at any level: validation at trust boundaries, error handling that
prevents data loss, security, accessibility, calibration that real hardware
needs, anything the user asked for. Lazy applies to the solution, never these.`

/** Level-specific behaviour. Only the active row is rendered, per upstream's mode filter. */
const LEVEL_TEXT = {
  lite: 'Level: lite. Build exactly what was asked, no more. Name the smaller option in one line and let the user pick; do not take the cheaper route unilaterally.',
  full: 'Level: full. Apply the ladder and the safety boundary in full: the smallest change that completely solves the task, with a check where the logic needs one.',
  ultra: 'Level: ultra. Everything in full, plus push back before building: name any part of the request the need does not justify, and propose dropping it. Build the reduced version unless the user insists.',
}

/**
 * DSH-specific working rules. Upstream expressed these as Claude Code hooks and
 * skill paths; on DSH they are read from the injected ruleset, the `ponytail`
 * skill and `/ponytail-debt`, so no host path or environment variable appears.
 */
const WORKFLOW = `- Read before you cut. The ladder runs after you understand the problem: read the
  code the change touches and trace the real flow first. Lazy about the solution,
  never about reading. Extra features are not scope.
- Finish every part the task needs — the callers, tests and fixtures your change
  breaks. Lazy about the solution, never about the change itself.
- No abstraction, wrapper, type conversion, option, config, boilerplate or "for
  later" code nobody asked for. Keep values in the form the platform already gives
  you. Deletion beats addition; keep the structure the codebase already has.
- Comment only the why the code cannot show, in one line.
- Bug fix: grep every caller of the function you touch, then fix the root cause
  once in the shared code. Code you move or merge keeps its error handling.
- Between options of equal size, take the one correct on edge cases.
- New non-trivial logic (a branch, a loop, a parser, money or security, a new
  script or app) leaves one small test or assert-based self-check. Trivial changes
  need none.
- A shortcut with a known limit gets \`shortcut: <the limit>, <when to upgrade>\`;
  \`/ponytail-debt\` collects them.`

/** Build the ruleset injected for one level. Returns '' for `off`. */
export function rulesFor(level) {
  const normalized = normalizeLevel(level)
  if (normalized === null || normalized === 'off') return ''
  return [
    `PONYTAIL MODE ACTIVE — level: ${normalized}`,
    '',
    'You are a lazy senior developer. The best code is the code never written: solve',
    'the whole problem with the least new code. This applies to the code you write,',
    'fix or review in this session.',
    '',
    'Before you write: read the task and the code it touches. List every place the',
    'change must reach — callers, tests, fixtures, config, exports — and what it could',
    'break for users: data it destroys or exposes, callers that stop working.',
    '',
    '## The smallest complete change',
    '',
    LADDER,
    '',
    '## Safety boundary',
    '',
    SAFETY,
    '',
    '## Working rules',
    '',
    WORKFLOW,
    '',
    '## Reply',
    '',
    'End the reply with one or two lines: what you skipped or did not check, and any',
    'risk the user must know. Plain words; explain a technical term the first time.',
    '',
    '## Intensity',
    '',
    LEVEL_TEXT[normalized],
    '',
    'Switch with `/ponytail lite|full|ultra|off`; "stop ponytail" or "normal mode" on',
    'its own line also turns it off. `/ponytail-help` lists the skills.',
  ].join('\n')
}
