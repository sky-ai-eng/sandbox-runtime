import { StringDecoder } from 'node:string_decoder'

import { logForDebugging } from '../utils/debug.js'

/** One denial the kernel logged for a command this process wrapped. */
export interface LoggedDenial {
  /** What was denied: `touch(501) deny(1) file-write-create /etc/x`. */
  details: string
  /** The attribution key in the command's log tag, still encoded. */
  encodedCommand: string | undefined
}

/**
 * Reads the output of `log stream --style ndjson`, in chunks cut anywhere,
 * and calls `onDenial` once for each denial in it.
 *
 * Each event is one line of JSON. Its message is what the kernel wrote: the
 * denial, a newline, and the log tag of the command it was denied to, which
 * ends in `sessionSuffix`.
 */
export function createViolationLogReader(
  sessionSuffix: string,
  onDenial: (denial: LoggedDenial) => void,
): (chunk: Buffer) => void {
  // THREAT: a denied path can hold a newline and text that looks like a log
  // tag. Read from anywhere but the end of the message, where the kernel puts
  // the real one, it would let a command report its denials as another's.
  const taggedDenial = new RegExp(
    `Sandbox:\\s+(.*\\bdeny\\b.*)\\nCMD64_([A-Za-z0-9+/=]*)_END_${sessionSuffix}$`,
    's',
  )

  const readLine = (line: string): void => {
    const message = eventMessageOf(line)
    const match = message?.match(taggedDenial)
    if (!match?.[1]) return
    onDenial({ details: match[1], encodedCommand: match[2] || undefined })
  }

  const decoder = new StringDecoder('utf8')
  let partialLine = ''
  return chunk => {
    // Split on \n alone, which JSON escapes inside a string. readline also
    // splits on U+2028, which `log` writes as it stands in a path.
    const lines = (partialLine + decoder.write(chunk)).split('\n')
    partialLine = lines.pop() ?? ''
    lines.forEach(readLine)
  }
}

function eventMessageOf(line: string): string | undefined {
  let event: unknown
  try {
    event = JSON.parse(line)
  } catch {
    // `log` opens with a line of prose that names the predicate.
    logForDebugging(`[Sandbox Monitor] Not a log event: ${line}`)
    return undefined
  }
  if (typeof event !== 'object' || event === null) return undefined
  const { eventMessage } = event as { eventMessage?: unknown }
  return typeof eventMessage === 'string' ? eventMessage : undefined
}
