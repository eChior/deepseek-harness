/** First-open release highlights and a reference of existing features with their entry points. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { AccountSnapshot } from './AccountSection.tsx'
import type { AccountKey } from './locales.ts'
import {
  WHATS_NEW_FEATURES, WHATS_NEW_SEEN_KEY, WHATS_NEW_UPDATES, WHATS_NEW_VERSION,
  type WhatsNewFeatureDiagram,
} from './whats-new.ts'
import css from './WhatsNewNotice.module.css'

/** Account state consumed by the release highlights dialog. */
export interface WhatsNewNoticeInjected {
  hooks: {
    /** Signed-in state and desktop onboarding visibility. */
    account: HostObservable<AccountSnapshot>
  }
}

/** Composed props of the release highlights dialog. */
export type WhatsNewNoticeProps =
  PropsRuntime<'shell.overlay'> & PropsLocale<'settings.account'> & InjectFace<WhatsNewNoticeInjected>

type Translate = WhatsNewNoticeProps['t']

interface DesktopReleaseNotesBridge {
  subscribeWhatsNew?: (listener: () => void) => () => void
}

/** Numbered marker matching one ordered usage step, placed beside the mocked control it describes. */
function StepMark({ step }: { step: 1 | 2 | 3 }) {
  return <i className={css.stepInline} aria-hidden="true">{step}</i>
}

/** Title bar of a miniature interface, naming the app and (when given) the panel it shows. */
function DiagramTop({ t, labelKey }: { t: Translate; labelKey?: AccountKey }) {
  return (
    <div className={css.mockTop}>
      <span className={css.mockMark} aria-hidden="true">{t('whatsNewBrandMark')}</span>
      <span className={css.mockBrandName}>{t('whatsNewDiagramBrand')}</span>
      {labelKey === undefined ? null : <span className={css.mockTopTitle}>{t(labelKey)}</span>}
    </div>
  )
}

/** Miniature interface of one existing feature, carrying the real entry points and usage text. */
function FeatureDiagram({ kind, t }: { kind: WhatsNewFeatureDiagram; t: Translate }) {
  if (kind === 'redaction') {
    return (
      <div className={css.diagram} data-feature-diagram={kind} aria-hidden="true">
        <DiagramTop t={t} labelKey="whatsNewDiagramRedactionStatus" />
        <div className={css.mockStack}>
          <span className={css.mockBubble}>
            <StepMark step={3} />
            <span>{t('whatsNewDiagramRedactionMessage')}</span>
          </span>
          <span className={css.mockText}>{t('whatsNewDiagramRedactionGuard')}</span>
          <span className={css.mockText}>{t('whatsNewDiagramRedactionRules')}</span>
        </div>
        <div className={css.mockStatusBar}>
          <span className={css.mockStatusStrong}>
            <StepMark step={1} />
            <span>{t('whatsNewDiagramRedactionCount')}</span>
          </span>
          <span className={css.mockRow}>
            <StepMark step={2} />
            <span>{t('whatsNewDiagramRedactionToggle')}</span>
          </span>
          <span>{t('whatsNewDiagramRedactionWriteback')}</span>
          <span>{t('whatsNewDiagramRedactionOcr')}</span>
        </div>
      </div>
    )
  }
  if (kind === 'knowledge') {
    return (
      <div className={css.diagram} data-feature-diagram={kind} aria-hidden="true">
        <DiagramTop t={t} />
        <div className={css.mockWorkspace}>
          <div className={css.mockSide}>
            <span className={`${css.mockSideItem} ${css.mockSideItemActive}`}>
              <StepMark step={1} />
              <span>{t('whatsNewDiagramNavKnowledge')}</span>
            </span>
            <i className={css.mockLine} />
            <i className={css.mockLine} />
          </div>
          <div className={css.mockPane}>
            <span className={css.mockHeading}>{t('whatsNewDiagramKnowledgeHeading')}</span>
            <span className={css.mockBubble}>
              <StepMark step={2} />
              <span>{t('whatsNewDiagramKnowledgeQuery')}</span>
            </span>
            <span className={css.mockText}>{t('whatsNewDiagramKnowledgeAnswer')}</span>
            <span className={css.mockSource}>
              <StepMark step={3} />
              <span>{t('whatsNewDiagramKnowledgeSource')}</span>
            </span>
            <span className={css.mockText}>{t('whatsNewDiagramKnowledgeConfig')}</span>
          </div>
        </div>
      </div>
    )
  }
  if (kind === 'skills') {
    return (
      <div className={css.diagram} data-feature-diagram={kind} aria-hidden="true">
        <DiagramTop t={t} labelKey="whatsNewDiagramNavSkillsUpload" />
        <div className={css.mockWorkspace}>
          <div className={css.mockSide}>
            <span className={`${css.mockSideItem} ${css.mockSideItemActive}`}>
              <StepMark step={1} />
              <span>{t('whatsNewDiagramNavSkillsUpload')}</span>
            </span>
            <i className={css.mockLine} />
            <i className={css.mockLine} />
          </div>
          <div className={css.mockPane}>
            <span className={css.mockHeading}>{t('whatsNewFeatureSkillsTitle')}</span>
            <div className={css.mockSkillRow}>
              <span className={css.mockSkillName}>{t('whatsNewDiagramSkillsSkillName')}</span>
            </div>
            <span className={css.mockButton}>
              <StepMark step={2} />
              <span>{t('whatsNewDiagramSkillsButton')}</span>
            </span>
            <span className={css.mockText}>{t('whatsNewDiagramSkillsPath')}</span>
            <span className={css.mockHeading}>{t('whatsNewDiagramSkillsDept')}</span>
            <span className={css.mockSource}>
              <StepMark step={3} />
              <span>{t('whatsNewDiagramSkillsFind')}</span>
            </span>
          </div>
        </div>
      </div>
    )
  }
  if (kind === 'builtin') {
    return (
      <div className={`${css.diagram} ${css.diagramBuiltin}`} data-feature-diagram={kind} aria-hidden="true">
        <DiagramTop t={t} labelKey="whatsNewDiagramNavSkills" />
        <div className={css.mockWorkspace}>
          <div className={css.mockSide}>
            <span className={`${css.mockSideItem} ${css.mockSideItemActive}`}>
              <StepMark step={1} />
              <span>{t('whatsNewDiagramNavSkills')}</span>
            </span>
            <i className={css.mockLine} />
            <i className={css.mockLine} />
          </div>
          <div className={css.mockPane}>
            <span className={css.mockHeading}>{t('whatsNewDiagramBuiltinsHeading')}</span>
            <div className={css.mockSkillRow}>
              <span className={css.mockSkillName}>{t('whatsNewDiagramBuiltin1')}</span>
              <span className={css.mockSkillSub}>{t('whatsNewDiagramBuiltin1Sub')}</span>
            </div>
            <div className={css.mockSkillRow}>
              <span className={css.mockSkillName}>{t('whatsNewDiagramBuiltin2')}</span>
              <span className={css.mockSkillSub}>{t('whatsNewDiagramBuiltin2Sub')}</span>
            </div>
            <div className={css.mockSkillRow}>
              <span className={css.mockSkillName}>{t('whatsNewDiagramBuiltin3')}</span>
              <span className={css.mockSkillSub}>{t('whatsNewDiagramBuiltin3Sub')}</span>
            </div>
            <div className={css.mockSkillRow}>
              <span className={css.mockSkillName}>{t('whatsNewDiagramBuiltin4')}</span>
              <span className={css.mockSkillSub}>{t('whatsNewDiagramBuiltin4Sub')}</span>
            </div>
            <span className={css.mockSource}>
              <StepMark step={2} />
              <span>{t('whatsNewDiagramBuiltinsHint')}</span>
            </span>
            <span className={css.mockSource}>
              <StepMark step={3} />
              <span>{t('whatsNewDiagramBuiltinsExtend')}</span>
            </span>
          </div>
        </div>
      </div>
    )
  }
  return (
    <div className={css.diagram} data-feature-diagram={kind} aria-hidden="true">
      <DiagramTop t={t} labelKey="whatsNewDiagramRedactionStatus" />
      <div className={css.mockStackFull}>
        <span className={css.mockRow}>
          <StepMark step={1} />
          <span className={css.mockText}>{t('whatsNewDiagramWritebackToggle')}</span>
          <span className={css.mockOn}>{t('whatsNewDiagramWritebackState')}</span>
        </span>
        <span className={css.mockButton}>
          <StepMark step={2} />
          <span>{t('whatsNewDiagramWritebackButton')}</span>
        </span>
        <span className={css.mockRow}>
          <StepMark step={3} />
          <span className={css.mockText}>{t('whatsNewDiagramWritebackResult')}</span>
        </span>
      </div>
    </div>
  )
}

/** Read the stored marker; storage failures only keep the dialog for this session. */
function alreadySeen(): boolean {
  try {
    return globalThis.localStorage.getItem(WHATS_NEW_SEEN_KEY) === WHATS_NEW_VERSION
  } catch (_error) {
    // Storage may be disabled by policy; showing once per session still respects the dismissal.
    return false
  }
}

/**
 * Show the current release highlights once after onboarding, when the account is signed in.
 * @param props - account state hook, localized copy, and the shell's document portal.
 * @returns the modal dialog, or null when hidden, onboarding, or already acknowledged.
 */
export function WhatsNewNotice({ useAccount, t, useDocumentPortal }: WhatsNewNoticeProps) {
  const Portal = useDocumentPortal()
  const account = useAccount(snapshot => snapshot)
  const [seen, setSeen] = useState(alreadySeen)
  const [requested, setRequested] = useState(false)
  const dialogRef = useRef<HTMLElement>(null)
  const open = (requested || !seen) && account.view?.status === 'credential-stored' && !account.desktopOnboardingVisible
    && !account.onboarding && !account.loginVisible
  const dismiss = useCallback(() => {
    try {
      globalThis.localStorage.setItem(WHATS_NEW_SEEN_KEY, WHATS_NEW_VERSION)
    } catch (_error) {
      // Storage may be disabled by policy; dismissal still holds for this session.
    }
    setSeen(true)
    setRequested(false)
  }, [])
  useEffect(() => {
    const bridge = (globalThis as typeof globalThis & { dshDesktop?: DesktopReleaseNotesBridge }).dshDesktop
    return bridge?.subscribeWhatsNew?.(() => { setRequested(true) })
  }, [])
  useEffect(() => {
    if (!open) return
    const previous = document.activeElement
    dialogRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      dismiss()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      if (previous instanceof HTMLElement) previous.focus()
    }
  }, [open, dismiss])
  if (!open) return null
  return (
    <Portal>
      <div className={css.backdrop} onMouseDown={(event) => { if (event.target === event.currentTarget) dismiss() }}>
        <section ref={dialogRef} className={css.card} role="dialog" aria-modal="true" aria-labelledby="whats-new-title"
          tabIndex={-1} data-whats-new>
          <header className={css.header}>
            <div className={css.eyebrowRow}>
              <span className={css.mark} aria-hidden="true">{t('whatsNewBrandMark')}</span>
              <span className={css.eyebrow}>{t('whatsNewEyebrow', { version: WHATS_NEW_VERSION })}</span>
            </div>
            <button type="button" className={css.close} aria-label={t('close')} onClick={dismiss}>
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </header>
          <h2 id="whats-new-title" className={css.title}>{t('whatsNewTitle')}</h2>
          <div className={css.body}>
            <section className={css.section} aria-labelledby="whats-new-updates">
              <h3 id="whats-new-updates" className={css.sectionTitle}>{t('whatsNewUpdatesHeading')}</h3>
              <ol className={css.updates}>
                {WHATS_NEW_UPDATES.map(([titleKey, bodyKey], index) => {
                  const body = bodyKey === undefined ? undefined : t(bodyKey)
                  return (
                    <li key={titleKey} className={css.update}>
                      <span className={css.updateNumber} aria-hidden="true">{index + 1}</span>
                      <div className={css.updateCopy}>
                        <h4 className={css.updateTitle}>{t(titleKey)}</h4>
                        {body ? <p className={css.updateBody}>{body}</p> : null}
                      </div>
                    </li>
                  )
                })}
              </ol>
            </section>
            <section className={css.section} aria-labelledby="whats-new-features">
              <h3 id="whats-new-features" className={css.sectionTitle}>{t('whatsNewFeaturesHeading')}</h3>
              <ul className={css.features}>
                {WHATS_NEW_FEATURES.map(feature => (
                  <li key={feature.title} className={css.feature}>
                    <div className={css.featureHead}>
                      <h4 className={css.featureName}>{t(feature.title)}</h4>
                      <p className={css.featureWhere}>{t(feature.where)}</p>
                    </div>
                    <p className={css.featureBody}>{t(feature.body)}</p>
                    <p className={css.diagramHint}>{t('whatsNewDiagramHint')}</p>
                    <FeatureDiagram kind={feature.diagram} t={t} />
                    <ol className={css.featureSteps}>
                      {feature.steps.map((stepKey, index) => (
                        <li key={stepKey} className={css.step}>
                          <span className={css.stepNumber} aria-hidden="true">{index + 1}</span>
                          <span>{t(stepKey)}</span>
                        </li>
                      ))}
                    </ol>
                  </li>
                ))}
              </ul>
            </section>
          </div>
          <footer className={css.footer}>
            <span className={css.note}>{t('whatsNewNote')}</span>
            <Button variant="primary" onClick={dismiss}>{t('whatsNewStart')}</Button>
          </footer>
        </section>
      </div>
    </Portal>
  )
}
