/**
 * User preferences for ponytail, editable from the sidebar panel.
 *
 * The three options exist in two layers:
 *  - the patch row (`cordis.patch.yml`) supplies the shipped defaults;
 *  - this file stores whatever the user picked at runtime, so a panel edit
 *    survives a restart without rewriting the patch.
 *
 * A missing or malformed file yields the shipped defaults. A failed write
 * rejects and leaves the live value unchanged, so callers can report the error.
 *
 * @module dsh-ponytail/prefs
 */

import { readFile } from 'node:fs/promises'

import { saveJson } from './storage.js'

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
  saveJson(file, prefs)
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
    /** Validate and persist one patch; the live value changes only after the save succeeds. */
    async update(patch) {
      await ready
      const next = normalizePrefs({ ...current, ...(patch ?? {}) }, current)
      saveJson(file, next)
      current = next
      return { ...current }
    },
  }
}
