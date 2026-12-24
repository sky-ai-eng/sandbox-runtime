import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import { isMacOS } from '../helpers/platform.js'

/**
 * The headless Chromium that Playwright starts, under the settings
 * docs/platforms/macos.md gives for it. SRT_TEST_HEADLESS_SHELL names its
 * executable; CI downloads one.
 */
const headlessShell = process.env.SRT_TEST_HEADLESS_SHELL
const RENDEZVOUS = 'org.chromium.Chromium.MachPortRendezvousServer.*'

describe.if(isMacOS && !!headlessShell)('headless Chromium on macOS', () => {
  let dir: string

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'srt-chromium-')))
    writeFileSync(
      join(dir, 'page.html'),
      '<p id="p"></p><script>p.textContent = "rendered " + 6 * 7</script>',
    )
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  async function dumpPage(network: {
    allowMachRegister?: string[]
    allowMachLookup?: string[]
  }): Promise<{ code: number | null; stdout: string; stderr: string }> {
    await SandboxManager.initialize({
      network: { allowedDomains: [], deniedDomains: [], ...network },
      filesystem: { denyRead: [], allowWrite: [dir], denyWrite: [] },
    })
    try {
      const child = spawn(
        await SandboxManager.wrapWithSandbox(
          `'${headlessShell}' --headless --no-sandbox --dump-dom ` +
            `'--user-data-dir=${dir}/profile' 'file://${dir}/page.html'`,
        ),
        { shell: true, stdio: ['ignore', 'pipe', 'pipe'] },
      )
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', data => (stdout += data))
      child.stderr.on('data', data => (stderr += data))
      const code = await new Promise<number | null>((resolve, reject) => {
        child.on('error', reject).on('close', resolve)
      })
      return { code, stdout, stderr }
    } finally {
      await SandboxManager.reset()
    }
  }

  it('ends at startup when it may not register its name', async () => {
    const { code, stdout, stderr } = await dumpPage({
      allowMachLookup: [RENDEZVOUS],
    })
    expect(stderr).toContain('MachPortRendezvousServer')
    expect(stdout).not.toContain('rendered 42')
    expect(code).not.toBe(0)
  }, 60_000)

  it('renders a page when it may register its name and look it up', async () => {
    const { code, stdout } = await dumpPage({
      allowMachRegister: [RENDEZVOUS],
      allowMachLookup: [RENDEZVOUS],
    })
    expect(stdout).toContain('rendered 42')
    expect(code).toBe(0)
  }, 60_000)
})
