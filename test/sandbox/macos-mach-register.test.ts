import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { type ChildProcess, spawn } from 'node:child_process'
import { join } from 'node:path'

import { wrapCommandWithSandboxMacOS } from '../../src/sandbox/macos-sandbox-utils.js'
import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import { isMacOS } from '../helpers/platform.js'
import { lookUp, NOT_PRIVILEGED, UNKNOWN_SERVICE } from '../helpers/mach.js'

const HELPER = join(import.meta.dir, '..', 'helpers', 'mach.ts')
const PREFIX = `srt-test.${process.pid}.`

describe.if(isMacOS)('network.allowMachRegister', () => {
  const running: ChildProcess[] = []

  afterEach(async () => {
    await Promise.all(running.splice(0).map(stop))
    await SandboxManager.reset()
  })

  function stop(child: ChildProcess): Promise<void> {
    return new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve()
      child.on('exit', () => resolve())
      child.stdin!.end()
    })
  }

  const initialize = (network: {
    allowMachRegister?: string[]
    allowMachLookup?: string[]
  }): Promise<void> =>
    SandboxManager.initialize({
      network: { allowedDomains: [], deniedDomains: [], ...network },
      filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
    })

  /** What the helper's call returns in the sandbox. It keeps running. */
  async function inSandbox(
    call: 'register' | 'look-up' | 'sysctl',
    name: string,
  ): Promise<{ result: number; child: ChildProcess }> {
    const child = spawn(
      await SandboxManager.wrapWithSandbox(
        `'${process.execPath}' '${HELPER}' ${call} '${name}'`,
      ),
      { shell: true, stdio: ['pipe', 'pipe', 'inherit'] },
    )
    running.push(child)
    const result = await new Promise<number>((resolve, reject) => {
      child.on('error', reject)
      child.on('exit', code => reject(new Error(`exited ${code} unanswered`)))
      child.stdout!.once('data', data => resolve(Number(String(data))))
    })
    return { result, child }
  }

  it('refuses every name when it is not set', async () => {
    await initialize({})
    expect((await inSandbox('register', `${PREFIX}a`)).result).toBe(
      NOT_PRIVILEGED,
    )
  }, 20_000)

  it('lets a process outside find a listed service, until the command ends', async () => {
    await initialize({
      allowMachRegister: [`${PREFIX}exact`, `${PREFIX}many.*`],
    })
    for (const name of [`${PREFIX}exact`, `${PREFIX}many.1`]) {
      expect(lookUp(name)).toBe(UNKNOWN_SERVICE)
      const { result, child } = await inSandbox('register', name)
      expect(result).toBe(0)
      expect(lookUp(name)).toBe(0)
      await stop(child)
      expect(lookUp(name)).toBe(UNKNOWN_SERVICE)
    }
  }, 20_000)

  it('refuses a name that is not listed', async () => {
    await initialize({
      allowMachRegister: [`${PREFIX}exact`, `${PREFIX}many.*`],
    })
    for (const name of [`${PREFIX}exact.more`, `${PREFIX}other`]) {
      expect((await inSandbox('register', name)).result).toBe(NOT_PRIVILEGED)
    }
  }, 20_000)

  it('does not let the command look the name up', async () => {
    const name = `${PREFIX}both`
    await initialize({ allowMachRegister: [name] })
    await inSandbox('register', name)
    expect((await inSandbox('look-up', name)).result).toBe(NOT_PRIVILEGED)

    await Promise.all(running.splice(0).map(stop))
    await SandboxManager.reset()
    await initialize({ allowMachRegister: [name], allowMachLookup: [name] })
    await inSandbox('register', name)
    expect((await inSandbox('look-up', name)).result).toBe(0)
  }, 20_000)

  // initialize() does not validate, so `*` gets here from a program that
  // builds its own configuration. The names are ones macOS does not use.
  it('refuses the names of macOS, whatever is listed', async () => {
    await initialize({ allowMachRegister: ['*', 'com.apple.*', 'org.h5l.*'] })
    expect((await inSandbox('register', `${PREFIX}any`)).result).toBe(0)
    for (const reserved of ['com.apple.', 'org.h5l.']) {
      expect(
        (await inSandbox('register', `${reserved}${PREFIX}any`)).result,
      ).toBe(NOT_PRIVILEGED)
    }
  }, 20_000)
})

describe.if(isMacOS)('names a command may register but not look up', () => {
  const REGISTER = ['com.example.a.*', 'com.example.b']

  /** What is warned about while `run` runs. */
  async function warnings(run: () => void | Promise<void>): Promise<string[]> {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await run()
      return warn.mock.calls
        .map(call => String(call[0]))
        .filter(line => line.startsWith('[sandbox-runtime]'))
    } finally {
      warn.mockRestore()
    }
  }

  const withLookup = (allowMachLookup?: string[]) => ({
    network: {
      allowedDomains: [],
      deniedDomains: [],
      allowMachRegister: REGISTER,
      allowMachLookup,
    },
    filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
  })

  afterEach(() => SandboxManager.reset())

  it.each([
    [undefined, REGISTER],
    [['com.example.a.*'], ['com.example.b']],
    [['com.example.a.one', 'com.example.b.*'], REGISTER],
    [REGISTER, []],
    [['com.example.*'], []],
    [['*'], []],
  ])('with lookup %j, warns about %j', async (lookup, expected) => {
    const lines = await warnings(() =>
      SandboxManager.initialize(withLookup(lookup)),
    )
    expect(lines).toHaveLength(expected.length > 0 ? 1 : 0)
    for (const name of REGISTER) {
      expect(lines.join().includes(`"${name}"`)).toBe(expected.includes(name))
    }
  })

  it('warns again on an update only about names it adds', async () => {
    await warnings(() =>
      SandboxManager.initialize(withLookup(['com.example.b'])),
    )
    const update = (lookup?: string[]) =>
      warnings(() => SandboxManager.updateConfig(withLookup(lookup)))
    expect(await update(['com.example.b'])).toEqual([])
    const [line] = await update()
    expect(line).toContain('"com.example.b"')
    expect(line).not.toContain('"com.example.a.*"')
  })
})

describe.if(isMacOS)('the sysctls a macOS command can read', () => {
  const read = (name: string): string =>
    Bun.spawnSync([
      'sh',
      '-c',
      wrapCommandWithSandboxMacOS({
        command: `'${process.execPath}' '${HELPER}' sysctl ${name}`,
        needsNetworkRestriction: true,
        readConfig: undefined,
        writeConfig: undefined,
      }),
    ])
      .stdout.toString()
      .trim()

  it('include whether the machine is a virtual one', () => {
    expect(read('kern.hv_vmm_present')).toBe('0')
  }, 20_000)

  // Only Apple Silicon has these two.
  it.if(process.arch === 'arm64')(
    'include whether the processor has NEON, and not its neighbors',
    () => {
      expect(read('hw.optional.neon')).toBe('0')
      expect(read('hw.optional.neon_hpfp')).toBe('-1')
    },
    20_000,
  )
})
