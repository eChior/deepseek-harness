/** Windows 7 SP1 support of the helper; the native side is in LegacyWindowCapture.cs and StartMenuCatalog.cs. */
import { release } from 'node:os'

/** Whether the Host runs on Windows 7 (NT 6.1). */
export const windows7 = process.platform === 'win32' && release().startsWith('6.1.')

/**
 * What a helper that exits before readiness on Windows 7 most likely lacks: it targets .NET Framework 4.8, which
 * Windows 7 SP1 has only when the user installed it. Windows itself then offers the download in a dialog.
 */
export const windows7HelperHint = 'On Windows 7, check that .NET Framework 4.8 is installed.'
