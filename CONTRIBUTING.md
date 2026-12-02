# Contributing

Thanks for improving Automation Control Plane. This project values operational correctness over feature volume.

## Development setup

```bash
npm ci
cp .env.example .env
npm run migrate
npm run dev          # API :4000 + Vite :5173
npm run typecheck
npm test
```

For browser tests:

```bash
npx playwright install chromium
npm run test:e2e
npm run test:perf
```

## Ground rules

1. **Do not fake provider support.** If an operation is not implemented or verified, expose it as unverified/unimplemented in the capability matrix.
2. **Never report success without evidence.** Mutating requests that time out or return ambiguous errors become `unknown`, not `completed`.
3. **Authorization belongs in services.** UI hiding is not authorization. Add a server-side check and an API test.
4. **Provider data is untrusted.** Validate shapes, cap sizes, sanitize errors, redact secrets, never render HTML.
5. **Ingestion must be idempotent.** New provider sync paths need duplicate and out-of-order tests.
6. **Secrets never enter logs, audit metadata, fixtures or docs.** Use synthetic values.
7. **Migrations are immutable.** Add a new numbered migration; never edit an applied one.

## Change workflow

- Open an issue describing the operational problem and the affected role.
- Keep pull requests focused. Include tests for failure paths, not only happy paths.
- Run `npm run ci` before requesting review.
- Update documentation and `FINAL_REPORT.md` status claims if behavior changes.
- For UI changes, include before/after notes and check keyboard focus, empty/error/loading/permission states and responsive layout.

## Adding a provider adapter

1. Implement `ProviderAdapter` from `src/server/providers/types.ts`.
2. Return a capability matrix that separates `supported` (provider contract) from `implemented` (this code).
3. Add runtime detection for version-dependent operations; do not assume a stable endpoint.
4. Implement normalization in a provider-specific module and validate untrusted responses.
5. Add unit tests for normalization and a fixture-server test for pagination, rate limits, auth failures, ambiguous mutations and capability gaps.
6. Add a live verification note to `docs/testing.md` only if a real instance can be reproduced; otherwise mark `NOT VERIFIED`.
7. Register the adapter in `src/server/providers/index.ts` and add a connection form hint.

Do not add an adapter that only has mocked happy-path coverage and claim live support.

## Database changes

- Add `migrations/NNN_description.sql`.
- Consider indexes for every new list/filter path.
- Use foreign keys and `CHECK` constraints for invariants.
- Never store plaintext credentials.
- Add an integration test for idempotency, constraints and rollback-sensitive behavior.
- The migration runner refuses modified/unknown applied migrations; CI applies all migrations to a fresh DB.

## Code style

- TypeScript strict; no `any` without a narrow boundary and a comment.
- Prefer explicit types on exported service functions.
- Keep provider-specific quirks in the adapter, not in domain services.
- Use ISO UTC strings for timestamps and integer milliseconds for durations.
- Prepared statements only. Escape LIKE patterns.
- Do not add dependencies without a clear operational reason.

## Reporting security issues

Do not open a public issue. See [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contribution is licensed under Apache-2.0.
