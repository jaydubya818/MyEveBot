# Dependency remediation: December 2, 2026

The saved Mission status follow-up hit new advisories in the unchanged release lockfile. The security gate remains `npm audit --audit-level=low`; no exception or parent downgrade is introduced.

| Dependency | Qualified version | Upstream evidence |
| --- | --- | --- |
| cross-spawn | 7.1.2 | [Windows command injection](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) |
| fast-xml-parser | 5.12.1 | [XML attribute scanner denial of service](https://github.com/advisories/GHSA-7cfw-w2rf-f3jc) |
| minimatch | 11.0.10 | [Wildcard compile cost](https://github.com/advisories/GHSA-cf2h-pxjq-68xw), [literal escaping](https://github.com/advisories/GHSA-c859-jr93-m5j4) |
| Terser | 5.51.4 | [Inherited source content disclosure](https://github.com/advisories/GHSA-6jpm-p5cq-9q44) |
| ws | 8.23.1 | [Automatic pong buffering](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) |

The existing three version-scoped matcher overrides now use 11.0.10. Remotion remains 4.0.499, execa remains 5.1.1, Queue remains 0.7.0, Braintrust remains 3.32.0, and just-bash remains 3.4.2. Narrow affected-version overrides replace vulnerable ws 8 and cross-spawn 7 copies; the app also requires ws ^8.23.1. Matcher/XML helper updates are required by, or compatible with, those patched packages. The Node requirement stays 24.x.

The installed minimatch README now documents a `RangeError` when level-two optimization exceeds the expansion bound. The old truncation assertion is replaced with that rejection; actual ordinary matching, shell glob behavior, and bounded compilation are still checked. No application callsite enables level two. This supersedes the package version in the November 5 matcher review; its parent/API scope still applies.

Npm-generated registry lock entries retain their integrity hashes. Validation uses a clean `npm ci`, including the existing fail-closed sprintf and Eve packaging mitigations, rather than relying on an incrementally updated dependency directory.

Local validation passed: zero audit vulnerabilities; 620 Node tests with four existing skips; full typecheck and executor governance (1003 classified sources, zero UNKNOWN). Regressions exercise escaped literals, long wildcard compilation, malformed XML validation, source-map disclosure, literal child-process arguments, and real loopback WebSocket messages/heartbeat. Existing Queue, Braintrust and shell consumers pass. A disposable headless Remotion browser launched, navigated and evaluated a page using the patched process/WebSocket dependencies, then closed. Windows-specific command parsing relies on the upstream fix; this is not a Windows-host test.

Current-head hosted CI and independent review are tracked on the pull request. These changes do not deploy code, renew owner authority, activate Work, modify tester installations, or contact different-gopher-55.
