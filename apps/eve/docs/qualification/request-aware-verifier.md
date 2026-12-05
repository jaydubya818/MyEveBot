# Request-aware private beta verifier

The fixed v1 verifier binds every handoff to one request. A second owner request therefore needs a profile edit and restart. Version 2 authenticates each request through the existing MissionControl permit, retained Work tuple, Factory Result and signed static build, then selects a protected evaluator from one startup-pinned registry. It adds no execution, payment, account, enrollment, publishing or connection authority. Version 1 remains readable; old verdicts and history stay intact.

## Integration owner only

The existing integration/deployment owner integrates this branch and provisioning PR #130, reviews the protected executable changes, re-pins once, and deploys. This branch disables its automatic Vercel deployment. Finish owner build 1 before changing the live verifier. After integration, two different hosted requests must succeed with the same verifier/MC profile digests and no service restart or infrastructure edit between them. Local tests do not meet that hosted gate.

OWNER and the existing Tester 1/2 installations use the canonical scoped Factory origin route. The existing hosted Tester database test already exercises this route with `ownerFactoryAdapter`: it is an exact installation/runtime binding, not owner-wide execution authority. Provisioning now generates and validates that binding for each Tester as well as OWNER; MissionControl receives the same existing stripped public enrollment shape. The prior Tester refusal was a provisioning omission, not a missing route. Legacy Alpha Work authority remains mutually exclusive with a retained Factory origin for the same Work, enforced by the existing SQL guards. No route, permit field, SQL migration, key, grant, scope or cap is added by this correction. Unknown Tester slots, foreign installations and mismatched Factory pins refuse. Integration-owner review and live Tester qualification remain required.

## Evidence and replay

The host opens its operator-configured app connection in a read-only transaction, sets the existing owner context and reads this installation's enrollment, Work/criteria, retained origin tuple, permit, admission receipt, revocation control and Mac build row. No handoff supplies an expected digest or chooses a database, owner, executable or evaluator. The full Work tuple and objective/criteria are reconstructed with the existing canonical functions and the host's pinned bundle/runtime.

The permit key must have been active at issuance. The signed admission must be inside the original permit window. At verification time enrollment, key and permit revocation still apply and enrollment must remain unexpired. The signed Factory Result must be issued inside the original admitted execution duration. Unpaid artifact packaging then has a separate fixed `MAC_BUILD_WINDOW_MS = 600_000`: actual `builtAt` must lie between signed Factory issuance and issuance plus that window. The canonical claim also caps packaging at the execution deadline plus this fixed window. Both producer paths record true completion time, with no clamping. The Mac job and hosted wait use the packaging window; no paid execution deadline or grant changes. Recorded own output can replay after the window without rebuilding; a fresh expired job still refuses. Staging proves byte custody only; historical signed Factory issuance permits a resumed upload without fabricating build completion or renewing execution authority.

Apply `REQUEST_VERIFIER_SCHEMA` from `verifier-store-pg.ts` to the existing **verifier-only** database after a fresh snapshot and restore rehearsal, in the owner's migration transaction. It adds an immutable authorization table with a unique `(permit_sha256,candidate_commit)` and a unique candidate key. It does not rewrite existing lifecycle rows. Runtime checks schema/guards and refuses to migrate it automatically. Use the existing restricted verifier credential with SELECT/INSERT on the added table; no production role changes are performed by this branch.

An interrupted handoff can resume from the persisted lifecycle/authorization. A FINAL verdict is returned verbatim after reconnection or restart. Another artifact for the same permit+commit is refused. A RUNNING orphan retains the existing bounded non-quiescent NOT_RUN recovery behavior; it is never silently rerun. Preserve both tables and staged artifact custody on rollback. Before reverting a v2 consumer, stop admission and reconcile v2 verdicts; old strict consumers cannot parse the new signed coverage fields.

## Version 2 configuration

Keep the existing credential hashes, signer environment name, verifier database environment name, artifact root, loopback port, deadlines and expiry. Set `version: 2`, `assurance: "PRIVATE_BETA_LOCAL"`, remove `expected`, and keep `evaluator.paid: false`. Add:

```json
{
  "requestBinding": {
    "pinsFile": "/approved/private/request-verifier-pins.json",
    "pinsSha256": "<sha256 of exact pins-file bytes>",
    "databaseUrlEnv": "QDEV_REQUEST_APP_DATABASE_URL",
    "registryFile": "/approved/source/apps/eve/lib/qualification/protected-evaluators.registry.json",
    "registrySha256": "<sha256 of exact versioned registry bytes>",
    "commands": {
      "golden-task-manager-v1": "<protected command descriptor>",
      "static-browser-v1": "<protected command descriptor>"
    }
  }
}
```

The private 0600 pins file contains `{enrollment,bundle,engineering,hosted,resultKeys}` from the **same** generated installation: canonical enrollment, owner bundle, `runtime.engineering`, hosted profile, and `runtime.connection.keys`. It contains public pins only, not runtime tokens. Provisioning's v2 launcher compares each item with its canonical installation file before supplying the existing app runtime credential. The app connection is for retained evidence reads; it is distinct from verifier lifecycle custody.

Each command descriptor has `{command,sha256,args,cwd?,envNames,files:[{path,sha256}]}`. Use the existing approved Node executable with `--import tsx`, the absolute `scripts/protected-static-evaluator.ts` path and the absolute mode-specific configuration path. Pin Node, the entry point, protected evaluator library, canonical static build/export dependencies and configuration bytes in the descriptor. Limit environment names to the existing local PATH/HOME tooling needs; no model/provider credential belongs in the evaluator. The generic registry adds its own per-candidate `--container` name and owns cleanup. No runtime registration endpoint exists.

Both mode configuration files use `genericEvaluatorConfigSchema`: absolute candidate Git repository, existing immutable image ID, pinned Node version/package/lock SHA, existing Chrome executable and its exact SHA, optional absolute Docker executable, and `mode: "TASK_MANAGER"` or `"GENERIC"`. No image pull or dependency install occurs. Generic uses a fresh read-only source lease and the already approved image's dependencies, with no network and existing resource limits; it is not a claim of a clean dependency install.

## Protected coverage

The exact 103-byte Golden request hashes to `749786900100459dae5b2730b830992d61c74b28a78da0c934ac69aee1302da5`. The registry maps it to the scanned live task-manager predicates: inventoried bytes match, `dist/index.html` exists, rendered body mentions tasks, and there is a text input/textarea and a button. The legacy executable SHA was `344d785ec77e96572b2811e71e1c9bb67d80931c7eb356c9a7867cb5b2873b88`. This port changes executable bytes to parameterize custody and reap its owned browser; owner review and a new pin are required. CRUD tests written/run by the producer are not protected functional acceptance.

Other requests use generic protected checks: pinned source/package/lock, fresh isolated build, exact artifact reproduction, desktop/mobile page load without page/console/network errors, visible page content and rendered interactive controls. This is build/render coverage, not proof that the requested behavior works. Signed verdicts carry `criteria: "GENERIC"` and an evaluator fingerprint; Results displays “generic checks passed” and explains the limit. Registered verdicts carry `REQUEST_SPECIFIC`. The delivery specification remains the canonical per-request derived binding; legacy Golden specification metadata is not reused across different installation baselines.

## Local evidence and limits

Node tests cover authenticated derivation, altered/foreign Work and installation, key/enrollment/permit revocation, admission timing, late builds, unverified builds, staging recovery, one verdict per permit+commit and unchanged signed replay. Disposable PostgreSQL plus actual loopback host tests cover startup pin/schema refusal, two requests on one profile, separate app/verifier custody, restart replay and revocation. The protected browser suite runs synthetic pages in a fresh owned headless Chrome. Service/host protocol tests use clearly labelled synthetic unpaid evaluators; they are not hosted Work or real generic container-build evidence.

Required owner evidence remains: approved container rebuild on actual hosted candidates, two hosted requests on one unchanged profile, current deployment/source readback and opened private previews, then fresh Tester 1/2 snapshots, isolation and history checks. The repository-wide `npm run typecheck` passes after restoring the repository-locked missing dependencies; the complete app check retains capability, skill-routing and source-governance checks. Canonical Tester routing tests also pass. Updated governance entries record self-review and tests, not independent approval. Convex recovery, sole-owner integration review and actual hosted qualification remain holds. No live success is established by this document.
