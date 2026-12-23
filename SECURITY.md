# Security policy

## Supported versions

Fixes go into the latest release. payload-kv is pre-1.0, so upgrade to the newest `0.x` to get them.

| Version              | Supported |
| -------------------- | --------- |
| latest `0.x` release | ✅        |
| older                | ❌        |

## Reporting a vulnerability

Please don't open a public issue. Report it privately through GitHub: **[Report a vulnerability](https://github.com/BarakChamo/payload-kv/security/advisories/new)** (Security tab → Advisories).

Include what you can of:

- the affected version, Payload version, database and KV driver;
- what an attacker can do, and what they need (anonymous, any logged-in user, a specific role);
- steps or a minimal config to reproduce.

You'll get an acknowledgement within a few days. Once a fix is released, the advisory is published with credit to you, unless you'd rather stay anonymous.

## What counts

payload-kv sits between your users and your data, so the most serious issues are ones where it doesn't enforce what Payload would:

- reading or writing a KV value past collection or field access control, through the Local API, REST, GraphQL or the atomic API (`incr`, `push`, `toggle`, `set`, `setIf`, `getMany`, `pipeline`, …);
- learning values you can't read by filtering or sorting on them (`where`, `sort`, `count`);
- `kvJoin` or KV-collection queries returning documents that read access should hide;
- the `/api/_kv/sync` and `/api/_kv/prune` endpoints running without the cron secret or an admin;
- one collection or field reading or overwriting another's keys.

Not in scope here: vulnerabilities in Payload, Upstash, Vercel or Cloudflare themselves (report those upstream), and issues that need `overrideAccess: true` or a leaked KV token.
