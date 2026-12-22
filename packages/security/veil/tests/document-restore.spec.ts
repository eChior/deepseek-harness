/**
 * A model can only ever write placeholders into a document: the map that would
 * turn them back never reaches it. The file therefore has to be finished off
 * after the call that wrote it — and inside Python, because document encryption
 * whitelists that interpreter and refuses a read or write from this process.
 */
import { Context } from '@deepseek-ai/cordis'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync, zipSync } from 'fflate'
import { describe, expect, it, onTestFinished } from 'vitest'
import { RedactionService } from '../src/index.ts'

const TERMS = `version: 1
revision: 'documents-1'
categories:
  - id: product
    label: 产品
    terms:
      - 红霉素肠溶胶囊
    patterns: []
`

/** The interpreter the plugin spawns, named the same way here. */
const python = process.env.DSH_REDACTION_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')

/** Whether this machine can run the restore script at all. */
const interpreter = spawnSync(python, ['-c', 'print(1)'], { encoding: 'utf8' }).status === 0

async function scratch(): Promise<{ directory: string; cache: string; termsPath: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-redaction-documents-'))
  const termsPath = join(directory, 'terms.yaml')
  await writeFile(termsPath, TERMS, 'utf8')
  return { directory, cache: join(directory, 'cache'), termsPath }
}

async function mount(cache: string, termsPath: string): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(RedactionService, {
    termsPath,
    cacheDirectory: cache,
    remote: '',
    refreshMinutes: 0,
    vision: false,
    includeRoster: false,
  })
  await ctx.veil.load()
  return ctx
}

/** Run one tool call through the waterfall with `arguments` as its payload. */
async function call(ctx: Context, arguments_: unknown): Promise<void> {
  const exec = { name: 'bash', arguments: arguments_, callId: 'call-1', signal: new AbortController().signal }
  await ctx.waterfall(
    ctx as never,
    'tools/post-execute',
    exec as never,
    { content: [] } as never,
    () => Promise.resolve({ kind: 'accept' as const }),
  )
}

describe.skipIf(!interpreter)('documents a tool call wrote', () => {
  it('puts the original back into a markdown file the call named', async () => {
    const { directory, cache, termsPath } = await scratch()
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const ctx = await mount(cache, termsPath)

    const placeholder = ctx.veil.redactText('红霉素肠溶胶囊')
    expect(placeholder).toBe('[产品-1]')
    const path = join(directory, 'notes.md')
    await writeFile(path, `# 记录\n\n产品是 ${placeholder}\n`, 'utf8')

    await call(ctx, { command: `cat "${path}"` })

    expect(await readFile(path, 'utf8')).toContain('红霉素肠溶胶囊')
  })

  it('puts the original back into the XML part of a docx', async () => {
    const { directory, cache, termsPath } = await scratch()
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const ctx = await mount(cache, termsPath)

    const placeholder = ctx.veil.redactText('红霉素肠溶胶囊')
    const path = join(directory, '报告.docx')
    const archive = zipSync({
      '[Content_Types].xml': new TextEncoder().encode('<Types/>'),
      'word/document.xml': new TextEncoder().encode(`<w:t>${placeholder}</w:t>`),
    })
    await writeFile(path, archive)

    await call(ctx, { path })

    const bytes = await readFile(path)
    expect(Buffer.from(bytes).includes(Buffer.from('[产品-1]', 'utf8'))).toBe(false)
  })

  it('reads a part whose Chinese arrived as numeric character references', async () => {
    const { directory, cache, termsPath } = await scratch()
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const ctx = await mount(cache, termsPath)

    const placeholder = ctx.veil.redactText('红霉素肠溶胶囊')
    const path = join(directory, '表格.xlsx')
    const archive = zipSync({
      '[Content_Types].xml': new TextEncoder().encode('<Types/>'),
      'xl/sharedStrings.xml': new TextEncoder().encode(
        `<sst><si><t>&#20135;&#21697;&#26159;${placeholder}</t></si></sst>`,
      ),
    })
    await writeFile(path, archive)

    await call(ctx, { path })

    const members = unzipSync(await readFile(path))
    const shared = members['xl/sharedStrings.xml'] ?? new Uint8Array()
    const text = new TextDecoder().decode(shared)
    expect(text).toContain('红霉素肠溶胶囊')
    expect(text).not.toContain('[产品-1]')
  })

  it('leaves the file alone when the write-back switch is off', async () => {
    const { directory, cache, termsPath } = await scratch()
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const ctx = await mount(cache, termsPath)

    const placeholder = ctx.veil.redactText('红霉素肠溶胶囊')
    const path = join(directory, 'notes.md')
    await writeFile(path, `产品是 ${placeholder}\n`, 'utf8')
    ctx.veil.setMappings(false)

    await call(ctx, { path })

    expect(await readFile(path, 'utf8')).toContain(placeholder)
  })

  it('does not fail the call when the file is not there', async () => {
    const { directory, cache, termsPath } = await scratch()
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const ctx = await mount(cache, termsPath)
    ctx.veil.redactText('红霉素肠溶胶囊')

    await expect(call(ctx, { path: join(directory, 'absent.docx') })).resolves.toBeUndefined()
  })

  it('puts the original back into the bare shape an older build wrote', async () => {
    const { directory, cache, termsPath } = await scratch()
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const ctx = await mount(cache, termsPath)

    // Before the brackets, a placeholder reached the text as a bare code
    // between two word joiners. Those files are still on disk and still have
    // to come back, so both older shapes are read the same way.
    const path = join(directory, 'legacy.md')
    await writeFile(path, '产品是 ⁠产品-1⁠ 和 产品-1。', 'utf8')
    ctx.veil.redactText('红霉素肠溶胶囊')

    await call(ctx, { path })

    const restored = await readFile(path, 'utf8')
    expect(restored).toContain('产品是 红霉素肠溶胶囊 和 红霉素肠溶胶囊。')
  })

  it('puts the original back when the model spaced a placeholder out', async () => {
    const { directory, cache, termsPath } = await scratch()
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const ctx = await mount(cache, termsPath)
    // A model retyping the placeholder splits it; the spacing is not part
    // of the code the map holds, so all three spellings have to land.
    const path = join(directory, 'spaced.md')
    await writeFile(path, '[产品 1] 和 [产品- 1] 和 [产品 - 1]', 'utf8')
    ctx.veil.redactText('红霉素肠溶胶囊')

    await call(ctx, { path })

    expect(await readFile(path, 'utf8')).toBe('红霉素肠溶胶囊 和 红霉素肠溶胶囊 和 红霉素肠溶胶囊')
  })

  it('restores a document the session recorded as changed', async () => {
    const { directory, cache, termsPath } = await scratch()
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const ctx = await mount(cache, termsPath)
    const placeholder = ctx.veil.redactText('红霉素肠溶胶囊')
    const path = join(directory, '报告', '章节.md')
    await mkdir(join(directory, '报告'), { recursive: true })
    await writeFile(path, `产品是 ${placeholder}\n`, 'utf8')
    const unrelated = join(directory, '无关.md')
    await writeFile(unrelated, `产品是 ${placeholder}\n`, 'utf8')

    ctx.provide('workspaceChanges' as never, {
      summary: (sessionId: string, seq: number) => (
        sessionId === 'session-1' && seq === 7
          ? { cwd: directory, files: [{ path: '报告/章节.md' }] }
          : undefined
      ),
    } as never)
    ctx.emit('session/event', { header: { id: 'session-1' } } as never, {
      type: 'workspace/changes', seq: 7, data: { turn: 1 },
    } as never)

    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await readFile(path, 'utf8')).includes('红霉素肠溶胶囊')) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(await readFile(path, 'utf8')).toContain('红霉素肠溶胶囊')
    expect(await readFile(unrelated, 'utf8')).toBe(`产品是 ${placeholder}\n`)
  })
})
