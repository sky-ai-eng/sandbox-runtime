# Changelog

## [0.0.89](https://github.com/sky-ai-eng/sandbox-runtime/compare/v0.0.88...v0.0.89) (2027-01-01)


### Bug Fixes

* **deps:** upgrade node-forge to 1.5.0 ([#64](https://github.com/sky-ai-eng/sandbox-runtime/issues/64)) ([4df3a9c](https://github.com/sky-ai-eng/sandbox-runtime/commit/4df3a9cb3781500e775f36fdc6679997721bc376))

## [0.0.88](https://github.com/sky-ai-eng/sandbox-runtime/compare/v0.0.87...v0.0.88) (2026-12-25)


### Bug Fixes

* **linux:** let git, grep, and rg read a home directory ([#62](https://github.com/sky-ai-eng/sandbox-runtime/issues/62)) ([52131fb](https://github.com/sky-ai-eng/sandbox-runtime/commit/52131fbd4b3381d9c591b68f5ffb796f23315616))

## [0.0.87](https://github.com/sky-ai-eng/sandbox-runtime/compare/v0.0.86...v0.0.87) (2026-12-25)


### Features

* chain srt-proxy to a parent proxy, and open chosen localhost ports on macOS ([#37](https://github.com/sky-ai-eng/sandbox-runtime/issues/37)) ([7436041](https://github.com/sky-ai-eng/sandbox-runtime/commit/7436041b84960a0d8aadc9baf57ee119e9e98197))
* **macos:** let commands read chosen sysctls by name ([#54](https://github.com/sky-ai-eng/sandbox-runtime/issues/54)) ([de3f1e4](https://github.com/sky-ai-eng/sandbox-runtime/commit/de3f1e4c2f746d27450eabe496d4ebc717d767ed))
* **macos:** let commands register chosen Mach names, so headless Chromium starts ([#40](https://github.com/sky-ai-eng/sandbox-runtime/issues/40)) ([56ad868](https://github.com/sky-ai-eng/sandbox-runtime/commit/56ad8684b055079c99c75d8a6cd0828e90a74340))


### Bug Fixes

* **cli:** pass on the command's options, all of its output, and its exit status after a signal ([#47](https://github.com/sky-ai-eng/sandbox-runtime/issues/47)) ([ed256a7](https://github.com/sky-ai-eng/sandbox-runtime/commit/ed256a72e721eca542d71023fe7cb328da4b14ca))
* **credentials:** keep masked credentials and the TLS CA key out of the sandbox ([#49](https://github.com/sky-ai-eng/sandbox-runtime/issues/49)) ([30d6221](https://github.com/sky-ai-eng/sandbox-runtime/commit/30d6221b03c540d8e196d32e3ea9d1154bd333e3))
* **filesystem:** do not open an allowRead path through a link that a command can replace ([#57](https://github.com/sky-ai-eng/sandbox-runtime/issues/57)) ([0d6cd9a](https://github.com/sky-ai-eng/sandbox-runtime/commit/0d6cd9ad667fc646d4c254fbd36f198664f10d27))
* **macos:** keep denies on links to a file whose target ends in a slash ([#58](https://github.com/sky-ai-eng/sandbox-runtime/issues/58)) ([0b7c2cc](https://github.com/sky-ai-eng/sandbox-runtime/commit/0b7c2ccaf6de5f238b4a0ccb7702479f99d7a071))
* **macos:** let commands read the sysctls .NET needs ([#61](https://github.com/sky-ai-eng/sandbox-runtime/issues/61)) ([2bade0c](https://github.com/sky-ai-eng/sandbox-runtime/commit/2bade0cc18dda8c530c2c920552852e0b212eb87))
* **macos:** let IPv4 sendfile and Qt 6 work, and stop logging name lookups ([#46](https://github.com/sky-ai-eng/sandbox-runtime/issues/46)) ([ea1134e](https://github.com/sky-ai-eng/sandbox-runtime/commit/ea1134e97935c1156322fa6ecc2e52d70e6e56e0))
* **macos:** make deny rules hold through symbolic links, and for paths that do not exist yet ([#45](https://github.com/sky-ai-eng/sandbox-runtime/issues/45)) ([c62adf4](https://github.com/sky-ai-eng/sandbox-runtime/commit/c62adf4c365e193f3ca7771fb5719f95259c7cbf))
* **macos:** record every violation in the system log, each under its own command ([#39](https://github.com/sky-ai-eng/sandbox-runtime/issues/39)) ([5feccea](https://github.com/sky-ai-eng/sandbox-runtime/commit/5feccead83b028cbc9be2fe89dfa9ab9c79b5a9e))
* **network:** deny a host however the rule or the request spells it ([#48](https://github.com/sky-ai-eng/sandbox-runtime/issues/48)) ([cbdd22e](https://github.com/sky-ai-eng/sandbox-runtime/commit/cbdd22ef45147d8b01069a2a8967535820991454))
* **proxy:** deliver the end of a response when the server closes right after it ([#55](https://github.com/sky-ai-eng/sandbox-runtime/issues/55)) ([7d487ca](https://github.com/sky-ai-eng/sandbox-runtime/commit/7d487cacd3a09649a76cb5690eae649c865557cd))
* **proxy:** deliver the reply to a client that closes its sending side first ([#59](https://github.com/sky-ai-eng/sandbox-runtime/issues/59)) ([836c8f2](https://github.com/sky-ai-eng/sandbox-runtime/commit/836c8f2ca8a5b6e2a4d35c3a19de9485b369bd1c))
* **proxy:** reach allowed private addresses, let rsync through, and keep git from storing the proxy's token ([#43](https://github.com/sky-ai-eng/sandbox-runtime/issues/43)) ([8f4d6c4](https://github.com/sky-ai-eng/sandbox-runtime/commit/8f4d6c4737f474c4403a03c0c3ddac2d7ec5ed1c))
* **sandbox:** protect more start-up and settings files, and let git add -A work beside them ([#50](https://github.com/sky-ai-eng/sandbox-runtime/issues/50)) ([ea8399b](https://github.com/sky-ai-eng/sandbox-runtime/commit/ea8399b3937771cf8f0a5351b26417b8e5b2f408))
* **sandbox:** start no program, start-up file, or socket a command could have planted ([#51](https://github.com/sky-ai-eng/sandbox-runtime/issues/51)) ([a0a357b](https://github.com/sky-ai-eng/sandbox-runtime/commit/a0a357bbfcb0d5a599aec54fccfeb579125b88b0))
* **windows:** run srt-win.exe without the VC++ Redistributable ([#44](https://github.com/sky-ai-eng/sandbox-runtime/issues/44)) ([df99734](https://github.com/sky-ai-eng/sandbox-runtime/commit/df997347921181f68da5235b2d54c7342798d2a3))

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
