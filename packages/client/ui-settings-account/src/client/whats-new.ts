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
  ['whatsNewUpdate6Title', 'whatsNewUpdate6Body'],
]

/** Schematic used by an existing-feature card; the numbers match its ordered steps. */
export type WhatsNewFeatureDiagram = 'redaction' | 'knowledge' | 'skills' | 'builtin' | 'writeback'

/** One existing-feature card: name, description, location, schematic, and usage steps. */
export interface WhatsNewFeatureEntry {
  /** Translated feature name key. */
  title: AccountKey
  /** Translated description key. */
  body: AccountKey
  /** Translated entry-point key. */
  where: AccountKey
  /** Which miniature interface diagram this card draws. */
  diagram: WhatsNewFeatureDiagram
  /** Three ordered usage steps, each a translated key. */
  steps: readonly [AccountKey, AccountKey, AccountKey]
}

/** Existing-feature entries shown in the reference section. */
export const WHATS_NEW_FEATURES: readonly WhatsNewFeatureEntry[] = [
  {
    title: 'whatsNewFeatureRedactionTitle',
    body: 'whatsNewFeatureRedactionBody',
    where: 'whatsNewFeatureRedactionWhere',
    diagram: 'redaction',
    steps: ['whatsNewFeatureRedactionStep1', 'whatsNewFeatureRedactionStep2', 'whatsNewFeatureRedactionStep3'],
  },
  {
    title: 'whatsNewFeatureKnowledgeTitle',
    body: 'whatsNewFeatureKnowledgeBody',
    where: 'whatsNewFeatureKnowledgeWhere',
    diagram: 'knowledge',
    steps: ['whatsNewFeatureKnowledgeStep1', 'whatsNewFeatureKnowledgeStep2', 'whatsNewFeatureKnowledgeStep3'],
  },
  {
    title: 'whatsNewFeatureSkillsTitle',
    body: 'whatsNewFeatureSkillsBody',
    where: 'whatsNewFeatureSkillsWhere',
    diagram: 'skills',
    steps: ['whatsNewFeatureSkillsStep1', 'whatsNewFeatureSkillsStep2', 'whatsNewFeatureSkillsStep3'],
  },
  {
    title: 'whatsNewFeatureBuiltinsTitle',
    body: 'whatsNewFeatureBuiltinsBody',
    where: 'whatsNewFeatureBuiltinsWhere',
    diagram: 'builtin',
    steps: ['whatsNewFeatureBuiltinsStep1', 'whatsNewFeatureBuiltinsStep2', 'whatsNewFeatureBuiltinsStep3'],
  },
  {
    title: 'whatsNewFeatureWritebackTitle',
    body: 'whatsNewFeatureWritebackBody',
    where: 'whatsNewFeatureWritebackWhere',
    diagram: 'writeback',
    steps: ['whatsNewFeatureWritebackStep1', 'whatsNewFeatureWritebackStep2', 'whatsNewFeatureWritebackStep3'],
  },
]
