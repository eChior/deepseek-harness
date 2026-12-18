/**
 * Release identifier and dictionary keys for the first-open highlights dialog.
 * Keep {@link WHATS_NEW_VERSION} in sync with the package version when a release ships.
 */
import type { AccountKey } from './locales.ts'

/** Release whose highlights this client build shows. */
export const WHATS_NEW_VERSION = '0.3.0-rc.4'

/** localStorage key recording the last release whose highlights were acknowledged. */
export const WHATS_NEW_SEEN_KEY = 'dsh.whatsNew.seen'

/** Update entries: translated title key and body key. */
export const WHATS_NEW_UPDATES: readonly (readonly [title: AccountKey, body: AccountKey])[] = [
  ['whatsNewUpdate1Title', 'whatsNewUpdate1Body'],
  ['whatsNewUpdate2Title', 'whatsNewUpdate2Body'],
  ['whatsNewUpdate3Title', 'whatsNewUpdate3Body'],
  ['whatsNewUpdate4Title', 'whatsNewUpdate4Body'],
]

/** Existing-feature entries: translated name key, description key, and where-to-find key. */
export const WHATS_NEW_FEATURES: readonly (readonly [name: AccountKey, body: AccountKey, where: AccountKey])[] = [
  ['whatsNewFeatureRedactionTitle', 'whatsNewFeatureRedactionBody', 'whatsNewFeatureRedactionWhere'],
  ['whatsNewFeatureKnowledgeTitle', 'whatsNewFeatureKnowledgeBody', 'whatsNewFeatureKnowledgeWhere'],
  ['whatsNewFeatureSkillsTitle', 'whatsNewFeatureSkillsBody', 'whatsNewFeatureSkillsWhere'],
  ['whatsNewFeatureImageTitle', 'whatsNewFeatureImageBody', 'whatsNewFeatureImageWhere'],
  ['whatsNewFeatureModelsTitle', 'whatsNewFeatureModelsBody', 'whatsNewFeatureModelsWhere'],
  ['whatsNewFeaturePluginsTitle', 'whatsNewFeaturePluginsBody', 'whatsNewFeaturePluginsWhere'],
  ['whatsNewFeatureWritebackTitle', 'whatsNewFeatureWritebackBody', 'whatsNewFeatureWritebackWhere'],
]
