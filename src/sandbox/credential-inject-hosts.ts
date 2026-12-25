/**
 * Which hosts a masked credential is injected at, by the configuration in
 * force when a request is made.
 *
 * A running command holds its placeholders for as long as it lives, so what
 * they are worth is not settled when it is wrapped: the proxy asks at each
 * request, and an updateConfig() counts for them as soon as it is installed.
 */

import { AWS_SECRET_ACCESS_KEY_VAR } from './credential-aws-pairs.js'
import type { InjectHosts } from './credential-sentinel.js'
import { stripDomainPatternPort } from './domain-pattern.js'
import type {
  CredentialEnvVarConfig,
  CredentialFileConfig,
  CredentialsConfig,
} from './sandbox-config.js'

type MaskEntry = CredentialEnvVarConfig | CredentialFileConfig

/** A `credentials` entry whose hosts may be read at each request. */
export type WithInjectHosts<T extends MaskEntry> = Omit<T, 'injectHosts'> & {
  injectHosts?: InjectHosts
}

/**
 * What an entry masks in its source, for the registry key: '' for all of it.
 * An entry with another pattern masks something else, and has to get
 * placeholders of its own: under one key, the placeholder of what the first
 * pattern captured would be replaced with what the second one captures.
 */
export function maskShape({
  extract,
  decode,
  maskClaims,
}: Pick<MaskEntry, 'extract' | 'decode' | 'maskClaims'>): string {
  return extract === undefined && decode === undefined
    ? ''
    : JSON.stringify([extract, decode, maskClaims])
}

const sourceOf = (e: MaskEntry): string => ('name' in e ? e.name : e.path)

/**
 * The hosts `credentials` injects `entry` at, or undefined when they no
 * longer mask what it masks.
 */
export function injectHostsNow(
  entry: MaskEntry,
  credentials: CredentialsConfig | undefined,
  allowedDomains: readonly string[] | undefined,
): readonly string[] | undefined {
  const entries: readonly MaskEntry[] | undefined =
    'name' in entry ? credentials?.envVars : credentials?.files
  const now = entries?.find(
    e =>
      e.mode === 'mask' &&
      sourceOf(e) === sourceOf(entry) &&
      maskShape(e) === maskShape(entry),
  )
  if (now === undefined || now.injectHosts !== undefined) {
    return now?.injectHosts
  }
  // THREAT: the proxy needs the secret key of an AWS pair only to sign
  // requests again. A command could put its sentinel in any header or body
  // and have the proxy send the real key, in plain text, to any allowed host.
  if (
    'name' in now &&
    (now.name === AWS_SECRET_ACCESS_KEY_VAR ||
      credentials?.awsPairs?.some(p => p.secretAccessKeyVar === now.name))
  ) {
    return []
  }
  // Host-scoped: no bare destination host matches an entry with a `:port`.
  return (allowedDomains ?? []).map(stripDomainPatternPort)
}

/**
 * `credentials` with the hosts of each masked entry written out as they are
 * now, so that installing them with other domains changes none of them.
 */
export function withFixedInjectHosts(
  credentials: CredentialsConfig,
  allowedDomains: readonly string[] | undefined,
): CredentialsConfig {
  const fix = <T extends MaskEntry>(entry: T): T => {
    const hosts = injectHostsNow(entry, credentials, allowedDomains)
    return { ...entry, injectHosts: hosts && [...hosts] }
  }
  return {
    ...credentials,
    envVars: credentials.envVars?.map(fix),
    files: credentials.files?.map(fix),
  }
}
