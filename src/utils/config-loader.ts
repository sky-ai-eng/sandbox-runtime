import * as fs from 'fs'
import type { ZodIssue } from 'zod/v3'
import {
  SandboxRuntimeConfigSchema,
  type SandboxRuntimeConfig,
} from '../sandbox/sandbox-config.js'

/**
 * A key path as a reader would write it: `network.allowedDomains.0`. A key
 * that is not a plain identifier is JSON-quoted, so a key spelled
 * `"network.allowedDomains"` is not mistaken for the nested one, and an empty
 * key or one holding control characters is visible.
 */
function renderPath(path: (string | number)[]): string {
  if (path.length === 0) return '(root)'
  return path
    .map(segment =>
      typeof segment === 'number' || /^[A-Za-z_$][\w$]*$/.test(segment)
        ? String(segment)
        : JSON.stringify(segment),
    )
    .join('.')
}

/**
 * One entry per failing field, and one per unknown key at the key's own
 * path, so a misspelled key is named where it was written. With
 * `messages: false` a field is named without the validator's message, which
 * can quote the value it refused.
 */
function describeIssues(
  issues: readonly ZodIssue[],
  { messages }: { messages: boolean },
): string {
  return issues
    .flatMap(issue =>
      issue.code === 'unrecognized_keys'
        ? issue.keys.map(
            key => `${renderPath([...issue.path, key])}: unknown key`,
          )
        : [
            messages
              ? `${renderPath(issue.path)}: ${issue.message}`
              : `${renderPath(issue.path)}: invalid`,
          ],
    )
    .join('; ')
}

/**
 * What one control-fd line yields. `reason` names key paths only, never the
 * line's values, because it is printed to the terminal.
 */
export type ConfigLineResult =
  | { kind: 'ok'; config: SandboxRuntimeConfig }
  | { kind: 'empty' }
  | { kind: 'invalid'; reason: string }

/**
 * Parse and validate sandbox configuration from a string
 * Used for parsing config from control fd (JSON lines protocol)
 */
export function loadConfigFromString(content: string): ConfigLineResult {
  if (!content.trim()) {
    return { kind: 'empty' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    // The parser's message quotes the input.
    return { kind: 'invalid', reason: 'not valid JSON' }
  }

  const result = SandboxRuntimeConfigSchema.safeParse(parsed)
  if (!result.success) {
    return {
      kind: 'invalid',
      reason: describeIssues(result.error.issues, { messages: false }),
    }
  }
  return { kind: 'ok', config: result.data }
}

/**
 * Why a settings file did not yield a config. Only `missing` is a reason to
 * run with the built-in defaults; the rest name a file whose rules would be
 * silently dropped by doing so. `reason` is a printable sentence naming the
 * path — key paths and validator messages, never the file's values.
 */
export type LoadConfigResult =
  | { kind: 'ok'; config: SandboxRuntimeConfig }
  | { kind: 'missing' }
  | { kind: 'empty' }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'invalid'; reason: string }

/**
 * Load and validate sandbox configuration from a file.
 */
export function loadConfig(filePath: string): LoadConfigResult {
  let content: string
  try {
    // Read first and classify the failure: an existence check ahead of it
    // would call a file that is there but unsearchable, or a $HOME that is
    // a file, "missing" — the one answer that falls back to the defaults.
    content = fs.readFileSync(filePath, 'utf-8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return { kind: 'missing' }
    }
    return {
      kind: 'unreadable',
      reason: `${filePath} could not be read (${code ?? String(error)}).`,
    }
  }

  if (content.trim() === '') {
    return { kind: 'empty' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (error) {
    return {
      kind: 'invalid',
      reason: `${filePath} is not valid JSON: ${(error as Error).message}`,
    }
  }

  const result = SandboxRuntimeConfigSchema.safeParse(parsed)
  if (!result.success) {
    const issues = describeIssues(result.error.issues, { messages: true })
    return {
      kind: 'invalid',
      reason: `${filePath} does not hold a valid config — ${issues}`,
    }
  }

  return { kind: 'ok', config: result.data }
}
