/**
 * Give the MFPlat shim something to forward to on Windows 7.
 *
 * `resources/mfplat/MFPlat.dll` answers `MFCreateDXGIDeviceManager`, which Windows 7's mfplat.dll
 * does not export, and forwards the rest to a DLL named `MFPlat_orig.dll`. The build cannot ship
 * that file: it would be the runner's own mfplat.dll, whose imports Windows 7 does not have, and
 * the loader then fails the shim as a whole and hands Chromium the null pointer it faults on.
 * Copying the target system's own `System32\mfplat.dll` beside the shim keeps every forwarded
 * export the one Windows 7 shipped.
 */

import { copyFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isPreWindows8, systemVersion } from './win7-environment.ts'

/** Name the shim's forwarded exports resolve to. */
export const MFPLAT_ORIGINAL = 'MFPlat_orig.dll'

/**
 * Place the target system's mfplat.dll beside the shim, once.
 *
 * Runs before the Host starts: the Host is a separate process and loads its own copy of the
 * shim, so the file has to be in place before it spawns. An application directory the user
 * cannot write leaves the shim unloadable exactly as before, so the failure is reported and the
 * start continues.
 * @param options - Directory holding the application executable, and the platform to judge.
 * @param options.applicationDirectory - Directory that already holds `MFPlat.dll`.
 * @param options.platform - Platform under which the shim is used.
 * @param options.systemVersion - Kernel version, defaulting to the one this process runs.
 * @param options.systemRoot - Windows directory, defaulting to `%SystemRoot%`.
 * @returns Path of the file that resolves the shim's forwards, or undefined when nothing was done.
 */
export function installWindows7Mfplat(options: {
  applicationDirectory: string
  platform?: NodeJS.Platform
  systemVersion?: string
  systemRoot?: string
}): string | undefined {
  const platform = options.platform ?? process.platform
  const version = options.systemVersion ?? systemVersion()
  if (platform !== 'win32' || !isPreWindows8(version)) return undefined
  if (!existsSync(join(options.applicationDirectory, 'MFPlat.dll'))) return undefined
  const target = join(options.applicationDirectory, MFPLAT_ORIGINAL)
  if (existsSync(target)) return target
  const source = join(options.systemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'mfplat.dll')
  try {
    copyFileSync(source, target)
    return target
  } catch (error) {
    // Windows 7 always has this DLL, so a copy failure is a permissions or disk problem; the
    // shim stays unloadable and the Host degrades the same way it does without this file.
    console.error(`dsh desktop: could not place ${MFPLAT_ORIGINAL} next to ${options.applicationDirectory}`, error)
    return undefined
  }
}
