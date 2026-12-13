/**
 * Host-provided schema bridge.
 *
 * The plugin needs a real `schemastery` schema so DSH's loader can validate the
 * patch row and so the Settings panel can render the three options: `dsh-settings`
 * only shows a plugin whose `Config` has `.volatile()` fields.
 *
 * `@deepseek-ai/schemastery` is not resolvable from a profile plugin by bare
 * specifier — core packages live inside `resources/app.asar` and the profile's
 * `node_modules/@deepseek-ai` directory is empty. The module *file* is readable
 * and importable at runtime though, and importing the exact same URL the host
 * uses yields the very same module instance. So the schema is loaded from the
 * packaged location, with a bare-specifier fallback for a source checkout.
 *
 * When no copy can be loaded the export is `undefined`. The loader treats that
 * as "no schema": the plugin still works and its options are read straight from
 * the patch row, only without a Settings form. Failing to find the schema must
 * never stop the plugin from loading.
 *
 * @module dsh-ponytail/schema
 */

import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Candidate locations for the host's own schemastery build, best first. */
function candidates() {
  const out = []
  const rel = ['dsh', 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs']
  // Electron: resources/ holds app.asar, and app.asar is readable as a directory.
  if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') {
    out.push(join(process.resourcesPath, 'app.asar', ...rel))
  }
  // Packaged Desktop without resourcesPath (CLI, or a stripped environment).
  try {
    out.push(join(dirname(process.execPath), 'resources', 'app.asar', ...rel))
  } catch {
    // execPath is always present; guard anyway so a probe failure stays harmless.
  }
  // Source checkout / development host: ordinary node_modules resolution.
  out.push('@deepseek-ai/schemastery')
  return out
}

async function loadSchemaFactory() {
  for (const candidate of candidates()) {
    try {
      const specifier = candidate.startsWith('@') ? candidate : pathToFileURL(candidate).href
      const module = await import(/* @vite-ignore */ specifier)
      const factory = module.default ?? module
      if (factory !== null && typeof factory?.object === 'function') return factory
    } catch {
      // Try the next location; a missing optional copy is expected.
    }
  }
  return undefined
}

const z = await loadSchemaFactory()

/** Where the schema came from, for diagnostics. */
export const schemaSource = z === undefined ? 'absent' : 'host'

/**
 * Build the patch-row schema from an already-loaded schemastery factory.
 * Separated from the module-level load so tests can exercise the exact field
 * definitions with a schemastery copy they can reach in plain Node.
 *
 * Every field is `.volatile()` so a Settings edit applies to the running plugin
 * without a remount (and so the plugin appears in Settings at all — a schema
 * with no volatile field is skipped by the panel).
 *
 * @param factory - a schemastery module namespace or its default export.
 * @returns the `Config` schema object.
 */
export function buildConfig(factory) {
  const s = factory.default ?? factory
  return s.object({
    defaultMode: s
      .union(['off', 'lite', 'full', 'ultra'])
      .default('full')
      .description('Level a new session starts at. off disables ponytail until /ponytail is used.')
      .volatile(),
    codeOnly: s
      .boolean()
      .default(true)
      .description('Inject the rules only on turns that look like code work. Off injects them on every turn.')
      .volatile(),
    autoActivate: s
      .boolean()
      .default(true)
      .description('Start enabled in a new session. Off means /ponytail is needed first.')
      .volatile(),
  })
}

/** Patch row options. `undefined` when no schemastery copy is reachable. */
export const Config = z === undefined ? undefined : buildConfig(z)
