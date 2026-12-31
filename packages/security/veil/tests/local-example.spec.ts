/**
 * The department upload example ships as executable documentation: it must
 * parse without warnings and demonstrate the placeholder forms the current
 * company list uses, not an older syntax.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { RedactionMap, checkLocalText, compileRules, isUsable, parseTermList, redactText } from '../src/index.ts'

const EXAMPLE = readFileSync(new URL('../assets/terms-local.example.yaml', import.meta.url), 'utf8')

describe('the shipped department upload example', () => {
  it('parses cleanly and shows the current category and alias-group syntax', () => {
    const parsed = parseTermList(EXAMPLE)
    expect(parsed.problems).toEqual([])
    expect(checkLocalText(EXAMPLE)).toEqual([])
    expect(isUsable(parsed)).toBe(true)
    expect(parsed.revision).toBe('2026-12-08-部门示例')
    expect(parsed.categories.map(category => category.id)).toEqual([
      'department',
      'project',
      'document',
      'product',
      'holder',
      'craft-metric',
      'recipe',
    ])
    const holder = parsed.categories.find(category => category.id === 'holder')
    expect(holder?.codeMap).toEqual({
      远山示例制药有限公司: '1.1',
      远山示例制药: '1.2',
      远山示例: '1.3',
    })
    expect(parsed.categories.find(category => category.id === 'recipe')?.patterns.length).toBeGreaterThan(0)
  })

  it('redacts its sample text into the documented placeholder forms', () => {
    const rules = compileRules(parseTermList(EXAMPLE))
    const map = new RedactionMap()
    const result = redactText(
      '青禾专项的热封温度 180℃，远山示例制药有限公司、远山示例制药、远山示例；批量 25.5kg 投料，占比 12.5%。',
      rules,
      map,
    )
    expect(result.text).toBe(
      '[本部门-1]的[工艺-1] 180℃，[公司1-1]、[公司1-2]、[公司1-3]；[处方-1] 投料，[处方-2]。',
    )
    expect(result.placeholders).toEqual([
      '[本部门-1]',
      '[工艺-1]',
      '[公司1-1]',
      '[公司1-2]',
      '[公司1-3]',
      '[处方-1]',
      '[处方-2]',
    ])
  })
})
