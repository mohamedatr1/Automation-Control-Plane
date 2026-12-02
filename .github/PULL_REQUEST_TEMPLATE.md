## Summary

<!-- What operational problem does this solve? Who is affected? -->

## Changes

<!-- Domain, API, UI, migrations, worker, docs. -->

## Verification

<!-- Exact commands and results. Include failure-path tests. -->

## Security and data integrity

<!-- Authz changes, secret handling, audit, provider ambiguity, migration safety. -->

## Screenshots / evidence

<!-- For UI changes: before/after, empty/error/loading states if relevant. Redact secrets. -->

## Checklist

- [ ] `npm run typecheck` passes
- [ ] `npm test` passes
- [ ] `npm run test:perf` passes for query/ingestion changes
- [ ] `npm run build` passes
- [ ] E2E passes for user-journey changes
- [ ] Migrations are new files; applied migrations untouched
- [ ] No secrets, real customer data or private endpoints added
- [ ] Capability claims match provider reality; unverified items are labeled
- [ ] Documentation updated
