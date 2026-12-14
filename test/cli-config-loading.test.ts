import { describe, it, expect, afterEach, beforeEach } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { loadConfig, loadConfigFromString } from '../src/utils/config-loader.js'

describe('loadConfig', () => {
  let tmpDir: string
  let configPath: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-test-'))
    configPath = path.join(tmpDir, 'config.json')
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  // The caller has to tell a file that is not there — the one case that
  // may fall back to the built-in defaults — from one that is there and
  // did not load, so each of those gets its own kind.
  it('should report missing when the file does not exist', () => {
    const result = loadConfig('/nonexistent/path/config.json')
    expect(result).toEqual({ kind: 'missing' })
  })

  it('should report unreadable, not missing, when the path is a directory', () => {
    fs.mkdirSync(configPath)
    const result = loadConfig(configPath)
    expect(result.kind).toBe('unreadable')
    expect(result.kind === 'unreadable' && result.reason).toContain('EISDIR')
  })

  it('should report empty for an empty file', () => {
    fs.writeFileSync(configPath, '')
    expect(loadConfig(configPath)).toEqual({ kind: 'empty' })
  })

  it('should report empty for a whitespace-only file', () => {
    fs.writeFileSync(configPath, '   \n\t  ')
    expect(loadConfig(configPath)).toEqual({ kind: 'empty' })
  })

  it('should report invalid for invalid JSON', () => {
    fs.writeFileSync(configPath, '{ invalid json }')

    const result = loadConfig(configPath)

    expect(result.kind).toBe('invalid')
    expect(result.kind === 'invalid' && result.reason).toContain(
      'is not valid JSON',
    )
  })

  it('should report invalid and name the failing keys for a schema mismatch', () => {
    // Valid JSON but missing required fields
    fs.writeFileSync(configPath, JSON.stringify({ network: {} }))

    const result = loadConfig(configPath)

    expect(result.kind).toBe('invalid')
    expect(result.kind === 'invalid' && result.reason).toContain(
      'network.allowedDomains',
    )
  })

  it('should report invalid and name each unknown key at its own path', () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        network: { allowedDomains: [], deniedDomains: [], allowedDomain: [] },
        filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
        mandatoryDenySearchDepht: 6,
      }),
    )

    const result = loadConfig(configPath)

    expect(result.kind).toBe('invalid')
    const reason = result.kind === 'invalid' ? result.reason : ''
    expect(reason).toContain('network.allowedDomain: unknown key')
    expect(reason).toContain('mandatoryDenySearchDepht: unknown key')
  })

  it('should return valid config for valid file', () => {
    const validConfig = {
      network: { allowedDomains: ['example.com'], deniedDomains: [] },
      filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
    }
    fs.writeFileSync(configPath, JSON.stringify(validConfig))

    const result = loadConfig(configPath)

    expect(result.kind).toBe('ok')
    expect(
      result.kind === 'ok' && result.config.network.allowedDomains,
    ).toContain('example.com')
  })
})

describe('loadConfigFromString', () => {
  it('should report empty for an empty string', () => {
    expect(loadConfigFromString('')).toEqual({ kind: 'empty' })
  })

  it('should report empty for a whitespace-only string', () => {
    expect(loadConfigFromString('   \n\t  ')).toEqual({ kind: 'empty' })
  })

  // The reason is printed to the terminal, and the JSON parser's own
  // message quotes the input.
  it('should report invalid JSON without quoting the line', () => {
    expect(loadConfigFromString('{ "secret-ish": nope }')).toEqual({
      kind: 'invalid',
      reason: 'not valid JSON',
    })
  })

  it('should name the failing fields without their values', () => {
    const result = loadConfigFromString(
      JSON.stringify({
        network: { allowedDomains: [], deniedDomains: [] },
        filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
        credentials: { envVars: [{ name: 'TOKEN', mode: 'leak-it' }] },
      }),
    )
    expect(result).toEqual({
      kind: 'invalid',
      reason: 'credentials.envVars.0.mode: invalid',
    })
  })

  // A control-fd line with a key this release does not know is dropped like
  // any other invalid line, and the previous config stays in force.
  it('should name each unknown key at its own path', () => {
    const result = loadConfigFromString(
      JSON.stringify({
        network: { allowedDomains: [], deniedDomains: [], allowedDomain: [] },
        filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
        mandatoryDenySearchDepht: 6,
      }),
    )
    expect(result).toEqual({
      kind: 'invalid',
      reason:
        'network.allowedDomain: unknown key; mandatoryDenySearchDepht: unknown key',
    })
  })

  it('should quote an unknown key that is not a plain name', () => {
    const result = loadConfigFromString(
      JSON.stringify({
        network: { allowedDomains: [], deniedDomains: [] },
        filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
        'network.allowedDomains': [],
        '': 1,
      }),
    )
    expect(result).toEqual({
      kind: 'invalid',
      reason: '"network.allowedDomains": unknown key; "": unknown key',
    })
  })

  it('should return valid config for valid JSON', () => {
    const validConfig = {
      network: { allowedDomains: ['example.com'], deniedDomains: [] },
      filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
    }
    const result = loadConfigFromString(JSON.stringify(validConfig))

    expect(result.kind).toBe('ok')
    expect(
      result.kind === 'ok' && result.config.network.allowedDomains,
    ).toContain('example.com')
  })
})
