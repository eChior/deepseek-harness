/** Windows 7 app-cast companions started as children of the Host. */
import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createWindows7CompanionLauncher } from '../src/app-cast-companion.ts'

const socket = '\\\\.\\pipe\\dsh-app-cast-0123456789ab'
let directory = ''
let helper = ''
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-app-cast-companion-'))
  helper = join(directory, 'dsh-cua-windows.exe')
  await writeFile(helper, 'helper executable')
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(directory, { recursive: true, force: true })
})

/** A started companion as the test drives it. */
interface Child {
  spec: Parameters<SubprocessRuntime['spawn']>[0]
  stdout: PassThrough
  exit: (code?: number) => void
  terminate: ReturnType<typeof vi.fn>
}

/** Children that the test drives: `exit` ends one, and `terminate` ends it unless `stubborn` is set. */
function fixture(stubborn = false) {
  const children: Child[] = []
  let stderr = ''
  const spawn = vi.fn((spec: Parameters<SubprocessRuntime['spawn']>[0]): SubprocessHandle => {
    const stdout = new PassThrough()
    const done = Promise.withResolvers<{ exitCode: number; signal: null }>()
    const exit = (code = 0): void => { done.resolve({ exitCode: code, signal: null }) }
    const terminate = vi.fn(() => { if (!stubborn) exit(1) })
    children.push({ spec, stdout, exit, terminate })
    return { stdin: undefined, stdout, stderr: undefined, control: undefined, done: done.promise, terminate,
      collected: { stderr: { readFrom: () => ({ text: stderr, nextOffset: stderr.length, lossy: false }) } },
      waitForExit: async () => { await done.promise; return true } }
  })
  const warn = vi.fn()
  const launcher = createWindows7CompanionLauncher({ subprocess: { spawn } }, helper, 50, { warn })
  return { launcher, spawn, children, warn, writeStderr: (text: string) => { stderr = text } }
}

it('starts the helper in app-cast mode on the Host pipe and holds it until the signal aborts', async () => {
  const f = fixture()
  const hold = new AbortController()
  const started = f.launcher.startCompanion('app-cast', socket, hold.signal)
  await vi.waitFor(() => { expect(f.children).toHaveLength(1) })
  const path = await realpath(helper)
  const digest = createHash('sha256').update('helper executable').digest('hex')
  expect(f.children[0]?.spec).toEqual({
    argv: [path, '--app-cast', socket, '--runtime-key', digest, '--connect-timeout-ms', '10000', '--host-pid', String(process.pid)],
    cwd: dirname(path), graceMs: 50, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 65_536 } },
  })
  f.children[0]?.stdout.write('{"ready":')
  f.children[0]?.stdout.write('true}\r\n')
  await expect(started).resolves.toBeUndefined()
  // Closing the pipe ends the companion on its own; the abort only waits for that, past the 50 ms grace.
  hold.abort()
  f.children[0]?.exit()
  await new Promise((resolve) => { setTimeout(resolve, 100) })
  expect(f.children[0]?.terminate).not.toHaveBeenCalled()
})

it('terminates a companion that outlives its pipe by the grace period', async () => {
  const f = fixture()
  const hold = new AbortController()
  const started = f.launcher.startCompanion('app-cast', socket, hold.signal)
  await vi.waitFor(() => { expect(f.children).toHaveLength(1) })
  f.children[0]?.stdout.write('{"ready":true}\n')
  await started
  hold.abort()
  await vi.waitFor(() => { expect(f.children[0]?.terminate).toHaveBeenCalledOnce() })
})

it('rejects with the diagnostics of a companion that exits before readiness', async () => {
  const f = fixture()
  const started = f.launcher.startCompanion('app-cast', socket, new AbortController().signal)
  await vi.waitFor(() => { expect(f.children).toHaveLength(1) })
  f.writeStderr('UNSUPPORTED: The app-cast companion serves Windows 7 only\n')
  f.children[0]?.exit(4294967295)
  await expect(started).rejects.toMatchObject({ code: 'NATIVE_EXITED' })
  await expect(started).rejects.toThrow(
    'The app-cast companion exited before readiness (4294967295): UNSUPPORTED: The app-cast companion serves Windows 7 only')
})

it('terminates a companion that writes anything but readiness', async () => {
  const f = fixture()
  const started = f.launcher.startCompanion('app-cast', socket, new AbortController().signal)
  await vi.waitFor(() => { expect(f.children).toHaveLength(1) })
  f.children[0]?.stdout.write('hello\n')
  await expect(started).rejects.toMatchObject({ code: 'NATIVE_PROTOCOL' })
  expect(f.children[0]?.terminate).toHaveBeenCalled()
  const flood = f.launcher.startCompanion('app-cast', socket, new AbortController().signal)
  await vi.waitFor(() => { expect(f.children).toHaveLength(2) })
  f.children[1]?.stdout.write('x'.repeat(2048))
  await expect(flood).rejects.toMatchObject({ code: 'NATIVE_PROTOCOL' })
})

it('abandons a start when its signal aborts before readiness', async () => {
  const f = fixture()
  const hold = new AbortController()
  const started = f.launcher.startCompanion('app-cast', socket, hold.signal)
  await vi.waitFor(() => { expect(f.children).toHaveLength(1) })
  const reason = new Error('preview closed')
  hold.abort(reason)
  await expect(started).rejects.toBe(reason)
  expect(f.children[0]?.terminate).toHaveBeenCalled()
  await expect(f.launcher.startCompanion('app-cast', socket, hold.signal)).rejects.toBe(reason)
})

it('disposal stops running companions and refuses new ones', async () => {
  const f = fixture(true)
  const started = f.launcher.startCompanion('app-cast', socket, new AbortController().signal)
  await vi.waitFor(() => { expect(f.children).toHaveLength(1) })
  f.children[0]?.stdout.write('{"ready":true}\n')
  await started
  const disposed = f.launcher.dispose()
  await vi.waitFor(() => { expect(f.children[0]?.terminate).toHaveBeenCalled() })
  f.children[0]?.exit()
  await disposed
  await expect(f.launcher.startCompanion('app-cast', socket, new AbortController().signal)).rejects.toMatchObject({ code: 'NATIVE_CLOSED' })
})
