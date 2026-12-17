/**
 * `p` without the run of `separators` characters at its end.
 *
 * A loop rather than `/\/+$/`: Node's and Bun's regex engines retry that
 * pattern from every separator in a run that does not end the string, so its
 * time grows with the square of the run's length. On Linux, 100,000 slashes
 * and a letter took 7.9 s on Node 22 and 6.3 s on Bun 1.4.
 */
export function trimTrailingSeparators(p: string, separators = '/'): string {
  let end = p.length
  while (end > 0 && separators.includes(p.charAt(end - 1))) end--
  return p.slice(0, end)
}
