import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { migrateLegacyDefaultModel } from '../src/migrate-default-model.ts'

function patchDirectory(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-default-model-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  writeFileSync(join(dir, 'cordis.patch.yml'), contents)
  return dir
}

describe('migrateLegacyDefaultModel', () => {
  it('renames the saved legacy model and fills the default low effort', () => {
    const dir = patchDirectory(`- insert:
    - id: agent-default-model
      name: '@deepseek-ai/dsh-agent-default-model'
      config:
        provider: qwen
        model: deepseek-v4.1-flash-1017
`)
    migrateLegacyDefaultModel(dir)
    const text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')
    expect(text).toContain('model: deepseek-v4.1-flash-1214')
    expect(text).not.toContain('deepseek-v4.1-flash-1017')
    expect(text).toContain('reasoningEffort: low')
  })

  it('fills a missing effort for the current model and keeps an explicit effort', () => {
    const missing = patchDirectory(`- insert:
    - id: agent-default-model
      name: '@deepseek-ai/dsh-agent-default-model'
      config:
        provider: qwen
        model: deepseek-v4.1-flash-1214
`)
    migrateLegacyDefaultModel(missing)
    expect(readFileSync(join(missing, 'cordis.patch.yml'), 'utf8')).toContain('reasoningEffort: low')

    const explicit = patchDirectory(`- insert:
    - id: agent-default-model
      config:
        provider: qwen
        model: deepseek-v4.1-flash-1214
        reasoningEffort: high
`)
    const before = readFileSync(join(explicit, 'cordis.patch.yml'), 'utf8')
    migrateLegacyDefaultModel(explicit)
    const after = readFileSync(join(explicit, 'cordis.patch.yml'), 'utf8')
    expect(after).toBe(before)
    expect(after).toContain('reasoningEffort: high')
  })

  it('rewrites a top-level profile row without a patch wrapper', () => {
    const dir = patchDirectory(`- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: qwen
    model: deepseek-v4.1-flash-1017
`)
    migrateLegacyDefaultModel(dir)
    const text = readFileSync(join(dir, 'cordis.patch.yml'), 'utf8')
    expect(text).toContain('model: deepseek-v4.1-flash-1214')
    expect(text).toContain('reasoningEffort: low')
  })

  it('leaves unrelated providers and rows unchanged and ignores a missing profile patch', () => {
    const unrelated = patchDirectory(`- insert:
    - id: agent-default-model
      config:
        provider: other
        model: deepseek-v4.1-flash-1017
    - id: other-row
      config:
        model: deepseek-v4.1-flash-1017
`)
    const before = readFileSync(join(unrelated, 'cordis.patch.yml'), 'utf8')
    migrateLegacyDefaultModel(unrelated)
    expect(readFileSync(join(unrelated, 'cordis.patch.yml'), 'utf8')).toBe(before)

    const empty = mkdtempSync(join(tmpdir(), 'dsh-default-model-empty-'))
    onTestFinished(() => { rmSync(empty, { recursive: true, force: true }) })
    migrateLegacyDefaultModel(empty)
    expect(existsSync(join(empty, 'cordis.patch.yml'))).toBe(false)
  })
})
