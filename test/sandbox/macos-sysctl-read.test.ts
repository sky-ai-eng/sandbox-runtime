import { afterEach, describe, expect, it } from 'bun:test'
import { join } from 'node:path'

import { wrapCommandWithSandboxMacOS } from '../../src/sandbox/macos-sandbox-utils.js'
import type { SandboxRuntimeConfig } from '../../src/sandbox/sandbox-config.js'
import { SandboxManager } from '../../src/sandbox/sandbox-manager.js'
import { isMacOS, isWindows } from '../helpers/platform.js'

const HELPER = join(import.meta.dir, '..', 'helpers', 'mach.ts')

/** Reads KERN_PROCARGS and KERN_PROCARGS2 of a process: status, then errno. */
const READ_ARGUMENTS = `import ctypes, sys
libc = ctypes.CDLL(None, use_errno=True)
for name in (38, 49):
    mib = (ctypes.c_int * 3)(1, name, int(sys.argv[1]))
    size = ctypes.c_size_t(1 << 20)
    buf = ctypes.create_string_buffer(size.value)
    status = libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0)
    print(status, ctypes.get_errno() if status else 0)`

// Read from the text of the profile, so these run where it cannot.
describe.if(!isWindows)('the macOS profile with allowSysctlRead', () => {
  const profile = (allowSysctlRead?: string[]): string[] =>
    wrapCommandWithSandboxMacOS({
      command: 'true',
      needsNetworkRestriction: true,
      readConfig: undefined,
      writeConfig: undefined,
      allowSysctlRead,
    }).split('\n')

  it('has only the built-in list when nothing is listed', () => {
    const unset = profile()
    expect(
      unset.filter(line => /^\((allow|deny) sysctl-read/.test(line)),
    ).toEqual(['(allow sysctl-read'])
    for (const name of [
      'hw.optional.neon',
      'kern.memorystatus_level',
      'kern.nisdomainname',
      'security.mac.sandbox.sentinel',
      'sysctl.proc_translated',
    ]) {
      expect(unset).toContain(`  (sysctl-name "${name}")`)
    }
    expect(profile([])).toEqual(unset)
  })

  it('gains one rule for each exact name, then the refusal, and changes nowhere else', () => {
    const listed = profile(['kern.osrevision', 'kern.*'])
    const start = listed.indexOf('; User-specified sysctls, by exact name')
    const added = listed.splice(start, 4)
    expect(added.slice(1, 3)).toEqual([
      '(allow sysctl-read (sysctl-name "kern.osrevision"))',
      '(allow sysctl-read (sysctl-name "kern.*"))',
    ])
    expect(added[3]).toStartWith(
      '(deny sysctl-read (sysctl-name-prefix "kern.procargs")',
    )
    expect(listed).toEqual(profile())
  })
})

describe.if(isMacOS)('allowSysctlRead', () => {
  // Two that every Mac has and the built-in list does not.
  const LISTED = 'kern.osrevision'
  const OTHER = 'kern.maxvnodes'

  afterEach(() => SandboxManager.reset())

  const config = (allowSysctlRead?: string[]): SandboxRuntimeConfig => ({
    network: { allowedDomains: [], deniedDomains: [] },
    filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
    allowSysctlRead,
  })

  const output = (command: string): string =>
    Bun.spawnSync(['sh', '-c', command]).stdout.toString().trim()

  const sysctl = (name: string): string =>
    `'${process.execPath}' '${HELPER}' sysctl '${name}'`

  /** What reading LISTED and then OTHER returns: 0, or -1 when refused. */
  const readBoth = async (perCommand?: string[]): Promise<string[]> =>
    output(
      await SandboxManager.wrapWithSandbox(
        `${sysctl(LISTED)}; ${sysctl(OTHER)}`,
        undefined,
        perCommand && { allowSysctlRead: perCommand },
      ),
    ).split('\n')

  it('opens the names it lists and no other', async () => {
    expect(output(sysctl(LISTED))).toBe('0')
    expect(output(sysctl(OTHER))).toBe('0')

    await SandboxManager.initialize(config())
    expect(await readBoth()).toEqual(['-1', '-1'])

    SandboxManager.updateConfig(config([LISTED]))
    expect(await readBoth()).toEqual(['0', '-1'])
    expect(await readBoth([OTHER])).toEqual(['-1', '0'])
  }, 60_000)

  // initialize() does not validate, so these get here from a program that
  // builds its own configuration.
  it('reads no entry as a pattern', async () => {
    await SandboxManager.initialize(config(['*', 'kern', 'kern.', 'kern.*']))
    expect(await readBoth()).toEqual(['-1', '-1'])
  }, 30_000)

  it("does not open another process's arguments, whatever it lists", async () => {
    const read = `python3 -c '${READ_ARGUMENTS}' ${process.pid}`
    expect(output(read)).toBe('0 0\n0 0')

    await SandboxManager.initialize(
      config(
        ['kern.procargs', 'kern.procargs2'].flatMap(name => [
          name,
          `${name}.${process.pid}`,
        ]),
      ),
    )
    // EPERM
    expect(output(await SandboxManager.wrapWithSandbox(read))).toBe(
      '-1 1\n-1 1',
    )
  }, 30_000)

  it("leaves the arguments of the command's own processes readable", async () => {
    const own = `sleep 61 >/dev/null 2>&1 & c=$!
      sleep 0.3
      python3 -c '${READ_ARGUMENTS}' $c
      ps -o args= -p $c
      [ "$(pgrep -x -f 'sleep 61')" = $c ] && echo found
      kill $c`
    await SandboxManager.initialize(config())
    const unset = output(await SandboxManager.wrapWithSandbox(own))
    // From KERN_PROCARGS2 on, which ps and pgrep read.
    expect(unset.split('\n').slice(1)).toEqual(['0 0', 'sleep 61', 'found'])

    SandboxManager.updateConfig(config([LISTED]))
    expect(output(await SandboxManager.wrapWithSandbox(own))).toBe(unset)
  }, 30_000)

  it('is not needed for the names that Qt and .NET read', async () => {
    const names = [
      'kern.memorystatus_level',
      'kern.nisdomainname',
      'security.mac.sandbox.sentinel',
      // An x86-64 Mac need not have these.
      ...(process.arch === 'arm64'
        ? ['hw.optional.neon', 'sysctl.proc_translated']
        : []),
    ]
    const read = names.map(sysctl).join('; ')
    const readable = names.map(() => '0').join('\n')
    expect(output(read)).toBe(readable)

    await SandboxManager.initialize(config())
    expect(output(await SandboxManager.wrapWithSandbox(read))).toBe(readable)
  }, 30_000)
})
