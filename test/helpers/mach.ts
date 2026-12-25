import { dlopen, FFIType, ptr } from 'bun:ffi'

/**
 * Mach services by name, on macOS. Run as a program, it makes one call and
 * prints its result, so that a test can make the call from inside a sandbox:
 *
 *   bun mach.ts register <name>
 *   bun mach.ts look-up <name>
 *   bun mach.ts sysctl <name>
 */

/** BOOTSTRAP_NOT_PRIVILEGED: refused, or the name is another process's. */
export const NOT_PRIVILEGED = 1100
/** BOOTSTRAP_UNKNOWN_SERVICE. */
export const UNKNOWN_SERVICE = 1102

const TASK_BOOTSTRAP_PORT = 4

function open() {
  const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
    task_self_trap: { args: [], returns: FFIType.u32 },
    task_get_special_port: {
      args: [FFIType.u32, FFIType.i32, FFIType.ptr],
      returns: FFIType.i32,
    },
    bootstrap_check_in: {
      args: [FFIType.u32, FFIType.cstring, FFIType.ptr],
      returns: FFIType.i32,
    },
    bootstrap_look_up: {
      args: [FFIType.u32, FFIType.cstring, FFIType.ptr],
      returns: FFIType.i32,
    },
    sysctlbyname: {
      args: [
        FFIType.cstring,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.u64,
      ],
      returns: FFIType.i32,
    },
  })
  return symbols
}

const cString = (text: string): Buffer => Buffer.from(`${text}\0`)

function bootstrapPort(lib: ReturnType<typeof open>): number {
  const port = new Uint32Array(1)
  lib.task_get_special_port(
    lib.task_self_trap(),
    TASK_BOOTSTRAP_PORT,
    ptr(port),
  )
  return port[0]!
}

/** Offers a service under `name` until this process exits. 0 on success. */
export function register(name: string): number {
  const lib = open()
  return lib.bootstrap_check_in(
    bootstrapPort(lib),
    cString(name),
    ptr(new Uint32Array(1)),
  )
}

/** Finds the service named `name`. 0 on success. */
export function lookUp(name: string): number {
  const lib = open()
  return lib.bootstrap_look_up(
    bootstrapPort(lib),
    cString(name),
    ptr(new Uint32Array(1)),
  )
}

/** Reads a sysctl of up to 1 KiB. 0 on success, -1 when refused. */
function readSysctl(name: string): number {
  const value = new Uint8Array(1024)
  return open().sysctlbyname(
    cString(name),
    ptr(value),
    ptr(new BigUint64Array([BigInt(value.byteLength)])),
    null,
    0n,
  )
}

if (Bun.main === import.meta.path) {
  const [call, name] = process.argv.slice(2)
  const calls: Record<string, (name: string) => number> = {
    register,
    'look-up': lookUp,
    sysctl: readSysctl,
  }
  console.log(calls[call!]!(name!))
  // Hold a registered name until the test closes standard input.
  if (call === 'register') await Bun.stdin.text()
}
