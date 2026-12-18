/**
 * Computer Use starts off for a profile that has not set it. It can be enabled separately in the built-in
 * plugin settings when a colleague chooses to let the assistant operate applications.
 */

/**
 * Decide the default of `ui-cua.enabled`.
 * @returns Always false so Computer Use is opt-in.
 */
export function enabledByDefault(): boolean {
  return false
}
