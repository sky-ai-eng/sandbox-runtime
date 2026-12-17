import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { run } from '../build-common.js'

// One universal binary, for both architectures, installed under the four
// names it answers to: it picks the tool from the name it is run under. The
// runtime puts this directory first on a sandboxed command's PATH.
if (process.platform !== 'darwin') {
  console.error(
    `macos-process-tools build: darwin only (running on ${process.platform})`,
  )
  process.exit(1)
}

const here = dirname(fileURLToPath(import.meta.url))
const SRC = join(here, '..', 'macos-process-tools-src', 'process-tools.c')
const OUT = join(here, 'bin')
mkdirSync(OUT, { recursive: true })

const first = join(OUT, 'ps')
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
  first,
  SRC,
])
for (const name of ['pgrep', 'pkill', 'killall']) {
  copyFileSync(first, join(OUT, name))
}

console.log('built ' + OUT)
