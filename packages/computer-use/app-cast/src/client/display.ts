/** Attach a capture's receive channel, or its stream of pictures on Windows 7, to the element a preview panel draws it in. */
import type { FrameForwardingClient, FrameRx } from '@deepseek-ai/dsh-frame-forwarding/client'
import type { TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-app-cast/remote'
import type { AppCastForwardedMedia, AppCastMedia, AppCastPictureMedia } from '../types.ts'

/**
 * Connect a capture's media and mount its frames in an element.
 * @param element Element the frames fill.
 * @param media Transport the capture's Host issued.
 * @param failed Receives the message of a failure that ends the display.
 * @returns Detach the video while the Host retains the capture.
 */
export type AttachDisplay<Media extends AppCastMedia = AppCastMedia> =
  (element: HTMLElement, media: Media, failed: (message: string) => void) => () => void

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Create the attach operation over the Desktop frame service. Frame errors that leave the display running go to
 * `report`; a failure that ends it goes to the caller's `failed`.
 * @param frames Renderer-side frame forwarding.
 * @param report Diagnostics sink for nonterminal frame errors and close failures.
 * @returns The attach operation.
 */
export function frameAttacher(frames: FrameForwardingClient, report: (error: unknown) => void): AttachDisplay<AppCastForwardedMedia> {
  // Unmount queues an invisible viewport. Closing the receiver here would cancel that update.
  const receivers = new Map<AppCastForwardedMedia['rx'], FrameRx>()
  return (element, media, failed) => {
    let rx = receivers.get(media.rx)
    if (!rx) {
      const channel = frames.connect(media.rx)
      receivers.set(media.rx, channel)
      void channel.closed.then(() => {
        receivers.delete(media.rx)
        return channel.close()
      }).catch(report)
      rx = channel
    }
    const unsubscribe = rx.onEvent((event) => {
      if (event.kind === 'failure') failed(event.error)
      else if (event.kind === 'error') report(event.error)
    })
    let unmount: (() => void) | undefined
    try {
      unmount = rx.mount(element, (error) => { failed(error.message) })
    } catch (error) { failed(messageOf(error)) }
    return () => {
      unmount?.()
      unsubscribe()
    }
  }
}

function jpegBytes(base64: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64)
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index)
  return bytes
}

/**
 * Create the attach operation for Windows 7 captures: draw each picture the Host streams on a canvas that fills the
 * element. A picture replaces the previous one only once decoded, so the panel never flashes empty.
 * @param remote Application casting Remote.
 * @returns The attach operation.
 */
export function pictureAttacher(remote: Pick<TypertClientRemote['appCast'], 'pictures'>): AttachDisplay<AppCastPictureMedia> {
  return (element, media, failed) => {
    const canvas = element.ownerDocument.createElement('canvas')
    Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%', objectFit: 'contain' })
    element.append(canvas)
    const controller = new AbortController()
    const draw = async (): Promise<void> => {
      for await (const picture of remote.pictures(media.pictures, controller.signal)) {
        const bitmap = await createImageBitmap(new Blob([jpegBytes(picture.jpeg)], { type: 'image/jpeg' }))
        try {
          if (controller.signal.aborted) return
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width
            canvas.height = bitmap.height
          }
          canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
        } finally { bitmap.close() }
      }
    }
    draw().catch((error: unknown) => { if (!controller.signal.aborted) failed(messageOf(error)) })
    return () => {
      controller.abort()
      canvas.remove()
    }
  }
}

/**
 * Attach each capture with the operation for its kind of media.
 * @param forwarded Attaches frames that Desktop forwards.
 * @param pictures Attaches Windows 7 pictures.
 * @returns The attach operation.
 */
export function mediaAttacher(forwarded: AttachDisplay<AppCastForwardedMedia>,
  pictures: AttachDisplay<AppCastPictureMedia>): AttachDisplay {
  return (element, media, failed) => 'rx' in media ? forwarded(element, media, failed) : pictures(element, media, failed)
}
