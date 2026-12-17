import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { expect, it } from 'vitest'
import lock from './lock.json' with { type: 'json' }
import { unpackPrimaryRuntimeWheel } from './prepare.ts'
import { prunePrimaryRuntimePythonTests } from './prune-python-tests.ts'

const records = {
  lxml: `lxml-${lock.pythonPackages.lxml}.dist-info/RECORD`,
  openpyxl: `openpyxl-${lock.pythonPackages.openpyxl}.dist-info/RECORD`,
}

it('removes only lxml/openpyxl test directories and keeps retained wheel files and RECORD hashes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'primary-python-pruning-'))
  try {
    const removed = [
      'lxml/tests/test_etree.py', 'lxml/etree/tests/test_core.py', 'lxml/etree/tests/data/values,small.csv',
      'lxml/includes/tests/test_utils.py', 'openpyxl/tests/io/test_excel.py', 'openpyxl/tests/io/data/workbook.xlsx',
    ]
    const retained = [
      'lxml/__init__.py', 'lxml/etree/etree.so', 'lxml/etree/etree.pyd',
      'lxml/includes/__init__.py', 'lxml/etree/tests.py', 'lxml/data/values,small.csv',
      'openpyxl/__init__.py', 'openpyxl/testing.py', 'openpyxl/_testing/__init__.py', 'openpyxl/_libs/testing.pyd',
      `lxml-${lock.pythonPackages.lxml}.dist-info/licenses/LICENSE.txt`,
      `openpyxl-${lock.pythonPackages.openpyxl}.dist-info/LICENSE`,
      'other/tests/test_other.py', 'lxml_extra/tests/test_extra.py',
    ]
    const files = Object.fromEntries([...removed, ...retained].map(path => [path, Buffer.from(`contents of ${path}\n`)]))
    // Quoted paths exercise RECORD's CSV encoding even when a filename contains a comma.
    const row = (path: string): string => `"${path}",sha256=${createHash('sha256').update(files[path]!).digest('base64url')},${files[path]!.length}\n`
    for (const [name, record] of Object.entries(records)) {
      const paths = [...removed, ...retained].filter(path => path.startsWith(`${name}/`) || path.startsWith(`${name}-`))
      files[record] = Buffer.from(`${paths.map(row).join('')}${record},,\n`)
    }
    const archive = join(root, 'libraries.whl')
    const sitePackages = join(root, 'site-packages')
    const wheel = Buffer.from(zipSync(files))
    await writeFile(archive, wheel)
    await unpackPrimaryRuntimeWheel(archive, sitePackages)
    await mkdir(join(sitePackages, 'lxml/empty/tests'), { recursive: true })

    prunePrimaryRuntimePythonTests(sitePackages)

    for (const path of [...removed, 'lxml/tests', 'lxml/empty/tests', 'openpyxl/tests']) {
      await expect(readFile(join(sitePackages, path))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    for (const path of retained) expect(await readFile(join(sitePackages, path))).toEqual(files[path])
    for (const [name, record] of Object.entries(records)) {
      const lines = (await readFile(join(sitePackages, record), 'utf8')).trimEnd().split('\n')
      const expected = retained.filter(path => path.startsWith(`${name}/`) || path.startsWith(`${name}-`))
      expect(lines).toHaveLength(expected.length + 1)
      for (const path of expected) {
        const expectedRow = row(path).trimEnd()
        expect(lines).toContain(path.includes(',') ? expectedRow : expectedRow.replace(`"${path}"`, path))
      }
      expect(lines).toContain(`${record},,`)
    }
    expect(await readFile(archive)).toEqual(wheel)
    const before = await Promise.all(Object.values(records).map(record => readFile(join(sitePackages, record))))
    prunePrimaryRuntimePythonTests(sitePackages)
    expect(await Promise.all(Object.values(records).map(record => readFile(join(sitePackages, record))))).toEqual(before)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['"unterminated,,\n', 'lxml/tests/test_etree.py,\n', '', ',,\n'])(
  'rejects malformed installed-file records before deleting that distribution\'s tests: %j', async (record) => {
    const root = await mkdtemp(join(tmpdir(), 'primary-python-record-'))
    try {
      await mkdir(join(root, `lxml-${lock.pythonPackages.lxml}.dist-info`))
      await writeFile(join(root, records.lxml), record)
      await mkdir(join(root, 'lxml/tests'), { recursive: true })
      const testFile = join(root, 'lxml/tests/test_etree.py')
      await writeFile(testFile, 'test fixture\n')
      expect(() => { prunePrimaryRuntimePythonTests(root) }).toThrow('invalid wheel RECORD')
      expect(await readFile(testFile, 'utf8')).toBe('test fixture\n')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
