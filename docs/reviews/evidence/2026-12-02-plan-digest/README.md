# Saved Mission status: exact Plan binding

These screenshots use the real `EnterpriseMissionCard` rendered with synthetic props in a disposable background browser. No account, Clerk token, backend or Work execution was involved.

Before the correction, all four cases rendered a card. After the correction, matching and current-Plan reads render; wrong or missing Plans are withheld when an exact digest was requested. Reload retains the same two valid cards. Server-side digest enforcement remains unchanged.

| Before | After |
| --- | --- |
| ![Before: mismatched and missing Plans render](before.png) | ![After: only matching and current Plan reads render](after.png) |

Validation: 43 targeted model/card tests, 620 Node tests passed (four existing skips), full typecheck and executor governance over 1003 classified sources. Clean dependency audit: zero vulnerabilities; dependency details are in [the remediation record](../../../security/dependency-remediation-20261202.md). Independent card source review: `NO_ACTIONABLE_FINDINGS`. Hosted checks are recorded on the pull request. This evidence does not claim a new production owner-flow run or deployment.
