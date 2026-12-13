/**
 * Per-session ponytail state plus its durable home.
 *
 * Two facts are tracked per session:
 *  - `level`: the level the user chose (or the configured default).
 *  - `emitted`: the level whose ruleset was last injected into history.
 *
 * The second one is what makes level switches correct. Injected rulesets are
 * ordinary user messages, so they persist for the rest of the session; a later
 * switch must therefore append a message that supersedes the old one instead of
 * silently leaving "level: full" in history while the level is ultra.
 *
 * State lives in a `WeakMap` keyed by the Session (collected with the session)
 * and is mirrored to one small JSON file in the DSH profile so a restart does
 * not forget an explicit choice. A second, optional file holds the default the
 * user chose with `/ponytail default <level>`; it is read once at startup.
 *
 * @module dsh-ponytail/state
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const MAX_SESSIONS = 500

/** Resolve the profile directory the way the shipped third-party plugins do. */
export function profileDir(ctx) {
  try {
    const dir = ctx?.get?.('profileContext')?.dir
    if (typeof dir === 'string' && dir.trim() !== '') return dir.trim()
  } catch {
    // Optional service; absence is normal during early boot.
  }
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'profiles', process.env.DSH_PROFILE || 'desktop')
}

/**
 * Load the persisted map. Accepts both the current object form
 * (`{ [id]: { level, emitted } }`) and the older plain-string form written by
 * earlier builds (`{ [id]: 'full' }`). A missing or malformed file yields an
 * empty map: failing to restore a preference must never stop the plugin loading.
 */
export async function loadPersisted(file) {
  try {
    const parsed = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out = {}
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value === 'string') out[id] = { level: value }
      else if (value !== null && typeof value === 'object' && typeof value.level === 'string') {
        out[id] = { level: value.level, ...typeof value.emitted === 'string' ? { emitted: value.emitted } : {} }
      }
    }
    return out
  } catch {
    return {}
  }
}

/** Write the map atomically: a partial write must never truncate the file. */
export async function savePersisted(file, entries) {
  const text = JSON.stringify(Object.fromEntries(entries.slice(-MAX_SESSIONS)), null, 2)
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temp, text, 'utf8')
    await rename(temp, file)
  } catch {
    // Windows occasionally refuses the replace; fall back to a direct write.
    await writeFile(file, text, 'utf8').catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
  }
}

/**
 * Session-scoped level book.
 *
 * Resolution order for one turn: explicit session level, else the configured
 * default (or `off` when `autoActivate` is false), else `full`.
 */
export function createLevelBook(ctx, options) {
  const { file, defaultLevel, autoActivate } = options
  const live = new WeakMap()
  let persisted = {}
  let dirty = false
  let flushTimer
  /** The default new sessions start at; `/ponytail default` can replace it. */
  let currentDefault = defaultLevel
  /** Resolves once the stored copy has been folded in, so callers can await it. */
  let hydrated
  /** Sessions whose state was defaulted before the stored copy arrived. */
  const defaultedBeforeHydration = new Set()

  const autoOn = () => (typeof autoActivate === 'function' ? autoActivate() : autoActivate)
  const baseline = () => (autoOn() === false ? 'off' : currentDefault)

  function stateOf(session) {
    let state = live.get(session)
    if (state === undefined) {
      const restored = session?.id === undefined ? undefined : persisted[session.id]
      state = {
        level: restored?.level ?? baseline(),
        emitted: restored?.emitted,
        explicit: restored !== undefined,
      }
      live.set(session, state)
      // Until hydration finishes, this cached default may be wrong.
      if (hydrated === undefined) defaultedBeforeHydration.add(session)
    }
    return state
  }

  function remember(session, state) {
    if (session?.id === undefined) return
    persisted[session.id] = { level: state.level, ...state.emitted === undefined ? {} : { emitted: state.emitted } }
    dirty = true
    if (flushTimer !== undefined) clearTimeout(flushTimer)
    flushTimer = setTimeout(flush, 400)
    if (typeof flushTimer?.unref === 'function') flushTimer.unref()
  }

  function flush() {
    if (!dirty) return
    dirty = false
    void savePersisted(file, Object.entries(persisted)).catch(() => {})
  }

  return {
    /**
     * Restore persisted state, then drop any session defaulted before the read
     * landed so the stored level takes effect on first use.
     */
    async hydrate() {
      hydrated = loadPersisted(file).then((stored) => {
        for (const [id, entry] of Object.entries(stored)) {
          if (persisted[id] === undefined) persisted[id] = entry
        }
        // A session touched before hydration read its level from `persisted`
        // (empty at the time). Forget those defaults once the real copy is in.
        for (const session of defaultedBeforeHydration) live.delete(session)
        defaultedBeforeHydration.clear()
      })
      return hydrated
    },

    /** Await the stored copy; the pre-step hook calls this before reading state. */
    async ready() {
      if (hydrated !== undefined) await hydrated
    },

    level(session) {
      return stateOf(session).level
    },

    /** The level whose ruleset is already in this session's history, if any. */
    emitted(session) {
      return stateOf(session).emitted
    },

    isExplicit(session) {
      return stateOf(session).explicit
    },

    /** The level a fresh session starts at, for status text. */
    defaultLevel() {
      return baseline()
    },

    /**
     * Replace the default for sessions that have not chosen a level yet.
     * Persistence belongs to the caller (see prefs.js), so this stays sync.
     */
    setDefault(level) {
      currentDefault = level
      return level
    },

    set(session, level) {
      const state = stateOf(session)
      state.level = level
      state.explicit = true
      remember(session, state)
      return level
    },

    /** Record that this level's ruleset is now in history. */
    markEmitted(session, level) {
      const state = stateOf(session)
      if (state.emitted === level) return
      state.emitted = level
      remember(session, state)
    },

    forget(session) {
      live.delete(session)
    },

    /** Persist immediately; used on plugin teardown. */
    close() {
      if (flushTimer !== undefined) clearTimeout(flushTimer)
      flush()
    },
  }
}
