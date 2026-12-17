/**
 * Whether Computer Use starts on for a profile that has not set it. Windows 7 builds turn it on only where .NET
 * Framework 4.8 is installed: the Windows helpers target it, Windows 7 has it only when the user installed it, and
 * without it the .NET loader asks to install it each time Desktop starts the helper, which happens at startup while
 * Computer Use is on. A user who turns Computer Use on without it still gets that prompt, which names what is missing.
 */
import { execFileSync } from 'node:child_process'
import { release } from 'node:os'
import { win32 } from 'node:path'

/** Release value of .NET Framework 4.8, the lowest version the Windows helpers run on. */
const DOT_NET_48_RELEASE = 528_040

/**
 * Decide the default of `ui-cua.enabled`.
 * @param platform Host platform.
 * @param osRelease Host operating system release; Windows 7 reports 6.1.
 * @param readRelease Reads the installed .NET Framework 4.x Release value.
 * @returns False only on Windows 7 without .NET Framework 4.8.
 */
export function enabledByDefault(platform: NodeJS.Platform = process.platform, osRelease = release(),
  readRelease: () => number | undefined = readDotNetRelease): boolean {
  if (platform !== 'win32' || !osRelease.startsWith('6.1.')) return true
  const installed = readRelease()
  return installed !== undefined && installed >= DOT_NET_48_RELEASE
}

/**
 * Read the .NET Framework 4.x Release value with the system's reg.exe, as Microsoft documents its detection.
 * @returns The Release value, or undefined when .NET Framework 4.5 or later is absent or the registry cannot be read.
 */
export function readDotNetRelease(): number | undefined {
  const reg = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
  try {
    // The output is in the console code page; only its ASCII parts are read.
    const output = execFileSync(reg, ['query', 'HKLM\\SOFTWARE\\Microsoft\\NET Framework Setup\\NDP\\v4\\Full', '/v', 'Release'],
      { encoding: 'latin1', windowsHide: true, timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] })
    const match = /\bRelease\s+REG_DWORD\s+0x([0-9a-f]+)/iu.exec(output)
    return match?.[1] === undefined ? undefined : Number.parseInt(match[1], 16)
  } catch {
    // reg.exe exits with an error when the key or value is missing.
    return undefined
  }
}
