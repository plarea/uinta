# Pipeline Fix Report — the smoke gate silently skipped (issue #23)

## What happened

Deploy run [47431840926](https://github.com/plarea/uinta/actions/runs/47431840926)
(the merge of PR #35, main commit `b6ed3e5`) concluded **success** with
these job results:

| job | result |
|---|---|
| verify | success |
| changes | success |
| infra | **skipped** |
| deploy-staging | success |
| smoke | **skipped** |
| deploy-production | **skipped** |

Staging deployed, but the smoke gate never ran and production was never
promoted — and the run still went green. Compare run
[47430010112](https://github.com/plarea/uinta/actions/runs/47430010112)
(PR #34), where infra inputs had changed, infra ran, smoke executed,
failed on a real defect (the MCP audience bug), and correctly blocked
promotion.

## Root cause

The `smoke` job in `.github/workflows/deploy.yml` was the only job in
the chain with **no `if:` condition at all**:

```yaml
  smoke:
    needs: [deploy-staging]
```

A job with no `if` (or an `if` containing no status-check function)
gets GitHub's implicit `if: success()`. Under that default, a
**skipped job anywhere in the job's transitive `needs` graph skips the
dependent job too**, even when its direct needs succeeded.
`deploy-staging` had already opted out of this with
`always() && … (infra success || infra skipped)` checks, so it ran in
run #19 — but `smoke` never opted out, so the normally-skipped `infra`
job (skipped on every code-only push) tainted smoke through
deploy-staging. `deploy-production` then behaved exactly as written —
`needs.smoke.result == 'success'` was false — and skipped. And because
skipped jobs never fail a workflow run, the run concluded green. The
gate didn't fail; it was never consulted.

## The fix (this PR, `.github/workflows/deploy.yml` only)

1. **`smoke` gets an explicit condition**, mirroring deploy-staging's
   pattern:
   ```yaml
   if: >-
     always() &&
     needs.deploy-staging.result == 'success'
   ```
   Smoke now runs whenever deploy-staging succeeded, regardless of
   whether infra ran, and stays skipped when staging itself did not
   succeed.
2. **New final job `gate-check`** (`needs` on all six jobs,
   `if: always()`): it prints every job's result and **fails the run**
   whenever `deploy-staging` succeeded but `smoke` or
   `deploy-production` did not also succeed. When staging did not
   succeed, an earlier job already failed (or the run was cancelled)
   and gate-check passes without adding noise. This makes the
   silent-skip failure mode impossible to conclude green ever again,
   even if a future condition edit reintroduces it.
3. The workflow header comment now documents both the gate-check job
   and the rule that every job after `changes` must carry an explicit
   `always()` condition, with the run number as the cautionary tale.

Nothing else changed: infra still runs only on infra-path changes,
deploy-production's condition is untouched (smoke success required;
infra success-or-skipped), and the deploy steps themselves are
identical.

## Walkthrough: both historical runs under the new conditions

Conditions were also verified mechanically with a small simulator of
GitHub's condition semantics (implicit `success()` + transitive skip
propagation vs `always()` opt-outs); it reproduces both historical
runs exactly under the old workflow, and produces the rows below under
the new one.

### Run #18 replayed (infra inputs changed; smoke suite genuinely fails)

| job | old (actual) | new |
|---|---|---|
| verify | success | success |
| changes | success | success |
| infra | success | success |
| deploy-staging | success | success |
| smoke | failure | failure |
| deploy-production | skipped | skipped |
| gate-check | — | failure |
| **run conclusion** | **failure** | **failure** |

Same correct outcome: smoke runs, fails on the real defect, production
is blocked, the run is red.

### Run #19 replayed (code-only push; no infra changes; suite healthy)

| job | old (actual) | new |
|---|---|---|
| verify | success | success |
| changes | success | success |
| infra | skipped | skipped |
| deploy-staging | success | success |
| smoke | **skipped** | **success** |
| deploy-production | **skipped** | **success** |
| gate-check | — | success |
| **run conclusion** | **success (nothing promoted)** | **success (promoted)** |

The normal path now works: infra legitimately skipped, smoke runs
against staging anyway, and production promotes on green.

### Guard case (hypothetical: smoke somehow skipped despite staging success)

If any future change reintroduces a silent smoke skip, the results
would be smoke skipped → deploy-production skipped → **gate-check
failure → run conclusion failure**. The pipeline can no longer report
success while having promoted nothing.

Other scenarios checked against the conditions: verify failure or
infra failure leaves deploy-staging skipped, the run already red from
the failed job, and gate-check passes silently (staging never
succeeded, so there is no silent-skip to catch). A failed production
deploy fails its own job and is also flagged by gate-check.

## Tests

Unit suite unaffected and green: 173/173 (the change is workflow YAML
only; the YAML was parse-validated and the job conditions extracted
and checked programmatically).

## After merge

The next merge to main re-runs the lane under the fixed conditions.
Expected: infra skipped (unless that merge touches infra paths),
deploy-staging success, smoke runs and passes, deploy-production
promotes, gate-check passes. That run is the hosted proof of this fix,
the same way run #19 was the hosted proof of the bug.
