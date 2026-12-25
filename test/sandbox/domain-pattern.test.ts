import { describe, test, expect } from 'bun:test'
import * as fc from 'fast-check'
import {
  isInjectHostCoveredByAllowedDomains,
  isValidAllowedDomainEntry,
  matchesDomainPattern,
  matchesDomainPatternWithPort,
  splitDomainPatternPort,
} from '../../src/sandbox/domain-pattern.js'
import {
  canonicalizeHost,
  isValidHost,
} from '../../src/sandbox/parent-proxy.js'

describe('matchesDomainPattern', () => {
  test('exact match is case-insensitive', () => {
    expect(matchesDomainPattern('API.Example.com', 'api.example.com')).toBe(
      true,
    )
  })

  test('wildcard matches strict subdomains only', () => {
    expect(matchesDomainPattern('a.example.com', '*.example.com')).toBe(true)
    expect(matchesDomainPattern('a.b.example.com', '*.example.com')).toBe(true)
    expect(matchesDomainPattern('example.com', '*.example.com')).toBe(false)
    expect(matchesDomainPattern('notexample.com', '*.example.com')).toBe(false)
  })
})

describe('isValidAllowedDomainEntry', () => {
  test('an entry that no host can match is refused', () => {
    for (const entry of [
      'evil.com ',
      'evil.com,other.com',
      'evil.com?x',
      'user@evil.com',
      'evil..com',
      '1.2.3.4.5',
      '*.0.0.1',
      '*.*.evil.com',
      'xn--a.evil.com',
      // The URL parser reads another host than the one written.
      'evil.com\nother.com',
      'evil%2Ecom',
      '[evil.com%x]',
      '443',
    ]) {
      expect([entry, isValidAllowedDomainEntry(entry)]).toEqual([entry, false])
    }
  })

  test('a wildcard for a whole top-level domain is refused in any spelling', () => {
    for (const entry of [
      '*.com',
      '*.com.',
      '*.com.\n',
      '*.com.\t',
      '*.com.\u00ad',
      '\uff0a.com',
      '%2A.com',
    ]) {
      expect([entry, isValidAllowedDomainEntry(entry)]).toEqual([entry, false])
    }
  })

  test('a wildcard for a right-to-left domain is accepted, and matches', () => {
    // Bun's URL parser refuses a `*` label beside a right-to-left one.
    for (const entry of ['*.xn--4db2cf.co.il', '*.אתר.co.il']) {
      expect(isValidAllowedDomainEntry(entry)).toBe(true)
      expect(matchesDomainPattern('www.xn--4db2cf.co.il', entry)).toBe(true)
      expect(matchesDomainPattern('xn--4db2cf.co.il', entry)).toBe(false)
    }
  })

  test('an entry that is accepted matches a host the proxy accepts', () => {
    const text = fc.oneof(
      fc.string({ maxLength: 8 }),
      fc.string({ unit: 'binary', maxLength: 4 }),
      fc.constantFrom('evil', 'xn--a', 'bücher', 'אתר', '0x7f', '1', 'ａ', ''),
      fc.constantFrom('*', '\uff0a', '%2A', '\u00ad', '\t'),
    )
    fc.assert(
      fc.property(
        fc.array(text, { minLength: 1, maxLength: 4 }),
        fc.constantFrom('', '*.'),
        fc.constantFrom('', ':443'),
        (labels, wildcard, suffix) => {
          const entry = wildcard + labels.join('.') + suffix
          fc.pre(isValidAllowedDomainEntry(entry))
          const { hostPattern, port = 443 } = splitDomainPatternPort(entry)
          // Of `*.[a.b]` the brackets are dropped, as they are of `[a.b]`.
          const base = canonicalizeHost(hostPattern.replace(/^\*\./, ''))!
          const host = hostPattern.startsWith('*.') ? `any.${base}` : base
          expect(isValidHost(host)).toBe(true)
          expect(canonicalizeHost(host)).toBe(host)
          expect(matchesDomainPatternWithPort(host, port, entry)).toBe(true)
          // Never a whole top-level domain: no label here is `other`.
          expect(
            matchesDomainPattern(`other.${host.split('.').pop()}`, entry),
          ).toBe(false)
        },
      ),
      { numRuns: 1000, examples: [[['[a', 'b]'], '*.', '']] },
    )
  })
})

// Generic "is this pattern fully covered by that pattern list" predicate.
// Used for injectHosts ⊆ allowedDomains and, since tlsTerminate
// excludeDomains, for "could this injectHost ever be injected".
describe('isInjectHostCoveredByAllowedDomains', () => {
  test('exact host covered by an exact entry or a wildcard', () => {
    expect(
      isInjectHostCoveredByAllowedDomains('api.example.com', [
        'api.example.com',
      ]),
    ).toBe(true)
    expect(
      isInjectHostCoveredByAllowedDomains('api.example.com', ['*.example.com']),
    ).toBe(true)
    expect(
      isInjectHostCoveredByAllowedDomains('api.example.com', ['example.com']),
    ).toBe(false)
  })

  test('a wildcard is never covered by exact entries', () => {
    expect(
      isInjectHostCoveredByAllowedDomains('*.example.com', [
        'api.example.com',
        'b.example.com',
      ]),
    ).toBe(false)
  })

  test('a wildcard is covered by an equal or ancestor wildcard only', () => {
    expect(
      isInjectHostCoveredByAllowedDomains('*.api.example.com', [
        '*.example.com',
      ]),
    ).toBe(true)
    expect(
      isInjectHostCoveredByAllowedDomains('*.example.com', [
        '*.api.example.com',
      ]),
    ).toBe(false)
  })

  test('compares hosts, not their spellings', () => {
    expect(
      isInjectHostCoveredByAllowedDomains('Bücher.example', [
        'xn--bcher-kva.example',
      ]),
    ).toBe(true)
    expect(
      isInjectHostCoveredByAllowedDomains('*.xn--bcher-kva.example', [
        '*.bücher.example',
      ]),
    ).toBe(true)
  })

  test('ignores :port suffixes on allowedDomains entries', () => {
    expect(
      isInjectHostCoveredByAllowedDomains('api.example.com', [
        'api.example.com:443',
      ]),
    ).toBe(true)
    expect(
      isInjectHostCoveredByAllowedDomains('*.api.example.com', [
        '*.example.com:8443',
      ]),
    ).toBe(true)
  })
})

describe('splitDomainPatternPort', () => {
  test('splits a numeric port suffix', () => {
    expect(splitDomainPatternPort('example.com:443')).toEqual({
      hostPattern: 'example.com',
      port: 443,
    })
    expect(splitDomainPatternPort('*.example.com:8080')).toEqual({
      hostPattern: '*.example.com',
      port: 8080,
    })
    expect(splitDomainPatternPort('*:22')).toEqual({
      hostPattern: '*',
      port: 22,
    })
  })

  test('no suffix, or a non-port suffix, is left whole', () => {
    expect(splitDomainPatternPort('example.com')).toEqual({
      hostPattern: 'example.com',
      port: undefined,
    })
    for (const s of [
      'example.com:0',
      'example.com:65536',
      'example.com:99999999',
      'example.com:0443',
      'example.com:abc',
      'example.com:443.allowed.com',
      'example.com:',
    ]) {
      expect(splitDomainPatternPort(s)).toEqual({
        hostPattern: s,
        port: undefined,
      })
    }
  })
})

describe('splitDomainPatternPort — IPv6 literals', () => {
  test('bracketed literal, with and without port; host is bare + canonical', () => {
    expect(splitDomainPatternPort('[::1]')).toEqual({
      hostPattern: '::1',
      port: undefined,
    })
    expect(splitDomainPatternPort('[::1]:443')).toEqual({
      hostPattern: '::1',
      port: 443,
    })
    // Canonical compression so it compares equal to canonicalizeHost(dest).
    expect(splitDomainPatternPort('[2001:0db8:0000::0001]:8443')).toEqual({
      hostPattern: '2001:db8::1',
      port: 8443,
    })
    expect(splitDomainPatternPort('[fd00:ec2::254]')).toEqual({
      hostPattern: 'fd00:ec2::254',
      port: undefined,
    })
    // A zone id is meaningless for matching (a request can never carry one)
    // and is dropped, so the entry matches the address on any interface.
    expect(splitDomainPatternPort('[fe80::1%en0]:22')).toEqual({
      hostPattern: 'fe80::1',
      port: 22,
    })
    expect(splitDomainPatternPort('fe80::1%en0')).toEqual({
      hostPattern: 'fe80::1',
      port: undefined,
    })
  })

  test('unbracketed multi-colon is never split (no hextet mistaken for a port)', () => {
    // The pre-fix behaviour parsed this as host "fd00:ec2:" + port 254.
    expect(splitDomainPatternPort('fd00:ec2::254')).toEqual({
      hostPattern: 'fd00:ec2::254',
      port: undefined,
    })
    expect(splitDomainPatternPort('::1')).toEqual({
      hostPattern: '::1',
      port: undefined,
    })
    // Not an address at all: left whole for validation to reject.
    expect(splitDomainPatternPort('example.com:80:443')).toEqual({
      hostPattern: 'example.com:80:443',
      port: undefined,
    })
  })

  test('malformed bracket forms are left whole', () => {
    for (const s of ['[::1', '[::1]junk', '[::1]:', '[::1]:0', '[::1]:65536']) {
      expect(splitDomainPatternPort(s)).toEqual({
        hostPattern: s,
        port: undefined,
      })
    }
  })
})

describe('matchesDomainPatternWithPort — IPv6 literals', () => {
  // filterNetworkRequest matches against canonicalizeHost(dest): bare,
  // lowercase, compressed. These are the strings the matcher really sees.
  test('bracketed deny entry matches the canonical destination', () => {
    expect(matchesDomainPatternWithPort('::1', 443, '[::1]:443')).toBe(true)
    expect(matchesDomainPatternWithPort('::1', 80, '[::1]:443')).toBe(false)
    expect(matchesDomainPatternWithPort('::1', 80, '[::1]')).toBe(true)
    expect(
      matchesDomainPatternWithPort('fd00:ec2::254', 80, '[fd00:ec2::254]'),
    ).toBe(true)
    expect(
      matchesDomainPatternWithPort(
        '2001:db8::1',
        8443,
        '[2001:DB8:0:0::1]:8443',
      ),
    ).toBe(true)
  })

  test('unbracketed entry still matches its own canonical form on every port (fails closed for deny lists)', () => {
    expect(
      matchesDomainPatternWithPort('fd00:ec2::254', 254, 'fd00:ec2::254'),
    ).toBe(true)
    expect(
      matchesDomainPatternWithPort('fd00:ec2::254', 80, 'fd00:ec2::254'),
    ).toBe(true)
  })
})

describe('matchesDomainPatternWithPort', () => {
  test('entry without port matches any port', () => {
    expect(matchesDomainPatternWithPort('example.com', 22, 'example.com')).toBe(
      true,
    )
    expect(
      matchesDomainPatternWithPort('a.example.com', 65535, '*.example.com'),
    ).toBe(true)
  })

  test('entry with port matches only that port', () => {
    expect(
      matchesDomainPatternWithPort('example.com', 443, 'example.com:443'),
    ).toBe(true)
    expect(
      matchesDomainPatternWithPort('example.com', 80, 'example.com:443'),
    ).toBe(false)
    expect(
      matchesDomainPatternWithPort('a.example.com', 8443, '*.example.com:8443'),
    ).toBe(true)
    expect(
      matchesDomainPatternWithPort('a.example.com', 443, '*.example.com:8443'),
    ).toBe(false)
  })

  test('bare "*" with port (deniedDomains)', () => {
    expect(matchesDomainPatternWithPort('anything.test', 22, '*:22')).toBe(true)
    expect(matchesDomainPatternWithPort('anything.test', 23, '*:22')).toBe(
      false,
    )
  })
})
