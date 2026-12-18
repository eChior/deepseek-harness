// @vitest-environment jsdom
/** Sent user bubbles keep the redaction view's restored originals visually marked. */
import { act, cleanup, render } from '@testing-library/react'
import { createElement, type ComponentProps, type ReactNode } from 'react'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { PropsRenderFactories, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { ChatConversationViewNode, UserMessageNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { UserTextInput, UserTextNodeOwnerProps } from '../../ui-conversation/src/client/contract/slots.ts'
import type { UserTextNode } from '../../ui-conversation/src/client/contract/user-text.ts'
import { UserTextRegistry } from '../../ui-conversation/src/client/conversation/user-text-registry.ts'
import { UserText, PlainUserText, SessionReference } from '../../ui-conversation/src/client/user-text/UserText.tsx'
import { sessionReferenceRule } from '../../ui-conversation/src/client/user-text/session-reference-rule.ts'
import { collapseWhitespaceRule, trimWhitespaceRule } from '../../ui-conversation/src/client/user-text/whitespace-rules.ts'
import type { ChatNodeViewProps, UserContentInput } from '../src/client/contract/slots.ts'
import { UserMessageNodeView } from '../src/client/chat/MessageItem.tsx'
import { RedactionRestoredText, redactionRestoredRule } from '../src/client/chat/RedactionRestoredText.tsx'
import { UserContent } from '../src/client/chat/UserContent.tsx'
import { zh } from '../src/client/locale.ts'
import { unusedImageLoader } from './reasoning-component-fixture.tsx'

afterEach(cleanup)

const t: ChatNodeViewProps['t'] = makeTranslate(zh, commonZh)
const COLOR = '#123456'
const PLACEHOLDERS: ReadonlyMap<string, string> = new Map([
  ['[产品-1]', '红霉素肠溶胶囊'],
  ['[工艺-1]', '热封温度'],
])
const SHARED = { kind: 'user', principal: { kind: 'share-viewer', shareId: 'share-1', actor: { subjectId: 'subject-42' } } }

type UserSlots = PropsRenderSlots<'conversation.chat.user.before' | 'conversation.chat.user-actions'>
const userSlots: UserSlots = {
  renderSlot: () => null,
  renderSlotChain: (_key, _owner, options) => options?.fallback ?? null,
  SessionProvider: ({ children }) => <>{children}</>,
}

type UserTextProps = ComponentProps<typeof UserText>

/** Bind the real UserText evaluator and the restored-redaction renderer. */
function createRedactionTextFixture(): (input: UserTextInput) => ReturnType<typeof createElement> {
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose() })
  const registry = new UserTextRegistry(ctx)
  for (const rule of [redactionRestoredRule, sessionReferenceRule, collapseWhitespaceRule, trimWhitespaceRule]) {
    registry.register(rule)
  }
  const useUserTextRevision = bindSnapshotSelector({
    getSnapshot: () => registry.getSnapshot(),
    subscribe: listener => registry.subscribe(listener),
  })
  const createUserTextEvaluator = () => registry.createEvaluator()
  const reportTransformFailure = (error: unknown): never => { throw error }
  const renderSlot: UserTextProps['renderSlot'] = (name: string, input: object, options?: { fallback?: ReactNode }) => {
    if (name !== 'conversation.user.text.node') throw new Error(`Unexpected UserText Slot: ${name}`)
    const owner = input as UserTextNodeOwnerProps & { readonly node: UserTextNode }
    switch (owner.node.id) {
      case 'redactionRestored': return createElement(RedactionRestoredText, owner as ComponentProps<typeof RedactionRestoredText>)
      case 'text': return createElement(PlainUserText, owner as ComponentProps<typeof PlainUserText>)
      case 'session': return createElement(SessionReference, owner as ComponentProps<typeof SessionReference>)
      default: return options?.fallback ?? null
    }
  }
  return (input: UserTextInput) => createElement(UserText, {
    ...input, useUserTextRevision, createUserTextEvaluator, renderSlot, reportTransformFailure,
  } as UserTextProps)
}

let renderUserText: ReturnType<typeof createRedactionTextFixture>
beforeEach(() => { renderUserText = createRedactionTextFixture() })

const renderUserFactory: ChatNodeViewProps['renderFactorySlot'] = (name, input) => {
  if (name !== 'conversation.chat.user.content') throw new Error(`Unexpected Chat Factory: ${name}`)
  const renderFactorySlot: PropsRenderFactories['renderFactorySlot'] = (factoryName, owner) => {
    if (factoryName !== 'conversation.user.text') throw new Error(`Unexpected user content Factory: ${factoryName}`)
    return renderUserText(owner as UserTextInput)
  }
  return createElement(UserContent, {
    ...(input as UserContentInput), renderSlot: () => null, renderFactorySlot, t,
  } as ComponentProps<typeof UserContent>)
}

function userMessage(text: string, extras: { readonly referenceLabels?: readonly string[] } = {}): UserMessageNode {
  return {
    kind: 'user', seq: 7, time: 7_000,
    content: [{ type: 'text', text }] as never,
    source: SHARED,
    ...extras,
  }
}

function viewProps(data: UserMessageNode): ChatNodeViewProps<'user'> {
  const node = {
    key: `fixture:user:${String(data.seq)}`,
    id: String(data.seq),
    kind: data.kind,
    target: 'chat',
    anchorSeq: data.seq,
    location: { kind: 'session' },
    visibility: 'visible',
    data,
  } as ChatConversationViewNode
  const props: Partial<Omit<ChatNodeViewProps, 'node'>> & { node: ChatConversationViewNode } = {
    node, t, loadImage: unusedImageLoader, renderFactorySlot: renderUserFactory,
  }
  return props as ChatNodeViewProps<'user'>
}

function bubbleOf(container: HTMLElement): HTMLElement {
  const bubble = container.querySelector<HTMLElement>('[data-message-bubble]')
  if (bubble === null) throw new Error('The user message bubble did not render')
  return bubble
}

function painted(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('span[style]')].filter(node => node.style.color !== '')
}

function storeHook<T>(value: T) {
  return bindSnapshotSelector(createSnapshotStore(value))
}

describe('sent user message redaction highlight', () => {
  it('paints every restored original in the colour the reader configured', () => {
    const { container } = render(
      <UserMessageNodeView
        {...viewProps(userMessage('处方：[产品-1]，工艺：[工艺-1]。'))}
        {...userSlots}
        useUserPlaceholders={storeHook<ReadonlyMap<string, string> | null>(PLACEHOLDERS)}
        useRedactionHighlight={storeHook(COLOR)}
      />,
    )
    const bubble = bubbleOf(container)
    expect(bubble.textContent).toBe('处方：红霉素肠溶胶囊，工艺：热封温度。')
    const hits = painted(bubble)
    expect(hits.map(hit => hit.textContent)).toEqual(['红霉素肠溶胶囊', '热封温度'])
    expect(hits.map(hit => hit.style.color)).toEqual(['rgb(18, 52, 86)', 'rgb(18, 52, 86)'])
  })

  it('keeps the shipped red when no colour hook is injected', () => {
    const { container } = render(
      <UserMessageNodeView
        {...viewProps(userMessage('[产品-1]'))}
        {...userSlots}
        useUserPlaceholders={storeHook<ReadonlyMap<string, string> | null>(PLACEHOLDERS)}
      />,
    )
    const hits = painted(bubbleOf(container))
    expect(hits.map(hit => hit.textContent)).toEqual(['红霉素肠溶胶囊'])
    expect(hits[0]?.style.color).toBe('rgb(217, 45, 32)')
  })

  it.each([
    ['the reader chose placeholders', new Map<string, string>()],
    ['no provider has answered', null],
  ] as const)('keeps logged placeholders unmarked when %s', (_state, placeholders) => {
    const logged = '处方：[产品-1]，工艺：[工艺-1]。'
    const { container } = render(
      <UserMessageNodeView
        {...viewProps(userMessage(logged))}
        {...userSlots}
        useUserPlaceholders={storeHook<ReadonlyMap<string, string> | null>(placeholders)}
        useRedactionHighlight={storeHook(COLOR)}
      />,
    )
    const bubble = bubbleOf(container)
    expect(bubble.textContent).toBe(logged)
    expect(painted(bubble)).toEqual([])
  })

  it('follows live highlight-colour and placeholder-view changes', () => {
    const placeholders = createSnapshotStore<ReadonlyMap<string, string> | null>(PLACEHOLDERS)
    const color = createSnapshotStore(COLOR)
    const { container } = render(
      <UserMessageNodeView
        {...viewProps(userMessage('[产品-1] 与 [工艺-1]'))}
        {...userSlots}
        useUserPlaceholders={bindSnapshotSelector(placeholders)}
        useRedactionHighlight={bindSnapshotSelector(color)}
      />,
    )
    expect(painted(bubbleOf(container)).map(hit => hit.style.color)).toEqual(['rgb(18, 52, 86)', 'rgb(18, 52, 86)'])

    act(() => { color.set('#0a7f3f') })
    expect(painted(bubbleOf(container)).map(hit => hit.textContent)).toEqual(['红霉素肠溶胶囊', '热封温度'])
    expect(painted(bubbleOf(container)).map(hit => hit.style.color)).toEqual(['rgb(10, 127, 63)', 'rgb(10, 127, 63)'])

    act(() => { placeholders.set(new Map<string, string>()) })
    expect(bubbleOf(container).textContent).toBe('[产品-1] 与 [工艺-1]')
    expect(painted(bubbleOf(container))).toEqual([])

    act(() => { placeholders.set(PLACEHOLDERS) })
    expect(bubbleOf(container).textContent).toBe('红霉素肠溶胶囊 与 热封温度')
    expect(painted(bubbleOf(container)).map(hit => hit.style.color)).toEqual(['rgb(10, 127, 63)', 'rgb(10, 127, 63)'])
  })

  it('leaves ordinary Session references working outside restored originals', () => {
    const restored = '@Alpha 随访'
    const placeholders: ReadonlyMap<string, string> = new Map([['[产品-1]', restored]])
    const { container } = render(
      <UserMessageNodeView
        {...viewProps(userMessage('[产品-1] 与 @Alpha', { referenceLabels: ['Alpha'] }))}
        {...userSlots}
        useUserPlaceholders={storeHook<ReadonlyMap<string, string> | null>(placeholders)}
        useRedactionHighlight={storeHook(COLOR)}
      />,
    )
    const bubble = bubbleOf(container)
    // The restored value is painted whole even when its text resembles a reference.
    expect(painted(bubble).map(hit => hit.textContent)).toEqual([restored])
    const references = bubble.querySelectorAll('[data-ref-chip="session"]')
    expect(references).toHaveLength(1)
    expect(references[0]?.textContent).toContain('Alpha')
    expect(bubble.textContent).toBe('@Alpha 随访 与 Alpha')
  })
})
