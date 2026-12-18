/** Computer Use is opt-in: it starts off for every profile without an explicit choice. */
import { expect, it } from 'vitest'
import { enabledByDefault } from '../src/default-enabled.ts'

it('turns Computer Use off by default', () => {
  expect(enabledByDefault()).toBe(false)
})
