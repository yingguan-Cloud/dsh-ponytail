/**
 * Ponytail for the coding assistant (DSH).
 *
 * Ported from DietrichGebert/ponytail 5.4.0 (MIT).
 *
 * Three decisions are load-bearing, so they are stated up front:
 *
 * 1. **The ruleset rides a user message, never the system prompt.** The upstream
 *    ruleset depends on the session level, and system-prompt sections are
 *    rewritten in place when their text changes — which invalidates the KV-cache
 *    prefix on every `/ponytail` switch. `dsh-agent-instructions` injects
 *    AGENTS.md the same way: append a user-role message at the step boundary.
 *    History stays append-only, so earlier cached prefixes survive.
 *
 * 2. **It is injected once per level, verified against history.** A notice that
 *    is still visible in the session surface is not re-sent, so no tokens are
 *    spent on a rule the model can already read. When compaction removes it, or
 *    the level changes, the next code turn injects again.
 *
 * 3. **It is gated to code turns.** A question, a summary or a research request
 *    gets nothing extra, and the gate is re-evaluated each turn.
 *
 * @module dsh-ponytail
 */

import { randomUUID } from 'node:crypto'

import { rulesFor, normalizeLevel, isDeactivationPhrase, looksLikeCodeWork, LEVELS, DEFAULT_LEVEL } from './rules.js'
import { SKILLS, SKILL_NAMES } from './skills.js'
import { createLevelBook, profileDir } from './state.js'
import { createPrefs } from './prefs.js'
import { Config, schemaSource } from './schema.js'

export { Config }

export const name = 'ponytail'

/** `commands` is optional: a headless or CLI-only host has no command registry. */
export const inject = ['skills']

const STATE_FILE = 'ponytail-sessions.json'
const PREFS_FILE = 'ponytail-config.json'
const PANEL_ROUTE = '/api/dsh-ponytail'
const SOURCE_KIND = 'ponytail'

/** Read a schema-resolved reference or a plain patch value. */
function valueOf(ref, fallback) {
  if (ref === undefined || ref === null) return fallback
  if (typeof ref.get === 'function') return ref.get()
  return ref
}

/** Read the patch row's config without trusting its shape. */
function readConfig(raw) {
  const config = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    defaultLevel: normalizeLevel(valueOf(config.defaultMode, DEFAULT_LEVEL)) ?? DEFAULT_LEVEL,
    autoActivate: valueOf(config.autoActivate, true) !== false,
    codeOnly: valueOf(config.codeOnly, true) !== false,
  }
}

/** Concatenate the text blocks of a message. */
function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      out += `${block.text}\n`
    }
  }
  return out
}

/** True when this message is a ponytail notice we injected earlier. */
function isOwnNotice(message) {
  return message?.source?.kind === SOURCE_KIND
}

/**
 * Source kinds that carry an actual request. `user` is a human turn in the
 * composer; `agent-message` is the task a parent hands a subagent
 * (`dsh-subagent/lib/index.js` builds it with `createAgentMessage`).
 *
 * Everything else in a step batch is injected context and must NOT be read as a
 * request: `agent-instructions` (AGENTS.md), `skill-catalog` (the skill list,
 * whose text is full of words like "code" and "review" and would defeat the
 * gate), `skill-invocation` (a loaded skill body) and ponytail's own notices.
 */
const INPUT_KINDS = new Set(['user', 'agent-message'])

/** The last real request in a batch, used for the code-work gate. */
function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    if (!INPUT_KINDS.has(message?.source?.kind)) continue
    const text = textOf(message).trim()
    if (text !== '') return text
  }
  return ''
}

/**
 * True when the newest ponytail notice still visible in history is active.
 * Scans the surface newest-first so compaction is detected and the next code
 * turn re-injects the ruleset.
 */
export function hasVisibleNotice(agent) {
  const session = agent?.session
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || typeof session?.eventAt !== 'function') return false
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const event = session.eventAt(nodes[index])
    if (event?.type !== 'user/message' || event.data?.source?.kind !== SOURCE_KIND) continue
    return !textOf(event.data).startsWith('PONYTAIL MODE OFF')
  }
  return false
}

/**
 * Build a user-role notice. `id` is required: the host's own factories mint a
 * branded id, and messages entering a step are compared by it.
 */
function notice(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND },
  }
}

const OFF_NOTICE = 'PONYTAIL MODE OFF — the ponytail rules no longer apply. '
  + 'Ignore the earlier "PONYTAIL MODE ACTIVE" instructions for the rest of this session.'

/**
 * Decide which notice the coming step should carry. Pure, so the pre-step hook
 * and the smoke test share exactly one implementation.
 *
 * @param {object} input
 * @param {string} input.level - the session's current level.
 * @param {string|undefined} input.emitted - the level last injected.
 * @param {boolean} input.visible - whether the newest visible notice is active.
 * @param {Array} input.messages - the batch entering this step.
 * @param {boolean} input.codeOnly - whether the code-work gate is on.
 * @returns the message to append, or `undefined` for none.
 */
export function composeNotice({ level, emitted, visible, messages, codeOnly }) {
  if (level === 'off') {
    // Tell the model to stop only while an active ruleset is still readable.
    return visible ? notice(OFF_NOTICE) : undefined
  }

  // A notice for this exact level is already readable: nothing to add.
  if (visible && emitted === level) return undefined
  if (codeOnly && !looksLikeCodeWork(lastUserText(messages))) return undefined

  const body = rulesFor(level)
  if (body === '') return undefined

  // Visible but a different level: supersede it. Otherwise inject fresh (first
  // use, or the old notice was compacted away).
  return visible
    ? notice(`PONYTAIL MODE CHANGED — the earlier ponytail instructions are superseded.\n\n${body}`)
    : notice(body)
}

/** One-line status shown after `/ponytail`. */
function statusText(level, isExplicit, defaultLevel) {
  if (level === 'off') {
    return isExplicit
      ? 'Ponytail off for this session. /ponytail turns it back on.'
      : `Ponytail off (default: ${defaultLevel}). /ponytail turns it on.`
  }
  const origin = isExplicit ? 'this session' : 'default'
  return `Ponytail ${level} (${origin}). Applies to code turns only; history stays append-only, so cached context is kept.`
}

/** One-line description of the report commands, shared by both surfaces. */
const REPORTS = [
  ['ponytail-review', 'Review the current change: bugs, security, load, tests, speed, what to cut'],
  ['ponytail-audit', 'Audit the whole repo: bugs, risk, scale, tests, speed, what to delete'],
  ['ponytail-debt', 'List deferred `shortcut:` comments as a debt ledger'],
  ['ponytail-gain', 'Show the upstream ponytail benchmark scoreboard'],
  ['ponytail-help', 'Reference card for ponytail levels, skills and configuration'],
  ['ponytail-task-to-pr', 'Turn a task into a reviewed GitHub PR (needs the gh CLI, signed in)'],
]

/**
 * Register ponytail on one DSH profile.
 *
 * @param ctx - Cordis context carrying `skills`, and optionally `commands`.
 * @param rawConfig - the patch row's config: schema refs when Config loaded, plain values otherwise.
 */
export function apply(ctx, rawConfig) {
  const config = readConfig(rawConfig)
  const prefs = createPrefs(profileFilePath(ctx, PREFS_FILE), {
    defaultMode: config.defaultLevel,
    codeOnly: config.codeOnly,
    autoActivate: config.autoActivate,
  })
  const book = createLevelBook(ctx, {
    file: profilePath(ctx),
    defaultLevel: config.defaultLevel,
    autoActivate: () => prefs.value().autoActivate,
  })

  // Start the stored-state read immediately and keep one promise, so the first
  // turn and a fast `/ponytail status` both wait for it instead of reading a
  // default that is about to be replaced.
  const ready = (() => {
    const pending = Promise.all([book.hydrate(), prefs.ready]).then(() => {
      const saved = prefs.value()
      if (saved.defaultMode !== config.defaultLevel) book.setDefault(saved.defaultMode)
    })
    return typeof pending?.catch === 'function' ? pending.catch(() => {}) : Promise.resolve()
  })()

  ctx.effect(function* registerState() {
    yield () => book.close()
    void ready
  }, 'ponytail persistent level state')

  for (const skill of SKILLS) {
    ctx.skills.register({
      name: skill.name,
      description: skill.description,
      whenToUse: skill.whenToUse,
      content: skill.content,
      source: `dsh-ponytail:${skill.name}`,
      invocation: skill.invocation ?? { modelInvocable: true, userInvocable: true },
    })
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['commands'], (commandCtx) => registerCommands(commandCtx, book, prefs, ready))
  }

  // The sidebar panel reads and writes the same preferences through one tiny
  // local JSON endpoint; the browser half lives in client.js.
  ctx.inject(['connection'], (connectionCtx) => {
    if (typeof connectionCtx.connection?.fetch?.register !== 'function') return
    connectionCtx.effect(() => connectionCtx.connection.fetch.register({
      path: PANEL_ROUTE,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: panelRequest(book, prefs, ready),
    }), `ponytail: ${PANEL_ROUTE}`)
  })

  // The injection point. This listener runs after every other pre-step listener
  // has produced its decision, so ponytail appends after claimed input instead
  // of competing with it for the head of the batch.
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision === undefined || decision.kind !== 'enter') return decision
    await ready
    const { agent, messages } = payload
    const session = agent?.session

    // Natural-language deactivation. Only a whole-message phrase counts, so
    // "add a normal mode toggle" is safe.
    if (isDeactivationPhrase(lastUserText(decision.messages))) {
      if (book.level(session) !== 'off') book.set(session, 'off')
    }

    const level = book.level(session)
    const visible = hasVisibleNotice(agent)

    // Turning off must also clear a notice still queued for a step that never ran.
    if (level === 'off') {
      for (const message of pendingOwn(agent)) agent.inbox.remove(message.id)
    }

    const desired = composeNotice({
      level,
      emitted: book.emitted(session),
      visible,
      messages: decision.messages,
      codeOnly: prefs.value().codeOnly,
    })
    if (desired === undefined) return decision

    book.markEmitted(session, level)
    return { ...decision, messages: [...decision.messages, desired] }
  })
}

/** Our own notices still queued for the next step, if the inbox is readable. */
function pendingOwn(agent) {
  const pending = agent?.inbox?.nextStep
  if (!Array.isArray(pending)) return []
  return pending.filter(isOwnNotice)
}

/** Absolute state-file path inside the DSH profile. */
function profilePath(ctx) {
  return profileFilePath(ctx, STATE_FILE)
}

/** Absolute path of any plugin-owned file inside the DSH profile. */
function profileFilePath(ctx, name) {
  return `${profileDir(ctx)}${process.platform === 'win32' ? '\\' : '/'}${name}`
}

/** JSON response for the sidebar panel endpoint. */
function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}

/**
 * One local endpoint for the sidebar panel.
 *
 * `GET /api/dsh-ponytail` reads the three options. `POST /api/dsh-ponytail`
 * with a JSON `{ field, value }` writes one. Mutations are POST-only so simple
 * cross-site GETs and link prefetch cannot change settings; JSON also forces a
 * CORS preflight which this endpoint never allows.
 */
function panelRequest(book, prefs, ready) {
  return async (request) => {
    try {
      await ready
      if (request.method === 'POST') {
        const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
        if (contentType !== 'application/json') return jsonResponse({ error: 'content-type must be application/json' }, 415)
        let body
        try {
          body = await request.json()
        } catch {
          return jsonResponse({ error: 'body must be valid JSON' }, 400)
        }
        const field = body?.field
        const value = body?.value
        if (field === 'defaultMode') {
          if (!LEVELS.includes(value)) return jsonResponse({ error: `unknown level "${value}"` }, 400)
          await prefs.update({ defaultMode: value })
          book.setDefault(value)
        } else if (field === 'codeOnly' || field === 'autoActivate') {
          if (typeof value !== 'boolean') return jsonResponse({ error: 'value must be a boolean' }, 400)
          await prefs.update({ [field]: value })
        } else {
          return jsonResponse({ error: `unknown field "${field}"` }, 400)
        }
      }
      return jsonResponse({ config: prefs.value(), levels: LEVELS, defaultLevel: book.defaultLevel() })
    } catch (error) {
      return jsonResponse({ error: String(error?.message || error) }, 400)
    }
  }
}

/** `/ponytail …` plus the report skills as explicit commands, when a UI exists. */
function registerCommands(commandCtx, book, prefs, ready) {
  commandCtx.commands.register({
    name: 'ponytail',
    description: 'Set the ponytail level for this session (off | lite | full | ultra) or the default for new sessions',
    input: { hint: '[off|lite|full|ultra|status|default <level>]' },
    handler: async ({ agent, rawInput }) => {
      // Commands may run before the first turn; wait for the stored copy so an
      // explicit level from an earlier run is not reported as the default.
      await ready
      const session = agent?.session
      const argument = String(rawInput ?? '').trim().toLowerCase()

      if (argument === 'status') {
        return { kind: 'success', text: statusText(book.level(session), book.isExplicit(session), book.defaultLevel()) }
      }

      if (argument === '') {
        // Bare `/ponytail` arms an off session and otherwise only reports.
        if (book.level(session) === 'off') {
          const target = book.defaultLevel() === 'off' ? 'full' : book.defaultLevel()
          book.set(session, target)
          return { kind: 'success', text: statusText(target, true, book.defaultLevel()) }
        }
        if (!book.isExplicit(session)) book.set(session, book.level(session))
        return { kind: 'success', text: statusText(book.level(session), book.isExplicit(session), book.defaultLevel()) }
      }

      const defaultMatch = /^default\s+(\S+)$/.exec(argument)
      if (defaultMatch !== null) {
        const level = normalizeLevel(defaultMatch[1])
        if (level === null) {
          return { kind: 'error', text: `Unknown level "${defaultMatch[1]}". Use one of: ${LEVELS.join(', ')}.` }
        }
        const current = book.level(session)
        try {
          await prefs.update({ defaultMode: level })
        } catch {
          return { kind: 'error', text: 'Could not save the default level. Check that the DSH profile is writable.' }
        }
        book.setDefault(level)
        return {
          kind: 'success',
          text: `Default for new sessions: ${level}. This session stays ${current}; `
            + `/ponytail ${level} switches it now.`,
        }
      }

      if (argument === 'default') {
        return {
          kind: 'error',
          text: `Usage: /ponytail default <${LEVELS.join('|')}>. Sets the level new sessions start at; `
            + 'this session is unchanged. The value persists across restarts.',
        }
      }

      const level = normalizeLevel(argument)
      if (level === null) {
        return { kind: 'error', text: `Unknown level "${argument}". Use one of: ${LEVELS.join(', ')}.` }
      }
      book.set(session, level)
      return { kind: 'success', text: statusText(level, true, book.defaultLevel()) }
    },
  })

  // The report skills are skills first; these commands give them a discovery
  // entry in the composer palette, which is what upstream's slash commands did.
  for (const [skill, description] of REPORTS) {
    commandCtx.commands.register({
      name: skill,
      description,
      input: { hint: '' },
      recordInput: false,
      handler: ({ agent, rawInput }) => {
        const trimmed = String(rawInput ?? '').trim()
        const text = `/${skill}${trimmed === '' ? '' : ` ${trimmed}`}`
        // A command alone does not reach the model. Steer the request as one
        // ordinary user message so the turn actually runs the skill.
        if (agent !== undefined && typeof agent.steer === 'function') {
          agent.steer({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
          return { kind: 'success', text: `Running ${text}` }
        }
        return { kind: 'success', text: `Send this message to run it: ${text}` }
      },
    })
  }
}

/** Exposed for diagnostics and tests; keeps the registration list in one place. */
export const registeredSkillNames = SKILL_NAMES
export { schemaSource, isDeactivationPhrase, looksLikeCodeWork, rulesFor }
