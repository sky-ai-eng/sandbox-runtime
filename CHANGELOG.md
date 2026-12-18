# Changelog

## [0.0.86](https://github.com/sky-ai-eng/sandbox-runtime/compare/v0.0.85...v0.0.86) (2026-12-18)


### Features

* **macos:** run ps, pgrep, pkill, and killall in the sandbox, scoped to its own processes ([#34](https://github.com/sky-ai-eng/sandbox-runtime/issues/34)) ([7433548](https://github.com/sky-ai-eng/sandbox-runtime/commit/743354889404bdc2fdd31e92153537a2438a8b7a))


### Bug Fixes

* **macos:** allow the kern.clockrate sysctl so /usr/bin/time -l works, and document what a command can do with processes ([#32](https://github.com/sky-ai-eng/sandbox-runtime/issues/32)) ([d40b12f](https://github.com/sky-ai-eng/sandbox-runtime/commit/d40b12f466f284308b8ca9c502e4dd5d73f626b2))
* **macos:** refuse a sandboxed command other processes' arguments and environment, and start it in a session of its own ([#36](https://github.com/sky-ai-eng/sandbox-runtime/issues/36)) ([ffc4506](https://github.com/sky-ai-eng/sandbox-runtime/commit/ffc450672d904b339a70c8e679c400cea6873662))


### Performance Improvements

* **filesystem:** trim trailing separators without a regex ([#35](https://github.com/sky-ai-eng/sandbox-runtime/issues/35)) ([7f149b4](https://github.com/sky-ai-eng/sandbox-runtime/commit/7f149b4d4139042a9ea39afd582dc43211dd84c5))

## [0.0.85](https://github.com/sky-ai-eng/sandbox-runtime/compare/v0.0.84...v0.0.85) (2026-12-14)


### Features

* **filesystem:** add allowIdeDirectories to permit .vscode and .idea writes (SRT-4) ([#15](https://github.com/sky-ai-eng/sandbox-runtime/issues/15)) ([154f76f](https://github.com/sky-ai-eng/sandbox-runtime/commit/154f76fe2c8515540f16828cb454d30a63cde067))


### Bug Fixes

* **config:** reject unknown settings keys instead of dropping them (SRT-8) ([#17](https://github.com/sky-ai-eng/sandbox-runtime/issues/17)) ([e136d44](https://github.com/sky-ai-eng/sandbox-runtime/commit/e136d449a2771195d3b2248714c0f00fa5cb68e7))
* **filesystem:** apply per-call allowGitConfig, allowGitmodules, and allowIdeDirectories (SRT-13) ([#19](https://github.com/sky-ai-eng/sandbox-runtime/issues/19)) ([7bc44dc](https://github.com/sky-ai-eng/sandbox-runtime/commit/7bc44dc83d6a91bc59f010ce163788044e4e582b))
* **filesystem:** protect existing nested repositories on macOS as Linux does (SRT-11) ([#23](https://github.com/sky-ai-eng/sandbox-runtime/issues/23)) ([1dd3462](https://github.com/sky-ai-eng/sandbox-runtime/commit/1dd34628b9edd653bb218b0af62aa447c58cab9f))
* **filesystem:** protect the hooks and config of submodules' repositories (SRT-1) ([#22](https://github.com/sky-ai-eng/sandbox-runtime/issues/22)) ([541c767](https://github.com/sky-ai-eng/sandbox-runtime/commit/541c76734f83f383fef42a69b10338b80291e2bd))
* **macos:** keep the directories a deny pattern runs through in place (SRT-2) ([#16](https://github.com/sky-ai-eng/sandbox-runtime/issues/16)) ([4356e99](https://github.com/sky-ai-eng/sandbox-runtime/commit/4356e99a789f103fe60aeceee41f171d2c808553))
