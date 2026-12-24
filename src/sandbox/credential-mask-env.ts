/**
 * Credential env-var masking.
 *
 * For a `credentials.envVars` entry with `mode: "mask"`, srt reads the real
 * value from the host environment, registers one or more sentinels in the
 * {@link SentinelRegistry}, and sets the variable to the fake value inside
 * the sandbox (bwrap `--setenv` on Linux, the env preamble on macOS). The
 * proxy substitutes sentinel→real on egress to the entry's injectHosts.
 *
 * Without `extract`, masking is **whole-value**: one sentinel replaces the
 * entire value. With `extract`, masking is **structured**: a regex picks
 * out the credential span(s) and only those are replaced, so a tool that
 * parses the value (e.g. a `DATABASE_URL` connection string) still sees
 * valid syntax. See {@link extractAndSubstitute} and
 * {@link CredentialEnvVarConfigSchema}.
 */

import { randomUUID } from 'node:crypto'
import { logForDebugging } from '../utils/debug.js'
import { maskJwtClaims, mintFakeJwt, verifyJwt } from './credential-decode.js'
import { extractAndSubstitute } from './credential-extract.js'
import { maskShape, type WithInjectHosts } from './credential-inject-hosts.js'
import type { CredentialEnvVarConfig } from './sandbox-config.js'
import type { InjectHosts, SentinelRegistry } from './credential-sentinel.js'

/**
 * Sentinel-registry key prefix for structured (extract) env-var captures.
 * Whole-value env masking keys on the bare variable name; extract captures
 * key on `env:<NAME><shape>#<i>` so the two forms — and masked files, which
 * use `file:<path>` — can never collide (env var names cannot contain `:`).
 */
const ENV_EXTRACT_KEY_PREFIX = 'env:'

/** Result of {@link buildMaskedEnvVars}. */
export interface MaskedEnvBuildResult {
  /** NAME → fake value to set inside the sandbox. */
  setEnvVars: Record<string, string>
  /**
   * Names of `mode: "mask"` entries that degraded to unset at runtime —
   * populated when `extract` matches nothing (or, with `decode`, nothing
   * verifies) and the entry's `onExtractNoMatch` is `"deny"`. Callers
   * union these into the unset-env set so the credential value is withheld
   * rather than exposed (the env analog of a file degrading to
   * `mode: "deny"`).
   */
  degradeToUnsetNames: string[]
}

/**
 * For each `mode: "mask"` env-var entry: read the real value from `env`,
 * build the fake value (whole-value or structured per `extract`), register
 * sentinels in `registry`, and return the set-env map plus any entries
 * that degraded to unset.
 *
 * Whole-value mode (no `extract`): one sentinel keyed on the bare variable
 * name whose real value is the entire env value; the fake value *is* the
 * sentinel.
 *
 * Structured mode (`extract` set): one sentinel per distinct captured
 * value, keyed `env:<NAME><shape>#<i>` (see {@link maskShape}); the fake
 * value is the real value with each captured span replaced by its sentinel.
 * If the regex matches
 * nothing, the entry's `onExtractNoMatch` decides:
 * - `"warn"` (default): skip the entry with a loud stderr warning —
 *   fail-open, the variable passes through with its real value;
 * - `"deny"`: push the name to `degradeToUnsetNames` — fail-closed, the
 *   variable is unset inside the sandbox;
 * - `"error"`: throw, so nothing runs until the regex is fixed.
 *
 * Decoded mode (`decode: "jwt"`): the whole value is verified as a JWT
 * and replaced by a JWT-shaped fake registered as a caller-minted
 * sentinel; with `maskClaims`, each named top-level payload claim present
 * with a string value gets its own sentinel (keyed on the claim's name)
 * and the token is rebuilt around the modified payload — BOTH the whole
 * rebuilt token and each claim sentinel are registered under the same
 * injectHosts. When the whole value is no such JWT and `extract` is set,
 * each JWT the pattern captures is replaced the same way. When nothing
 * was replaced, or the pattern captured something that is no such JWT,
 * `onExtractNoMatch` decides as above; under `"warn"`, what could be
 * replaced still is.
 *
 * A masked variable with no value in `env` is skipped — there is nothing
 * to protect, and emitting an unset (or set) var would change tool
 * behaviour (presence checks would flip).
 *
 * `mode: "deny"` entries are ignored here; the caller handles them
 * directly (they need no registry or host environment access).
 *
 * `scope` starts every registry key, so that the same variable masked under
 * another one gets sentinels of its own.
 */
export function buildMaskedEnvVars(
  envVars: readonly WithInjectHosts<CredentialEnvVarConfig>[],
  allowedDomains: readonly string[],
  registry: SentinelRegistry,
  env: Record<string, string | undefined> = process.env,
  scope = '',
): MaskedEnvBuildResult {
  const setEnvVars: Record<string, string> = {}
  const degradeToUnsetNames: string[] = []
  const seen = new Set<string>()
  for (const v of envVars) {
    if (v.mode !== 'mask') continue
    // THREAT: each entry starts from the real value and the last one is what
    // the command gets, so what only an earlier one masks would be readable.
    if (seen.has(v.name)) {
      throw new Error(
        `credentials.envVars has two "mask" entries for "${v.name}". ` +
          `Mask all of it in one entry.`,
      )
    }
    seen.add(v.name)
    const real = env[v.name]
    if (real === undefined) continue

    // Effective injectHosts: per-entry narrows; if unset, default to
    // every reachable host (network.allowedDomains). injectHosts is an
    // *optional narrowing*, not a required allowlist. Trade-off: a
    // masked credential with no injectHosts is injectable at every host
    // the sandbox can reach — narrow it explicitly when the credential
    // should only go to a subset.
    const injectHosts = v.injectHosts ?? allowedDomains

    if (v.extract === undefined && v.decode === undefined) {
      // Whole-value: one sentinel for the entire value.
      setEnvVars[v.name] = registry.register(scope + v.name, real, injectHosts)
      continue
    }

    // Keyed env:<NAME> — caller-minted keys stay disjoint from the file:
    // namespace and from plain masked env vars.
    const key = `${scope}${ENV_EXTRACT_KEY_PREFIX}${v.name}${maskShape(v)}`
    let masked: string | null = null
    let unmaskedCount = 0
    if (v.decode === 'jwt') {
      masked = maskJwt(real, key, `${key}#`, v, injectHosts, registry)
    }
    if (masked === null && v.extract !== undefined) {
      let maskedCount = 0
      const extracted = extractAndSubstitute(real, v.extract, (cap, i) => {
        const name = `${key}#${i}`
        const sentinel =
          v.decode === 'jwt'
            ? maskJwt(cap, name, `${key}#jwt${i}.`, v, injectHosts, registry)
            : registry.register(name, cap, injectHosts)
        if (sentinel === null) {
          unmaskedCount++
          return cap
        }
        maskedCount++
        return sentinel
      })
      if (extracted !== null && maskedCount > 0) masked = extracted.fakeContent
    }
    if (masked !== null && unmaskedCount === 0) {
      setEnvVars[v.name] = masked
      continue
    }

    // Nothing was masked, or not all of it: the entry's onExtractNoMatch
    // says what becomes of the variable.
    const pattern = `extract pattern "${v.extract}"`
    const cause =
      v.decode === undefined
        ? `${pattern} that matched nothing in the variable's value`
        : `decode "jwt" but its value did not verify as a JWT` +
          (v.maskClaims?.length
            ? ` with a string claim in maskClaims ${JSON.stringify(v.maskClaims)}`
            : '') +
          (masked !== null
            ? `, nor did all that its ${pattern} matched`
            : v.extract !== undefined
              ? `, nor did anything its ${pattern} matched`
              : '')
    const onNoMatch = v.onExtractNoMatch ?? 'warn'
    if (onNoMatch === 'error') {
      throw new Error(
        `credentials.envVars entry "${v.name}" has ${cause} ` +
          `(onExtractNoMatch: "error"). Fix the config, change to ` +
          `"warn"/"deny", or remove the entry.`,
      )
    }
    if (onNoMatch === 'deny') {
      // Fail-closed: the operator declared this variable as containing
      // a credential. Masking can't apply — degrade to unset so the
      // sandboxed process cannot read the credential at all.
      logForDebugging(
        `[credential-mask] ${v.name} has ${cause} — unsetting the variable.`,
        { level: 'warn' },
      )
      degradeToUnsetNames.push(v.name)
      continue
    }
    // 'warn' (default): fail-open. A non-matching entry is a config error
    // to surface, not a reason to break a tool that needs the variable.
    // What was not masked is inherited with its real value; warn loudly on
    // stderr so the operator fixes the config.
    if (masked !== null) setEnvVars[v.name] = masked
    const msg =
      `[sandbox-runtime] WARNING: credentials.envVars entry ` +
      `"${v.name}" has ${cause}. ` +
      (masked !== null ? 'The rest of the variable' : 'The variable') +
      ` is left UNPROTECTED (real ` +
      `value visible as-is inside the sandbox). Fix the config, set ` +
      `onExtractNoMatch to "deny" or "error", or remove the entry.`
    console.warn(msg)
    logForDebugging(msg, { level: 'warn' })
  }
  return { setEnvVars, degradeToUnsetNames }
}

/**
 * Register a JWT-shaped fake for `token` under `key` and return it, so
 * token-parsing tools inside the sandbox keep working; the proxy swaps the
 * whole fake token on egress. Null when `token` does not verify as a JWT,
 * or, with `maskClaims`, holds none of the named claims as a string.
 */
function maskJwt(
  token: string,
  key: string,
  claimKeyPrefix: string,
  v: WithInjectHosts<CredentialEnvVarConfig>,
  injectHosts: InjectHosts,
  registry: SentinelRegistry,
): string | null {
  if (!verifyJwt(token)) return null
  if (!v.maskClaims?.length) {
    return registry.registerWithSentinel(
      key,
      mintFakeJwt(randomUUID()),
      token,
      injectHosts,
    )
  }
  // Claim-level masking: sentinels go INSIDE the payload; the rebuilt fake
  // token is itself registered as a sentinel for the whole real token, so
  // both the bearer path (token sent verbatim) and the extracted-claim path
  // substitute on egress.
  const masked = maskJwtClaims(token, v.maskClaims, (claim, value) =>
    registry.register(`${claimKeyPrefix}${claim}`, value, injectHosts),
  )
  if (masked === null) return null
  const skipped = v.maskClaims.filter(c => !masked.claimSentinels.has(c))
  if (skipped.length > 0) {
    logForDebugging(
      `[credential-mask] env var "${v.name}": maskClaims ` +
        `${JSON.stringify(skipped)} absent or non-string in the ` +
        `JWT — skipped.`,
    )
  }
  return registry.registerWithSentinel(
    key,
    masked.fakeToken,
    token,
    injectHosts,
  )
}
