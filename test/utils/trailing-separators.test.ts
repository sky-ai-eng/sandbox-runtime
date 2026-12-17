import { describe, expect, it } from 'bun:test'
import * as fc from 'fast-check'
import { trimTrailingSeparators } from '../../src/utils/trailing-separators.js'

describe('trimTrailingSeparators', () => {
  const text = fc
    .array(fc.constantFrom('/', '\\', 'a', '.'), { maxLength: 12 })
    .map(chars => chars.join(''))

  it('trims what /\\/+$/ trims', () => {
    fc.assert(
      fc.property(text, s => {
        expect(trimTrailingSeparators(s)).toBe(s.replace(/\/+$/, ''))
      }),
    )
  })

  it('trims what /[\\\\/]+$/ trims when given both separators', () => {
    fc.assert(
      fc.property(text, s => {
        expect(trimTrailingSeparators(s, '\\/')).toBe(s.replace(/[\\/]+$/, ''))
      }),
    )
  })

  it('returns at once on a run of separators that does not end the string', () => {
    // Bun fails a test that runs past its 5 s timeout. /\/+$/ took 6.3 s on
    // 100,000 slashes (Bun 1.4, Linux), and its time grows with the square of
    // the run.
    const s = '/x' + '/'.repeat(150_000) + 'a'
    expect(trimTrailingSeparators(s)).toBe(s)
    expect(trimTrailingSeparators(s + '//')).toBe(s)
  })
})
