# Overview

payload-kv is a Payload CMS plugin that keeps fast-changing or short-lived data in a Redis-shaped KV store while it still behaves like normal Payload data.

Views, likes, feeds, presence, carts and reservations change constantly or expire. Writing them to the main database costs row locks, version churn and `updatedAt` noise. The plugin moves that data to KV without the app noticing: the Local API, REST, GraphQL, access control, `select`, `depth`, `where` and `sort` keep working.

## Two storage models

The plugin stores data in KV in two distinct ways, and most modules serve only one of them.

- **KV fields on database documents** ("attached" fields): a document stays in Postgres, SQLite or MongoDB, and some of its fields live in KV. See [[kv-fields]], [[read-path]], [[atomic-api]], [[querying]] and [[sync]].
- **KV collections**: a whole collection lives in KV and is hidden from the database schema. See [[kv-collections]].

[[kv-fields#Relationship fields|kvRef and kvJoin]] link the two models in both directions.

## Plugin wiring

[[src/plugin.ts#kvPlugin]] transforms the Payload config in three steps, in this order. Validation errors fail while the config is built, not at runtime.

1. **KV collections.** [[src/kv-collections.ts#setupKVCollections]] finds collections marked `custom.kv` or listed in `collections`, validates them, and turns off versions.
2. **KV fields.** [[src/field-defs.ts#collectFieldDefs]] builds the field registry and rejects invalid placements. [[src/field-defs.ts#assertNoReferences]] rejects plain `relationship`, `upload` and `join` fields that point at a KV collection. [[src/collection-hooks.ts#wireCollection]] then adds read hooks, hidden storage columns, endpoints and the query hook.
3. **Runtime.** It wraps the database adapter with [[src/adapter.ts#wrapDatabaseAdapter]], adds the sync and prune job tasks, the root endpoints, the `kv` GraphQL mutation, and optionally Payload's built-in KV.

`disabled: true` stops after step 2. The schema (snapshot and ref columns) stays the same, so turning the plugin off needs no migration, and KV fields read as their defaults.

## KVService

[[src/service.ts#KVService]] is the per-config runtime object that every hook, endpoint and store shares. It is stored on `config.custom` under [[src/types.ts#PLUGIN_KEY]].

It holds the driver, the field registry, the read batcher, the per-process caches and the transaction queues. [[src/service.ts#getService]] retrieves it from a Payload instance or config.

## Payload 3 and 4

One package supports Payload 3 (≥ 3.94) and Payload 4. Differences are detected by feature, never by version number.

Known differences: `forceSelect` (v3) against a `select` function (v4), `createLocalReq` against `createPayloadRequest` ([[src/utils/local-req.ts#createLocalRequest]]), the Local API `overrideAccess` default, the v4 `validate` operation, and versions on by default in v4.

[[src/utils/version.ts#payloadMajorVersion]] exists for the few places that need the major version.

## Durations

Every TTL and cache time takes seconds or a string with a unit (`'30s'`, `'15m'`, `'2h'`, `'7d'`, `'1w'`), parsed by [[src/utils/duration.ts#toSeconds]].

Invalid values throw while the config is built, so a bad duration never reaches a running app.

## Examples

Two complete example apps show the plugin in real use, and their end-to-end tests are part of the test suite ([[tests#Examples]]).

- [[examples/device-limits]]: last login time and at most 3 connected devices per account in a rolling hour, with device sessions stored as a KV collection.
- [[examples/rate-limiting]]: sliding-window rate limits built on the plugin's driver, with temporary blocks stored as a KV collection that admins can see and lift.
