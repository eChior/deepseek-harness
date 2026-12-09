/**
 * Keeps `fs.opendir()` off its failure path on the Node builds that crash there.
 *
 * Node 24.20.0 exits with an access violation when `opendir()` rejects with ENOENT and the
 * request is then collected. Probing with `stat()` first keeps `opendir()` on the success
 * path, which never crashed; Node 24.21.0 fixes the failure path itself, so this installs
 * only below that version.
 *
 * Replacing the `fs.promises.opendir` property covers every caller, including a plugin that
 * writes `import { opendir } from 'node:fs/promises'`: a builtin's ESM namespace is built from
 * the current export values when it is first imported, so a named import binds the replacement
 * as long as this ran first. That ordering is the whole point — the shell loads this file with
 * `--import` before the Host entry, because the bundled entry evaluates its package imports
 * (which already touch `node:fs/promises`) before any inlined guard code could run.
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
 * Replaces `fs.promises.opendir` with a probe-then-open wrapper.
 * Safe to call more than once; only the first call installs anything.
 * @returns Nothing.
 */
export function installOpendirGuard(): void {
  if (installed) return
  installed = true
  const original = fsPromises.opendir.bind(fsPromises)
  fsPromises.opendir = async (path, options) => {
    const info = await fsPromises.stat(path).catch((error: NodeJS.ErrnoException) => {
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
}

if (needsOpendirGuard()) installOpendirGuard()
