# Development

```bash
# Install dependencies
npm install

# Build the project
npm run build

# Run tests
npm test

# Type checking
npm run typecheck

# Lint code
npm run lint

# Format code
npm run format
```

`npm test` runs the suite with [Bun](https://bun.sh).

`test/sandbox/macos-chromium.test.ts` starts a real browser, and skips unless `SRT_TEST_HEADLESS_SHELL` holds the path of a `chrome-headless-shell` executable. CI downloads one. To get one, run `npx playwright install chromium-headless-shell`.

## Source layout

| Path                           | Holds                                                                                                                            |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `src/cli.ts`                   | the `srt` command                                                                                                                |
| `src/index.ts`                 | the library's exports                                                                                                            |
| `src/sandbox/`                 | `sandbox-manager.ts`, one `*-sandbox-utils.ts` per platform, the HTTP and SOCKS proxies, TLS termination, and credential masking |
| `src/utils/`                   | shared helpers                                                                                                                   |
| `vendor/seccomp-src/`          | C source of the Linux seccomp filter and its `apply-seccomp` loader                                                              |
| `vendor/srt-win-src/`          | Rust source of the Windows helper, `srt-win.exe`                                                                                 |
| `vendor/java-proxy-agent-src/` | Java source of the JVM proxy agent                                                                                               |
| `test/`                        | the test suite                                                                                                                   |
| `scripts/`                     | `pr-lines.ts`, which fills the pull request template's line table                                                                |

## Native helpers

The release workflow builds all five and bundles them into the published package.

- **Seccomp filter and loader:** `npm run build:seccomp` (Linux only; needs `gcc` and `libseccomp-dev`). CI runs it before tests on each Linux architecture.
- **JVM proxy agent:** `npm run build:java-agent` (needs a JDK 17 or later).
- **macOS process tools:** `npm run build:macos-process-tools` (macOS only; needs Xcode's command line tools). CI runs it before tests on each macOS architecture.
- **macOS session helper:** `npm run build:macos-session` (macOS only; needs Xcode's command line tools). Every macOS wrap needs it, so the macOS tests fail without it. CI runs it before tests on each macOS architecture.
- **Windows helper:** `npm run build:srt-win` (needs the Rust toolchain `rust-toolchain.toml` names).
