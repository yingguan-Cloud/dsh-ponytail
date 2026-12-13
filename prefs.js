/**
 * User preferences for ponytail, editable from the sidebar panel.
 *
 * The three options exist in two layers:
 *  - the patch row (`cordis.patch.yml`) supplies the shipped defaults;
 *  - this file stores whatever the user picked at runtime, so a panel edit
 *    survives a restart without rewriting the patch.
 *
 * A missing or malformed file yields the shipped defaults. A failed write is
 * non-fatal: the in-memory value already took effect for this process.
 *
 * @module dsh-ponytail/prefs
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const LEVELS = ['off', 'lite', 'full', 'ultra']
const LEVEL_SET = new Set(LEVELS)

/** Keep only recognized fields; anything else falls back to the shipped default. */
export function normalizePrefs(raw, fallback) {
  const out = { ...fallback }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  if (typeof raw.defaultMode === 'string' && LEVEL_SET.has(raw.defaultMode)) out.defaultMode = raw.defaultMode
  if (typeof raw.codeOnly === 'boolean') out.codeOnly = raw.codeOnly
  if (typeof raw.autoActivate === 'boolean') out.autoActivate = raw.autoActivate
  return out
}

export async function loadPrefs(file, fallback) {
  try {
    const parsed = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
    return normalizePrefs(parsed, fallback)
  } catch {
    return { ...fallback }
  }
}

/** Write atomically: a partial write must never truncate the file. */
export async function savePrefs(file, prefs) {
  const text = JSON.stringify(prefs, null, 2)
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temp, text, 'utf8')
    await rename(temp, file)
  } catch {
    await writeFile(file, text, 'utf8').catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
  }
}

/**
 * Small live preference store.
 *
 * @param file - JSON file holding the user's choices.
 * @param fallback - shipped defaults from the patch row.
 */
export function createPrefs(file, fallback) {
  let current = { ...fallback }
  const ready = loadPrefs(file, fallback).then((loaded) => {
    current = loaded
  })

  return {
    /** Resolves after the stored copy has been folded in. */
    ready,
    /** A detached copy, safe for JSON responses. */
    value() {
      return { ...current }
    },
    /** Validate and persist one patch; returns the resulting values. */
    async update(patch) {
      current = normalizePrefs({ ...current, ...(patch ?? {}) }, current)
      await savePrefs(file, current).catch(() => {})
      return { ...current }
    },
  }
}
