// @vitest-environment jsdom
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { responsiveHooks } from '@deepseek-ai/dsh-client-test-runtime'
import { createDocumentPortal } from '@deepseek-ai/dsh-client-ui-renderer/src/client/document-portal.tsx'
import type { AccountSnapshot } from '../src/client/AccountSection.tsx'
import { en, zh, type AccountKey } from '../src/client/locales.ts'
import { WhatsNewNotice } from '../src/client/WhatsNewNotice.tsx'
import { WHATS_NEW_FEATURES, WHATS_NEW_SEEN_KEY, WHATS_NEW_VERSION } from '../src/client/whats-new.ts'

const Portal = createDocumentPortal(document)
let appRoot: HTMLDivElement

beforeEach(() => {
  localStorage.clear()
  appRoot = document.createElement('div')
  appRoot.id = 'root'
  document.body.append(appRoot)
})

afterEach(() => {
  cleanup()
  appRoot.remove()
  vi.unstubAllGlobals()
})

function snapshot(overrides: Partial<AccountSnapshot> = {}): AccountSnapshot {
  return {
    view: { status: 'credential-stored', attempt: null, links: { usageUrl: 'https://example.com/usage', topUpUrl: 'https://example.com/top_up' } },
    failed: false, details: undefined, avatar: undefined, desktopOnboardingVisible: false,
    ...overrides,
  }
}

function mount(initially: Partial<AccountSnapshot> = {}, copy: typeof zh | typeof en = zh) {
  let account = snapshot(initially)
  const globals = responsiveHooks({ portal: Portal }) as GlobalStandardProps
  const element = () => (
    <WhatsNewNotice {...globals} useAccount={select => select(account)}
      t={key => key in copy ? copy[key as AccountKey] : key} />
  )
  const view = render(element())
  return {
    view,
    update(overrides: Partial<AccountSnapshot>) {
      account = { ...account, ...overrides }
      view.rerender(element())
    },
  }
}

describe('WhatsNewNotice', () => {
  it('shows the release updates and the existing feature map after onboarding', () => {
    mount()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('heading', { name: zh.whatsNewUpdatesHeading })).toBeTruthy()
    expect(screen.getByRole('heading', { name: zh.whatsNewFeaturesHeading })).toBeTruthy()
    expect(screen.getByText(zh.whatsNewUpdate1Title)).toBeTruthy()
    expect(screen.getByText(zh.whatsNewFeatureRedactionTitle)).toBeTruthy()
    expect(screen.getByText(zh.whatsNewFeatureWritebackWhere)).toBeTruthy()
    expect(screen.getByText(zh.whatsNewUpdate3Title)).toBeTruthy()
    expect(screen.getByText(zh.whatsNewUpdate6Title)).toBeTruthy()
    expect(screen.getByText(zh.whatsNewFeatureBuiltinsTitle)).toBeTruthy()
    expect(screen.getByText(zh.whatsNewDiagramRedactionGuard)).toBeTruthy()
    expect(screen.getByText(zh.whatsNewDiagramKnowledgeQuery)).toBeTruthy()
    expect(screen.getByText(zh.whatsNewDiagramBuiltin1)).toBeTruthy()
    expect(document.querySelectorAll('[data-feature-diagram]')).toHaveLength(WHATS_NEW_FEATURES.length)
    expect(screen.getAllByText(zh.whatsNewDiagramHint)).toHaveLength(WHATS_NEW_FEATURES.length)
    expect(screen.getByText(zh.whatsNewFeatureRedactionStep1)).toBeTruthy()
    expect(screen.getByText(zh.whatsNewFeatureWritebackStep3)).toBeTruthy()
  })

  it('remembers dismissal for the current release', () => {
    const mountResult = mount()
    fireEvent.click(screen.getByRole('button', { name: zh.whatsNewStart }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(localStorage.getItem(WHATS_NEW_SEEN_KEY)).toBe(WHATS_NEW_VERSION)
    mountResult.view.unmount()
    mount()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('waits while onboarding covers the workspace and returns when it closes', () => {
    const view = mount({ desktopOnboardingVisible: true })
    expect(screen.queryByRole('dialog')).toBeNull()
    view.update({ desktopOnboardingVisible: false })
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('does not show while signed out or while the sign-in dialog is open', () => {
    const view = mount({ view: { status: 'signed-out', attempt: null, links: { usageUrl: 'https://example.com/usage', topUpUrl: 'https://example.com/top_up' } } })
    expect(screen.queryByRole('dialog')).toBeNull()
    view.update({ view: snapshot().view, loginVisible: true })
    expect(screen.queryByRole('dialog')).toBeNull()
    view.update({ loginVisible: false })
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('closes on Escape and backdrop press', () => {
    mount()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(localStorage.getItem(WHATS_NEW_SEEN_KEY)).toBe(WHATS_NEW_VERSION)

    localStorage.clear()
    mount()
    const dialog = screen.getByRole('dialog')
    fireEvent.mouseDown(dialog.parentElement!)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('uses English copy for the same release structure', () => {
    mount({}, en)
    expect(screen.getByRole('heading', { name: en.whatsNewUpdatesHeading })).toBeTruthy()
    expect(screen.getAllByText(en.whatsNewFeatureKnowledgeTitle).length).toBeGreaterThan(0)
  })

  it('reopens from the desktop application menu after dismissal', () => {
    let notify: (() => void) | undefined
    const unsubscribe = vi.fn()
    vi.stubGlobal('dshDesktop', {
      protocolVersion: 1,
      subscribeWhatsNew: (listener: () => void) => {
        notify = listener
        return unsubscribe
      },
    })
    const mounted = mount()
    fireEvent.click(screen.getByRole('button', { name: zh.whatsNewStart }))
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => { notify?.() })
    expect(screen.getByRole('dialog')).toBeTruthy()
    mounted.view.unmount()
    expect(unsubscribe).toHaveBeenCalled()
  })
})
