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

## Private configuration

The owner creates one 0600 configuration file under `~/.myeve-private-beta/installations/<id>/`. No secret values belong in that file. Required top-level fields:

| Field | Meaning |
| --- | --- |
| `manifest` | Version 1; existing installation/owner/project IDs, HTTPS origin, role OWNER/TESTER, exact source SHA, existing approval reference, integration owner, compatible rollback deployment, approved limits, `ports`, `resources`, and the three flags `preserveHistory`, `noNewSpending`, `noAuthorityExpansion` set true |
| `registry` | Private authoritative bindings for owner and both testers, including all resource IDs, approved limits and ports; copied names alone are not isolation evidence |
| `adapterModule` | Absolute path to this checkout's `operator.mjs` |
| `ownerHooksModule` | Absolute path to the existing owner's installation adapter module; never worker-supplied code or an external URL |
| `stateDirectory`, `sharedLockDirectory` | Private 0700 directories; **the existing rollout/renewal entry point must use this same lock** |
| `identity` | `recordPath`; canonical existing identity is supplied by the owner's authoritative reader |
| `snapshot` | Private output `directory`, source `databases` (name, physical identity, existing URL file), distinct empty `restoreDatabases` keyed by source name, optional pinned pg_dump/pg_restore paths |
| `database` | Existing app operator `urlFile` and canonical physical `identity` |
| `accounting` | Existing accounting `urlFile`, physical `identity`, `credentialFile`, accounting UUID, pinned `sourceSha256`, and existing authorized `validUntil` |
| `environment` | Private `stagePath` and semantic credential/artifact `files` described below |
| `isolation` | Existing app `runtimeUrlFile`, `identity`, `runtimeRole`, and `otherDatabaseUrlFiles` for owner/other tester |
| `ledger` | Existing accounting runtime/admin URL files, physical identity and existing credential file; two canonical derived requests come from the owner hook |

`manifest.resources` requires `appDatabase`, `accountingDatabase`, `journalDatabase`, `witnessDatabase`, `runtimeRole`, `relayAgent`, `mcConnection`, `factoryData`, `previewNamespace`. Database IDs use `databaseIdentity()` (host:port/database; Neon pooled/direct hosts normalize to the same identity). Distinct schemas on the same database do not count as isolation. `ports` requires distinct factory/verifier/relay ports and refuses owner 8783/8786/8788 for testers, plus cross-installation clashes. `limits` has perWorkMicrousd, monthlyMicrousd, maxWorks and must exactly match the registry and remain within the existing $1.30/$8/4 envelopes. No cap is inferred from an absent field. For testers `ownerQualification` supplies the actual owner installation ID and qualified source SHA.

`environment.files` names existing files once by purpose: profile, runtime, bundle, enrollment, mcLease, appRuntimeUrl, appDirectUrl, accountingRuntimeUrl, journalRuntimeUrl, capabilitySigner, sourceSigner, confirmKey, confirmSubmitter, mcSecret, accountingCredential, relayCredential, relayToken, verifierCredential, buildIssuerKey. The renderer supplies the environment aliases and fixed installation values automatically. Tester additions are alphaPolicy, alphaSigningKey, witnessRuntimeUrl, recoveryEpoch, witnessEnrollment, witnessQualificationDigest, witnessInstallationDigest. Secret and generated staging files must be private. Existing unrelated environment values are preserved by the publication hook.

## Reuse and owner hooks

`operator.mjs` exports `createAdapters(config)`. Its `ownerHooksModule` exports `createInstallationHooks(config)`, returning the following wrappers around the existing owner code. These wrappers are trusted operator code; the manifest and the proof format are not authorization for arbitrary services. A missing hook blocks execution.

| Hook | Existing integration seam and required behavior |
| --- | --- |
| `readExistingIdentity(manifest)` | Read the original account/installation/project binding; return stable identity metadata. Never replace a user or reset an account |
| `relay`, `missioncontrol`, `factory`, `myapps`, `readiness` | Each has `inspect(manifest)` and `ensure({manifest,idempotencyKey})`. Reuse parameterized seed, enrollment/capability/MC and Mac-service operations. Inspect must return MISSING only after proving absence, UNKNOWN/CONFLICT otherwise; MATCH must include exact installationId, ownerId, projectId, authorityExpanded:false, newSpending:false, historyPreserved:true and source-bound service evidence |
| `publishEnvironment`, `environmentReadback` | Reuse the owner's Vercel publishing/rollout operation. Save prior environment and deployment **before** changes. Use production-only upsert; retain other variables and exact secret custody. Readback must authenticate deployed service bindings, not rely on masked variable metadata. Environment changes require a new deployment |
| `deriveProbeRequests(manifest)` | Reuse canonical owner-request derivation. Return two distinct derived request records (charter/member/project); never hand-issue per-request charters or reserve Work for this zero-charge probe |
| `readHostedWork(installationId)` | Read actual Work, Result, verifier and browser evidence from authoritative systems. Return exact sourceSha/deploymentId and ordered works with unique workId/requestSha256, resultId, verificationId, previewEvidenceRef, hosted:true, verdict:PASS, previewOpened:true, manualInfrastructureChanges:0, real start/completion timestamps. Fixture evidence is refused |
| `quiescent`, `rollbackCompatible`, `rollbackConfiguration`, `rollbackReadback` | Reuse existing admission stop, active/UNKNOWN reconciliation and deployment controls. Quiescence/compatibility/readback return true only on actual evidence. Configuration rollback does not restore databases |

Reuse paths supplied by the owner: `hosted-config/gen-hosted.mts`, `gen-enrollment-next.mts`, `capability-setup.mts`, `capability-propagate.mts`, `mc-prod.mjs`, `hosted-refresh.sh`, `hosted-check.sh`, `hosted-relay/seed.mts`, `staged/40-mac-services.sh`. These currently hardcode jay. **Do not call them on a tester without parameterizing and qualifying their exact target.** This change does not edit or silently execute those live scripts. Existing shared entry points that do not honor the lock cannot be made safe by this script alone.

Database migration delegates to `apps/eve/scripts/migration-runner.ts` and its canonical checksum ledger. Unknown/alternate lineage is held for canonical review. Accounting uses the already shipped `qualification-accounting.sql` + `owner-cohorts.sql` from #129 and `QualificationAccounting.open/status`. For an already provisioned, empty accounting database, `initializeEmptyDatabase:true` installs those exact hash-pinned schemas atomically and grants only the existing functions to an existing restricted `runtimeRole`. It creates neither a database nor a credential, and refuses to replace a nonempty legacy database. Registration inserts once and rejects changed credentials, sources, validity or limits. Source re-pinning/renewal remains an explicit owner operation; it cannot silently renew authority or reset usage. No new ledger format is introduced.

Snapshot operations use full pg_dump archives, verify content hashes, actually restore to pre-authorized isolated databases and compare all application/protected-table content digests, including UNKNOWN exposure. Dumps omit global roles; the rehearsal target must already have required role definitions. An archive listing alone is not restoration proof. The primary owner has captured the two existing tester archives; they still require a bound restoration receipt before installation adoption. No archive is restored over a live tester.

Every retry first inspects remote state; completed local checkpoints are not proof that a resource still exists. Lost acknowledgments therefore recover without creating a second identity/service. Provider UNKNOWN never becomes MISSING. The private journal records only digests, fixed status codes and timestamps. A lock left by a crashed process is held for the sole owner's quiescence investigation; it is never stolen by age or PID guess. Changed desired manifests require a new operation state directory with old journals retained.

## Verification

Run serially; all fixtures are disposable and make no provider calls:

```sh
node --test scripts/digital-worker-provisioning/workflow.test.mjs
MYEVE_PROVISION_TEST_DATABASE=postgres://fixture_user@127.0.0.1:PORT/postgres node --import tsx --test scripts/digital-worker-provisioning/postgres.test.mjs
```

The PostgreSQL suite requires a dedicated localhost fixture (never DATABASE_URL). Optional `MYEVE_TEST_PG_DUMP` / `MYEVE_TEST_PG_RESTORE` select installed version-compatible tools. It tests idempotent registration, two sequential runtime cohort opens without charges, actual cross-database credential denial, protected-table denial, restored conversations/UNKNOWN exposure and corrupted archive refusal. The workflow suite tests every-step response loss, manifest conflicts, shared writer exclusion, limits, owner-build ordering and rollback holds.

Current release status: local implementation and fixtures only. The owner must supply the private per-installation hooks/manifests, finish the two real owner builds, run restoration/isolation/ledger gates against Tester 1 and then Tester 2, and retain the actual hosted Work/preview evidence. No live success is implied by this document.

Provider references: [PostgreSQL pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html), [Vercel environment upsert](https://vercel.com/docs/rest-api/projects/create-one-or-more-environment-variables), [environment changes apply to new deployments](https://vercel.com/docs/environment-variables).
