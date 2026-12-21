import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { RedactionService } from '../src/index.ts'

const TERMS = `version: 1
revision: 'structured-1'
categories:
  - id: product
    label: 产品
    terms:
      - 红霉素肠溶胶囊
    patterns: []
`

async function mount(): Promise<Context> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-redaction-structured-'))
  const termsPath = join(directory, 'terms.yaml')
  await writeFile(termsPath, TERMS, 'utf8')
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  await ctx.plugin(RedactionService, {
    termsPath,
    cacheDirectory: join(directory, 'cache'),
    remote: '',
    refreshMinutes: 0,
    vision: false,
    includeRoster: false,
  })
  await ctx.veil.load()
  ctx.veil.redactText('红霉素肠溶胶囊')
  return ctx
}

describe('redacting structured tool results', () => {
  it('rewrites the value a nested run_code call receives', async () => {
    const ctx = await mount()
    const result = {
      isError: false,
      content: [{ type: 'text', text: 'notes.md:1: [产品-1] 180℃' }],
      value: { matches: [{ path: 'notes.md', lineNumber: 1, line: '红霉素肠溶胶囊 180℃' }] },
    }
    const exec = {
      name: 'grep',
      arguments: { pattern: '温度' },
      callId: 'call-1',
      parent: { callId: 'parent-1' },
      signal: new AbortController().signal,
      agent: undefined,
    }

    const decision = await ctx.waterfall(
      ctx as never,
      'tools/post-execute',
      exec as never,
      result as never,
      () => Promise.resolve({ kind: 'accept' as const }),
    ) as { kind: string; value?: { matches?: { line: string }[] } }

    expect(decision).toMatchObject({ kind: 'accept' })
    expect(decision).toHaveProperty('value.matches.0.line', '[产品-1] 180℃')
    expect(decision).not.toHaveProperty('content')
  })

  it('redacts the outer run_code content without replacing its value', async () => {
    const ctx = await mount()
    const result = {
      isError: false,
      content: [{ type: 'text', text: 'logs: 红霉素肠溶胶囊' }],
      value: { logs: ['红霉素肠溶胶囊'] },
    }
    const exec = {
      name: 'run_code',
      arguments: { code: 'console.log("x")' },
      callId: 'call-2',
      signal: new AbortController().signal,
      agent: undefined,
    }

    const decision = await ctx.waterfall(
      ctx as never,
      'tools/post-execute',
      exec as never,
      result as never,
      () => Promise.resolve({ kind: 'accept' as const }),
    ) as { kind: string }

    expect(decision).toMatchObject({
      kind: 'accept',
      content: [{ type: 'text', text: 'logs: [产品-1]' }],
    })
    expect(decision).not.toHaveProperty('value')
  })
})
