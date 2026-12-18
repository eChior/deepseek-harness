/** First-open release highlights and a reference of existing features with their entry points. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { AccountSnapshot } from './AccountSection.tsx'
import { WHATS_NEW_FEATURES, WHATS_NEW_SEEN_KEY, WHATS_NEW_UPDATES, WHATS_NEW_VERSION } from './whats-new.ts'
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
  const dialogRef = useRef<HTMLElement>(null)
  const open = !seen && account.view?.status === 'credential-stored' && !account.desktopOnboardingVisible
    && !account.onboarding && !account.loginVisible
  const dismiss = useCallback(() => {
    try {
      globalThis.localStorage.setItem(WHATS_NEW_SEEN_KEY, WHATS_NEW_VERSION)
    } catch (_error) {
      // Storage may be disabled by policy; dismissal still holds for this session.
    }
    setSeen(true)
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
          <section className={css.section} aria-labelledby="whats-new-updates">
            <h3 id="whats-new-updates" className={css.sectionTitle}>{t('whatsNewUpdatesHeading')}</h3>
            <ol className={css.updates}>
              {WHATS_NEW_UPDATES.map(([titleKey, bodyKey], index) => (
                <li key={titleKey} className={css.update}>
                  <span className={css.updateNumber} aria-hidden="true">{index + 1}</span>
                  <div className={css.updateCopy}>
                    <h4 className={css.updateTitle}>{t(titleKey)}</h4>
                    <p className={css.updateBody}>{t(bodyKey)}</p>
                  </div>
                </li>
              ))}
            </ol>
          </section>
          <section className={css.section} aria-labelledby="whats-new-features">
            <h3 id="whats-new-features" className={css.sectionTitle}>{t('whatsNewFeaturesHeading')}</h3>
            <ul className={css.features}>
              {WHATS_NEW_FEATURES.map(([nameKey, bodyKey, whereKey]) => (
                <li key={nameKey} className={css.feature}>
                  <div className={css.featureHead}>
                    <h4 className={css.featureName}>{t(nameKey)}</h4>
                    <p className={css.featureWhere}>{t(whereKey)}</p>
                  </div>
                  <p className={css.featureBody}>{t(bodyKey)}</p>
                </li>
              ))}
            </ul>
          </section>
          <footer className={css.footer}>
            <span className={css.note}>{t('whatsNewNote')}</span>
            <Button variant="primary" onClick={dismiss}>{t('whatsNewStart')}</Button>
          </footer>
        </section>
      </div>
    </Portal>
  )
}
