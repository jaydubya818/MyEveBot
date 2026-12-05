# Digital Worker provisioning

This operator capability composes the existing MyEve hosted installation path. It does not run Work, create another execution engine, purchase resources, create credentials, expand permissions or activate testers by itself.

The sole integration/deployment owner is Claude session `012LggsNbVNr68eZ3JfwcT3w`. The owner reserved this directory in [issue #128](https://github.com/jaydubya818/MyEveBot/issues/128#issuecomment-7430628587). Production/shared configuration, deployment, migrations and tester activation remain with that owner. The integration base is `claude/sofie-owner-cohorts-20261204` at `141fafb5`.

## Commands

Run from the repository with its existing dependencies installed. Set `MYEVE_INTEGRATION_OPERATOR` to the integration owner's recorded identifier. The operator runs:

```sh
node --import tsx scripts/digital-worker-provisioning/cli.mjs --plan tester-1 /absolute/private/tester-1/provisioning.json
node --import tsx scripts/digital-worker-provisioning/cli.mjs --apply tester-1 /absolute/private/tester-1/provisioning.json
node --import tsx scripts/digital-worker-provisioning/cli.mjs --verify tester-1 /absolute/private/tester-1/provisioning.json
node --import tsx scripts/digital-worker-provisioning/cli.mjs --rollback tester-1 /absolute/private/tester-1/provisioning.json
```

`--plan` inspects without calling ensure/apply. `--apply` reaches CONFIGURED after authoritative readbacks. `--verify` reaches READY only after actual isolation, a zero-charge runtime ledger probe, and two real consecutive hosted Work/Result/verified-preview observations. It never substitutes the local fixture suite for hosted evidence. `--rollback` restores only the saved environment and compatible deployment through the owner's existing rollback operation. It refuses active/UNKNOWN Work and incompatible forward schemas. Database/history deletion, trial resets and checksum rewriting are absent.

Tester apply requires evidence of two distinct, completed owner builds first. Qualification order is owner → tester-1 → tester-2. The inventory in `qualification-targets.json` records existing projects and observed aliases; it is deliberately not an executable manifest or a qualification receipt.

The existing OWNER installation is inspect-only under this tool: use `--plan` only. Its live services remain managed by the sole owner's `hosted-refresh.sh`. Existing matching launch-agent labels with different arguments correctly stop inspection; this tool never replaces them. `--apply` is for the two existing tester installations after the owner qualification gate.

On a new installation, plan inspection stops at the first proven missing prerequisite. The remaining steps are reported as `pending`/`DEPENDENCY_PENDING`, not falsely marked absent or inspected against artifact files that have not been generated. Accounting's source digest is derived automatically from the canonical request bundle; an optional supplied digest must match before registration.

## Private configuration

The owner creates one 0600 configuration file under `~/.myeve-private-beta/installations/<id>/`. No secret values belong in that file. Required top-level fields:

| Field | Meaning |
| --- | --- |
| `manifest` | Version 1; existing installation/owner/project IDs, HTTPS origin, role OWNER/TESTER, exact source SHA, existing approval reference, integration owner, compatible rollback deployment, approved limits, `ports`, `resources`, and the three flags `preserveHistory`, `noNewSpending`, `noAuthorityExpansion` set true |
| `registry` | Private authoritative bindings for owner and both testers. Record existing resources and omit specialized stores that have never been provisioned on a peer. Each peer needs its real app database identity |
| `adapterModule` | Absolute path to this checkout's `operator.mjs` |
| `existingEnvironmentFile` | Existing installation's private exported environment; original owner/project identity is read from it |
| `stateDirectory`, `sharedLockDirectory` | Private 0700 directories; **the existing rollout/renewal entry point must use this same lock** |
| `identity` | `recordPath`; canonical existing identity is supplied by the owner's authoritative reader |
| `snapshot` | Private output `directory`, source `databases` (name, physical identity, existing URL file), distinct empty `restoreDatabases` keyed by source name, optional pinned pg_dump/pg_restore paths |
| `database` | Existing app operator `urlFile` and canonical physical `identity` |
| `accounting` | Existing accounting `urlFile`, physical `identity`, `credentialFile`, accounting UUID and existing authorized `validUntil`; `sourceSha256` is derived from the bundle, with optional equality assertion |
| `environment` | Private `stagePath` and semantic credential/artifact `files` described below |
| `isolation` | App `runtimeUrlFile`, `identity`, `runtimeRole`, and `otherDatabaseUrlFiles`; nested `accounting`, `journal`, `witness` use the same shape. Every deployed runtime credential must be denied by both peer app databases. Each credential must also be denied by any existing peer database of its own kind, using the nested target files. Qualification requires protected-table denial and no administrator role. Journal permits append/read and denies mutation. The OWNER profile does not claim witness custody |
| `ledger` | Existing accounting runtime/admin URL files, physical identity and existing credential file; two canonical derived requests come from the owner hook |
| `generation` | Fixed operation/enrollment revision, approved public enrollment/Relay metadata, source repository baseline, existing key-file paths, Factory public facts, price card and reviewed spend qualification; see `hooks/generation.mjs` |
| `relay` | Existing isolated DB identity/URL file, source repository/SHA, issuer, audit/session/encryption/permit/workload/bootstrap credential file paths, per-installation state and enrollment paths, the two already authorized destinations and authority expiry |
| `missioncontrol` | Existing repository/SHA, Convex deployment/origin, issuer/workflow, operator/connection key IDs, approved confirmation installation and result pins, existing authority expiry; optional digest of the previous app enrollment for an explicit revision |
| `capability` | Existing organization/platform binding evidence, explicitly approved capability IDs/facts/expiry, exact Factory/MC destinations and policy IDs; no blanket registry qualification |
| `mac` | Pinned Node/Factory/Relay/MyEve paths and source SHAs; host/poller/worker/verifier configuration files; private ledger/credential/log paths; launch agents directory; exact host address/port field paths; existing Docker images only |
| `publication` | Existing Vercel team/token file/CLI/project-linked directory, prior environment export, exact current production source SHA; optional independently recorded deployment source attestations |
| `qualificationInstallations` | Owner and both testers, each with project ID, DB identity/URL file, profile/bundle paths, actual Work/Result/browser evidence file and deployment source attestations if required |
| `previewConfigurationFile`, `historyBaselineFile`, `sharedProviderProbeFile`, `providerCredentialSha256`, `rollbackCompatibilityFile` | Private preview binding, pre-migration table counts, one already run provider probe shared across installations, its credential digest, and independently reviewed forward-schema rollback evidence |

`manifest.resources` requires `appDatabase`, `accountingDatabase`, `journalDatabase`, `witnessDatabase`, `runtimeRole`, `relayAgent`, `mcConnection`, `factoryData`, `previewNamespace`. Database IDs use `databaseIdentity()` (host:port/database; Neon pooled/direct hosts normalize to the same identity). Distinct schemas on the same database do not count as isolation. `ports` requires distinct factory/verifier/relay ports and refuses owner 8783/8786/8788 for testers, plus cross-installation clashes. `limits` has perWorkMicrousd, monthlyMicrousd, maxWorks and must exactly match the registry and remain within the existing $1.30/$8/4 envelopes. No cap is inferred from an absent field. For testers `ownerQualification` supplies the actual owner installation ID and qualified source SHA.

`environment.files` names existing files once by purpose: profile, runtime, bundle, enrollment, mcLease, appRuntimeUrl, appDirectUrl, accountingRuntimeUrl, journalRuntimeUrl, capabilitySigner, sourceSigner, confirmKey, confirmSubmitter, mcSecret, accountingCredential, relayCredential, relayToken, verifierCredential, buildIssuerKey. The renderer supplies the environment aliases and fixed installation values automatically. Tester additions are alphaPolicy, alphaSigningKey, witnessRuntimeUrl, recoveryEpoch, witnessEnrollment, witnessQualificationDigest, witnessInstallationDigest. Secret and generated staging files must be private. Existing unrelated environment values are preserved by the publication hook.

## Versioned installation hooks

`operator.mjs` exports `createAdapters(config)` and loads `hooks/index.mjs`. Executable private hook modules are refused. The versioned hooks port the scanned owner reference scripts and call canonical MyEve/Relay/Factory libraries and entry points. Private custody holds data and secrets only. Configuration is trusted operator input; it cannot authorize arbitrary services, new grants or new spending.

| Hook | Existing integration seam and required behavior |
| --- | --- |
| `readExistingIdentity(manifest)` | Read the original account/installation/project binding; return stable identity metadata. Never replace a user or reset an account |
| `relay`, `missioncontrol`, `factory`, `myapps`, `readiness` | Inspect actual DBs, shared maps, source pins, loopback services and isolated storage. Seed only within existing initialization authority; keep stable IDs/workload and original token expiry on retry. Start only this installation's missing launch agents. Never reset the Relay outbox, remove usage/history or replace loaded services |
| `publishEnvironment`, `environmentReadback` | Save exact previous environment/secret custody and deployment before mutation. Merge production settings only, redeploy the project's current source, persist deployment intent first and recover a lost acknowledgment from its alias. Multi-environment variables are held for review. Sensitive variable metadata plus the saved write receipt establish the configuration write; actual runtime readiness and hosted qualification are separate gates |
| `deriveProbeRequests(manifest)` | Reuse canonical owner-request derivation. Return two distinct derived request records (charter/member/project); never hand-issue per-request charters or reserve Work for this zero-charge probe |
| `readHostedWork(installationId)` | Read actual Work, Result, verifier and browser evidence from authoritative systems. Return exact sourceSha/deploymentId and ordered works with unique workId/requestSha256, resultId, verificationId, previewEvidenceRef, hosted:true, verdict:PASS, previewOpened:true, manualInfrastructureChanges:0, real start/completion timestamps. Fixture evidence is refused |
| `quiescent`, `rollbackCompatible`, `rollbackConfiguration`, `rollbackReadback` | Reuse existing admission stop, active/UNKNOWN reconciliation and deployment controls. Quiescence/compatibility/readback return true only on actual evidence. Configuration rollback does not restore databases |

Reference logic supplied by the owner: `gen-hosted.mts`, `gen-enrollment-next.mts`, `capability-setup.mts`, `capability-propagate.mts`, `mc-prod.mjs`, `hosted-refresh.sh`, `hosted-check.sh`, `hosted-relay/seed.mts`, `staged/40-mac-services.sh`, `verifier.sh`. The hooks parameterize this logic; they do not execute those private scripts. Shared Convex JSON maps are merged by installation/connection key with before-write conflict detection and full readback, preserving all other entries. The MC connection must already exist, be unrevoked and remain inside its approved window; this code never runs `connect` or renews it. Capability setup uses existing canonical tables and reviewed facts; absent/alternate schemas require canonical owner reconciliation, not a guessed schema installation.

`generation` compiles the six runtime/profile/bundle/enrollment/lease/pin artifacts from one fixed operation revision. Retries never increment revisions or key windows. Approved host, poller, worker, verifier and protected evaluator configurations remain operator inputs, validated against the installation. They are not copied from another owner's private files.

Database migration delegates to `apps/eve/scripts/migration-runner.ts` and its canonical checksum ledger. Unknown/alternate lineage is held for canonical review. Accounting uses the already shipped `qualification-accounting.sql` + `owner-cohorts.sql` from #129 and `QualificationAccounting.open/status`. For an already provisioned, empty accounting database, `initializeEmptyDatabase:true` installs those exact hash-pinned schemas atomically and grants only the existing functions to an existing restricted `runtimeRole`. It creates neither a database nor a credential, and refuses to replace a nonempty legacy database. Registration inserts once and rejects changed credentials, sources, validity or limits. Source re-pinning/renewal remains an explicit owner operation; it cannot silently renew authority or reset usage. No new ledger format is introduced.

Snapshot operations use full pg_dump archives, verify content hashes, actually restore to pre-authorized isolated databases and compare all application/protected-table content digests, including UNKNOWN exposure. Dumps omit global roles; the rehearsal target must already have required role definitions, including the existing `myeve_beta_goals` role referenced by tester RLS policies. An archive listing alone is not restoration proof. The primary owner restored both Dec 5 tester archives into empty PostgreSQL 18 targets; those receipts remain in owner custody. Both testers have gained append-only history since those archives, so apply always captures and rehearses a fresh snapshot. No archive is restored over a live tester.

Every retry first inspects remote state; completed local checkpoints are not proof that a resource still exists. Lost acknowledgments therefore recover without creating a second identity/service. Provider UNKNOWN never becomes MISSING. The private journal records only digests, fixed status codes and timestamps. A lock left by a crashed process is held for the sole owner's quiescence investigation; it is never stolen by age or PID guess. Changed desired manifests require a new operation state directory with old journals retained.

### Shared lock contract

All provisioning, refresh and renewal entry points must use the same absolute `sharedLockDirectory`, selected by the sole owner. The lock is `<sharedLockDirectory>/digital-worker-provisioning.lock`. Acquire with exclusive create (`open(..., 'wx', 0600)` / `O_CREAT|O_EXCL`), write `{pid,host,nonce,installationId,at}` and fsync. Hold it across the full inspect/apply/readback sequence. On normal/error completion, close and unlink in `finally`. The directory is 0700; state files are 0600 and atomically replaced after fsync. An existing file means HOLD, including a dead PID. No TTL or automatic stale-lock deletion. After a crash the sole owner must establish quiescence and preserve the old record before explicitly recovering the lock. Installation-specific locks do not satisfy this contract.

### Hosted evidence

The evidence reader checks current project/deployment/source, retained Work and READY preview joins, canonical signed verifier release and derived request/project/source bindings. `startedAt` is the Work row's `created_at`; `completedAt` is the preview's `ready_at` (`listHostedPreviewResults().verifiedAt`). Each browser receipt includes `{origin,workId,artifactSha256,previewOpened:true,screenshotFile,screenshotSha256}` and the screenshot bytes must match. A handwritten PASS is insufficient. `works` contains exact request text/hash, Work/Result/verdict IDs, browser receipt path, hosted/fixture flags, timestamps and operator-change count. Keep failed attempts and their exposure; evidence for two successes cannot clear them.

## Verification

Run serially; all fixtures are disposable and make no provider calls:

```sh
node --test scripts/digital-worker-provisioning/workflow.test.mjs
node --import tsx --test scripts/digital-worker-provisioning/hooks/hooks.test.mjs scripts/digital-worker-provisioning/hooks/generation.test.mjs
MYEVE_PROVISION_TEST_DATABASE=postgres://fixture_user@127.0.0.1:PORT/postgres node --import tsx --test scripts/digital-worker-provisioning/postgres.test.mjs
```

The PostgreSQL suite requires a dedicated localhost fixture (never DATABASE_URL). Optional `MYEVE_TEST_PG_DUMP` / `MYEVE_TEST_PG_RESTORE` select installed version-compatible tools. It tests idempotent registration, two sequential runtime cohort opens without charges, actual cross-database credential denial, protected-table denial, restored conversations/UNKNOWN exposure, corrupted archive refusal and capability setup against the existing SQL contracts. Workflow tests cover every-step response loss, manifest conflicts, shared writer exclusion, limits, owner-build ordering and rollback holds. Hook tests cover shared-map preservation, token recovery, actual CLI stdin, production environment recovery/rollback and canonical artifact generation with binary source hashing.

Current release status: draft implementation, local tests pass; live qualification is not established. The owner accepted the source-lineage fix and reported successful restoration of both prior tester archives ([coordination](https://github.com/jaydubya818/MyEveBot/issues/128#issuecomment-7441013216)). Apply must still take fresh snapshots and prove current isolation/history. The shared refresh/renewal lock is coordinated with the sole owner. Two successful owner builds remain the first live gate; Convex recovery and MissionControl #263 deployment are owned dependencies, and this capability changes no billing.

[PR #131](https://github.com/jaydubya818/MyEveBot/pull/131) adds a separate request-aware protected verifier, with historical signed admission, a pinned evaluator registry and immutable replay protection. Its v2 launcher here binds public pins to this installation's canonical enrollment/bundle/profile/runtime/result keys and supplies the existing app runtime credential for read-only evidence lookup. Integration, reviewed protected-code pins and two actual hosted requests on an unchanged profile remain owner responsibilities. Generic checks prove build/render coverage, not requested functionality.

The existing hosted Tester route already uses the canonical scoped Factory origin. Generation now includes its exact `ownerFactoryAdapter` public binding for OWNER and Tester 1/2; the canonical schema explicitly treats it as MyEve-only pins, never an execution grant or Alpha slot. The earlier omission/refusal was a provisioning bug. Configuration and MC setup reconstruct every Factory pin from the same installed runtime and reject missing/foreign bindings. MC still receives its existing enrollment shape with local adapter/Relay metadata stripped. Existing opt-in, signed permits, capability policy, metered QDEV ledger, per-person scope and Alpha/writer exclusion remain enforced; no new route, grant, SQL migration or limit is added. V2 verifies matching Tester 1/2 installation pins and refuses foreign/unknown installations. Local canonical route and Alpha exclusion tests pass; live integration/qualification remains with the sole owner, after two successful owner builds. Preserve all existing history. No live success is implied.

Environment generation enables the existing `MYEVE_QDEV_OWNER_COHORTS` path so each confirmed request can open its derived cohort inside its existing operator registration. Opening reserves/charges nothing; expired/revoked registration, wrong sources, ceilings and active paid Work still refuse. Enrollment updates require an explicitly supplied next revision and exact previous digest. Identical retries perform no UPDATE, preserving the canonical revision guard; inspect/ensure reject a skipped revision before shared MC writes. The existing enrollment, keys, connection, window and limits are never renewed or widened automatically.
