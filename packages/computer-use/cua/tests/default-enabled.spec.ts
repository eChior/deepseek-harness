/** Computer Use starts on by default except on Windows 7 without .NET Framework 4.8. */
import { expect, it, vi } from 'vitest'
import { enabledByDefault, readDotNetRelease } from '../src/default-enabled.ts'

it('turns Computer Use on outside Windows 7 without reading the registry', () => {
  const read = vi.fn(() => undefined)
  expect(enabledByDefault('darwin', '25.0.0', read)).toBe(true)
  expect(enabledByDefault('win32', '10.0.19045', read)).toBe(true)
  expect(enabledByDefault('win32', '6.3.9600', read)).toBe(true)
  expect(read).not.toHaveBeenCalled()
})

it('turns Computer Use on for Windows 7 only with .NET Framework 4.8', () => {
  // 528049 is .NET Framework 4.8 on Windows 7; 461814 is 4.7.2.
  expect(enabledByDefault('win32', '6.1.7601', () => 528_049)).toBe(true)
  expect(enabledByDefault('win32', '6.1.7601', () => 528_040)).toBe(true)
  expect(enabledByDefault('win32', '6.1.7601', () => 461_814)).toBe(false)
  expect(enabledByDefault('win32', '6.1.7601', () => undefined)).toBe(false)
})

it.runIf(process.platform === 'win32')('reads the installed .NET Framework release from the registry', () => {
  // Windows 10 1903 and later include .NET Framework 4.8.
  expect(readDotNetRelease()).toBeGreaterThanOrEqual(528_040)
})
