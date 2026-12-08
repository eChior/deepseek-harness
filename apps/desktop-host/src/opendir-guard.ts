/**
 * Keeps `fs.opendir()` off its failure path on the Electron builds that crash there.
 *
 * Node 24.20.0 exits with an access violation when `opendir()` rejects with ENOENT and the
 * request is then collected: the Windows 7 Electron build ships exactly that Node, and the
 * directory probes it runs for skill roots are mostly missing paths. Probing with `stat()`
 * first keeps `opendir()` on the success path, which never crashed; Node 24.21.0 fixes the
 * failure path itself, so this installs only below that version.
 *
 * Only callers that reach `opendir` through the module object (`fsPromises.opendir(...)`) are
 * covered: a named import is bound when its module evaluates and cannot be replaced afterwards.
 */

import { promises as fsPromises } from 'node:fs'

/** First Node minor where `opendir()` no longer crashes on its ENOENT path. */
const FIRST_FIXED_VERSION: readonly [number, number] = [24, 21]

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
 * Replaces `fs.promises.opendir` with a `stat` probe followed by the real call.
 * Safe to call more than once; only the first call installs the replacement.
 * @returns Nothing.
 */
export function installOpendirGuard(): void {
  if (installed) return
  installed = true
  const opendir = fsPromises.opendir.bind(fsPromises)
  fsPromises.opendir = async (path, options) => {
    const info = await fsPromises.stat(path).catch((error: NodeJS.ErrnoException) => {
      // Callers branch on the code and syscall of the operation they asked for.
      if (error.code === 'ENOENT') error.syscall = 'opendir'
      throw error
    })
    if (!info.isDirectory()) {
      const error = new Error(`ENOTDIR: not a directory, scandir '${String(path)}'`) as NodeJS.ErrnoException
      error.code = 'ENOTDIR'
      error.syscall = 'opendir'
      throw error
    }
    return opendir(path, options)
  }
}

if (process.platform === 'win32' && needsOpendirGuard()) installOpendirGuard()
