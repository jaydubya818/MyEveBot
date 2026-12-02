# Patched dependency packaging qualification

Source checkpoint `66019cb998b3c5a1aaf49c29bd2ca5c11941d1e4` contains the reviewed dependency correction. Its root lock SHA-256 is `533c002e61263f2d8c8086dbbc669fcdeb8b87aa169f944c8b4c19b3b6481b14`.

Builder's unchanged mandatory verifier rejected the previous lock fingerprint. The correction changes only `sourceCommit` and `packageLockSha256` in `template-dependency-metadata.json`. All 19 existing metadata entries match their installed body hashes and locked versions/integrities. No metadata path is added and no verifier, tracing rule or export allowlist is changed.

The root production build passed: Builder and Eve built fresh, with the unchanged reference build cached. The mandatory trace gate accepted all three routes and 1712 exact template inputs. Normal traces contained no template-local dependency metadata; the unchanged negative qualifier first accepted a synthetic trace of an existing exact public pin before testing its body-hash rejection.

The full trace qualifier passed: 1754 exported files, injected trace denied, altered dependency body denied, generated-context tampering denied, unexpected generated path denied, no-Git export byte parity, and changed source denied. Normal traces were restored, the synthetic untracked tripwire was removed, and the mandatory verifier passed again. All 41 Builder tests passed.

The dependency correction also passed 620 Node tests (four existing skips), 43 Mission/card tests, full typecheck, zero audit findings and a disposable Remotion browser smoke test. Independent dependency review found no confirmed defects. Current-head hosted CI remains the final publication gate.

This qualification runs locally with synthetic inputs. It does not invoke deployment APIs, alter production/tester installations, renew authority, activate Work or contact different-gopher-55.
