# Releasing

1. Make sure `main` is green in CI (including the **Live (hosted KV)** job).
2. Update `version` in `package.json` and add a `## x.y.z (date)` section at the top of `CHANGELOG.md`.
3. Run the local checks: `npm run release:check`. It runs `npm run check` (format, lint, Markdown, knip, typecheck, unit and integration tests, build), then `npm pack --dry-run`; check that the file list contains only `dist`, `README.md`, `CHANGELOG.md`, `LICENSE` and `package.json`.
4. Optionally run the full suites: `npm test`, `scripts/test-payload3.sh all`, and with credentials in `.env`, `npm run test:live` plus `TEST_KV=upstash|cloudflare npm run test:live`.
5. Merge to `main`, then tag and push:

   ```bash
   git tag vX.Y.Z && git push origin vX.Y.Z   # the version in package.json
   ```

   The **Release** workflow checks that the tag matches `package.json`, runs the static checks, unit tests and build, publishes to npm with provenance, and creates the GitHub release from the CHANGELOG section.

**One-time setup:** publishing uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers), so no npm token is stored. On npmjs.com, under `payload-kv` → Settings → Trusted publishing, add a GitHub Actions publisher: repository `BarakChamo/payload-kv`, workflow `release.yml`. A trusted publisher can only be added once the package exists, so the very first version was published by hand (`npm publish --provenance=false`). The repository also needs these secrets for the live job: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_KV_NAMESPACE_ID`.
