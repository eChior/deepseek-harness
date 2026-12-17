/**
 * Windows 7 previews. Its Direct3D 11 cannot share textures by NT handle and it has no Windows Graphics Capture, so the
 * Computer Use provider starts its own helper as the companion, which sends JPEG pictures instead of forwarded frames.
 */
import { release } from 'node:os'

/** Whether the Host runs on Windows 7 (NT 6.1). */
export const windows7 = process.platform === 'win32' && release().startsWith('6.1.')

/** Pictures per second at most; each is read, scaled and encoded on the CPU. */
export const PICTURE_FRAME_RATE = 4

/** Longest helper output line while pictures travel in it; a preview-sized JPEG stays far below. */
export const PICTURE_MAX_LINE_BYTES = 16 * 1024 * 1024
