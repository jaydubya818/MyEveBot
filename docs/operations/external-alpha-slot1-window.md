# External alpha: one Tester 1 (slot 1) ledger window

Scope: MyEveBot #128 7461208790 and 7461299516.
- One approval, slot 1 only.
- At most 168 hours from the window's own opening.
- No extension or second window.
- No cap, credential, history or Tester 2 change.
- Two hosted qualification builds, on the same setup.

## Files
| File | Purpose |
|---|---|
| `apps/eve/lib/external-alpha/shared-accounting-slot1-window.sql` | the change; the ledger owner applies it in one transaction |
| `...-slot1-window-preflight.sql` | read-only; run before the apply and again before the approval |
| `...-slot1-window-readback.sql` | read-only; run after the apply, before and after the approval, and after any revocation |
| `slot1-window-postgres.test.ts` | the tests |

To run the tests, point `MYEVE_EXTERNAL_ALPHA_TEST_DATABASE` at a disposable localhost superuser connection; the test creates and drops roles prefixed `s1w_`.

## What the change does
- **Precondition.** The apply refuses unless:
  - the live entry point is the hash-pinned chat-only body;
  - the guard is the recovery guard;
  - no cohort-wide extension is present.
- **Observation.** Each successful slot-1 call records once which database login presented the slot-1 credential. `status` calls are not recorded. The existing 5-minute scheduled reconciliation (`operations-monitor` → `runExternalAlphaReconciliation` → `reconcile` → `settle`) produces this at zero charge.
- **Approval.** `external_alpha_cohort_open_slot_window` succeeds only when **exactly one** login has been observed for slot 1. That login must be the one being bound and must pass the least-privilege check:
  - no elevated attributes or role memberships;
  - owns nothing;
  - EXECUTE on the entry point only;
  - no ledger table privileges, table-level or column-level;
  - no CREATE.
  - `durationSeconds` must be a JSON integer from 1 to 604800, checked before anything else (replay included). It is stored exactly, and `closes_at` = `opens_at` + that duration on the server clock, whatever a direct insert supplies.
  - A replay must match every field exactly, the duration included; no tolerance.
- **Binding.** Inside the window only that `session_user` is admitted for slot 1. Any other login, including the owner, still sees the original expiry.
- **Revocation.** `external_alpha_cohort_revoke_slot_window` ends the window immediately and permanently.
- **Unchanged:**
  - the CHAT-only rule and all caps: 10 turns per UTC day, $0.10/turn, owner $1/day and $5 lifetime, cohort $2/day and $10 lifetime;
  - fences, cohort revocation and history;
  - Tester 2: an already-enrolled slot 2 stays fenced.
- **Rollback.** Re-apply `shared-accounting-chat-only.sql` (sha256 `c1ee56e7…`). The new tables stay, inert.

## Gates before the clock (all required)
1. Independent review PASS of this exact commit.
2. **Tester 1 runtime role.** These grants are reviewed, applied once and read back:
   - staged/77 (9 grants);
   - staged/79 tier A: `SELECT` on `external_alpha_chat_only` and `INSERT` on `external_alpha_allowance`;
   - tier B as well if ordinary chat must work: `UPDATE` on `external_alpha_allowance`, and `INSERT`/`UPDATE` on `external_alpha_operation`.

   Without tier A, every journey turn reserves $0.10 centrally and then fails locally.
3. **Preflight (read-only) shows:**
   - `callIs` = chat-only;
   - `guardIsRecovery`;
   - no cohort-wide extension;
   - 0 UNKNOWN admissions and 0 unresolved dispatches;
   - empty violations for the slot logins.

   Record `historyDigest`.
4. **Apply (ledger owner).** Readback shows `callIsCandidate`, owner-only ACLs and `window` null. The preflight `historyDigest` is unchanged.
5. **Runtime binding.** At least 10 minutes later, the readback shows exactly one `slot1LoginsObserved` entry, with empty violations.
   - Zero entries means Tester 1's reconciliation is not reaching the ledger, which blocks the gate.
   - More than one entry is ambiguous. No approval is possible, and that is permanent.
6. The tester is available, the pair-proof setup is unchanged (no re-pin), and the operator is ready.

## Owner actions, without touching the linked Vercel project
1. Use the Neon Console SQL Editor for project `aged-recipe-25955269`, database `neondb`, role `neondb_owner`. Do **not** use:
   - the Vercel Storage pages or store;
   - the linked project's environment or `vercel env`;
   - any password reset or new connection.

   If the SQL Editor is reachable only through the Vercel Storage pages, stop and report it.
2. Run the apply wrapped in `BEGIN; … COMMIT;`. If there is any error, run `ROLLBACK;` and then the preflight.
3. **The clock starts here.**
   1. The operator runs Tester 1's own `external_alpha_approve_access_extension` (migration 0111) with `extendedUntil = clock_timestamp()+168h`, as that database's owner and never as the runtime role. On its own it admits nothing.
   2. The ledger owner then runs:
      ```sql
      SELECT external_alpha_cohort_open_slot_window(jsonb_build_object('approvalId',gen_random_uuid(),
        'cohortId','<cohort>','slot','1','ownerId','<slot-1 owner>','loginRole','<observed login>',
        'durationSeconds',604800,'approvedBy','<name>','reason','<reason>'));
      ```
4. Run the readback. The window should be open with `hours` ≤ 168. Tester 1's chat-usage route should show `active` with `expiresAt` = min(local, central).
5. **Early end:** run `external_alpha_cohort_revoke_slot_window(jsonb_build_object('approvalId','<id>','revokedBy','<name>','reason','<reason>'))`, then the readback.
