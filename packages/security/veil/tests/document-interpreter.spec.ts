import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn<(command: string, args: readonly string[], options?: { readonly shell?: boolean }) => unknown>(),
}))

vi.mock('node:child_process', () => ({ spawn: spawnMock, execFileSync: vi.fn() }))

/** One pipe of a fake interpreter process. */
class FakeStream extends EventEmitter {
  setEncoding(): this {
    return this
  }

  end(): void {}
}

/** An interpreter process the test answers on its behalf. */
class FakeChild extends EventEmitter {
  readonly stdin = new FakeStream()
  readonly stdout = new FakeStream()
  readonly stderr = new FakeStream()

  kill(): boolean {
    return true
  }
}

/** A probe that exits with the requested status. */
function probe(ok: boolean): FakeChild {
  const child = new FakeChild()
  queueMicrotask(() => {
    child.emit('close', ok ? 0 : 1)
  })
  return child
}

/** A restore run that reports one restored hit for `path`. */
function restore(path: string): FakeChild {
  const child = new FakeChild()
  queueMicrotask(() => {
    child.stdout.emit('data', `${JSON.stringify({ restored: 1, files: [{ path, hits: 1 }], skipped: [] })}\n`)
    child.emit('close', 0)
  })
  return child
}

/** Load a fresh module so the once-per-process interpreter probe starts empty. */
async function loadDocuments(): Promise<typeof import('../src/documents.ts')> {
  vi.resetModules()
  return import('../src/documents.ts')
}

/** Create a payload directory holding a dummy bundled interpreter. */
async function runtimeWithPython(): Promise<{ root: string; python: string }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-veil-runtime-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const python = join(root, 'dependencies', ...(process.platform === 'win32'
    ? ['python', 'python.exe']
    : ['python', 'bin', 'python3']))
  await mkdir(dirname(python), { recursive: true })
  await writeFile(python, '')
  return { root, python }
}

function stubInterpreterEnvironment(values: {
  readonly DSH_REDACTION_PYTHON?: string
  readonly DSH_PRIMARY_RUNTIME?: string
  readonly DSH_DESKTOP_PRIMARY_RUNTIME_DIR?: string
  readonly DSH_HOME?: string
}): void {
  vi.stubEnv('DSH_REDACTION_PYTHON', values.DSH_REDACTION_PYTHON)
  vi.stubEnv('DSH_PRIMARY_RUNTIME', values.DSH_PRIMARY_RUNTIME)
  vi.stubEnv('DSH_DESKTOP_PRIMARY_RUNTIME_DIR', values.DSH_DESKTOP_PRIMARY_RUNTIME_DIR)
  vi.stubEnv('DSH_HOME', values.DSH_HOME)
}

const MAPPINGS = [{ placeholder: '[产品-1]', original: '红霉素肠溶胶囊' }]

beforeEach(() => {
  spawnMock.mockReset()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('pythonCandidates', () => {
  it('names the shipped interpreter for Windows, macOS, and Linux', async () => {
    const { pythonCandidates } = await loadDocuments()
    const root = join(tmpdir(), 'dsh-primary-runtime')
    expect(pythonCandidates({ DSH_PRIMARY_RUNTIME: root }, 'win32')[0])
      .toBe(join(root, 'dependencies', 'python', 'python.exe'))
    expect(pythonCandidates({ DSH_PRIMARY_RUNTIME: root }, 'darwin')[0])
      .toBe(join(root, 'dependencies', 'python', 'bin', 'python3'))
    expect(pythonCandidates({ DSH_PRIMARY_RUNTIME: root }, 'linux')[0])
      .toBe(join(root, 'dependencies', 'python', 'bin', 'python3'))
  })

  it('prefers configured, packaged, development, and downloaded runtimes over PATH', async () => {
    const { pythonCandidates } = await loadDocuments()
    const configured = join(tmpdir(), 'configured-python', 'python.exe')
    const primary = join(tmpdir(), 'packaged-runtime')
    const development = join(tmpdir(), 'development-runtime')
    const home = join(tmpdir(), 'home')
    expect(pythonCandidates({
      DSH_REDACTION_PYTHON: configured,
      DSH_PRIMARY_RUNTIME: primary,
      DSH_DESKTOP_PRIMARY_RUNTIME_DIR: development,
      DSH_HOME: home,
    }, 'win32')).toEqual([
      configured,
      join(primary, 'dependencies', 'python', 'python.exe'),
      join(development, 'dependencies', 'python', 'python.exe'),
      join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
      'python.exe',
      'python',
    ])
  })

  it('probes a runtime named by two settings only once', async () => {
    const { pythonCandidates } = await loadDocuments()
    const primary = join(tmpdir(), 'packaged-runtime')
    const python = join(primary, 'dependencies', 'python', 'python.exe')
    expect(pythonCandidates({ DSH_REDACTION_PYTHON: python, DSH_PRIMARY_RUNTIME: primary }, 'win32'))
      .toEqual([python, 'python.exe', 'python'])
  })

  it('ignores empty settings and drops duplicate PATH fallbacks', async () => {
    const { pythonCandidates } = await loadDocuments()
    expect(pythonCandidates({
      DSH_REDACTION_PYTHON: '',
      DSH_PRIMARY_RUNTIME: '',
      DSH_DESKTOP_PRIMARY_RUNTIME_DIR: '',
      DSH_HOME: '',
    }, 'linux')).toEqual(['python3'])
    expect(pythonCandidates({}, 'win32')).toEqual(['python.exe', 'python'])
  })
})

describe('restore interpreter', () => {
  it('runs the restore pass with the python under DSH_PRIMARY_RUNTIME', async () => {
    const { root, python } = await runtimeWithPython()
    const document = join(root, '网络摄像机设备台账.xlsx')
    stubInterpreterEnvironment({ DSH_PRIMARY_RUNTIME: root, DSH_HOME: join(root, 'missing-home') })
    spawnMock.mockImplementation((command: string, args: readonly string[]) => {
      if (args[0] === '-c') return probe(command === python)
      return restore(document)
    })
    const { restoreDocuments } = await loadDocuments()

    const outcome = await restoreDocuments([document], MAPPINGS, root)

    expect(outcome).toEqual({ restored: 1, files: [{ path: document, hits: 1 }], skipped: [] })
    expect(spawnMock.mock.calls[0]?.[0]).toBe(python)
    expect(spawnMock.mock.calls[0]?.[1]).toEqual(['-c', 'pass'])
  })

  it('runs the restore pass with the development runtime under DSH_DESKTOP_PRIMARY_RUNTIME_DIR', async () => {
    const { root, python } = await runtimeWithPython()
    const document = join(root, '报告.docx')
    stubInterpreterEnvironment({ DSH_DESKTOP_PRIMARY_RUNTIME_DIR: root, DSH_HOME: join(root, 'missing-home') })
    spawnMock.mockImplementation((command: string, args: readonly string[]) => {
      if (args[0] === '-c') return probe(command === python)
      return restore(document)
    })
    const { restoreDocuments } = await loadDocuments()

    const outcome = await restoreDocuments([document], MAPPINGS, root)

    expect(outcome).toEqual({ restored: 1, files: [{ path: document, hits: 1 }], skipped: [] })
    expect(spawnMock.mock.calls[0]?.[0]).toBe(python)
  })

  it('reports that no interpreter could be started when every candidate fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-veil-no-python-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    stubInterpreterEnvironment({})
    spawnMock.mockImplementation(() => probe(false))
    const { restoreDocuments } = await loadDocuments()

    const outcome = await restoreDocuments([join(root, '台账.xlsx')], MAPPINGS, root)

    expect(outcome).toEqual({ restored: 0, files: [], skipped: [], error: 'no Python interpreter could be started' })
    expect(spawnMock.mock.calls.map(call => call[0])).toContain(process.platform === 'win32' ? 'python.exe' : 'python3')
    expect(spawnMock.mock.calls.every(call => call[1]?.[0] === '-c')).toBe(true)
  })
})
