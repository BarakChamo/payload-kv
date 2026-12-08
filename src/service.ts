import type { Payload, PayloadRequest } from 'payload'

import { ReadBatcher } from './batcher.js'
import type { KVCommand, KVDriver } from './drivers/types.js'
import {
	cleanupCommandsFor,
	sideEffectCommands,
	usesNumericIDs,
	writtenKeys,
} from './field-commands.js'
import {
	decodeSnapshotValue,
	readFieldFromKV,
	reseedField,
	scoreOfValue,
	snapshotCommandFor,
} from './field-read.js'
import { isSynced } from './fields.js'
import type { Keys } from './keys.js'
import { createKeys } from './keys.js'
import {
	forgetRequestWrites,
	rememberRequestRead,
	requestOverlay,
	requestSnapshot,
	setRequestOverlay,
	stashRequestSnapshot,
	unchangedInRequest,
} from './request-context.js'
import type { KVFieldDef, ResolvedKVCollection, ResolvedKVPluginOptions } from './types.js'
import { PLUGIN_KEY } from './types.js'

export { ReadBatcher } from './batcher.js'

export type FieldRegistry = Map<string, Map<string, KVFieldDef>>

type Pending = { commands: KVCommand[]; reqs: Set<Partial<PayloadRequest>> }

export class KVService {
	public readonly batcher: ReadBatcher
	public readonly collections: Map<string, ResolvedKVCollection>
	public readonly driver: KVDriver
	public readonly fields: FieldRegistry
	public readonly keys: Keys
	public readonly options: ResolvedKVPluginOptions
	public payload?: Payload
	/** @description Commands held for each open transaction, and the requests that queued them. */
	private readonly pendingByTx = new Map<number | string, Pending>()
	/** @description Documents known to exist (atomic API with overrideAccess), id → expiry (ms). */
	public readonly existing = new Map<string, number>()
	/** @description Access checks of the atomic API, per request (see `KVApi.checkDocumentAccess`). */
	private readonly accessChecks = new WeakMap<object, Map<string, Promise<void>>>()

	/**
	 * @description One cache per incoming request, keyed by its dataloader: every Local API call made with the
	 * request keeps it, while Payload hands each GraphQL mutation its own copy of `req` (and nested
	 * Local API calls replace `req.context`).
	 */
	public accessChecksFor(req: Partial<PayloadRequest>): Map<string, Promise<void>> {
		const scope = (req.payloadDataLoader as object | undefined) ?? req
		let checks = this.accessChecks.get(scope)
		if (!checks) {
			checks = new Map()
			this.accessChecks.set(scope, checks)
		}
		return checks
	}

	/** @description A document write in this request may change what its user can access: check again. */
	public forgetAccessChecks(req: Partial<PayloadRequest> | undefined): void {
		if (req) {
			this.accessChecks.delete((req.payloadDataLoader as object | undefined) ?? req)
		}
	}

	public constructor(
		options: ResolvedKVPluginOptions,
		fields: FieldRegistry,
		collections: Map<string, ResolvedKVCollection>,
	) {
		this.options = options
		this.driver = options.driver
		this.keys = createKeys(options.prefix ?? 'pkv')
		this.fields = fields
		this.collections = collections
		this.batcher = new ReadBatcher(this.driver)
	}

	// ---------------------------------------------------------------------------
	// Transactions: KV writes caused by document writes run after the SQL commit.
	// ---------------------------------------------------------------------------

	/**
	 * @description Runs KV commands after the request's database transaction commits (or now, if there is none).
	 * Everything queued by one transaction is sent as a single atomic batch at commit.
	 */
	public async afterCommit(
		req: Partial<PayloadRequest> | undefined,
		commands: KVCommand[],
	): Promise<void> {
		if (commands.length === 0) {
			return
		}
		const raw = req?.transactionID as unknown
		const tx: unknown =
			raw instanceof Promise ? await (raw as Promise<unknown>).catch(() => null) : raw
		if (typeof tx === 'string' || typeof tx === 'number') {
			const pending = this.pendingByTx.get(tx) ?? { commands: [], reqs: new Set() }
			pending.commands.push(...commands)
			if (req) {
				pending.reqs.add(req)
			}
			this.pendingByTx.set(tx, pending)
			return
		}
		await this.writeNow(commands)
	}

	private async writeNow(commands: KVCommand[]): Promise<void> {
		await this.driver.exec(commands, { atomic: true })
		this.invalidateWritten(commands)
	}

	/** @description Drops cached reads (cacheTTL) of keys a batch wrote. */
	public invalidateWritten(commands: KVCommand[]): void {
		if (this.cache.size === 0) {
			return
		}
		for (const k of writtenKeys(commands)) {
			this.cache.delete(k)
		}
	}

	public async onCommit(tx: unknown): Promise<void> {
		const id = (tx instanceof Promise ? await tx : tx) as number | string
		const commands = this.pendingByTx.get(id)?.commands
		this.pendingByTx.delete(id)
		if (!commands?.length) {
			return
		}
		try {
			await this.writeNow(commands)
		} catch (error) {
			this.payload?.logger.error({ err: error, msg: '[payload-kv] KV write after commit failed' })
		}
	}

	public async onRollback(tx: unknown): Promise<void> {
		const id = (tx instanceof Promise ? await tx.catch(() => null) : tx) as number | string
		const pending = this.pendingByTx.get(id)
		this.pendingByTx.delete(id)
		// The request may carry on (a caught error): its reads and saves must see KV's actual state
		for (const req of pending?.reqs ?? []) {
			forgetRequestWrites(req, writtenKeys(pending?.commands ?? []))
		}
	}

	/**
	 * @description Values written in the current (uncommitted) request, so reads in the same request
	 * see them.
	 */
	public readonly overlay = requestOverlay

	public readonly setOverlay = setRequestOverlay

	/**
	 * @description Remembers the encoded value a `kvValue` had when this request read it. Payload
	 * reads the original document before every update, so document writes can skip values that did
	 * not change.
	 */
	public readonly rememberRead = rememberRequestRead

	/** @description True when `value` is what this request last read (or wrote) for `key`. */
	public readonly unchanged = unchangedInRequest

	public readonly stashSnapshot = stashRequestSnapshot

	public readonly snapshot = requestSnapshot

	// ---------------------------------------------------------------------------
	// Field helpers
	// ---------------------------------------------------------------------------

	public fieldDef(slug: string, name: string): KVFieldDef | undefined {
		return this.fields.get(slug)?.get(name)
	}

	/** @description Commands that keep the index / dirty set in step with a write that sets `score`. */
	public sideEffects(
		slug: string,
		id: number | string,
		def: KVFieldDef,
		score: null | number | undefined,
	): KVCommand[] {
		return sideEffectCommands(this.keys, slug, id, def, score)
	}

	public markDirty(slug: string, id: number | string, def: KVFieldDef): KVCommand[] {
		return isSynced(def) ? [['sadd', this.keys.dirty(slug, def.name), String(id)]] : []
	}

	/** @description The score an indexed `value` field contributes to its index. */
	public readonly scoreOf = scoreOfValue

	/** @description Reads the raw value of a KV field (batched). */
	public async readField(
		slug: string,
		id: number | string,
		def: KVFieldDef,
		req?: Partial<PayloadRequest>,
	): Promise<unknown> {
		const key = this.keys.field(slug, id, def.name)
		const overlay = this.overlay(req)
		if (overlay?.has(key)) {
			return overlay.get(key)
		}
		const ttl = 'cacheTTL' in def ? def.cacheTTL : undefined
		if (ttl) {
			const hit = this.cache.get(key)
			if (hit && hit.expires > Date.now()) {
				return hit.value
			}
		}
		const value = await readFieldFromKV(this, slug, id, def, key, req)
		if (def.kind === 'value') {
			this.rememberRead(req, key, value)
		}
		if (ttl) {
			this.cache.set(key, { expires: Date.now() + ttl * 1000, value })
			if (this.cache.size > 10_000) {
				// Drop the oldest entries (Map keeps insertion order)
				for (const k of [...this.cache.keys()].slice(0, 1000)) {
					this.cache.delete(k)
				}
			}
		}
		return value
	}

	/**
	 * @description Per-process cache for fields with `cacheTTL` (invalidated by writes made through
	 * this process).
	 */
	public readonly cache = new Map<string, { expires: number; value: unknown }>()

	/**
	 * @description Restores a missing KV value from its database snapshot (never overwrites a newer
	 * value).
	 */
	public async reseed(
		slug: string,
		id: number | string,
		def: KVFieldDef,
		snap: unknown,
	): Promise<void> {
		return reseedField(this, slug, id, def, snap)
	}

	/** @description Full value used for write-behind snapshots (lists and sets are read completely). */
	public snapshotCommand(
		slug: string,
		id: number | string,
		def: KVFieldDef,
	): KVCommand | undefined {
		return snapshotCommandFor(this.keys, slug, id, def)
	}

	public readonly decodeSnapshot = decodeSnapshotValue

	/** @description Commands removing every KV key that belongs to a document. */
	public cleanupCommands(slug: string, id: number | string): KVCommand[] {
		return cleanupCommandsFor(this.keys, this.fields.get(slug), slug, id)
	}

	/** @description Whether the collection uses numeric ids in the database. */
	public numericIDs(slug: string): boolean {
		return usesNumericIDs(this.payload, slug)
	}

	public castID(slug: string, id: string): number | string {
		if (this.numericIDs(slug)) {
			const n = Number(id)
			return Number.isNaN(n) ? id : n
		}
		return id
	}
}

export const getService = (payloadOrConfig: {
	config?: { custom?: Record<string, unknown> }
	custom?: Record<string, unknown>
}): KVService => {
	const custom = payloadOrConfig.config?.custom ?? payloadOrConfig.custom
	const service = custom?.[PLUGIN_KEY] as KVService | undefined
	if (!service || typeof service !== 'object' || !('driver' in service)) {
		throw new Error('[payload-kv] the plugin is not installed on this Payload config')
	}
	return service
}
