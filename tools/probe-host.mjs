/**
 * Host probe — runs the plugin inside the real DSH runtime.
 *
 * Plain Node cannot read inside `resources/app.asar`, so `schema.js` reports
 * "absent" there. Only the packaged Electron runtime mounts the archive, which
 * is also where the plugin actually runs. This probe therefore has to be
 * launched with the Desktop executable in Node mode:
 *
 *   $env:ELECTRON_RUN_AS_NODE = '1'
 *   & "<install>\DeepSeek Harness.exe" --expose-internals tools/probe-host.mjs
 *
 * It asserts the two things plain-Node tests cannot see:
 *   1. `schemastery` is found and `Config` is a real schema with volatile fields.
 *   2. `apply()` registers skills and commands against a stub Cordis context.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let checks = 0
const ok = (label) => { checks += 1; console.log(`  ok  ${label}`) }

const home = await mkdtemp(join(tmpdir(), 'dsh-ponytail-host-'))
process.env.DSH_HOME = home
process.env.DSH_PROFILE = 'hostprobe'

try {
  const plugin = await import('../index.js')

  console.log('\nhost probe')
  console.log(`  schemaSource = ${plugin.schemaSource}`)

  assert.equal(plugin.schemaSource, 'host', 'schemastery must resolve inside the packaged runtime')
  ok('schemastery resolved from the host install')

  assert.notEqual(plugin.Config, undefined, 'Config must be a real schema')
  ok('Config is exported')

  const json = plugin.Config.toJSON()
  const meta = JSON.stringify(json)
  assert.ok(meta.includes('"volatile":true'), 'every field must be volatile so Settings renders it')
  const volatileCount = (meta.match(/"volatile":true/g) ?? []).length
  assert.equal(volatileCount, 3, `expected 3 volatile fields, saw ${volatileCount}`)
  ok('Config has 3 volatile fields (Settings-visible)')

  for (const [field, expected] of [['defaultMode', 'full'], ['codeOnly', true], ['autoActivate', true]]) {
    const resolved = plugin.Config({})[field]
    assert.equal(typeof resolved.get, 'function', `${field} must resolve to a ref`)
    assert.equal(resolved.get(), expected, `${field} default`)
  }
  ok('defaults resolve through .get()')

  // A full apply() against a stub context, inside the real runtime.
  const skills = []
  const commands = []
  const listeners = new Map()
  const ctx = {
    skills: { register: (skill) => { skills.push(skill); return () => {} } },
    commands: { register: (definition) => { commands.push(definition); return () => {} } },
    effect: (factory) => { const r = factory(); if (r && typeof r === 'object' && r[Symbol.iterator]) for (const x of r) void x; return () => {} },
    on: (event, handler) => { listeners.set(event, handler); return () => {} },
    inject: (deps, cb) => cb(ctx),
    get: () => undefined,
  }
  plugin.apply(ctx, plugin.Config({}))

  assert.equal(skills.length, 7, `expected 7 skills, saw ${skills.length}`)
  assert.deepEqual(skills.map((s) => s.name).sort(), [...plugin.registeredSkillNames].sort())
  ok('apply() registers all 7 skills')

  assert.equal(commands.length, 7, `expected 7 commands, saw ${commands.length}`)
  ok('apply() registers all 7 commands')

  const taskToPr = skills.find((s) => s.name === 'ponytail-task-to-pr')
  assert.equal(taskToPr.invocation.modelInvocable, false, 'task-to-pr must never start on its own')
  assert.equal(taskToPr.invocation.userInvocable, true)
  ok('ponytail-task-to-pr is human-invocable only')

  const status = await commands.find((c) => c.name === 'ponytail')
    .handler({ agent: { id: 's1', session: { id: 's1' } }, rawInput: 'status', attachments: [], signal: undefined })
  assert.match(status.text, /Ponytail full/)
  ok('/ponytail status works through the resolved schema')

  console.log(`\n${checks} host checks passed.\n`)
} finally {
  await rm(home, { recursive: true, force: true })
}
