// @vitest-environment jsdom
/** A panel's frame element attaches the capture's receive channel and reports failures that end the display. */
import { expect, it, onTestFinished, vi } from 'vitest'
import { brandNumber, brandString } from '@deepseek-ai/dsh-brand'
import type { FrameConnectionId, FrameRxId } from '@deepseek-ai/dsh-frame-forwarding/types'
import type { FrameRx, FrameRxEvent } from '@deepseek-ai/dsh-frame-forwarding/client'
import { frameAttacher, mediaAttacher, pictureAttacher } from '../src/client/display.ts'
import type { AppCastForwardedMedia, AppCastId, AppCastPicture } from '../src/types.ts'

const media: AppCastForwardedMedia = { rx: brandString<FrameRxId>('rx-1') }

function fixture() {
  const listeners: Array<(event: FrameRxEvent) => void> = []
  const failures: Array<(error: Error) => void> = []
  const unmount = vi.fn<() => void>()
  const unsubscribe = vi.fn<() => void>()
  const end = Promise.withResolvers<'closed'>()
  const rx = {
    closed: end.promise,
    onEvent: vi.fn((listener: (event: FrameRxEvent) => void) => { listeners.push(listener); return unsubscribe }),
    mount: vi.fn((_element: HTMLElement, failure: (error: Error) => void): (() => void) => { failures.push(failure); return unmount }),
    close: vi.fn(async () => {}),
  }
  const connect = vi.fn(() => rx as Partial<FrameRx> as FrameRx)
  const report = vi.fn()
  const failed = vi.fn()
  const attach = frameAttacher({ connect, discardReason: vi.fn() }, report)
  return {
    rx, connect, report, failed, unmount, unsubscribe,
    end: async () => { end.resolve('closed'); await end.promise },
    attach: () => attach(document.createElement('div'), media, failed),
    emit: (event: FrameRxEvent) => { for (const listener of listeners) listener(event) },
    fail: (error: Error) => { for (const failure of failures) failure(error) },
  }
}

it('routes channel failures and releases the receiver when the Host ends the capture', async () => {
  const f = fixture()
  const element = document.createElement('div')
  const detach = frameAttacher({ connect: f.connect, discardReason: vi.fn() }, f.report)(element, media, f.failed)
  expect(f.connect).toHaveBeenCalledWith(media.rx)
  expect(f.rx.mount.mock.calls[0]?.[0]).toBe(element)
  f.emit({ kind: 'error', connectionId: brandNumber<FrameConnectionId>(1), source: 'producer', error: 'frame dropped' })
  f.emit({ kind: 'content', submittedGeneration: 1 })
  expect(f.report).toHaveBeenCalledWith('frame dropped')
  expect(f.failed).not.toHaveBeenCalled()
  f.emit({ kind: 'failure', error: 'channel lost' })
  f.fail(new Error('GPU lost'))
  expect(f.failed.mock.calls).toEqual([['channel lost'], ['GPU lost']])
  detach()
  expect(f.unmount).toHaveBeenCalledOnce()
  expect(f.unsubscribe).toHaveBeenCalledOnce()
  expect(f.rx.close).not.toHaveBeenCalled()
  await f.end()
  expect(f.rx.close).toHaveBeenCalledOnce()
})

it('remounts a hidden preview on its original receive channel', async () => {
  const f = fixture()
  f.attach()()
  f.attach()()
  expect(f.connect).toHaveBeenCalledOnce()
  expect(f.unmount).toHaveBeenCalledTimes(2)
  await f.end()
  expect(f.rx.close).toHaveBeenCalledOnce()
})

it('reports a mount that throws and still releases the channel', async () => {
  const f = fixture()
  f.rx.mount.mockImplementationOnce(() => { throw new Error('busy') })
  f.attach()()
  f.rx.mount.mockImplementationOnce(() => { throw 'no element' })
  f.attach()()
  expect(f.failed.mock.calls).toEqual([['busy'], ['no element']])
  expect(f.unmount).not.toHaveBeenCalled()
  expect(f.unsubscribe).toHaveBeenCalledTimes(2)
  await f.end()
  expect(f.rx.close).toHaveBeenCalledOnce()
})

it('reports a channel that fails to close', async () => {
  const f = fixture()
  const error = new Error('close failed')
  f.rx.close.mockRejectedValueOnce(error)
  f.attach()()
  await f.end()
  await vi.waitFor(() => { expect(f.report).toHaveBeenCalledWith(error) })
})

const capture = brandString<AppCastId>('capture-1')

/** A Remote whose picture stream the test feeds, with decoding and drawing stubbed out of jsdom. */
function pictureFixture() {
  const items: AppCastPicture[] = []
  let error: unknown
  let wake: (() => void) | undefined
  const signals: AbortSignal[] = []
  async function* stream(signal: AbortSignal): AsyncGenerator<AppCastPicture> {
    for (;;) {
      if (error !== undefined) throw error
      const item = items.shift()
      if (item) { yield item; continue }
      if (signal.aborted) return
      await new Promise<void>((resolve) => { wake = resolve; signal.addEventListener('abort', () => { resolve() }, { once: true }) })
    }
  }
  const pictures = vi.fn((_id: AppCastId, signal?: AbortSignal) => {
    signals.push(signal!)
    return stream(signal!)
  })
  const blobs: Blob[] = []
  const bitmaps: Array<{ width: number; height: number; close: () => void }> = []
  vi.stubGlobal('createImageBitmap', vi.fn(async (blob: Blob) => {
    blobs.push(blob)
    const bitmap = { width: 2, height: 1, close: vi.fn() }
    bitmaps.push(bitmap)
    return bitmap
  }))
  const drawImage = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as Partial<CanvasRenderingContext2D> as CanvasRenderingContext2D)
  onTestFinished(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
  const remote = { pictures } as unknown as Parameters<typeof pictureAttacher>[0]
  return { remote, pictures, signals, blobs, bitmaps, drawImage,
    push: (picture: AppCastPicture) => { items.push(picture); wake?.() },
    fail: (cause: unknown) => { error = cause; wake?.() } }
}

it('draws each streamed picture on a canvas that fills the element and stops the stream on detach', async () => {
  const f = pictureFixture()
  const element = document.createElement('div')
  const failed = vi.fn()
  const detach = pictureAttacher(f.remote)(element, { pictures: capture }, failed)
  const canvas = element.querySelector('canvas')
  expect(canvas?.style.objectFit).toBe('contain')
  expect(f.pictures).toHaveBeenCalledWith(capture, expect.any(AbortSignal))
  f.push({ jpeg: btoa('\xff\xd8\xff\xe0'), width: 2, height: 1 })
  await vi.waitFor(() => { expect(f.drawImage).toHaveBeenCalledOnce() })
  expect([canvas?.width, canvas?.height]).toEqual([2, 1])
  expect(f.blobs[0]?.type).toBe('image/jpeg')
  expect([...new Uint8Array(await f.blobs[0]!.arrayBuffer())]).toEqual([0xff, 0xd8, 0xff, 0xe0])
  expect(f.bitmaps[0]?.close).toHaveBeenCalledOnce()
  f.push({ jpeg: btoa('\xff\xd8'), width: 2, height: 1 })
  await vi.waitFor(() => { expect(f.drawImage).toHaveBeenCalledTimes(2) })
  detach()
  expect(element.querySelector('canvas')).toBeNull()
  expect(f.signals[0]?.aborted).toBe(true)
  expect(failed).not.toHaveBeenCalled()
})

it('reports a picture stream that fails while attached, and not after detach', async () => {
  const f = pictureFixture()
  const failed = vi.fn()
  pictureAttacher(f.remote)(document.createElement('div'), { pictures: capture }, failed)
  f.fail(new Error('carrier lost'))
  await vi.waitFor(() => { expect(failed).toHaveBeenCalledWith('carrier lost') })
  const later = pictureFixture()
  const quiet = vi.fn()
  const detach = pictureAttacher(later.remote)(document.createElement('div'), { pictures: capture }, quiet)
  detach()
  later.fail('closed')
  await Promise.resolve()
  expect(quiet).not.toHaveBeenCalled()
})

it('attaches each capture with the operation for its kind of media', () => {
  const forwarded = vi.fn(() => () => {}), pictures = vi.fn(() => () => {})
  const attach = mediaAttacher(forwarded, pictures)
  const element = document.createElement('div'), failed = vi.fn()
  attach(element, media, failed)
  attach(element, { pictures: capture }, failed)
  expect(forwarded.mock.calls).toEqual([[element, media, failed]])
  expect(pictures.mock.calls).toEqual([[element, { pictures: capture }, failed]])
})
