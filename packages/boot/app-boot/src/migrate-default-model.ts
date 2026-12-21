/** Upgrade a saved default-model profile selection to the renamed model and low reasoning default. */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMap, isSeq, parseDocument } from 'yaml'

const ROW_ID = 'agent-default-model'
const LEGACY_MODEL = 'deepseek-v4.1-flash-1017'
const CURRENT_MODEL = 'deepseek-v4.1-flash-1214'

const yamlOptions = { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }] }

function replaceFile(path: string, contents: string): void {
  const target = existsSync(path) ? realpathSync(path) : path
  const temporary = target + '.' + randomUUID()
  try {
    writeFileSync(temporary, contents, { flag: 'wx', mode: existsSync(target) ? statSync(target).mode : 0o600 })
    renameSync(temporary, target)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/**
 * Rewrite a qwen default-model profile override saved by an earlier release:
 * the renamed model id becomes the current one and an omitted reasoning effort
 * takes the deployment default, while an explicit effort is preserved.
 * @param dir - Profile directory holding the user patch.
 */
export function migrateLegacyDefaultModel(dir: string): void {
  const path = join(dir, 'cordis.patch.yml')
  if (!existsSync(path)) return
  let document
  try {
    document = parseDocument(readFileSync(path, 'utf8'), yamlOptions)
    if (document.errors[0]) return
  } catch {
    return
  }
  if (!isSeq(document.contents)) return
  const state = { changed: false }
  const visitRow = (row: unknown): void => {
    if (!isMap(row) || row.get('id') !== ROW_ID) return
    const config = row.get('config')
    if (!isMap(config) || config.get('provider') !== 'qwen') return
    const model = config.get('model')
    if (model === LEGACY_MODEL) {
      config.set('model', CURRENT_MODEL)
      state.changed = true
    } else if (model !== CURRENT_MODEL) {
      return
    }
    if (!config.has('reasoningEffort')) {
      config.set('reasoningEffort', 'low')
      state.changed = true
    }
  }
  for (const item of document.contents.items) {
    if (!isMap(item)) continue
    visitRow(item)
    const inserted = item.get('insert')
    if (isSeq(inserted)) for (const row of inserted.items) visitRow(row)
  }
  if (state.changed) replaceFile(path, String(document))
}
