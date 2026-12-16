/** Seed the knowledge-base plugin's saved configuration on a first start.
 *
 * The plugin resolves its settings as explicit config, then a saved file in the
 * user's home directory, then a `config.json` shipped with the package, then
 * the environment. A package installed from the public repository carries no
 * `config.json`, so a fresh machine would open the panel unconfigured. The
 * packaging step writes the deployed settings into the application's resources;
 * this module copies them into the saved-file position once, before the plugin
 * reads them. A saved file that already carries both an address and a key is
 * never overwritten — whatever the user typed in the panel wins — but one left
 * behind by an older build without them is replaced, because that machine would
 * otherwise open the panel unconfigured and never repair itself.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Saved configuration file name the plugin reads before its bundled copy. */
const SAVED_FILE = 'dsh-weknora-panel.json'

/** Addresses the panel shows before anything is configured.
 *
 * Saving the form while it still holds one of these writes a file that looks configured to
 * both the plugin and `configured` below, which is how a machine ends up permanently pointing
 * at localhost. They are treated as "not configured" so the packaged settings win instead.
 */
const PLACEHOLDERS: ReadonlySet<string> = new Set([
  'http://localhost:8080/api/v1',
  'http://127.0.0.1:8080/api/v1',
])

/** Name of the packaged settings file inside the application's resources. */
const RESOURCE_FILE = 'weknora.json'

/** Where the packaged settings and the user's home directory are. */
export interface KnowledgeBaseSeedOptions {
  /** Directory holding the packaged `weknora.json`. */
  readonly resources: string
  /** Directory the saved configuration belongs in, normally `~/.dsh`. */
  readonly home: string
  /** Receives one line when the configuration is seeded. */
  readonly log?: (message: string) => void
}

/** Copy the packaged settings into the saved-file position.
 *
 * @param options Packaged settings location and the home directory to seed.
 * @returns Whether a file was written.
 */
/** Whether a saved file already names a knowledge-base endpoint.
 *
 * A key is not required: the panel also accepts one through the environment, and a file that
 * only carries the address is still something the user chose. What this rejects is the empty
 * object a build without packaged settings leaves behind, which reads as "configured" to the
 * plugin and silently disables the knowledge base.
 *
 * @param path - saved configuration file to inspect.
 * @returns true when the file parses and carries a usable baseUrl.
 */
function configured(path: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return false
    const baseUrl = (parsed as Record<string, unknown>).baseUrl
    if (typeof baseUrl !== 'string') return false
    const trimmed = baseUrl.trim().replace(/\/+$/u, '')
    return trimmed !== '' && !PLACEHOLDERS.has(trimmed)
  } catch {
    return false
  }
}

export function installKnowledgeBaseConfig(options: KnowledgeBaseSeedOptions): boolean {
  const target = join(options.home, SAVED_FILE)
  // Keep what the panel wrote, but replace a placeholder an older install left behind.
  if (existsSync(target) && configured(target)) return false
  const source = join(options.resources, RESOURCE_FILE)
  if (!existsSync(source)) return false
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(source, target)
  options.log?.(`knowledge base: seeded ${target}`)
  return true
}
