# Example: last login and device limits

Account sharing limits like the ones streaming services use. Built with `payload-kv`, without adding write traffic to your users table:

- **Last login.** `lastLoginAt` and `loginCount` are stored in KV. They read like normal user fields, and `lastLoginAt` can also be sorted and filtered.
- **At most 3 connected devices per account.** A device stays connected while it is active. After 1 hour without activity it is disconnected and its slot frees up. Signing in on a fourth device is refused with a list of the connected ones, so the person can sign one out.

| File                                                       | What it shows                                                                                                                 |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| [`src/collections.ts`](src/collections.ts)                 | `users` with KV fields and login/logout hooks; the `device-sessions` collection, stored only in KV, with a rolling 1-hour TTL |
| [`src/devices.ts`](src/devices.ts)                         | The policy: `claimDevice`, `requireDevice`, `releaseDevice`, the `withDevice` endpoint wrapper and the account endpoints      |
| [`src/not-connected-error.ts`](src/not-connected-error.ts) | `DeviceNotConnectedError`, the 401 sent to a device that is no longer connected                                               |
| [`src/config.ts`](src/config.ts)                           | The Payload config: the plugin, plus an app endpoint (`POST /api/play`) that only connected devices can call                  |
| [`src/payload.config.ts`](src/payload.config.ts)           | A production setup: Postgres plus Upstash Redis                                                                               |
| [`device-limits.test.ts`](device-limits.test.ts)           | The behavior end to end, on SQLite plus the memory driver, with a fake clock                                                  |

## How it works

### Last login

```ts
kvValue({ name: 'lastLoginAt', type: 'date', index: true, writeAccess: () => false }),
kvCounter({ name: 'loginCount', writeAccess: () => false }),
```

An `afterLogin` hook writes both values with `getKV(payload).set` and `incr`. Each is one KV command, and the users table is never written to. Because `lastLoginAt` has `index: true`, queries like these work:

```ts
payload.find({ collection: 'users', sort: '-lastLoginAt' })
payload.find({ collection: 'users', where: { lastLoginAt: { less_than: thirtyDaysAgo } } }) // inactive accounts
```

Both fields use `writeAccess: () => false`, so clients can't change them through the atomic REST or GraphQL API.

### Connected devices

Each connected device is one document in `device-sessions`, a collection stored only in KV:

```ts
custom: { kv: { ttl: 3600, refreshTTLOnUpdate: true, indexes: ['user', 'deviceId', 'lastSeenAt'] } }
```

- `ttl: 3600` makes a session expire one hour after its last update. Expired sessions drop out of every query on their own, so no cleanup job is needed.
- `refreshTTLOnUpdate` makes each activity update restart that hour, which gives the rolling window.
- The `users` collection also gets a `devices` field (`kvJoin`), listing the account's connected devices in the admin panel.

Clients send a stable, random **`x-device-id`** header, such as a UUID kept in `localStorage` or a cookie. They can also send an optional **`x-device-name`**.

| Moment                                                     | What happens                                                                                                                                                                                 |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Sign in** (`beforeLogin`)                                | Runs after the password check. A device that's already connected is refreshed. A new device is refused with `403` if 3 other devices were active in the last hour; otherwise it's connected. |
| **Activity** (`withDevice(handler)`, `requireDevice(req)`) | The device must still be connected, or the request gets `401` and the client sends the person to sign in again. Activity restarts the hour, written at most once a minute per device.        |
| **Idle client**                                            | `POST /api/users/devices/heartbeat` keeps a paused player connected.                                                                                                                         |
| **Sign out** (`afterLogout`)                               | Frees the slot immediately.                                                                                                                                                                  |
| **Account page**                                           | `GET /api/users/devices` lists connected devices, marking the current one. `DELETE /api/users/devices/:deviceId` signs another device out.                                                   |

A device that's been idle for over an hour, or was signed out, keeps its login token. But it's no longer connected, so it has to sign in again, and sign-in is where the limit is checked.

The `403` response lists the connected devices so the client can offer to sign one out:

```json
{
	"errors": [
		{
			"message": "This account is already in use on 3 devices. …",
			"data": {
				"limit": 3,
				"devices": [{ "deviceId": "…", "name": "Living room TV", "lastSeenAt": "…" }]
			}
		}
	]
}
```

## Run the tests

```bash
npx vitest run --project int examples/device-limits   # TEST_DB=postgres|mongodb for other databases
```

## Things to adapt

- **The limit and window.** These are `DEVICE_LIMIT` and `DEVICE_WINDOW_SECONDS` in `src/devices.ts`. Plan-based limits, such as 1 device on a basic plan and 4 on premium, belong in `claimDevice`.
- **Simultaneous sign-ins.** The check counts the connected devices, then connects the new one. If two new devices sign in at the same instant, both can pass the check, leaving the account one device over the limit until a slot frees. That's normally fine for account sharing. If you need a strict limit, run the check and the write as a single Redis Lua script.
- **The device id comes from the client.** It limits concurrent devices for clients that behave as expected; it doesn't prove which device someone is on. To stop a signed-out device from reusing its token, also revoke the token. On Payload 4, remove the matching entry from the user's `sessions`.
- **Other places to call `requireDevice`.** The example only checks it in custom endpoints. To check it on every authenticated request, call it from a custom auth strategy or from middleware.
