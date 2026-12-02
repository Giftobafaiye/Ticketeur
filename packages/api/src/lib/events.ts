import { TRPCError } from '@trpc/server'
import { asc, eq, inArray } from 'drizzle-orm'

import {
  db,
  events,
  ticketTiers,
  type EventPendingChanges,
  type EventTierInput,
} from '@ticketur/db'
import {
  enqueueAdminPostponedNotices,
  enqueuePostponementNotices,
  hasPaidTicketOrders,
  postponementBatchKey,
} from '@ticketur/db/notices'

import { newId } from './ids'
import { tableTierColumns } from './seating/config'
import { asTRPCError } from './seating/errors'
import {
  createTierInventory,
  reshapeTierInventory,
  SYSTEM_ACTOR,
  tierEditProblem,
  tierHasClaims,
  type InventoryActor,
} from './seating/inventory'

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

type ExistingTier = {
  id: string
  name: string
  sold: number
  kind: string
}

const isTableTier = (t: EventTierInput) =>
  t.kind === 'table' && Boolean(t.table)

// What a payload tier will hold: tickets, or every seat at its tables.
function payloadQuantity(t: EventTierInput): number {
  return isTableTier(t) && t.table
    ? t.table.tableCount * t.table.seatsPerTable
    : t.quantity
}

// Sold-ticket guardrails, shared by the submit-time pre-check and the
// authoritative apply. A tier that has sold tickets can't be removed, a
// tier's capacity can't drop below what's already been sold, and a tier
// can't change between counted tickets and tables. Throws BAD_REQUEST with a
// friendly message; returns cleanly when the edit is safe. Table tiers get
// further checks against their seats (tierEditProblem / reshapeTierInventory).
function assertTierSoldConstraints(
  existing: ExistingTier[],
  payloadTiers: EventPendingChanges['tiers']
) {
  const existingById = new Map(existing.map((t) => [t.id, t]))
  const keptIds = new Set(
    payloadTiers
      .map((t) => t.id)
      .filter((id): id is string => Boolean(id) && existingById.has(id!))
  )
  for (const t of existing) {
    if (!keptIds.has(t.id) && t.sold > 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot remove "${t.name}" — it already has ${t.sold} ticket(s) sold.`,
      })
    }
  }
  for (const t of payloadTiers) {
    const current = t.id ? existingById.get(t.id) : undefined
    if (!current) continue
    const kind = isTableTier(t) ? 'table' : 'general'
    if (current.kind !== kind) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `"${current.name}" can't switch between tickets and tables. Add a new tier instead.`,
      })
    }
    if (payloadQuantity(t) < current.sold) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `"${t.name}" already has ${current.sold} sold; quantity can't be lower.`,
      })
    }
  }
}

// Read-only pre-check (no lock) so an organizer gets immediate feedback at
// submit time before an edit is queued for approval. The apply below re-checks
// authoritatively.
export async function assertEventEditAllowed(
  eventId: string,
  payload: EventPendingChanges
) {
  const existing = await db
    .select()
    .from(ticketTiers)
    .where(eq(ticketTiers.eventId, eventId))
  assertTierSoldConstraints(existing, payload.tiers)

  const payloadById = new Map(
    payload.tiers.filter((t) => t.id).map((t) => [t.id!, t])
  )
  for (const before of existing) {
    if (before.kind !== 'table') continue
    const after = payloadById.get(before.id)
    const problem = await tierEditProblem(
      db,
      before,
      after && isTableTier(after) ? after.table! : null
    )
    if (problem) throw new TRPCError({ code: 'BAD_REQUEST', message: problem })
  }
}

// Apply an edit payload to the live event and reconcile its tiers, inside a
// transaction. Shared by the direct-edit path (draft/in-review events) and the
// admin-approval path (a pending edit on a live event). Reads tiers with a row
// lock and re-validates sold counts, so a purchase landing mid-approval can't
// slip past. Tiers are matched by id; anything without a known id is new.
//
// Table tiers get their tables and seats created, added to or trimmed here,
// in the same transaction (FR-02), and a change that would touch a seat
// someone holds, has booked or blocked is refused (TC-017).
export async function applyEventEdit(
  tx: DbTransaction,
  eventId: string,
  payload: EventPendingChanges,
  actor: InventoryActor = SYSTEM_ACTOR
) {
  try {
    await applyEventEditUnwrapped(tx, eventId, payload, actor)
  } catch (err) {
    throw asTRPCError(err)
  }
}

async function applyEventEditUnwrapped(
  tx: DbTransaction,
  eventId: string,
  payload: EventPendingChanges,
  actor: InventoryActor
) {
  // In id order: the same order every seat checkout locks tiers in.
  const existingTiers = await tx
    .select()
    .from(ticketTiers)
    .where(eq(ticketTiers.eventId, eventId))
    .orderBy(asc(ticketTiers.id))
    .for('update')

  assertTierSoldConstraints(existingTiers, payload.tiers)

  const existingById = new Map(existingTiers.map((t) => [t.id, t]))
  const keptIds = new Set(
    payload.tiers
      .map((t) => t.id)
      .filter((id): id is string => Boolean(id) && existingById.has(id!))
  )

  // An edit that moves a live event to a later date after tickets have sold
  // is a postponement: it is recorded as one, and its ticket holders and the
  // admins are told, exactly as with the Postpone action. The caller sends
  // the queued emails after commit.
  const [current] = await tx
    .select({
      status: events.status,
      eventDate: events.eventDate,
      postponedFromDate: events.postponedFromDate,
    })
    .from(events)
    .where(eq(events.id, eventId))
    .for('update')
    .limit(1)
  const postponedAt = new Date()
  const postpones =
    current?.status === 'upcoming' &&
    current.eventDate !== null &&
    Boolean(payload.date) &&
    payload.date > current.eventDate &&
    (await hasPaidTicketOrders(tx, eventId))

  await tx
    .update(events)
    .set({
      title: payload.title,
      description: payload.description,
      eventDate: payload.date,
      endDate:
        payload.endDate && payload.endDate !== payload.date
          ? payload.endDate
          : null,
      eventTime: payload.time,
      location: payload.location,
      // An edit that doesn't carry a category (queued before they existed, or
      // a caller that omits it) leaves the event's category alone.
      ...(payload.category !== undefined && { category: payload.category }),
      bannerUrl: payload.bannerUrl ?? null,
      features: payload.features,
      ...(postpones && current
        ? {
            postponedAt,
            postponedFromDate: current.postponedFromDate ?? current.eventDate,
          }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(events.id, eventId))

  if (postpones) {
    const batchKey = postponementBatchKey(eventId, postponedAt)
    await enqueuePostponementNotices(tx, { eventId, batchKey })
    await enqueueAdminPostponedNotices(tx, { eventId, batchKey })
  }

  const removed = existingTiers.filter((t) => !keptIds.has(t.id))
  for (const tier of removed) {
    if (tier.kind === 'table' && (await tierHasClaims(tx, tier.id))) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `“${tier.name}” has seats held, booked or blocked, so it can’t be removed.`,
      })
    }
  }
  if (removed.length > 0) {
    await tx.delete(ticketTiers).where(
      inArray(
        ticketTiers.id,
        removed.map((t) => t.id)
      )
    )
  }

  for (const [idx, tier] of payload.tiers.entries()) {
    const before = tier.id ? existingById.get(tier.id) : undefined
    if (before) {
      if (isTableTier(tier)) {
        await tx
          .update(ticketTiers)
          .set({
            name: tier.name,
            sortOrder: idx,
            ...tableTierColumns(tier.table!, tier.priceMinor),
          })
          .where(eq(ticketTiers.id, before.id))
        await reshapeTierInventory(tx, {
          eventId,
          before,
          config: tier.table!,
          actor,
        })
      } else {
        await tx
          .update(ticketTiers)
          .set({
            name: tier.name,
            quantity: tier.quantity,
            priceMinor: tier.priceMinor,
            sortOrder: idx,
          })
          .where(eq(ticketTiers.id, before.id))
      }
      continue
    }

    const id = newId('tier')
    if (isTableTier(tier)) {
      await tx.insert(ticketTiers).values({
        id,
        eventId,
        name: tier.name,
        sortOrder: idx,
        ...tableTierColumns(tier.table!, tier.priceMinor),
      })
      await createTierInventory(tx, {
        eventId,
        tierId: id,
        config: tier.table!,
        actor,
      })
    } else {
      await tx.insert(ticketTiers).values({
        id,
        eventId,
        name: tier.name,
        quantity: tier.quantity,
        priceMinor: tier.priceMinor,
        sortOrder: idx,
      })
    }
  }
}
