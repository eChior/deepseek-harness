/**
 * Windows 7 application previews. The app-cast plugin's own helper needs Windows Graphics Capture and Direct3D NT
 * handles, which Windows 7 lacks; there this provider's helper serves as the app-cast companion and sends JPEG frames
 * over the same line protocol (native/entry/AppCastCompanion.cs).
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { CuaCompanionLauncher } from '@deepseek-ai/dsh-cua'
import { NativeError } from '@deepseek-ai/dsh-cua/native-client'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

/** The Host listens before the launch, so reaching its pipe takes no longer than a process start. */
const PIPE_CONNECT_TIMEOUT_MS = 10_000
/** The companion's readiness line on its own standard output, written after the handshake on the pipe. */
const READY_LINE = '{"ready":true}'

/** The launcher this provider installs on Windows 7, with the disposal that stops its remaining companions. */
export interface CompanionLauncher extends CuaCompanionLauncher {
  /** Reject new launches and stop the running companions. @returns Completion after they exit. */
  dispose(): Promise<void>
}

/**
 * Start each companion as a child of the Host. It connects to the Host's pipe and ends when the pipe closes; the
 * signal's abort waits a grace period for that before terminating it.
 * @param owner - Provider owning the child processes.
 * @param helperPath - The provider's helper executable.
 * @param graceMs - Time a companion has to exit after its pipe closes.
 * @param logger - Receives a companion that fails to stop.
 * @returns The launcher.
 */
export function createWindows7CompanionLauncher(owner: { subprocess: Pick<SubprocessRuntime, 'spawn'> }, helperPath: string,
  graceMs: number, logger: { warn(error: unknown): void }): CompanionLauncher {
  let disposed = false
  /** Stops of the running companions; disposal stops them at once. */
  const running = new Set<(now: boolean) => Promise<void>>()
  return {
    async startCompanion(kind, socket, signal) {
      signal.throwIfAborted()
      if (disposed) throw new NativeError('NATIVE_CLOSED', 'The Windows companion launcher is closing.')
      const path = await realpath(helperPath)
      // The helper refuses to start when the executable changed after the Host read it.
      const digest = createHash('sha256')
      for await (const chunk of createReadStream(path, { signal })) digest.update(chunk as Buffer)
      signal.throwIfAborted()
      const handle = owner.subprocess.spawn({
        argv: [path, '--app-cast', socket, '--runtime-key', digest.digest('hex'),
          '--connect-timeout-ms', String(PIPE_CONNECT_TIMEOUT_MS), '--host-pid', String(process.pid)],
        cwd: dirname(path), graceMs,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 65_536 } },
      })
      let stopping: Promise<void> | undefined
      const stop = (now = false): Promise<void> => {
        if (now) handle.terminate()
        stopping ??= (async () => {
          const timer = setTimeout(() => { handle.terminate() }, graceMs)
          try {
            await handle.done.catch(() => {})
            await handle.waitForExit()
          } finally {
            clearTimeout(timer)
            running.delete(stop)
            signal.removeEventListener('abort', aborted)
          }
        })()
        return stopping
      }
      const aborted = (): void => { void stop().catch((error: unknown) => { logger.warn(error) }) }
      running.add(stop)
      signal.addEventListener('abort', aborted, { once: true })
      try {
        await ready(handle, kind, signal)
      } catch (error) {
        await stop(true).catch((stopError: unknown) => { logger.warn(stopError) })
        throw error
      }
    },
    async dispose() {
      disposed = true
      await Promise.all(Array.from(running, stop => stop(true)))
    },
  }
}

/** Wait for the companion's readiness line; an exit or abort first rejects with its diagnostics. */
async function ready(handle: SubprocessHandle, kind: string, signal: AbortSignal): Promise<void> {
  const stdout = handle.stdout
  if (!stdout) throw new NativeError('NATIVE_STARTUP', `The ${kind} companion has no output stream`)
  const line = Promise.withResolvers<string>()
  let text = ''
  const read = (chunk: Buffer): void => {
    text += chunk.toString('utf8')
    const end = text.indexOf('\n')
    if (end >= 0) line.resolve(text.slice(0, end).trim())
    else if (text.length > 1024) line.reject(new NativeError('NATIVE_PROTOCOL', `The ${kind} companion wrote unexpected output`))
  }
  stdout.on('data', read)
  const exited = handle.done.then((outcome) => {
    const diagnostic = handle.collected.stderr?.readFrom(0).text.trim() || 'no diagnostic output'
    throw new NativeError('NATIVE_EXITED', `The ${kind} companion exited before readiness (${String(outcome.exitCode)}): ${diagnostic}`)
  })
  const abort = Promise.withResolvers<never>()
  const aborted = (): void => { abort.reject(signal.reason) }
  signal.addEventListener('abort', aborted, { once: true })
  try {
    const first = await Promise.race([line.promise, exited, abort.promise])
    if (first !== READY_LINE) throw new NativeError('NATIVE_PROTOCOL', `The ${kind} companion wrote unexpected output`)
  } finally {
    signal.removeEventListener('abort', aborted)
    stdout.off('data', read)
    // Nothing else is expected; draining keeps a stray write from blocking the companion.
    stdout.resume()
    void exited.catch(() => {})
    void line.promise.catch(() => {})
  }
}
