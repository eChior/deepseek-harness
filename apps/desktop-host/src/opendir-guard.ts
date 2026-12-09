/**
 * Keeps `fs.opendir()` off its failure path on the Node builds that crash there.
 *
 * Node 24.20.0 exits with an access violation when `opendir()` rejects with ENOENT and the
 * request is then collected. Probing with `stat()` first keeps `opendir()` on the success
 * path, which never crashed; Node 24.21.0 fixes the failure path itself, so this installs
 * only below that version.
 *
 * A caller reaches `opendir` one of two ways, and each needs its own installation. Replacing
 * the `fs.promises.opendir` property covers callers that go through the module object. A
 * plugin that writes `import { opendir } from 'node:fs/promises'` bound the original function
 * when its module evaluated, so it only receives the probe when the builtin module itself is
 * replaced, which the load hook does for every module imported after this one runs.
 */

import { promises as fsPromises } from 'node:fs'
import { registerHooks } from 'node:module'

/** First Node minor where `opendir()` no longer crashes on its ENOENT path. */
const FIRST_FIXED_VERSION: readonly [number, number] = [24, 21]

/**
 * Channel the generated replacement reads the real `fs.promises` from. The replacement cannot
 * require the builtin itself: that would re-enter the hook that produced it.
 */
const REAL_PROMISES = 'dsh.opendir-guard.promises'

let installed = false

/**
 * Whether a Node version still carries the `opendir()` failure-path crash.
 * @param nodeVersion - Version to test; defaults to the running Node.
 * @returns True when the version predates the fix.
 */
export function needsOpendirGuard(nodeVersion: string = process.versions.node): boolean {
  const [major = 0, minor = 0] = nodeVersion.split('.').map(Number)
  return major < FIRST_FIXED_VERSION[0]
    || (major === FIRST_FIXED_VERSION[0] && minor < FIRST_FIXED_VERSION[1])
}

/**
 * Source of the `node:fs/promises` replacement: every original export, with `opendir` probing
 * through `stat` first. Generated because the export list belongs to the running Node.
 * @param exported - Names to re-export unchanged.
 * @returns Module source.
 */
function replacementSource(exported: readonly string[]): string {
  return [
    `const real = globalThis[Symbol.for('${REAL_PROMISES}')]`,
    'export const opendir = async (path, options) => {',
    '  const info = await real.stat(path).catch((error) => {',
    '    if (error.code === "ENOENT") error.syscall = "opendir"',
    '    throw error',
    '  })',
    '  if (!info.isDirectory()) {',
    "    const error = new Error(`ENOTDIR: not a directory, scandir '${String(path)}'`)",
    '    error.code = "ENOTDIR"',
    '    error.syscall = "opendir"',
    '    throw error',
    '  }',
    '  return real.opendir(path, options)',
    '}',
    ...exported.map(name => `export const ${name} = real.${name}`),
    'export default real',
  ].join('\n')
}

/**
 * Installs both coverages: the module property and the builtin module itself.
 * Safe to call more than once; only the first call installs anything.
 * @returns Nothing.
 */
export function installOpendirGuard(): void {
  if (installed) return
  installed = true
  const real = fsPromises
  const original = real.opendir.bind(real)
  real.opendir = async (path, options) => {
    const info = await real.stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') error.syscall = 'opendir'
      throw error
    })
    if (!info.isDirectory()) {
      const error = new Error(`ENOTDIR: not a directory, scandir '${String(path)}'`) as NodeJS.ErrnoException
      error.code = 'ENOTDIR'
      error.syscall = 'opendir'
      throw error
    }
    return original(path, options)
  }

  const exported = Object.keys(real).filter(name => name !== 'opendir' && name !== 'default')
  const source = replacementSource(exported)
  Object.defineProperty(globalThis, Symbol.for(REAL_PROMISES), { value: real, configurable: true })
  registerHooks({
    load(url, context, nextLoad) {
      if (url !== 'node:fs/promises') return nextLoad(url, context)
      return { format: 'module', source, shortCircuit: true }
    },
  })
}

if (needsOpendirGuard()) installOpendirGuard()
