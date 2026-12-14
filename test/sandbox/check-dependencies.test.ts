import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import * as which from '../../src/utils/which.js'
import * as platform from '../../src/utils/platform.js'
import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'

// SandboxManager.checkDependencies() does not ask for ripgrep on any
// platform: the paths to protect are looked for in-process. The argument that
// named a ripgrep command is still taken, and ignored.

let whichSpy: ReturnType<typeof spyOn>
let platformSpy: ReturnType<typeof spyOn>

beforeEach(() => {
  whichSpy = spyOn(which, 'whichSync')
  platformSpy = spyOn(platform, 'getPlatform')
})

afterEach(() => {
  whichSpy.mockRestore()
  platformSpy.mockRestore()
})

describe('SandboxManager.checkDependencies: ripgrep', () => {
  for (const os of ['macos', 'linux'] as const) {
    test(`${os}: no error when rg is missing`, () => {
      platformSpy.mockReturnValue(os)
      whichSpy.mockImplementation((bin: string) =>
        bin === 'rg' || bin === 'custom-rg' ? null : `/usr/bin/${bin}`,
      )

      for (const result of [
        SandboxManager.checkDependencies(),
        SandboxManager.checkDependencies({ command: 'custom-rg' }),
      ]) {
        expect(result.errors.filter(error => /ripgrep|rg/.test(error))).toEqual(
          [],
        )
      }
      const asked = whichSpy.mock.calls.map((call: unknown[]) =>
        String(call[0]),
      )
      expect(asked).not.toContain('rg')
      expect(asked).not.toContain('custom-rg')
    })
  }
})

describe('SandboxManager.checkDependenciesAsync', () => {
  test('returns a Promise and matches the sync result (POSIX)', async () => {
    platformSpy.mockReturnValue('linux')
    whichSpy.mockImplementation((bin: string) =>
      bin === 'rg' ? null : `/usr/bin/${bin}`,
    )

    const p = SandboxManager.checkDependenciesAsync()
    expect(p).toBeInstanceOf(Promise)
    expect(await p).toEqual(SandboxManager.checkDependencies())
  })

  test('ignores an explicit ripgrep command', async () => {
    platformSpy.mockReturnValue('linux')
    whichSpy.mockImplementation((bin: string) =>
      bin === 'custom-rg' ? null : `/usr/bin/${bin}`,
    )

    const result = await SandboxManager.checkDependenciesAsync({
      command: 'custom-rg',
    })

    expect(result.errors.filter(error => /ripgrep|rg/.test(error))).toEqual([])
  })
})
