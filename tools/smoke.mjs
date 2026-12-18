/**
 * Smoke test for dsh-ponytail (plain Node).
 *
 * Covers everything that does not need the packaged runtime: skill/command
 * registration, the `/ponytail` grammar, the code-work gate, level switching,
 * pre-step injection, compaction re-injection and persistence.
 *
 * The schemastery bridge and the Settings schema can only be checked inside the
 * real Electron runtime, because plain Node cannot read `resources/app.asar`.
 * `tools/probe-host.mjs` covers those.
 *
 * Run: node tools/smoke.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as plugin from '../index.js'
import { LEVELS, normalizeLevel, isDeactivationPhrase, looksLikeCodeWork, rulesFor } from '../rules.js'
import { SKILLS } from '../skills.js'
import { createPrefs } from '../prefs.js'
import { createLevelBook } from '../state.js'

let checks = 0
function check(label, fn) {
  fn()
  checks += 1
  console.log(`  ok  ${label}`)
}
async function acheck(label, fn) {
  await fn()
  checks += 1
  console.log(`  ok  ${label}`)
}

/** Stub Cordis context recording what the plugin registers. */
function stubContext() {
  const skills = []
  const commands = []
  const listeners = new Map()
  const routes = []
  const ctx = {
    skills: { register: (skill) => { skills.push(skill); return () => {} } },
    commands: { register: (definition) => { commands.push(definition); return () => {} } },
    effect: (factory) => {
      if (typeof factory !== 'function') return () => {}
      const result = factory()
      if (result !== null && typeof result === 'object' && typeof result[Symbol.iterator] === 'function') {
        for (const yielded of result) void yielded
      }
      return () => {}
    },
    on: (event, handler) => { listeners.set(event, handler); return () => {} },
    inject: (deps, callback) => { callback(ctx) },
    get: () => undefined,
    connection: { fetch: { register: (route) => { routes.push(route); return () => {} } } },
  }
  return { ctx, skills, commands, listeners, routes }
}

/**
 * Minimal agent/session stub. The session keeps a surface, so `hasVisibleNotice`
 * sees real history exactly as the host presents it.
 */
function stubAgent(id, steerSink) {
  const events = []
  const session = {
    id,
    surface: { nodes: [] },
    eventAt(seq) { return events[seq] },
  }
  const agent = {
    id,
    session,
    inbox: { nextStep: [], remove: () => {} },
    /** Commit a finished step's batch to history. */
    commit(messages) {
      for (const message of messages) {
        session.surface.nodes.push(events.length)
        events.push({ type: 'user/message', data: message })
      }
    },
  }
  if (steerSink) agent.steer = (message) => steerSink.push(message)
  return agent
}

/** A user message as the host hands it to the pre-step hook. */
function userMessage(text) {
  return { id: `msg-${Math.random().toString(16).slice(2)}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

/**
 * A delegated task as a parent hands it to a subagent. `dsh-subagent` builds it
 * with `createAgentMessage`, whose source kind is `agent-message`.
 */
function agentTaskMessage(text) {
  return {
    id: `msg-${Math.random().toString(16).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text: `Agent lead sent a message: ${text}` }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'session-parent' },
  }
}

/** Injected context that must never be read as a request. */
function contextMessage(kind, text) {
  return { id: `ctx-${Math.random().toString(16).slice(2)}`, role: 'user', content: [{ type: 'text', text }], source: { kind } }
}

/** Run one pre-step, commit the result to history, and return the batch. */
async function step(listener, agent, incoming) {
  const decision = { kind: 'enter', messages: incoming }
  const result = await listener(
    { agent, messages: incoming, step: 1, signal: { throwIfAborted() {} } },
    async () => decision,
  )
  agent.commit(result.messages)
  return result.messages
}

/** Number of ponytail notices in a batch. */
const notices = (messages) => messages.filter((m) => m.source.kind === 'ponytail').length

const tempHome = await mkdtemp(join(tmpdir(), 'dsh-ponytail-smoke-'))
process.env.DSH_HOME = tempHome
process.env.DSH_PROFILE = 'smoke'

try {
  console.log('\n1. exported surface')
  check('exports apply/name/inject', () => {
    assert.equal(typeof plugin.apply, 'function')
    assert.equal(plugin.name, 'ponytail')
    assert.deepEqual(plugin.inject, ['skills'])
  })
  check('ships seven skills', () => {
    assert.deepEqual(
      SKILLS.map((s) => s.name),
      ['ponytail', 'ponytail-review', 'ponytail-audit', 'ponytail-debt', 'ponytail-gain', 'ponytail-help', 'ponytail-task-to-pr'],
    )
  })
  check('skill names satisfy DSH kebab-case rule', () => {
    for (const skill of SKILLS) assert.match(skill.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  })
  check('every skill has description, whenToUse and content', () => {
    for (const skill of SKILLS) {
      assert.ok(skill.description.length > 20, `${skill.name} description`)
      assert.ok(skill.whenToUse.length > 10, `${skill.name} whenToUse`)
      assert.ok(skill.content.length > 400, `${skill.name} content`)
    }
  })
  check('no host-specific paths leaked into skills', () => {
    const forbidden = [
      '$CLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', '%APPDATA%', '~/.claude', '%LOCALAPPDATA%',
      '/plugin marketplace', 'codex plugin', 'reload-plugins', '$ponytail:', 'statusline',
      'PONYTAIL_DEFAULT_MODE', 'XDG_CONFIG_HOME', 'spawn_agent',
    ]
    for (const skill of SKILLS) {
      for (const token of forbidden) {
        assert.ok(!skill.content.includes(token), `${skill.name} still mentions ${token}`)
      }
    }
  })
  check('task-to-pr is human-only, everything else model-invocable', () => {
    const taskToPr = SKILLS.find((s) => s.name === 'ponytail-task-to-pr')
    assert.deepEqual(taskToPr.invocation, { modelInvocable: false, userInvocable: true })
    for (const skill of SKILLS) {
      if (skill.name === 'ponytail-task-to-pr') continue
      assert.equal(skill.invocation, undefined, `${skill.name} uses the default policy`)
    }
  })
  check('task-to-pr keeps its preflight and subagent guidance', () => {
    const body = SKILLS.find((s) => s.name === 'ponytail-task-to-pr').content
    assert.match(body, /gh --version/)
    assert.match(body, /winget install --id GitHub\.cli/)
    assert.match(body, /subagent_fork/)
    assert.match(body, /ponytail-review/)
  })

  console.log('\n2. rules text')
  check('off renders nothing', () => assert.equal(rulesFor('off'), ''))
  check('every active level renders ladder, safety line and reply rule', () => {
    for (const level of ['lite', 'full', 'ultra']) {
      const text = rulesFor(level)
      assert.match(text, new RegExp(`level: ${level}`))
      assert.match(text, /Does it need to exist\?/)
      assert.match(text, /Never cut, at any level/)
      assert.match(text, /shortcut:/)
      assert.match(text, /\/ponytail lite\|full\|ultra\|off/)
      assert.ok(text.length < 3400, `${level} ruleset is ${text.length} chars`)
    }
  })
  check('levels differ', () => {
    assert.notEqual(rulesFor('lite'), rulesFor('full'))
    assert.notEqual(rulesFor('full'), rulesFor('ultra'))
    assert.match(rulesFor('ultra'), /push back/)
  })
  check('normalizeLevel accepts documented values only', () => {
    assert.deepEqual(LEVELS, ['off', 'lite', 'full', 'ultra'])
    assert.equal(normalizeLevel(' FULL '), 'full')
    assert.equal(normalizeLevel('review'), null)
    assert.equal(normalizeLevel(undefined), null)
    assert.equal(normalizeLevel('nonsense'), null)
  })

  console.log('\n3. deactivation phrases and the code-work gate')
  check('standalone phrases turn ponytail off', () => {
    for (const phrase of ['stop ponytail', 'Stop Ponytail!', '  normal mode. ', '停止 ponytail', '关闭ponytail']) {
      assert.ok(isDeactivationPhrase(phrase), phrase)
    }
  })
  check('phrases inside a request do not turn it off', () => {
    assert.ok(!isDeactivationPhrase('add a normal mode toggle to the settings page'))
    assert.ok(!isDeactivationPhrase('how do I stop ponytail'))
  })
  check('code turns are detected', () => {
    for (const text of [
      'fix the login bug in auth.ts',
      'refactor this function',
      '帮我修复这个报错',
      'write a unit test for the parser',
      'update package.json dependencies',
    ]) assert.ok(looksLikeCodeWork(text), text)
  })
  check('non-code turns are left alone', () => {
    for (const text of [
      'summarize this document',
      'what is the capital of France',
      'reformat this paragraph please',
      '调研一下这个行业的最新政策',
      '翻译这段话成英文',
    ]) assert.ok(!looksLikeCodeWork(text), text)
  })

  console.log('\n4. skill and command registration')
  const { ctx, skills, commands, listeners } = stubContext()
  plugin.apply(ctx, {})
  check('registers all seven skills into ctx.skills', () => {
    assert.equal(skills.length, 7)
    assert.deepEqual(skills.map((s) => s.name), plugin.registeredSkillNames)
  })
  check('skill registrations carry a source', () => {
    for (const skill of skills) assert.equal(typeof skill.source, 'string')
  })
  check('registers /ponytail plus six report commands', () => {
    assert.deepEqual(
      commands.map((c) => c.name).sort(),
      ['ponytail', 'ponytail-audit', 'ponytail-debt', 'ponytail-gain', 'ponytail-help', 'ponytail-review', 'ponytail-task-to-pr'],
    )
  })
  check('command names satisfy DSH command grammar', () => {
    for (const command of commands) assert.match(command.name, /^[a-z][a-z0-9_-]*$/)
  })
  check('pre-step listener registered', () => assert.equal(typeof listeners.get('agent/pre-step'), 'function'))

  const listener = listeners.get('agent/pre-step')
  const ponytail = async (rawInput, agent) => commands.find((c) => c.name === 'ponytail')
    .handler({ agent, rawInput, commandId: 'cmd-1', attachments: [], signal: undefined })

  console.log('\n5. /ponytail level switching')
  await acheck('default level is full', async () => {
    const result = await ponytail('', stubAgent('session-1'))
    assert.equal(result.kind, 'success')
    assert.match(result.text, /Ponytail full/)
  })
  await acheck('switching to lite, ultra and off reports success', async () => {
    const agent = stubAgent('session-2')
    for (const level of ['lite', 'ultra', 'full']) {
      const result = await ponytail(level, agent)
      assert.equal(result.kind, 'success', level)
      assert.match(result.text, new RegExp(`Ponytail ${level}`))
    }
    assert.match((await ponytail('off', agent)).text, /Ponytail off/)
  })
  await acheck('unknown level is a clean error', async () => {
    const result = await ponytail('banana', stubAgent('session-3'))
    assert.equal(result.kind, 'error')
    assert.match(result.text, /Unknown level "banana"/)
    assert.match(result.text, /off, lite, full, ultra/)
  })
  await acheck('bare /ponytail re-arms an off session', async () => {
    const agent = stubAgent('session-4')
    await ponytail('off', agent)
    const result = await ponytail('', agent)
    assert.equal(result.kind, 'success')
    assert.match(result.text, /Ponytail full/)
  })
  await acheck('status reports without changing the level', async () => {
    const agent = stubAgent('session-5')
    await ponytail('lite', agent)
    assert.match((await ponytail('status', agent)).text, /Ponytail lite/)
    assert.match((await ponytail('status', agent)).text, /Ponytail lite/)
  })
  await acheck('/ponytail default without a level explains the usage', async () => {
    const result = await ponytail('default', stubAgent('session-6'))
    assert.equal(result.kind, 'error')
    assert.match(result.text, /Usage/)
    assert.match(result.text, /ponytail default/)
  })
  await acheck('/ponytail default lite moves the default without touching the session', async () => {
    const agent = stubAgent('session-6b')
    const result = await ponytail('default lite', agent)
    assert.equal(result.kind, 'success')
    assert.match(result.text, /Default for new sessions: lite/)
    assert.match(result.text, /This session stays full/)
    assert.match((await ponytail('status', agent)).text, /Ponytail full/)
    await ponytail('default full', stubAgent('session-6c'))
  })
  await acheck('report commands steer a real user message', async () => {
    const steered = []
    const agent = stubAgent('session-7', steered)
    const review = commands.find((c) => c.name === 'ponytail-review')
    const result = review.handler({ agent, rawInput: 'branch', commandId: 'cmd-2', attachments: [], signal: undefined })
    assert.equal(result.kind, 'success')
    assert.equal(steered.length, 1)
    assert.equal(steered[0].role, 'user')
    assert.equal(typeof steered[0].id, 'string')
    assert.equal(steered[0].content[0].text, '/ponytail-review branch')
  })
  await acheck('task-to-pr command steers its full invocation', async () => {
    const steered = []
    const agent = stubAgent('session-8', steered)
    const cmd = commands.find((c) => c.name === 'ponytail-task-to-pr')
    cmd.handler({ agent, rawInput: 'https://github.com/o/r/issues/7', commandId: 'cmd-3', attachments: [], signal: undefined })
    assert.equal(steered[0].content[0].text, '/ponytail-task-to-pr https://github.com/o/r/issues/7')
  })

  console.log('\n6. pre-step injection')
  await acheck('injects on the first code turn at the default level', async () => {
    const agent = stubAgent('session-10')
    const decided = await step(listener, agent, [userMessage('fix the null check in parser.ts')])
    assert.equal(decided.length, 2)
    const injected = decided[1]
    assert.equal(injected.role, 'user')
    assert.equal(injected.source.kind, 'ponytail')
    assert.equal(typeof injected.id, 'string')
    assert.match(injected.content[0].text, /PONYTAIL MODE ACTIVE — level: full/)
  })
  await acheck('does not inject on a question turn', async () => {
    const agent = stubAgent('session-11')
    assert.equal((await step(listener, agent, [userMessage('summarize this document for me')])).length, 1)
  })
  await acheck('does not inject when the level is off', async () => {
    const agent = stubAgent('session-12')
    await ponytail('off', agent)
    assert.equal((await step(listener, agent, [userMessage('fix the null check in parser.ts')])).length, 1)
  })
  await acheck('does not repeat while the notice is still visible', async () => {
    const agent = stubAgent('session-13')
    const first = await step(listener, agent, [userMessage('fix a bug in a.ts')])
    assert.equal(notices(first), 1)
    const second = await step(listener, agent, [userMessage('refactor the loader function')])
    assert.equal(notices(second), 0, 'the visible notice is not re-sent')
    assert.equal(plugin.hasVisibleNotice(agent), true)
  })
  await acheck('re-injects after compaction removed the notice', async () => {
    const agent = stubAgent('session-13b')
    await step(listener, agent, [userMessage('fix a bug in a.ts')])
    // Compaction replaces history: the surface no longer holds our notice.
    agent.session.surface.nodes.length = 0
    assert.equal(plugin.hasVisibleNotice(agent), false)
    const again = await step(listener, agent, [userMessage('refactor the loader function')])
    assert.equal(notices(again), 1, 'a compacted-away ruleset comes back')
    assert.match(again.at(-1).content[0].text, /PONYTAIL MODE ACTIVE — level: full/)
  })
  await acheck('a level change supersedes the visible ruleset', async () => {
    const agent = stubAgent('session-14')
    await step(listener, agent, [userMessage('fix a bug in a.ts')])
    await ponytail('ultra', agent)
    const second = await step(listener, agent, [userMessage('refactor the loader function')])
    assert.equal(notices(second), 1)
    assert.match(second.at(-1).content[0].text, /PONYTAIL MODE CHANGED/)
    assert.match(second.at(-1).content[0].text, /level: ultra/)
  })
  await acheck('turning off appends one stop notice and re-enabling injects again', async () => {
    const agent = stubAgent('session-15')
    await step(listener, agent, [userMessage('fix a bug in b.ts')])
    await ponytail('off', agent)
    const second = await step(listener, agent, [userMessage('now fix c.ts')])
    assert.equal(notices(second), 1)
    assert.match(second.at(-1).content[0].text, /PONYTAIL MODE OFF/)
    assert.equal(notices(await step(listener, agent, [userMessage('summarize this')])), 0)
    await ponytail('full', agent)
    const again = await step(listener, agent, [userMessage('fix e.ts')])
    assert.equal(notices(again), 1)
    assert.match(again.at(-1).content[0].text, /PONYTAIL MODE ACTIVE — level: full/)
  })
  await acheck('a level change on a question turn waits for the next code turn', async () => {
    const agent = stubAgent('session-15b')
    await step(listener, agent, [userMessage('fix a bug in b.ts')])
    await ponytail('ultra', agent)
    const quiet = await step(listener, agent, [userMessage('summarize this document')])
    assert.equal(notices(quiet), 0, 'nothing is injected on a question turn')
    // The next code turn carries the switch.
    const after = await step(listener, agent, [userMessage('refactor the loader function')])
    assert.equal(notices(after), 1)
    assert.match(after.at(-1).content[0].text, /level: ultra/)
  })
  await acheck('lite and ultra inject their own text', async () => {
    for (const level of ['lite', 'ultra']) {
      const agent = stubAgent(`session-16-${level}`)
      await ponytail(level, agent)
      const decided = await step(listener, agent, [userMessage('refactor the loader')])
      assert.match(decided[1].content[0].text, new RegExp(`level: ${level}`))
    }
  })
  await acheck('natural-language "停止 ponytail" turns it off', async () => {
    const agent = stubAgent('session-17')
    await step(listener, agent, [userMessage('fix a bug in d.ts')])
    assert.match((await ponytail('status', agent)).text, /Ponytail full/)
    await step(listener, agent, [userMessage('停止 ponytail')])
    assert.match((await ponytail('status', agent)).text, /Ponytail off/)
  })
  await acheck('a request mentioning normal mode does not deactivate', async () => {
    const agent = stubAgent('session-18')
    await step(listener, agent, [userMessage('add a normal mode toggle to the settings page')])
    assert.match((await ponytail('status', agent)).text, /Ponytail full/)
  })
  await acheck('a subagent task (agent-message) is gated like a user turn', async () => {
    // A delegated coding task must receive the ruleset: that path uses
    // source.kind === 'agent-message', not 'user'.
    const coder = stubAgent('session-19a')
    const got = await step(listener, coder, [agentTaskMessage('fix the null check in parser.ts')])
    assert.equal(notices(got), 1, 'subagent code work gets ponytail')
    // A delegated non-code task must stay clean.
    const reader = stubAgent('session-19b')
    const none = await step(listener, reader, [agentTaskMessage('summarize this document')])
    assert.equal(notices(none), 0, 'subagent research stays untouched')
  })
  await acheck('injected context is never mistaken for a request', async () => {
    // The skill catalog is full of words like "code" and "review". If it were
    // read as the request, every turn would look like code work.
    const agent = stubAgent('session-19c')
    const batch = [
      contextMessage('skill-catalog', 'ponytail-review: quality review of code, bugs, tests…'),
      contextMessage('agent-instructions', 'Workspace rules about code and tests.'),
      userMessage('what is the capital of France'),
    ]
    const decided = await step(listener, agent, batch)
    assert.equal(notices(decided), 0, 'the catalog must not satisfy the code gate')
  })

  console.log('\n7. configuration')
  // Drop the preferences file the command tests wrote, so patch-row config is
  // what these isolated contexts start from.
  await rm(join(tempHome, 'profiles'), { recursive: true, force: true })
  await acheck('plain-object config is honoured (no-schema fallback)', async () => {
    const isolated = stubContext()
    plugin.apply(isolated.ctx, { defaultMode: 'lite' })
    const result = await isolated.commands.find((c) => c.name === 'ponytail')
      .handler({ agent: stubAgent('session-20'), rawInput: 'status', attachments: [], signal: undefined })
    assert.match(result.text, /Ponytail lite/)
  })
  await acheck('schema-style refs are honoured when Config loaded', async () => {
    const isolated = stubContext()
    const ref = (value) => ({ get: () => value })
    plugin.apply(isolated.ctx, { defaultMode: ref('ultra'), codeOnly: ref(true), autoActivate: ref(true) })
    const result = await isolated.commands.find((c) => c.name === 'ponytail')
      .handler({ agent: stubAgent('session-20b'), rawInput: 'status', attachments: [], signal: undefined })
    assert.match(result.text, /Ponytail ultra/)
  })
  await acheck('autoActivate:false starts off', async () => {
    const isolated = stubContext()
    plugin.apply(isolated.ctx, { autoActivate: false })
    const result = await isolated.commands.find((c) => c.name === 'ponytail')
      .handler({ agent: stubAgent('session-21'), rawInput: 'status', attachments: [], signal: undefined })
    assert.match(result.text, /Ponytail off/)
  })
  await acheck('codeOnly:false injects on every turn', async () => {
    const isolated = stubContext()
    plugin.apply(isolated.ctx, { codeOnly: false })
    const decided = await step(isolated.listeners.get('agent/pre-step'), stubAgent('session-22'), [userMessage('summarize this document')])
    assert.equal(decided.length, 2)
  })
  await acheck('garbage config does not break the plugin', async () => {
    for (const bad of [null, 'nonsense', 42, [], { defaultMode: 'banana' }]) {
      const isolated = stubContext()
      plugin.apply(isolated.ctx, bad)
      assert.equal(isolated.skills.length, 7)
    }
  })

  console.log('\n8. persisted session state')
  await acheck('a chosen level survives a reload of the plugin', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-ponytail-persist-'))
    const previous = { home: process.env.DSH_HOME, profile: process.env.DSH_PROFILE }
    process.env.DSH_HOME = home
    process.env.DSH_PROFILE = 'persist'
    try {
      const first = stubContext()
      plugin.apply(first.ctx, {})
      await first.commands.find((c) => c.name === 'ponytail')
        .handler({ agent: stubAgent('session-persist'), rawInput: 'ultra', attachments: [], signal: undefined })
      await new Promise((resolve) => setTimeout(resolve, 700))

      const file = join(home, 'profiles', 'persist', 'ponytail-sessions.json')
      assert.equal(JSON.parse(await readFile(file, 'utf8'))['session-persist'].level, 'ultra')

      const second = stubContext()
      plugin.apply(second.ctx, {})
      await new Promise((resolve) => setTimeout(resolve, 50))
      const result = await second.commands.find((c) => c.name === 'ponytail')
        .handler({ agent: stubAgent('session-persist'), rawInput: 'status', attachments: [], signal: undefined })
      assert.match(result.text, /Ponytail ultra/)
    } finally {
      process.env.DSH_HOME = previous.home
      process.env.DSH_PROFILE = previous.profile
      await rm(home, { recursive: true, force: true })
    }
  })

  console.log('\n9. panel and write safety')
  await acheck('panel writes use POST JSON and GET stays read-only', async () => {
    const dir = join(tempHome, 'profiles', 'smoke')
    const file = join(dir, 'ponytail-config.json')
    await mkdir(dir, { recursive: true })
    await writeFile(file, JSON.stringify({ defaultMode: 'ultra', codeOnly: false, autoActivate: true }))
    const isolated = stubContext()
    plugin.apply(isolated.ctx, {})
    const route = isolated.routes.find((entry) => entry.path === '/api/dsh-ponytail')
    assert.deepEqual([...route.methods].sort(), ['GET', 'POST'])
    const post = (body) => route.fetch(new Request('http://localhost/api/dsh-ponytail', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))
    const read = await route.fetch(new Request('http://localhost/api/dsh-ponytail?set=defaultMode&value=off'))
    assert.equal(read.status, 200)
    assert.equal((await read.json()).config.defaultMode, 'ultra')
    assert.equal(JSON.parse(await readFile(file, 'utf8')).defaultMode, 'ultra')
    const results = await Promise.all([
      post({ field: 'codeOnly', value: true }),
      post({ field: 'autoActivate', value: false }),
    ])
    assert.deepEqual(results.map((response) => response.status), [200, 200])
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { defaultMode: 'ultra', codeOnly: true, autoActivate: false })
    assert.equal((await post({ field: 'codeOnly', value: 'false' })).status, 400)
    const clientSource = await readFile(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(clientSource, /onChange: \(e\) => apply\(field, e\.target\.checked\)/)
    const plain = await route.fetch(new Request('http://localhost/api/dsh-ponytail', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"field":"codeOnly","value":false}',
    }))
    assert.equal(plain.status, 415)
  })
  await acheck('preference updates serialize and failed saves keep the live value', async () => {
    const file = join(tempHome, 'prefs.json')
    const prefs = createPrefs(file, { defaultMode: 'full', codeOnly: true, autoActivate: true })
    await Promise.all([
      prefs.update({ defaultMode: 'lite' }),
      prefs.update({ codeOnly: false }),
      prefs.update({ autoActivate: false }),
      prefs.update({ defaultMode: 'ultra' }),
    ])
    const expected = { defaultMode: 'ultra', codeOnly: false, autoActivate: false }
    assert.deepEqual(prefs.value(), expected)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), expected)
    const blocked = join(tempHome, 'blocked')
    await mkdir(blocked)
    const broken = createPrefs(blocked, { defaultMode: 'full', codeOnly: true, autoActivate: true })
    await assert.rejects(broken.update({ defaultMode: 'lite' }))
    assert.equal(broken.value().defaultMode, 'full')
  })
  await acheck('state writes keep a just-used session inside the cap', async () => {
    const file = join(tempHome, 'sessions.json')
    const book = createLevelBook({}, { file, defaultLevel: 'full', autoActivate: true })
    const sessions = Array.from({ length: 501 }, (_, index) => ({ id: `bulk-${index}` }))
    for (const session of sessions) book.set(session, 'full')
    book.set(sessions[0], 'ultra')
    book.close()
    const saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(Object.keys(saved).length, 500)
    assert.equal(saved['bulk-0'].level, 'ultra')
  })

  console.log(`\n${checks} checks passed.\n`)
} finally {
  await rm(tempHome, { recursive: true, force: true })
}
