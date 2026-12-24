/**
 * Domain-pattern matching shared between runtime host filtering
 * (sandbox-manager) and config-time validation (sandbox-config).
 * Lives in its own module so the schema can import it without pulling
 * in sandbox-manager (which imports the schema — circular).
 *
 * The validity check for a list entry lives here too, so the manager can
 * apply it to lists registered at run time without loading the schema module.
 */

import { isIP } from 'node:net'
import { canonicalizeHost, isValidHost, stripBrackets } from './parent-proxy.js'

/** Drop an IPv6 zone id from an IP-literal entry; matching ignores zones. */
function dropZone(host: string): string {
  return isIP(host) === 6 ? host.split('%')[0]! : host
}

/** Answers of {@link canonicalPattern}: each request asks for every entry's. */
const canonicalPatterns = new Map<string, string | undefined>()

/**
 * A pattern without its port in the form {@link canonicalizeHost} gives a
 * host, after its `*.` if it has one. Undefined when no host can match it.
 */
function canonicalPattern(pattern: string): string | undefined {
  if (!canonicalPatterns.has(pattern)) {
    if (canonicalPatterns.size >= 10_000) canonicalPatterns.clear()
    // The base goes to the URL parser alone: Bun's refuses a `*` label beside
    // a right-to-left one.
    const star = pattern.startsWith('*.') ? '*.' : ''
    const host = canonicalizeHost(pattern.slice(star.length))
    canonicalPatterns.set(
      pattern,
      // An address has no subdomains (`*.0.0.1`).
      host === undefined || !isValidHost(host) || (star && isIP(host))
        ? undefined
        : star + host,
    )
  }
  return canonicalPatterns.get(pattern)
}

/**
 * Split an optional `:port` suffix off a domain pattern.
 *
 * `api.github.com:443` → `{ hostPattern: 'api.github.com', port: 443 }`
 * `api.github.com`     → `{ hostPattern: 'api.github.com', port: undefined }`
 * `[::1]:443`          → `{ hostPattern: '::1', port: 443 }`
 * `[2001:db8::1]`      → `{ hostPattern: '2001:db8::1', port: undefined }`
 *
 * Only a strictly-numeric suffix in 1–65535 (no leading zeros) counts as a
 * port, so a smuggled host suffix like `evil.com:443.allowed.com` is left
 * whole (and then fails host validation on the remaining `:`).
 *
 * IPv6 literals must be bracketed (RFC 3986 / RFC 5952 §6: `[addr]` or
 * `[addr]:port`); the returned hostPattern is the bare, canonically
 * compressed address so it compares equal to what {@link canonicalizeHost}
 * yields for a destination. An *unbracketed* string with two or more colons
 * is ambiguous (`::1:443` is itself a valid address) — it is returned whole
 * with no port, never split, so a trailing hextet can't be mistaken for a
 * port and silently narrow the entry. The config schema rejects that form;
 * this fallback only matters for embedders passing config programmatically.
 */
export function splitDomainPatternPort(pattern: string): {
  hostPattern: string
  port: number | undefined
} {
  if (pattern.startsWith('[')) {
    const close = pattern.indexOf(']')
    if (close === -1) return { hostPattern: pattern, port: undefined }
    const inner = dropZone(pattern.slice(1, close))
    const host = canonicalizeHost(inner) ?? inner
    const rest = pattern.slice(close + 1)
    if (rest === '') return { hostPattern: host, port: undefined }
    const port = parsePortSuffix(rest.startsWith(':') ? rest.slice(1) : '')
    // `[::1]junk` / `[::1]:0` — leave whole so validation rejects it.
    return port === undefined
      ? { hostPattern: pattern, port: undefined }
      : { hostPattern: host, port }
  }
  const idx = pattern.lastIndexOf(':')
  if (idx === -1) return { hostPattern: pattern, port: undefined }
  if (pattern.indexOf(':') !== idx) {
    // ≥2 colons, no brackets: an IPv6 literal (or garbage). Never split.
    const host = dropZone(pattern)
    return {
      hostPattern: canonicalizeHost(host) ?? host,
      port: undefined,
    }
  }
  const port = parsePortSuffix(pattern.slice(idx + 1))
  if (port === undefined) return { hostPattern: pattern, port: undefined }
  return { hostPattern: pattern.slice(0, idx), port }
}

function parsePortSuffix(suffix: string): number | undefined {
  if (!/^[1-9][0-9]{0,4}$/.test(suffix)) return undefined
  const port = Number(suffix)
  return port > 65535 ? undefined : port
}

/**
 * Host-only pattern check (e.g., "example.com", "*.npmjs.org"). Rejects
 * protocols, paths, ports, and overly broad wildcards.
 */
export function isValidDomainPattern(val: string): boolean {
  // An entry no request's host can equal (`evil.com,other.com`, a stray space)
  // would be a rule that never matches.
  const host = canonicalPattern(val)?.replace(/^\*\./, '')
  if (host === undefined) return false

  // A bare IPv6 literal as produced by splitDomainPatternPort for a
  // bracketed entry (`[::1]`, `[2001:db8::1]:443` -> `::1`, `2001:db8::1`).
  // Whether the *raw* entry was bracketed is enforced separately
  // (hasValidIpv6Bracketing) before the split.
  if (isIP(val) === 6) return true

  // Reject protocols, paths, ports, etc.
  if (val.includes('://') || val.includes('/') || val.includes(':')) {
    return false
  }

  // Allow localhost
  if (val === 'localhost') return true

  // The host needs a dot of its own: `*.com` is too broad, in any spelling
  // (`*.com.`). A name needs one as written too, so that `443` is not taken
  // for the address 0.0.1.187.
  return host.includes('.') && val.includes('.') && !val.endsWith('.')
}

export const DOMAIN_PATTERN_MESSAGE =
  'Invalid domain pattern. Must be a valid domain (e.g., "example.com"), a wildcard (e.g., "*.example.com"), or a bracketed IPv6 literal (e.g., "[::1]", "[2001:db8::1]:443"). Overly broad patterns like "*.com" or "*" are not allowed for security reasons.'

/**
 * Raw-entry rule applied before the port split: an entry with two or more
 * colons is an IPv6 literal and must use RFC 3986 brackets (`[::1]`,
 * `[::1]:443`). Unbracketed it is ambiguous (`2001:db8::1:443` is itself a
 * valid 8-hextet address), so reject it and make the user say which they
 * mean, rather than accept an entry that can silently match the wrong thing.
 */
export function hasValidIpv6Bracketing(val: string): boolean {
  const first = val.indexOf(':')
  const multiColon = first !== -1 && val.indexOf(':', first + 1) !== -1
  return !multiColon || val.startsWith('[')
}

/**
 * The check an allow-list entry gets: a domain pattern with an optional
 * `:port` suffix. Shared by the `network.allowedDomains` schema and the lists
 * registered at run time, so neither accepts what the other refuses.
 */
export function isValidAllowedDomainEntry(val: string): boolean {
  return (
    hasValidIpv6Bracketing(val) &&
    isValidDomainPattern(splitDomainPatternPort(val).hostPattern)
  )
}

export const ALLOWED_DOMAIN_ENTRY_MESSAGE =
  DOMAIN_PATTERN_MESSAGE +
  ' An optional ":port" suffix (1-65535) restricts the entry to that port.'

/**
 * Refuse a deny list with an entry no host can match, for the lists that
 * reach the proxy without the config schema.
 *
 * THREAT: such an entry (`evil.com,other.com`) denies nothing, and the hosts
 * it was written for stay reachable.
 */
export function assertDeniedDomainsMatch(
  entries: readonly string[] = [],
): void {
  for (const entry of entries) {
    const pattern = stripDomainPatternPort(entry)
    if (pattern !== '*' && canonicalPattern(pattern) === undefined) {
      throw new Error(
        `Invalid deniedDomains entry ${JSON.stringify(entry)}: no host can match it, so it would deny nothing.`,
      )
    }
  }
}

/**
 * The IP-literal entries of an allow/deny list as `{ range, port? }` rules
 * for the resolved-address check: an address the list names explicitly is
 * judged the same way when a hostname resolves to it.
 */
export function ipLiteralRules(
  entries: readonly string[],
): Array<{ range: string; port?: number }> {
  return entries.flatMap(entry => {
    const { hostPattern, port } = splitDomainPatternPort(entry)
    const range = canonicalizeHost(hostPattern) ?? hostPattern
    return isIP(range) ? [{ range, port }] : []
  })
}

/** Drop a `:port` suffix, if any (see {@link splitDomainPatternPort}). */
export function stripDomainPatternPort(pattern: string): string {
  return splitDomainPatternPort(pattern).hostPattern
}

/**
 * Match a hostname against a domain pattern.
 *
 * Patterns:
 *   - `*` matches everything (deny-all; the schema only accepts this in
 *     deniedDomains).
 *   - `*.example.com` matches any strict subdomain of example.com.
 *   - anything else matches exactly.
 *
 * `hostname` is in canonical form ({@link canonicalizeHost}). The pattern is
 * put in that form here, so an entry matches however it is spelled (`127.1`,
 * `*.Bücher.example`).
 *
 * Wildcard suffix matching is refused for IP literals so an IPv6 zone-ID
 * payload like `::ffff:1.2.3.4%x.allowed.com` cannot pass `.endsWith()`
 * while the OS connects to the bare IP. isValidHost already rejects `%`,
 * but we refuse here too for defence in depth.
 */
export function matchesDomainPattern(
  hostname: string,
  pattern: string,
): boolean {
  const h = hostname.toLowerCase()
  if (pattern === '*') return true
  const p = canonicalPattern(pattern)
  if (p?.startsWith('*.')) {
    if (isIP(stripBrackets(h))) return false
    return h.endsWith(p.slice(1))
  }
  return h === p
}

/**
 * {@link matchesDomainPattern} with an optional `:port` suffix on the
 * pattern (`example.com:443`, `*.example.com:8443`, `*:22`). A pattern
 * without a port matches every port; a pattern with one matches only when
 * the destination port is equal.
 */
export function matchesDomainPatternWithPort(
  hostname: string,
  port: number,
  pattern: string,
): boolean {
  const { hostPattern, port: patternPort } = splitDomainPatternPort(pattern)
  if (patternPort !== undefined && patternPort !== port) return false
  return matchesDomainPattern(hostname, hostPattern)
}

/**
 * Decide whether a per-credential `injectHosts` entry is reachable via
 * `network.allowedDomains` — i.e. every concrete host that could match
 * `injectHost` is allowed by at least one entry in `allowedDomains`.
 *
 * For an exact `injectHost` (`api.github.com`) this is just
 * `matchesDomainPattern` against each allowed pattern.
 *
 * For a wildcard `injectHost` (`*.X`), an exact allowedDomain can never
 * cover it (it admits only one host), so coverage requires an allowed
 * wildcard `*.Y` whose base is `X` or an ancestor of `X` — e.g.
 * `*.api.github.com` is covered by `*.github.com`.
 *
 * `:port` suffixes on allowedDomains entries are ignored: injection is
 * host-scoped, and a port-scoped allow still makes the host reachable.
 */
export function isInjectHostCoveredByAllowedDomains(
  injectHost: string,
  allowedDomains: readonly string[],
): boolean {
  const host = canonicalPattern(injectHost)
  if (host === undefined) return false
  // `*.api.github.com` ends in `.github.com` as each host it stands for does,
  // so one comparison serves an exact `injectHost` and a wildcard.
  return allowedDomains.some(p =>
    matchesDomainPattern(host, stripDomainPatternPort(p)),
  )
}
