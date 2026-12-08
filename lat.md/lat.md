This directory defines the high-level concepts, business logic, and architecture of this project using markdown. It is managed by [lat.md](https://www.npmjs.com/package/lat.md) — a tool that anchors source code to these definitions. Install the `lat` command with `npm i -g lat.md` and run `lat --help`.

Start with [[overview]], then follow links into the topic you are changing.

- [[overview]] — what payload-kv is, the two storage models, and how the plugin wires into Payload.
- [[kv-fields]] — Redis-backed virtual fields on database documents and their write rules.
- [[read-path]] — how KV reads are batched, skipped and cached while Payload resolves documents.
- [[atomic-api]] — `getKV`, REST and GraphQL writes, access control, one command per write.
- [[querying]] — `where` and `sort` on indexed KV fields of database collections.
- [[kv-collections]] — whole Payload collections stored in KV, with indexes, TTLs and guarded writes.
- [[sync]] — write-behind snapshots of KV fields into database columns.
- [[drivers]] — the driver contract, built-in drivers, and the key layout.
- [[tests]] — test strategy, suites and the intent behind them.
