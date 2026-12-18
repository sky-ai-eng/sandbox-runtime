import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { run } from '../build-common.js'

// One universal binary, for both architectures. Every macOS wrap starts its
// command through it (src/sandbox/macos-session.ts).
if (process.platform !== 'darwin') {
  console.error(
    `macos-session build: darwin only (running on ${process.platform})`,
  )
  process.exit(1)
}

const here = dirname(fileURLToPath(import.meta.url))
const SRC = join(here, '..', 'macos-session-src', 'session.c')
const OUT = join(here, 'bin')
mkdirSync(OUT, { recursive: true })

run([
  'clang',
  '-arch',
  'arm64',
  '-arch',
  'x86_64',
  '-mmacosx-version-min=11.0',
  '-O2',
  '-Wall',
  '-Wextra',
  '-Werror',
  '-o',
  join(OUT, 'srt-session'),
  SRC,
])
console.log('built ' + OUT)
