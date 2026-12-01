# Releasing

1. Make sure `main` is green in CI (including the **Live (hosted KV)** job).
2. Update `version` in `package.json` and add a `## x.y.z (date)` section at the top of `CHANGELOG.md`.
3. Run the local checks: `npm run release:check`. It runs typecheck, lint, unit tests and the build, then `npm pack --dry-run`; check that the file list contains only `dist`, `README.md`, `CHANGELOG.md`, `LICENSE` and `package.json`.
4. Optionally run the full suites: `npm test`, `scripts/test-payload3.sh all`, and with credentials in `.env`, `npm run test:live` plus `TEST_KV=upstash|cloudflare npm run test:live`.
5. Merge to `main`, then tag and push:
   ```bash
   git tag v0.1.0 && git push origin v0.1.0
   ```
   The **Release** workflow checks that the tag matches `package.json`, runs the checks, publishes to npm with provenance, and creates the GitHub release from the CHANGELOG section.

**One-time setup:** add an npm automation token as the repository secret `NPM_TOKEN`. The repository also needs these secrets for the live job: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_KV_NAMESPACE_ID`.
