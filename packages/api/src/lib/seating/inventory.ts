// The seating inventory's database operations. Every change to who has a
// seat goes through this file.
//
// Concurrency. Each operation that changes claims first locks the tier row(s)
// it touches (lockTiers: SELECT … FOR UPDATE, in id order). That serialises
// every checkout, booking, release and block on one tier, so the seats one
// operation reads are still free when it claims them. Locks are always taken
// in one order (an order row first if the caller holds one, then tiers by
// id, then claim rows), so two operations can't wait on each other in a
// circle. The partial unique index on seat_claims (one active claim per
// seat) stands behind all of it: even code that forgot the lock could not
// put two claims on one seat.
//
// Time. Hold expiry is written and compared with the application's clock
// (JS Dates, which drizzle stores as UTC), never with the database's now():
// timestamp columns here have no time zone, and the local database runs in
// Africa/Lagos, so mixing the two would move every expiry by an hour.

import { and, asc, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm'

import {
  db,
  eventSeats,
  eventTables,
  inventoryEvents,
  seatClaims,
  ticketTiers,
  type InventoryActorType,
  type SeatClaimKind,
  type SeatClaimReleaseReason,
  type SeatClaimUnit,
  type TierTableConfig,
} from '@ticketur/db'

import { newId } from '../ids'

import { assignSeats, type AssignableTable } from './assign'
import {
  normalizePrefix,
  seatLabel,
  sellsSeats,
  sellsTables,
  TABLE_LIMITS,
  tableLabel,
} from './config'
import { InventoryError } from './errors'
import type { ClaimView } from './status'

export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Executor = typeof db | DbTransaction
export type TierRow = typeof ticketTiers.$inferSelect

export type InventoryActor = {
  type: InventoryActorType
  id?: string | null
  name?: string
}

export const SYSTEM_ACTOR: InventoryActor = { type: 'system' }

const INSERT_CHUNK = 500

function chunks<T>(rows: T[], size = INSERT_CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size))
  return out
}

// ─── Audit ──────────────────────────────────────────────────────────────────

export async function logInventory(
  tx: Executor,
  entry: {
    eventId: string
    action: string
    actor: InventoryActor
    tierId?: string | null
    tableId?: string | null
    seatId?: string | null
    orderId?: string | null
    detail?: Record<string, unknown>
  }
): Promise<void> {
  await tx.insert(inventoryEvents).values({
    id: newId('inv'),
    eventId: entry.eventId,
    tierId: entry.tierId ?? null,
    tableId: entry.tableId ?? null,
    seatId: entry.seatId ?? null,
    orderId: entry.orderId ?? null,
    action: entry.action,
    detail: entry.detail ?? {},
    actorType: entry.actor.type,
    actorId: entry.actor.id ?? null,
    actorName: entry.actor.name ?? '',
  })
}

// ─── Locks and lapsed holds ────────────────────────────────────────────────

/**
 * Locks the tier rows, in id order, for the rest of the transaction. Every
 * operation that changes claims on a tier calls this first.
 */
export async function lockTiers(
  tx: DbTransaction,
  tierIds: string[]
): Promise<TierRow[]> {
  const ids = [...new Set(tierIds)].sort()
  if (ids.length === 0) return []
  return tx
    .select()
    .from(ticketTiers)
    .where(inArray(ticketTiers.id, ids))
    .orderBy(asc(ticketTiers.id))
    .for('update')
}

/**
 * Releases the tier's holds that have lapsed. A lapsed hold already counts as
 * free wherever availability is read, but it still occupies its seat in the
 * one-active-claim index, so anything about to claim seats on the tier calls
 * this first (holding the tier lock). Returns how many it released.
 */
export async function releaseLapsedHolds(
  tx: DbTransaction,
  tierId: string,
  now: Date = new Date()
): Promise<number> {
  const released = await tx
    .update(seatClaims)
    .set({ releasedAt: now, releaseReason: 'expired' })
    .where(
      and(
        eq(seatClaims.tierId, tierId),
        eq(seatClaims.kind, 'hold'),
        isNull(seatClaims.releasedAt),
        lte(seatClaims.expiresAt, now)
      )
    )
    .returning({ orderId: seatClaims.orderId, eventId: seatClaims.eventId })
  await logReleases(tx, released, tierId, 'expired', SYSTEM_ACTOR)
  return released.length
}

// One audit row per order whose seats were released together.
async function logReleases(
  tx: DbTransaction,
  released: { orderId: string | null; eventId: string }[],
  tierId: string,
  reason: SeatClaimReleaseReason,
  actor: InventoryActor
): Promise<void> {
  const byOrder = new Map<string, { eventId: string; seats: number }>()
  for (const r of released) {
    if (!r.orderId) continue
    const entry = byOrder.get(r.orderId) ?? { eventId: r.eventId, seats: 0 }
    entry.seats += 1
    byOrder.set(r.orderId, entry)
  }
  for (const [orderId, { eventId, seats }] of byOrder) {
    await logInventory(tx, {
      eventId,
      tierId,
      orderId,
      action: reason === 'expired' ? 'hold_expired' : 'hold_released',
      actor,
      detail: { reason, seats },
    })
  }
}

/**
 * The maintenance sweep: releases every lapsed hold on every tier, one tier
 * per transaction. Run by the reconciliation job. Checkouts release lapsed
 * holds on their own tier anyway; this keeps the claims table (and the
 * audit trail) honest for tiers nobody is buying from.
 */
export async function sweepLapsedHolds(
  executor: typeof db = db,
  limit = 100
): Promise<number> {
  const now = new Date()
  const tiers = await executor
    .selectDistinct({ tierId: seatClaims.tierId })
    .from(seatClaims)
    .where(
      and(
        eq(seatClaims.kind, 'hold'),
        isNull(seatClaims.releasedAt),
        lte(seatClaims.expiresAt, now)
      )
    )
    .limit(limit)
  let released = 0
  for (const { tierId } of tiers) {
    released += await executor.transaction(async (tx) => {
      await lockTiers(tx, [tierId])
      return releaseLapsedHolds(tx, tierId, now)
    })
  }
  return released
}

// ─── Creating and reshaping a tier's tables ────────────────────────────────

/**
 * Inserts tables `from`…`to` of a tier, each with its seats, in the caller's
 * transaction: if any insert fails, none of the tables exist.
 */
async function generateTables(
  tx: DbTransaction,
  args: {
    eventId: string
    tierId: string
    prefix: string
    seatsPerTable: number
    from: number
    to: number
  }
): Promise<{ tables: number; seats: number }> {
  const tables: (typeof eventTables.$inferInsert)[] = []
  const seats: (typeof eventSeats.$inferInsert)[] = []
  for (let position = args.from; position <= args.to; position++) {
    const id = newId('tbl')
    const label = tableLabel(args.prefix, position)
    tables.push({
      id,
      eventId: args.eventId,
      tierId: args.tierId,
      label,
      position,
      capacity: args.seatsPerTable,
    })
    for (let number = 1; number <= args.seatsPerTable; number++) {
      seats.push({
        id: newId('seat'),
        eventId: args.eventId,
        tierId: args.tierId,
        tableId: id,
        number,
        label: seatLabel(label, number),
      })
    }
  }
  for (const rows of chunks(tables)) await tx.insert(eventTables).values(rows)
  for (const rows of chunks(seats)) await tx.insert(eventSeats).values(rows)
  return { tables: tables.length, seats: seats.length }
}

/** Creates a new table tier's tables and seats (FR-01, FR-02). */
export async function createTierInventory(
  tx: DbTransaction,
  args: {
    eventId: string
    tierId: string
    config: TierTableConfig
    actor: InventoryActor
  }
): Promise<{ tables: number; seats: number }> {
  const prefix = normalizePrefix(args.config.prefix)
  const made = await generateTables(tx, {
    eventId: args.eventId,
    tierId: args.tierId,
    prefix,
    seatsPerTable: args.config.seatsPerTable,
    from: 1,
    to: args.config.tableCount,
  })
  await logInventory(tx, {
    eventId: args.eventId,
    tierId: args.tierId,
    action: 'tables_created',
    actor: args.actor,
    detail: {
      tables: made.tables,
      seats: made.seats,
      first: tableLabel(prefix, 1),
      last: tableLabel(prefix, args.config.tableCount),
    },
  })
  return made
}

/** Active claims per table of a tier (lapsed holds already released). */
async function activeClaimsByTable(
  tx: DbTransaction,
  tierId: string
): Promise<Map<string, number>> {
  const rows = await tx
    .select({
      tableId: seatClaims.tableId,
      n: sql<number>`count(*)`.mapWith(Number),
    })
    .from(seatClaims)
    .where(and(eq(seatClaims.tierId, tierId), isNull(seatClaims.releasedAt)))
    .groupBy(seatClaims.tableId)
  return new Map(rows.map((r) => [r.tableId, r.n]))
}

/**
 * Brings an existing table tier's tables in line with edited settings, in
 * the edit's transaction. The caller has locked the tier (`before` is the
 * locked row, as it was before the edit). Refuses, with CONFIG_CONFLICT, any
 * change that would touch a seat someone holds, has booked or blocked:
 *   - a table removed from the end must have no active claims (TC-017);
 *   - seats per table and the prefix change only on a tier with no claims.
 */
export async function reshapeTierInventory(
  tx: DbTransaction,
  args: {
    eventId: string
    before: TierRow
    config: TierTableConfig
    actor: InventoryActor
  }
): Promise<void> {
  const { before, config } = args
  const tierId = before.id
  await releaseLapsedHolds(tx, tierId)

  const tables = await tx
    .select({
      id: eventTables.id,
      label: eventTables.label,
      position: eventTables.position,
      capacity: eventTables.capacity,
    })
    .from(eventTables)
    .where(eq(eventTables.tierId, tierId))
    .orderBy(asc(eventTables.position))
  const claims = await activeClaimsByTable(tx, tierId)
  const anyClaims = [...claims.values()].some((n) => n > 0)
  const prefix = normalizePrefix(config.prefix)
  const changes: Record<string, unknown> = {}

  if (config.seatsPerTable !== before.seatsPerTable) {
    if (anyClaims) {
      throw new InventoryError(
        'CONFIG_CONFLICT',
        `“${before.name}” has seats held, booked or blocked, so its seats per table can’t change.`
      )
    }
    for (const table of tables) {
      if (config.seatsPerTable > table.capacity) {
        const added: (typeof eventSeats.$inferInsert)[] = []
        for (let n = table.capacity + 1; n <= config.seatsPerTable; n++) {
          added.push({
            id: newId('seat'),
            eventId: args.eventId,
            tierId,
            tableId: table.id,
            number: n,
            label: seatLabel(table.label, n),
          })
        }
        for (const rows of chunks(added))
          await tx.insert(eventSeats).values(rows)
      } else if (config.seatsPerTable < table.capacity) {
        await tx
          .delete(eventSeats)
          .where(
            and(
              eq(eventSeats.tableId, table.id),
              sql`${eventSeats.number} > ${config.seatsPerTable}`
            )
          )
      }
    }
    await tx
      .update(eventTables)
      .set({ capacity: config.seatsPerTable, updatedAt: new Date() })
      .where(eq(eventTables.tierId, tierId))
    changes.seatsPerTable = {
      from: before.seatsPerTable,
      to: config.seatsPerTable,
    }
  }

  if (prefix !== before.tablePrefix) {
    if (anyClaims) {
      throw new InventoryError(
        'CONFIG_CONFLICT',
        `“${before.name}” has seats held, booked or blocked, so its table numbers can’t change.`
      )
    }
    await tx
      .update(eventTables)
      .set({
        label: sql`${prefix} || '-' || lpad(${eventTables.position}::text, 3, '0')`,
        updatedAt: new Date(),
      })
      .where(eq(eventTables.tierId, tierId))
    await tx.execute(sql`
      update ${eventSeats} s
         set label = t.label || '-S' || lpad(s.number::text, 2, '0')
        from ${eventTables} t
       where s.table_id = t.id and t.tier_id = ${tierId}
    `)
    changes.prefix = { from: before.tablePrefix, to: prefix }
  }

  const current = tables.length
  if (config.tableCount > current) {
    const made = await generateTables(tx, {
      eventId: args.eventId,
      tierId,
      prefix,
      seatsPerTable: config.seatsPerTable,
      from: current + 1,
      to: config.tableCount,
    })
    changes.tablesAdded = made.tables
  } else if (config.tableCount < current) {
    const removed = tables.filter((t) => t.position > config.tableCount)
    for (const table of removed) {
      if ((claims.get(table.id) ?? 0) > 0) {
        throw new InventoryError(
          'CONFIG_CONFLICT',
          `Table ${table.label} has seats held, booked or blocked, so “${before.name}” can’t drop to ${config.tableCount} table${config.tableCount === 1 ? '' : 's'}.`
        )
      }
    }
    await tx.delete(eventTables).where(
      inArray(
        eventTables.id,
        removed.map((t) => t.id)
      )
    )
    changes.tablesRemoved = removed.map((t) => t.label)
  }

  if (Object.keys(changes).length > 0) {
    await logInventory(tx, {
      eventId: args.eventId,
      tierId,
      action: 'tables_changed',
      actor: args.actor,
      detail: changes,
    })
  }
}

/**
 * Whether a table tier can be deleted: nothing holds, has booked or blocked
 * any of its seats. Call with the tier locked.
 */
export async function tierHasClaims(
  tx: DbTransaction,
  tierId: string
): Promise<boolean> {
  await releaseLapsedHolds(tx, tierId)
  const [row] = await tx
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(seatClaims)
    .where(and(eq(seatClaims.tierId, tierId), isNull(seatClaims.releasedAt)))
  return (row?.n ?? 0) > 0
}

/**
 * The read-only version of the checks reshapeTierInventory makes, for the
 * moment an organizer submits an edit to a live event (it waits for admin
 * approval, which re-checks under the lock). `config` null means the tier is
 * being removed. Returns why the edit can't happen, or null.
 */
export async function tierEditProblem(
  executor: Executor,
  before: TierRow,
  config: TierTableConfig | null,
  now: Date = new Date()
): Promise<string | null> {
  const rows = await executor
    .select({
      tableId: eventTables.id,
      label: eventTables.label,
      position: eventTables.position,
      live: sql<number>`count(${seatClaims.id}) filter (where ${seatClaims.kind} <> 'hold' or ${gt(seatClaims.expiresAt, now)})`.mapWith(
        Number
      ),
    })
    .from(eventTables)
    .leftJoin(
      seatClaims,
      and(eq(seatClaims.tableId, eventTables.id), isNull(seatClaims.releasedAt))
    )
    .where(eq(eventTables.tierId, before.id))
    .groupBy(eventTables.id)
  const anyClaims = rows.some((r) => r.live > 0)
  if (!config) {
    return anyClaims
      ? `“${before.name}” has seats held, booked or blocked, so it can’t be removed.`
      : null
  }
  if (anyClaims && config.seatsPerTable !== before.seatsPerTable) {
    return `“${before.name}” has seats held, booked or blocked, so its seats per table can’t change.`
  }
  if (anyClaims && normalizePrefix(config.prefix) !== before.tablePrefix) {
    return `“${before.name}” has seats held, booked or blocked, so its table numbers can’t change.`
  }
  const blocking = rows
    .filter((r) => r.position > config.tableCount && r.live > 0)
    .sort((a, b) => a.position - b.position)[0]
  if (blocking) {
    return `Table ${blocking.label} has seats held, booked or blocked, so “${before.name}” can’t drop to ${config.tableCount} table${config.tableCount === 1 ? '' : 's'}.`
  }
  return null
}

// ─── Reading the inventory ─────────────────────────────────────────────────

export type SeatView = {
  id: string
  number: number
  label: string
  claim: (ClaimView & { id: string; note: string }) | null
}

export type TableView = {
  id: string
  tierId: string
  label: string
  position: number
  capacity: number
  status: 'active' | 'blocked'
  channelId: string | null
  seats: SeatView[]
}

/**
 * Every table of the given tiers with every seat and its active claim, for
 * the organizer's seating page. Lapsed holds come back as claims with a past
 * expiresAt; isLiveClaim() treats them as free.
 */
export async function loadTierTables(
  executor: Executor,
  tierIds: string[]
): Promise<TableView[]> {
  if (tierIds.length === 0) return []
  const tables = await executor
    .select({
      id: eventTables.id,
      tierId: eventTables.tierId,
      label: eventTables.label,
      position: eventTables.position,
      capacity: eventTables.capacity,
      status: eventTables.status,
      channelId: eventTables.channelId,
    })
    .from(eventTables)
    .where(inArray(eventTables.tierId, tierIds))
    .orderBy(asc(eventTables.tierId), asc(eventTables.position))
  const seats = await executor
    .select({
      id: eventSeats.id,
      tableId: eventSeats.tableId,
      number: eventSeats.number,
      label: eventSeats.label,
      claimId: seatClaims.id,
      kind: seatClaims.kind,
      unit: seatClaims.unit,
      orderId: seatClaims.orderId,
      expiresAt: seatClaims.expiresAt,
      note: seatClaims.note,
    })
    .from(eventSeats)
    .leftJoin(
      seatClaims,
      and(eq(seatClaims.seatId, eventSeats.id), isNull(seatClaims.releasedAt))
    )
    .where(inArray(eventSeats.tierId, tierIds))
    .orderBy(asc(eventSeats.number))

  const byTable = new Map<string, SeatView[]>()
  for (const s of seats) {
    const list = byTable.get(s.tableId) ?? []
    list.push({
      id: s.id,
      number: s.number,
      label: s.label,
      claim:
        s.claimId && s.kind
          ? {
              id: s.claimId,
              kind: s.kind,
              unit: s.unit,
              orderId: s.orderId,
              expiresAt: s.expiresAt,
              note: s.note ?? '',
            }
          : null,
    })
    byTable.set(s.tableId, list)
  }
  return tables.map((t) => ({ ...t, seats: byTable.get(t.id) ?? [] }))
}

export type TableAvailability = {
  id: string
  label: string
  position: number
  capacity: number
  // Seats with a live claim (a booking, a block, or a hold not yet lapsed).
  taken: number
}

export type TierAvailability = {
  // Seats that can be bought singly here right now.
  availableSeats: number
  // Tables that can be bought whole here right now.
  availableTables: TableAvailability[]
  // Every table on sale here (active, not allocated to another channel).
  onSaleTables: TableAvailability[]
}

/**
 * What a buyer on Ticketeur can get from each table tier right now, from one
 * aggregate query (no seat rows). Tables that are blocked or allocated to
 * another sales channel are not on sale here, nor are their seats.
 */
export async function loadTierAvailability(
  executor: Executor,
  tierIds: string[],
  now: Date = new Date()
): Promise<Map<string, TierAvailability>> {
  const out = new Map<string, TierAvailability>()
  for (const id of tierIds) {
    out.set(id, { availableSeats: 0, availableTables: [], onSaleTables: [] })
  }
  if (tierIds.length === 0) return out
  const rows = await executor
    .select({
      id: eventTables.id,
      tierId: eventTables.tierId,
      label: eventTables.label,
      position: eventTables.position,
      capacity: eventTables.capacity,
      taken:
        sql<number>`count(${seatClaims.id}) filter (where ${seatClaims.kind} <> 'hold' or ${gt(seatClaims.expiresAt, now)})`.mapWith(
          Number
        ),
    })
    .from(eventTables)
    .leftJoin(
      seatClaims,
      and(eq(seatClaims.tableId, eventTables.id), isNull(seatClaims.releasedAt))
    )
    .where(
      and(
        inArray(eventTables.tierId, tierIds),
        eq(eventTables.status, 'active'),
        isNull(eventTables.channelId)
      )
    )
    .groupBy(eventTables.id)
    .orderBy(asc(eventTables.position))
  for (const r of rows) {
    const tier = out.get(r.tierId)
    if (!tier) continue
    const table: TableAvailability = {
      id: r.id,
      label: r.label,
      position: r.position,
      capacity: r.capacity,
      taken: r.taken,
    }
    tier.onSaleTables.push(table)
    tier.availableSeats += Math.max(0, r.capacity - r.taken)
    if (r.taken === 0) tier.availableTables.push(table)
  }
  return out
}

// ─── Choosing and claiming seats ───────────────────────────────────────────

export type SeatRequest =
  { unit: 'table'; tableIds: string[] } | { unit: 'seat'; quantity: number }

export type PickedSeat = {
  seatId: string
  seatNumber: number
  seatLabel: string
  tableId: string
  tableLabel: string
  tablePosition: number
}

/** A tier's tables in one channel, with the seats at each still free. */
async function loadOpenTables(
  tx: DbTransaction,
  tierId: string,
  channelId: string | null,
  tableIds?: string[]
) {
  const tables = await tx
    .select({
      id: eventTables.id,
      label: eventTables.label,
      position: eventTables.position,
      capacity: eventTables.capacity,
      status: eventTables.status,
      channelId: eventTables.channelId,
    })
    .from(eventTables)
    .where(
      and(
        eq(eventTables.tierId, tierId),
        tableIds ? inArray(eventTables.id, tableIds) : undefined
      )
    )
    .orderBy(asc(eventTables.position))
  const seats = await tx
    .select({
      id: eventSeats.id,
      tableId: eventSeats.tableId,
      number: eventSeats.number,
      label: eventSeats.label,
      claimId: seatClaims.id,
    })
    .from(eventSeats)
    .leftJoin(
      seatClaims,
      and(eq(seatClaims.seatId, eventSeats.id), isNull(seatClaims.releasedAt))
    )
    .where(
      and(
        eq(eventSeats.tierId, tierId),
        tableIds ? inArray(eventSeats.tableId, tableIds) : undefined
      )
    )
  const seatsByTable = new Map<string, typeof seats>()
  for (const s of seats) {
    const list = seatsByTable.get(s.tableId) ?? []
    list.push(s)
    seatsByTable.set(s.tableId, list)
  }
  return tables.map((t) => {
    const all = seatsByTable.get(t.id) ?? []
    return {
      ...t,
      seatCount: all.length,
      onSale: t.status === 'active' && t.channelId === channelId,
      freeSeats: all
        .filter((s) => s.claimId === null)
        .map((s) => ({ id: s.id, number: s.number, label: s.label })),
    }
  })
}

/**
 * The seats a request would claim, read under the tier lock after lapsed
 * holds are released. Throws InventoryError when they can't be had:
 *   - a whole table needs every seat free, the table active and in this
 *     channel, or the whole request fails (FR-05, no partial tables);
 *   - single seats are assigned by assignSeats (FR-04).
 * `channelId` null means Ticketeur's own checkout. `enforceMode` is false
 * only for sales an organizer records from another channel.
 */
export async function pickSeats(
  tx: DbTransaction,
  args: {
    tier: TierRow
    request: SeatRequest
    channelId: string | null
    enforceMode?: boolean
  }
): Promise<PickedSeat[]> {
  const { tier, request } = args
  if (tier.kind !== 'table' || !tier.bookingMode) {
    throw new InventoryError(
      'BOOKING_MODE_NOT_ALLOWED',
      `“${tier.name}” isn’t a table tier.`
    )
  }
  const enforceMode = args.enforceMode ?? true

  if (request.unit === 'table') {
    const ids = [...new Set(request.tableIds)]
    if (ids.length < 1 || ids.length > TABLE_LIMITS.maxTablesPerOrder) {
      throw new InventoryError(
        'INVALID_QUANTITY',
        `Choose between 1 and ${TABLE_LIMITS.maxTablesPerOrder} tables.`
      )
    }
    if (enforceMode && !sellsTables(tier.bookingMode)) {
      throw new InventoryError(
        'BOOKING_MODE_NOT_ALLOWED',
        `“${tier.name}” sells single seats only, not whole tables.`
      )
    }
    const tables = await loadOpenTables(tx, tier.id, args.channelId, ids)
    if (tables.length !== ids.length) {
      throw new InventoryError(
        'TABLE_NOT_FOUND',
        'One of those tables doesn’t exist.'
      )
    }
    const picked: PickedSeat[] = []
    for (const t of tables) {
      if (!t.onSale) {
        throw new InventoryError(
          'INVENTORY_UNAVAILABLE',
          `Table ${t.label} isn’t on sale.`
        )
      }
      if (t.seatCount !== t.capacity) {
        throw new InventoryError(
          'INVENTORY_INTEGRITY_ERROR',
          `Table ${t.label} has ${t.seatCount} seats but a capacity of ${t.capacity}.`
        )
      }
      if (t.freeSeats.length !== t.capacity) {
        throw new InventoryError(
          'INVENTORY_UNAVAILABLE',
          `Table ${t.label} is no longer free for a whole-table booking.`
        )
      }
      for (const s of [...t.freeSeats].sort((a, b) => a.number - b.number)) {
        picked.push({
          seatId: s.id,
          seatNumber: s.number,
          seatLabel: s.label,
          tableId: t.id,
          tableLabel: t.label,
          tablePosition: t.position,
        })
      }
    }
    return picked
  }

  const quantity = request.quantity
  if (
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > TABLE_LIMITS.maxSeatsPerOrder
  ) {
    throw new InventoryError(
      'INVALID_QUANTITY',
      `Choose between 1 and ${TABLE_LIMITS.maxSeatsPerOrder} seats.`
    )
  }
  if (enforceMode && !sellsSeats(tier.bookingMode)) {
    throw new InventoryError(
      'BOOKING_MODE_NOT_ALLOWED',
      `“${tier.name}” sells whole tables only, not single seats.`
    )
  }
  const open = (await loadOpenTables(tx, tier.id, args.channelId)).filter(
    (t) => t.onSale
  )
  const byId = new Map(open.map((t) => [t.id, t]))
  const assignable: AssignableTable[] = open.map((t) => ({
    id: t.id,
    position: t.position,
    capacity: t.capacity,
    freeSeats: t.freeSeats.map((s) => ({ id: s.id, number: s.number })),
  }))
  const assigned = assignSeats(assignable, quantity)
  if (!assigned) {
    const free = assignable.reduce((n, t) => n + t.freeSeats.length, 0)
    throw new InventoryError(
      'INVENTORY_UNAVAILABLE',
      free === 0
        ? `“${tier.name}” is sold out.`
        : `Only ${free} seat${free === 1 ? '' : 's'} left in “${tier.name}”.`
    )
  }
  return assigned.map((a) => {
    const t = byId.get(a.tableId)!
    const seat = t.freeSeats.find((s) => s.id === a.seatId)!
    return {
      seatId: a.seatId,
      seatNumber: a.number,
      seatLabel: seat.label,
      tableId: t.id,
      tableLabel: t.label,
      tablePosition: t.position,
    }
  })
}

/**
 * Claims the picked seats for an order (the order row must already exist in
 * this transaction). All or nothing: if the one-active-claim index refuses
 * any seat, the whole operation throws and the caller's transaction rolls
 * back.
 */
export async function claimSeats(
  tx: DbTransaction,
  args: {
    eventId: string
    tierId: string
    orderId: string
    seats: PickedSeat[]
    unit: SeatClaimUnit
    kind: Extract<SeatClaimKind, 'hold' | 'booked'>
    expiresAt: Date | null
  }
): Promise<void> {
  if (args.seats.length === 0) return
  let inserted = 0
  for (const rows of chunks(args.seats)) {
    const result = await tx
      .insert(seatClaims)
      .values(
        rows.map((s) => ({
          id: newId('scl'),
          seatId: s.seatId,
          tableId: s.tableId,
          tierId: args.tierId,
          eventId: args.eventId,
          kind: args.kind,
          unit: args.unit,
          orderId: args.orderId,
          expiresAt: args.kind === 'hold' ? args.expiresAt : null,
        }))
      )
      .onConflictDoNothing({
        target: seatClaims.seatId,
        where: sql`released_at is null`,
      })
      .returning({ id: seatClaims.id })
    inserted += result.length
  }
  if (inserted !== args.seats.length) {
    throw new InventoryError(
      'INVENTORY_UNAVAILABLE',
      'Someone took one of those seats a moment ago. Please try again.'
    )
  }
}

// ─── An order's seats ──────────────────────────────────────────────────────

export type BookedSeat = {
  seatId: string
  seatLabel: string
  seatNumber: number
  tableId: string
  tableLabel: string
  tierId: string
  unit: SeatClaimUnit
}

/** The order's active booked claims, with labels, in table and seat order. */
export async function loadOrderSeats(
  executor: Executor,
  orderId: string,
  kinds: SeatClaimKind[] = ['booked']
): Promise<BookedSeat[]> {
  const rows = await executor
    .select({
      seatId: seatClaims.seatId,
      seatLabel: eventSeats.label,
      seatNumber: eventSeats.number,
      tableId: seatClaims.tableId,
      tableLabel: eventTables.label,
      tablePosition: eventTables.position,
      tierId: seatClaims.tierId,
      unit: seatClaims.unit,
    })
    .from(seatClaims)
    .innerJoin(eventSeats, eq(eventSeats.id, seatClaims.seatId))
    .innerJoin(eventTables, eq(eventTables.id, seatClaims.tableId))
    .where(
      and(
        eq(seatClaims.orderId, orderId),
        isNull(seatClaims.releasedAt),
        inArray(seatClaims.kind, kinds)
      )
    )
    .orderBy(asc(eventTables.position), asc(eventSeats.number))
  return rows.map((r) => ({
    seatId: r.seatId,
    seatLabel: r.seatLabel,
    seatNumber: r.seatNumber,
    tableId: r.tableId,
    tableLabel: r.tableLabel,
    tierId: r.tierId,
    unit: r.unit ?? 'seat',
  }))
}

/**
 * Turns a paid order's held seats into bookings (14.1). Called from
 * fulfilment, holding the order row lock, after the charge has been checked.
 * `expectedSeats` is how many seats the order paid for.
 *
 * Normally the order still holds exactly its seats and they become booked,
 * whether or not the hold has lapsed: under the tier lock nobody else can be
 * taking them, so a lapsed-but-unreleased hold is still the order's.
 *
 * When some or all of them were released (the payment came after the hold
 * lapsed and something released it), the seats are taken again if they can
 * be (13.3): a whole table only as the same table, entirely free; single
 * seats as the same seats where free and otherwise any free seats of the
 * tier, assigned the usual way, since the buyer never chose them. If that
 * fails, nothing is booked and this throws INVENTORY_UNAVAILABLE: the charge
 * is then recorded as owed back.
 *
 * Returns the order's booked seats.
 */
export async function bookOrderSeats(
  tx: DbTransaction,
  args: {
    orderId: string
    eventId: string
    expectedSeats: number
    actor: InventoryActor
  }
): Promise<BookedSeat[]> {
  // Lock first, read after: the claims must be read under the tier lock, or
  // the expiry sweep could release them between the read and the booking
  // (TC-028), leaving a paid order with no seats.
  const tierIds = (
    await tx
      .selectDistinct({ tierId: seatClaims.tierId })
      .from(seatClaims)
      .where(eq(seatClaims.orderId, args.orderId))
  ).map((r) => r.tierId)
  if (tierIds.length === 0) {
    throw new InventoryError(
      'INVENTORY_INTEGRITY_ERROR',
      `Order ${args.orderId} has no seats to book.`
    )
  }
  const tiers = await lockTiers(tx, tierIds)
  const now = new Date()
  const history = await tx
    .select({
      seatId: seatClaims.seatId,
      tableId: seatClaims.tableId,
      tierId: seatClaims.tierId,
      unit: seatClaims.unit,
      kind: seatClaims.kind,
      releasedAt: seatClaims.releasedAt,
      createdAt: seatClaims.createdAt,
    })
    .from(seatClaims)
    .where(eq(seatClaims.orderId, args.orderId))
    .orderBy(asc(seatClaims.createdAt))

  const active = history.filter((h) => h.releasedAt === null)
  if (active.length === args.expectedSeats) {
    const converted = await tx
      .update(seatClaims)
      .set({ kind: 'booked', expiresAt: null })
      .where(
        and(
          eq(seatClaims.orderId, args.orderId),
          eq(seatClaims.kind, 'hold'),
          isNull(seatClaims.releasedAt)
        )
      )
      .returning({ id: seatClaims.id })
    const booked = await loadOrderSeats(tx, args.orderId)
    if (booked.length !== args.expectedSeats) {
      throw new InventoryError(
        'INVENTORY_INTEGRITY_ERROR',
        `Order ${args.orderId} paid for ${args.expectedSeats} seats but holds ${booked.length}.`
      )
    }
    if (converted.length > 0) {
      await logInventory(tx, {
        eventId: args.eventId,
        tierId: tierIds[0] ?? null,
        orderId: args.orderId,
        action: 'booking_confirmed',
        actor: args.actor,
        detail: { seats: booked.length },
      })
    }
    return booked
  }

  // Late payment: some or all of the seats went back on sale. Take them
  // again if they're still free, all or nothing.
  for (const tierId of tierIds) await releaseLapsedHolds(tx, tierId, now)
  const stillActive = new Set(
    (
      await tx
        .select({ seatId: seatClaims.seatId })
        .from(seatClaims)
        .where(
          and(
            eq(seatClaims.orderId, args.orderId),
            isNull(seatClaims.releasedAt)
          )
        )
    ).map((r) => r.seatId)
  )

  // The seats the order last had, one entry per seat (the latest claim).
  const lastBySeat = new Map<string, (typeof history)[number]>()
  for (const h of history) lastBySeat.set(h.seatId, h)
  const missing = [...lastBySeat.values()].filter(
    (h) => !stillActive.has(h.seatId)
  )

  const reclaim: { seat: PickedSeat; tierId: string; unit: SeatClaimUnit }[] =
    []
  const tierById = new Map(tiers.map((t) => [t.id, t]))
  for (const tierId of tierIds) {
    const tier = tierById.get(tierId)
    if (!tier) {
      throw new InventoryError(
        'INVENTORY_UNAVAILABLE',
        'This ticket tier no longer exists.'
      )
    }
    const missingHere = missing.filter((m) => m.tierId === tierId)
    if (missingHere.length === 0) continue
    const open = await loadOpenTables(tx, tierId, null)
    const tableById = new Map(open.map((t) => [t.id, t]))

    // Whole tables: the same tables, every seat free (or still ours).
    const tableIds = [
      ...new Set(
        missingHere.filter((m) => m.unit === 'table').map((m) => m.tableId)
      ),
    ]
    for (const tableId of tableIds) {
      const t = tableById.get(tableId)
      const freeIds = new Set(t?.freeSeats.map((s) => s.id) ?? [])
      const seatsWanted = missingHere.filter(
        (m) => m.unit === 'table' && m.tableId === tableId
      )
      if (!t || !t.onSale || seatsWanted.some((m) => !freeIds.has(m.seatId))) {
        throw new InventoryError(
          'INVENTORY_UNAVAILABLE',
          `${t ? `Table ${t.label}` : 'The table'} went back on sale after the hold lapsed and is no longer free.`
        )
      }
      for (const m of seatsWanted) {
        const seat = t.freeSeats.find((s) => s.id === m.seatId)!
        reclaim.push({
          tierId,
          unit: 'table',
          seat: {
            seatId: seat.id,
            seatNumber: seat.number,
            seatLabel: seat.label,
            tableId: t.id,
            tableLabel: t.label,
            tablePosition: t.position,
          },
        })
      }
    }

    // Single seats: the same seats where free, otherwise assigned afresh.
    const singles = missingHere.filter((m) => m.unit !== 'table')
    if (singles.length > 0) {
      let replacements = 0
      const used = new Set<string>()
      for (const m of singles) {
        const t = tableById.get(m.tableId)
        const seat = t?.onSale
          ? t.freeSeats.find((s) => s.id === m.seatId)
          : undefined
        if (t && seat) {
          used.add(seat.id)
          reclaim.push({
            tierId,
            unit: 'seat',
            seat: {
              seatId: seat.id,
              seatNumber: seat.number,
              seatLabel: seat.label,
              tableId: t.id,
              tableLabel: t.label,
              tablePosition: t.position,
            },
          })
        } else {
          replacements += 1
        }
      }
      if (replacements > 0) {
        if (!tier.bookingMode || !sellsSeats(tier.bookingMode)) {
          throw new InventoryError(
            'INVENTORY_UNAVAILABLE',
            'The seats were released after the hold lapsed and single seats are no longer sold.'
          )
        }
        const assignable: AssignableTable[] = open
          .filter((t) => t.onSale)
          .map((t) => ({
            id: t.id,
            position: t.position,
            capacity: t.capacity,
            freeSeats: t.freeSeats
              .filter((s) => !used.has(s.id))
              .map((s) => ({ id: s.id, number: s.number })),
          }))
        const assigned = assignSeats(assignable, replacements)
        if (!assigned) {
          throw new InventoryError(
            'INVENTORY_UNAVAILABLE',
            'The seats were released after the hold lapsed and there aren’t enough free seats left.'
          )
        }
        for (const a of assigned) {
          const t = tableById.get(a.tableId)!
          const seat = t.freeSeats.find((s) => s.id === a.seatId)!
          reclaim.push({
            tierId,
            unit: 'seat',
            seat: {
              seatId: seat.id,
              seatNumber: seat.number,
              seatLabel: seat.label,
              tableId: t.id,
              tableLabel: t.label,
              tablePosition: t.position,
            },
          })
        }
      }
    }
  }

  for (const tierId of tierIds) {
    for (const unit of ['seat', 'table'] as const) {
      const seats = reclaim
        .filter((r) => r.tierId === tierId && r.unit === unit)
        .map((r) => r.seat)
      await claimSeats(tx, {
        eventId: args.eventId,
        tierId,
        orderId: args.orderId,
        seats,
        unit,
        kind: 'booked',
        expiresAt: null,
      })
    }
  }
  // Whatever the order still held becomes booked with the rest.
  await tx
    .update(seatClaims)
    .set({ kind: 'booked', expiresAt: null })
    .where(
      and(
        eq(seatClaims.orderId, args.orderId),
        eq(seatClaims.kind, 'hold'),
        isNull(seatClaims.releasedAt)
      )
    )

  const booked = await loadOrderSeats(tx, args.orderId)
  if (booked.length !== args.expectedSeats) {
    throw new InventoryError(
      'INVENTORY_UNAVAILABLE',
      `Only ${booked.length} of the ${args.expectedSeats} seats paid for could be taken again.`
    )
  }
  await logInventory(tx, {
    eventId: args.eventId,
    tierId: tierIds[0] ?? null,
    orderId: args.orderId,
    action: 'booking_reclaimed',
    actor: args.actor,
    detail: {
      seats: booked.length,
      retaken: reclaim.length,
      labels: reclaim.map((r) => r.seat.seatLabel),
    },
  })
  return booked
}

/**
 * Releases an unpaid order's held seats: the buyer gave up, every payment
 * attempt failed, or the charge was rejected. Idempotent; returns how many
 * seats it released.
 */
export async function releaseOrderHolds(
  tx: DbTransaction,
  args: {
    orderId: string
    reason: Extract<
      SeatClaimReleaseReason,
      'cancelled' | 'payment_failed' | 'expired'
    >
    actor: InventoryActor
  }
): Promise<number> {
  const held = await tx
    .selectDistinct({ tierId: seatClaims.tierId })
    .from(seatClaims)
    .where(
      and(
        eq(seatClaims.orderId, args.orderId),
        eq(seatClaims.kind, 'hold'),
        isNull(seatClaims.releasedAt)
      )
    )
  if (held.length === 0) return 0
  await lockTiers(
    tx,
    held.map((h) => h.tierId)
  )
  const released = await tx
    .update(seatClaims)
    .set({ releasedAt: new Date(), releaseReason: args.reason })
    .where(
      and(
        eq(seatClaims.orderId, args.orderId),
        eq(seatClaims.kind, 'hold'),
        isNull(seatClaims.releasedAt)
      )
    )
    .returning({
      orderId: seatClaims.orderId,
      eventId: seatClaims.eventId,
      tierId: seatClaims.tierId,
    })
  for (const tierId of new Set(released.map((r) => r.tierId))) {
    await logReleases(
      tx,
      released.filter((r) => r.tierId === tierId),
      tierId,
      args.reason,
      args.actor
    )
  }
  return released.length
}

// ─── Organizer controls ────────────────────────────────────────────────────

/** Takes a whole table off sale, or puts it back (TC-016). */
export async function setTableBlocked(
  tx: DbTransaction,
  args: { tableId: string; blocked: boolean; actor: InventoryActor }
): Promise<{ changed: boolean; label: string }> {
  const [table] = await tx
    .select()
    .from(eventTables)
    .where(eq(eventTables.id, args.tableId))
    .limit(1)
  if (!table) {
    throw new InventoryError('TABLE_NOT_FOUND', 'That table doesn’t exist.')
  }
  await lockTiers(tx, [table.tierId])
  const status = args.blocked ? 'blocked' : 'active'
  const [updated] = await tx
    .update(eventTables)
    .set({ status, updatedAt: new Date() })
    .where(
      and(eq(eventTables.id, table.id), sql`${eventTables.status} <> ${status}`)
    )
    .returning({ id: eventTables.id })
  if (updated) {
    await logInventory(tx, {
      eventId: table.eventId,
      tierId: table.tierId,
      tableId: table.id,
      action: args.blocked ? 'table_blocked' : 'table_unblocked',
      actor: args.actor,
      detail: { label: table.label },
    })
  }
  return { changed: Boolean(updated), label: table.label }
}

/**
 * Takes one free seat off sale (a 'blocked' claim), or puts a blocked seat
 * back. A seat someone holds or has booked can't be blocked.
 */
export async function setSeatBlocked(
  tx: DbTransaction,
  args: {
    seatId: string
    blocked: boolean
    note?: string
    actor: InventoryActor
  }
): Promise<{ changed: boolean; label: string }> {
  const [seat] = await tx
    .select()
    .from(eventSeats)
    .where(eq(eventSeats.id, args.seatId))
    .limit(1)
  if (!seat) {
    throw new InventoryError('TABLE_NOT_FOUND', 'That seat doesn’t exist.')
  }
  await lockTiers(tx, [seat.tierId])
  await releaseLapsedHolds(tx, seat.tierId)
  const [claim] = await tx
    .select({ id: seatClaims.id, kind: seatClaims.kind })
    .from(seatClaims)
    .where(and(eq(seatClaims.seatId, seat.id), isNull(seatClaims.releasedAt)))
    .limit(1)

  if (args.blocked) {
    if (claim?.kind === 'blocked') return { changed: false, label: seat.label }
    if (claim) {
      throw new InventoryError(
        'INVENTORY_UNAVAILABLE',
        `Seat ${seat.label} is ${claim.kind === 'hold' ? 'held by a buyer checking out' : 'booked'}, so it can’t be blocked.`
      )
    }
    await tx.insert(seatClaims).values({
      id: newId('scl'),
      seatId: seat.id,
      tableId: seat.tableId,
      tierId: seat.tierId,
      eventId: seat.eventId,
      kind: 'blocked',
      note: (args.note ?? '').slice(0, 300),
      createdBy: args.actor.id ?? null,
    })
  } else {
    if (claim?.kind !== 'blocked') return { changed: false, label: seat.label }
    await tx
      .update(seatClaims)
      .set({ releasedAt: new Date(), releaseReason: 'unblocked' })
      .where(eq(seatClaims.id, claim.id))
  }
  await logInventory(tx, {
    eventId: seat.eventId,
    tierId: seat.tierId,
    tableId: seat.tableId,
    seatId: seat.id,
    action: args.blocked ? 'seat_blocked' : 'seat_unblocked',
    actor: args.actor,
    detail: { label: seat.label, note: args.note ?? '' },
  })
  return { changed: true, label: seat.label }
}

/**
 * Allocates tables to a sales channel, or back to Ticketeur (channelId
 * null). A table belongs to one channel at a time, so allocations can't
 * overlap; moving one is refused while any of its seats is held or booked
 * (TC-019). Blocked seats move with the table.
 */
export async function allocateTables(
  tx: DbTransaction,
  args: {
    eventId: string
    tableIds: string[]
    channelId: string | null
    actor: InventoryActor
  }
): Promise<number> {
  const ids = [...new Set(args.tableIds)]
  if (ids.length === 0) return 0
  const tables = await tx
    .select()
    .from(eventTables)
    .where(
      and(eq(eventTables.eventId, args.eventId), inArray(eventTables.id, ids))
    )
  if (tables.length !== ids.length) {
    throw new InventoryError(
      'TABLE_NOT_FOUND',
      'One of those tables doesn’t exist.'
    )
  }
  const tierIds = [...new Set(tables.map((t) => t.tierId))]
  await lockTiers(tx, tierIds)
  for (const tierId of tierIds) await releaseLapsedHolds(tx, tierId)

  const busy = await tx
    .selectDistinct({ tableId: seatClaims.tableId })
    .from(seatClaims)
    .where(
      and(
        inArray(seatClaims.tableId, ids),
        isNull(seatClaims.releasedAt),
        inArray(seatClaims.kind, ['hold', 'booked'])
      )
    )
  if (busy.length > 0) {
    const labels = tables
      .filter((t) => busy.some((b) => b.tableId === t.id))
      .map((t) => t.label)
    throw new InventoryError(
      'ALLOCATION_CONFLICT',
      `${labels.join(', ')} ${labels.length === 1 ? 'has' : 'have'} seats held or booked, so ${labels.length === 1 ? 'it' : 'they'} can’t move to another channel.`
    )
  }

  const moving = tables.filter((t) => t.channelId !== args.channelId)
  if (moving.length === 0) return 0
  await tx
    .update(eventTables)
    .set({ channelId: args.channelId, updatedAt: new Date() })
    .where(
      inArray(
        eventTables.id,
        moving.map((t) => t.id)
      )
    )
  await logInventory(tx, {
    eventId: args.eventId,
    action: 'tables_allocated',
    actor: args.actor,
    detail: {
      channelId: args.channelId,
      tables: moving.map((t) => ({ label: t.label, from: t.channelId })),
    },
  })
  return moving.length
}

/**
 * Cancels a paid booking's seats (an admin's decision, section 16). Revokes
 * every pass on the order, releases its booked seats and takes them off the
 * tier's sold count. A seat whose guest had already checked in is not put
 * back on sale: it gets a block instead, for the organizer to release.
 * Call holding the order row lock. Returns what changed.
 */
export async function cancelOrderSeats(
  tx: DbTransaction,
  args: {
    orderId: string
    eventId: string
    checkedInSeatIds: string[]
    actor: InventoryActor
  }
): Promise<{ released: number; blocked: number; labels: string[] }> {
  const booked = await loadOrderSeats(tx, args.orderId)
  if (booked.length === 0) return { released: 0, blocked: 0, labels: [] }
  const tierIds = [...new Set(booked.map((b) => b.tierId))]
  await lockTiers(tx, tierIds)
  const now = new Date()
  await tx
    .update(seatClaims)
    .set({ releasedAt: now, releaseReason: 'booking_cancelled' })
    .where(
      and(
        eq(seatClaims.orderId, args.orderId),
        eq(seatClaims.kind, 'booked'),
        isNull(seatClaims.releasedAt)
      )
    )

  const checkedIn = new Set(args.checkedInSeatIds)
  const toBlock = booked.filter((b) => checkedIn.has(b.seatId))
  if (toBlock.length > 0) {
    await tx.insert(seatClaims).values(
      toBlock.map((b) => ({
        id: newId('scl'),
        seatId: b.seatId,
        tableId: b.tableId,
        tierId: b.tierId,
        eventId: args.eventId,
        kind: 'blocked' as const,
        note: 'Guest had checked in when the booking was cancelled.',
        createdBy: args.actor.id ?? null,
      }))
    )
  }
  for (const tierId of tierIds) {
    const n = booked.filter((b) => b.tierId === tierId).length
    await tx
      .update(ticketTiers)
      .set({ sold: sql`greatest(${ticketTiers.sold} - ${n}, 0)` })
      .where(eq(ticketTiers.id, tierId))
  }
  await logInventory(tx, {
    eventId: args.eventId,
    tierId: tierIds[0] ?? null,
    orderId: args.orderId,
    action: 'booking_cancelled',
    actor: args.actor,
    detail: {
      seats: booked.length,
      keptBlocked: toBlock.map((b) => b.seatLabel),
      labels: booked.map((b) => b.seatLabel),
    },
  })
  return {
    released: booked.length - toBlock.length,
    blocked: toBlock.length,
    labels: booked.map((b) => b.seatLabel),
  }
}
