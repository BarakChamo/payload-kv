# Contributing

Issues and pull requests are welcome. For anything bigger than a fix, open an issue first so we can agree on the approach.

## Setup

```bash
bun install
npm run setup:hooks  # pre-commit: format, lint and Markdown checks on staged files
npm run dev          # http://payload-kv.localhost/admin (SQLite + in-memory KV, both kept in dev/)
npm run check        # static checks, unit and integration tests, build
```

The dev app and the tests need no accounts or long-lived services: databases are throwaway (SQLite files, embedded Postgres, in-memory MongoDB) and KV runs in memory unless you ask for something else.

The dev app keeps its KV data next to its SQLite file (`dev/dev.db-kv.json`, with `DEV_DB_FILE` renaming both), so restarts keep both and each worktree has its own. Delete `dev/dev.db*` to start fresh, or run with `KV_DRIVER=memory` to keep nothing.

| Command                                                                  | What it does                                                                                                   |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `npm run dev`                                                            | The dev app behind [portless](https://portless.sh), so there are no fixed ports to collide with other projects |
| `npm run dev:direct -- --port 3000`                                      | The dev app without portless                                                                                   |
| `npm run redis:up`                                                       | A local Redis behind Upstash's REST protocol, at `http://srh.payload-kv.localhost`                             |
| `KV_DRIVER=local npm run dev`                                            | The dev app on that Redis                                                                                      |
| `npm test`                                                               | Unit and integration tests                                                                                     |
| `TEST_DB=postgres\|mongodb TEST_KV=upstash\|cloudflare npm run test:int` | Integration tests on another database or KV backend                                                            |
| `npm run test:e2e`                                                       | Playwright tests of the admin UI                                                                               |
| `npm run test:bench`                                                     | Round trips and commands for common operations ([Performance](docs/performance.md))                            |
| `scripts/test-payload3.sh all`                                           | Everything again, against Payload 3                                                                            |

## Code quality

| Command                | What it runs                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| `npm run check`        | Everything below, then unit and integration tests and the build                            |
| `npm run check:static` | Format check, lint, Markdown lint, knip and typecheck (the CI "quality" job)               |
| `npm run fix`          | The fixers: oxfmt, `oxlint --fix`, `rumdl check --fix`                                     |
| `npm run format`       | [oxfmt](https://oxc.rs/docs/guide/usage/formatter) (tabs, 100 columns)                     |
| `npm run lint`         | [oxlint](https://oxc.rs/docs/guide/usage/linter), with type-aware rules (`.oxlintrc.json`) |
| `npm run lint:md`      | [rumdl](https://github.com/rvben/rumdl) for Markdown (`.rumdl.toml`)                       |
| `npm run knip`         | [knip](https://knip.dev): unused files, exports and dependencies (`knip.jsonc`)            |
| `npm run typecheck`    | TypeScript 7                                                                               |

CI also runs `lat check` on the [lat.md](lat.md/lat.md) knowledge graph: every link must resolve, and every test spec in `lat.md/tests.md` must keep exactly one `// @lat:` comment on its test. Install `lat` with `npm i -g lat.md` to run it locally.

Lint findings are fixed, not suppressed. A rule that doesn't fit this codebase is turned off in `.oxlintrc.json`, with the reason next to it.

About portless:

- The first run starts its proxy. The default mode serves HTTPS on port 443 and asks for `sudo` once to trust its local CA. `portless proxy start --unprivileged` needs no `sudo` and serves plain HTTP.
- `PORTLESS=0` turns it off everywhere. Tests then use `http://127.0.0.1:8079` for Redis, and e2e uses `E2E_PORT` or a free port.
- CI skips it automatically.

To run the suites against a real Upstash database, set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. For Cloudflare, set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_KV_NAMESPACE_ID` (use a namespace just for tests) and run `TEST_KV=cloudflare npm run test:live`.

## Pull requests

- Add or update tests with every change. [TESTING.md](TESTING.md) describes the suites, what CI runs, and the full local matrix (Payload 3 and 4 × SQLite, Postgres, MongoDB × memory, Upstash, Cloudflare).
- Update the docs with the code: the [README](README.md) for anything user-facing, `docs/` for details, and the [CHANGELOG](CHANGELOG.md).
- CI runs both Payload versions on every database, each KV store on at least one database, and live tests against hosted Upstash and Cloudflare. [TESTING.md](TESTING.md#what-ci-runs) lists the combinations.

Releases are tagged from `main`; see [RELEASING.md](RELEASING.md).

Found a security issue? Report it privately; see [SECURITY.md](SECURITY.md).
