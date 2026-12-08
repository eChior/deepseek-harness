import { promises as fsPromises } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installOpendirGuard, needsOpendirGuard } from '../src/opendir-guard.ts'

/** Rejection captured as a value so each assertion sees the error the caller would. */
function rejection(error: NodeJS.ErrnoException): NodeJS.ErrnoException {
  return error
}

describe('needsOpendirGuard', () => {
  it('covers versions below the first fix and only those', () => {
    expect(needsOpendirGuard('24.20.0')).toBe(true)
    expect(needsOpendirGuard('24.21.0')).toBe(false)
    expect(needsOpendirGuard('24.21.1')).toBe(false)
    expect(needsOpendirGuard('22.17.0')).toBe(true)
    expect(needsOpendirGuard('25.0.0')).toBe(false)
  })
})

describe('installOpendirGuard', () => {
  let root: string

  beforeAll(async () => {
    installOpendirGuard()
    root = await mkdtemp(join(tmpdir(), 'dsh-opendir-guard-'))
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('rejects a missing path on the opendir syscall', async () => {
    const error = await fsPromises.opendir(join(root, 'missing')).catch(rejection)
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe('ENOENT')
    expect(error.syscall).toBe('opendir')
  })

  it('rejects a file as ENOTDIR', async () => {
    const file = join(root, 'plain.txt')
    await writeFile(file, 'x')
    const error = await fsPromises.opendir(file).catch(rejection)
    expect(error.code).toBe('ENOTDIR')
    expect(error.syscall).toBe('opendir')
  })

  it('still opens a directory', async () => {
    const directory = await fsPromises.opendir(root)
    try {
      expect(await directory.read()).not.toBeUndefined()
    } finally {
      await directory.close()
    }
  })
})
