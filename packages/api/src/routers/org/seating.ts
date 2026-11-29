import { TRPCError } from '@trpc/server'
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'

import {
  eventSalesChannels,
  eventSeats,
  events,
  eventTables,
  inventoryEvents,
  orders,
  ticketTiers,
  type Database,
} from '@ticketur/db'

import { createTRPCRouter, organizerProcedure } from '../../trpc'
import { newId } from '../../lib/ids'
import { tablePricing } from '../../lib/seating/config'
import { asTRPCError } from '../../lib/seating/errors'
import {
  allocateTables,
  loadTierTables,
  setSeatBlocked,
  setTableBlocked,
  type InventoryActor,
} from '../../lib/seating/inventory'
import {
  countSeats,
  seatStatus,
  tableStatus,
  type TableStatus,
} from '../../lib/seating/status'

// The organizer's seating page: every table and seat of an event's table
// tiers with its status, and the controls the PRD gives an organizer —
// blocking tables and seats, and allocating tables to other sales channels.
// Buyers' holds and bookings are made by checkout, never here.

type Session = {
  user: { id: string; name: string; role?: string | null }
}

function actorFor(session: Session): InventoryActor {
  return {
    type: session.user.role === 'admin' ? 'admin' : 'organizer',
    id: session.user.id,
    name: session.user.name,
  }
}

// The event, if the caller manages it (its organizer, or an admin).
async function managedEvent(db: Database, session: Session, eventId: string) {
  const [ev] = await db
    .select({
      id: events.id,
      organizerId: events.organizerId,
      title: events.title,
      slug: events.slug,
      status: events.status,
    })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1)
  if (!ev) throw new TRPCError({ code: 'NOT_FOUND', message: 'Event not found' })
  if (ev.organizerId !== session.user.id && session.user.role !== 'admin') {
    throw new TRPCError({ code: 'FORBIDDEN' })
  }
  return ev
}

const TABLE_STATUSES: TableStatus[] = [
  'available',
  'partially_occupied',
  'held',
  'booked',
  'unavailable',
  'blocked',
]

export const orgSeatingRouter = createTRPCRouter({
  overview: organizerProcedure
    .input(z.object({ eventId: z.string() }))
    .query(async ({ ctx, input }) => {
      const ev = await managedEvent(ctx.db, ctx.session, input.eventId)
      const tiers = await ctx.db
        .select()
        .from(ticketTiers)
        .where(
          and(eq(ticketTiers.eventId, ev.id), eq(ticketTiers.kind, 'table'))
        )
        .orderBy(asc(ticketTiers.sortOrder))
      const channels = await ctx.db
        .select({ id: eventSalesChannels.id, name: eventSalesChannels.name })
        .from(eventSalesChannels)
        .where(eq(eventSalesChannels.eventId, ev.id))
        .orderBy(asc(eventSalesChannels.createdAt))

      const tables = await loadTierTables(
        ctx.db,
        tiers.map((t) => t.id)
      )
      const now = new Date()

      // Who holds or booked each claimed seat, for the organizer to see.
      const orderIds = [
        ...new Set(
          tables.flatMap((t) =>
            t.seats.map((s) => s.claim?.orderId).filter((id): id is string => !!id)
          )
        ),
      ]
      const orderRows =
        orderIds.length > 0
          ? await ctx.db
              .select({
                id: orders.id,
                buyerName: orders.buyerName,
                buyerEmail: orders.buyerEmail,
                status: orders.status,
                salesChannelId: orders.salesChannelId,
              })
              .from(orders)
              .where(inArray(orders.id, orderIds))
          : []

      const tierViews = tiers.map((tier) => {
        const pricing = tablePricing(tier)
        const tierTables = tables
          .filter((t) => t.tierId === tier.id)
          .map((t) => {
            const seats = t.seats.map((s) => {
              const status = seatStatus(s.claim, t, now)
              return {
                id: s.id,
                number: s.number,
                label: s.label,
                status,
                // Only for seats someone is holding or has booked.
                orderId: status === 'held' || status === 'booked' ? (s.claim?.orderId ?? null) : null,
                unit: status === 'held' || status === 'booked' ? (s.claim?.unit ?? null) : null,
                holdExpiresAt: status === 'held' ? (s.claim?.expiresAt ?? null) : null,
                // A blocked seat's own block (not a blocked table's).
                seatBlocked: s.claim?.kind === 'blocked',
                note: s.claim?.kind === 'blocked' ? (s.claim.note ?? '') : '',
              }
            })
            return {
              id: t.id,
              label: t.label,
              position: t.position,
              capacity: t.capacity,
              blocked: t.status === 'blocked',
              channelId: t.channelId,
              status: tableStatus(t, now),
              counts: countSeats(seats.map((s) => s.status)),
              seats,
            }
          })
        const seatCounts = countSeats(
          tierTables.flatMap((t) => t.seats.map((s) => s.status))
        )
        const tableCounts = Object.fromEntries(
          TABLE_STATUSES.map((s) => [s, tierTables.filter((t) => t.status === s).length])
        ) as Record<TableStatus, number>
        return {
          id: tier.id,
          name: tier.name,
          bookingMode: tier.bookingMode,
          seatsPerTable: tier.seatsPerTable,
          prefix: tier.tablePrefix,
          seatPriceMinor: pricing.seatPriceMinor,
          tablePriceMinor: pricing.tablePriceMinor,
          sold: tier.sold,
          totalSeats: tierTables.reduce((n, t) => n + t.capacity, 0),
          seatCounts,
          tableCounts,
          tables: tierTables,
        }
      })

      return {
        event: { id: ev.id, title: ev.title, slug: ev.slug, status: ev.status },
        channels: channels.map((c) => ({
          ...c,
          tableCount: tables.filter((t) => t.channelId === c.id).length,
        })),
        tiers: tierViews,
        orders: Object.fromEntries(orderRows.map((o) => [o.id, o])),
      }
    }),

  setTableBlocked: organizerProcedure
    .input(z.object({ tableId: z.string(), blocked: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const [table] = await ctx.db
        .select({ eventId: eventTables.eventId })
        .from(eventTables)
        .where(eq(eventTables.id, input.tableId))
        .limit(1)
      if (!table) throw new TRPCError({ code: 'NOT_FOUND', message: 'Table not found' })
      await managedEvent(ctx.db, ctx.session, table.eventId)
      try {
        return await ctx.db.transaction((tx) =>
          setTableBlocked(tx, { ...input, actor: actorFor(ctx.session) })
        )
      } catch (err) {
        throw asTRPCError(err)
      }
    }),

  setSeatBlocked: organizerProcedure
    .input(
      z.object({
        seatId: z.string(),
        blocked: z.boolean(),
        note: z.string().trim().max(300).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const [seat] = await ctx.db
        .select({ eventId: eventSeats.eventId })
        .from(eventSeats)
        .where(eq(eventSeats.id, input.seatId))
        .limit(1)
      if (!seat) throw new TRPCError({ code: 'NOT_FOUND', message: 'Seat not found' })
      await managedEvent(ctx.db, ctx.session, seat.eventId)
      try {
        return await ctx.db.transaction((tx) =>
          setSeatBlocked(tx, { ...input, actor: actorFor(ctx.session) })
        )
      } catch (err) {
        throw asTRPCError(err)
      }
    }),

  createChannel: organizerProcedure
    .input(
      z.object({ eventId: z.string(), name: z.string().trim().min(1).max(60) })
    )
    .mutation(async ({ ctx, input }) => {
      const ev = await managedEvent(ctx.db, ctx.session, input.eventId)
      if (input.name.toLowerCase() === 'ticketeur') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Ticketeur is where unallocated tables are sold already.',
        })
      }
      const [row] = await ctx.db
        .insert(eventSalesChannels)
        .values({ id: newId('chan'), eventId: ev.id, name: input.name })
        .onConflictDoNothing()
        .returning({ id: eventSalesChannels.id })
      if (!row) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: `There is already a channel called “${input.name}”.`,
        })
      }
      await ctx.db.insert(inventoryEvents).values({
        id: newId('inv'),
        eventId: ev.id,
        action: 'channel_created',
        detail: { channelId: row.id, name: input.name },
        actorType: actorFor(ctx.session).type,
        actorId: ctx.session.user.id,
        actorName: ctx.session.user.name,
      })
      return row
    }),

  deleteChannel: organizerProcedure
    .input(z.object({ channelId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const [channel] = await ctx.db
        .select()
        .from(eventSalesChannels)
        .where(eq(eventSalesChannels.id, input.channelId))
        .limit(1)
      if (!channel) throw new TRPCError({ code: 'NOT_FOUND', message: 'Channel not found' })
      await managedEvent(ctx.db, ctx.session, channel.eventId)
      const [used] = await ctx.db
        .select({ n: sql<number>`count(*)`.mapWith(Number) })
        .from(eventTables)
        .where(eq(eventTables.channelId, channel.id))
      if ((used?.n ?? 0) > 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Move ${used!.n === 1 ? 'its table' : `its ${used!.n} tables`} back to Ticketeur or another channel first.`,
        })
      }
      await ctx.db.transaction(async (tx) => {
        await tx.delete(eventSalesChannels).where(eq(eventSalesChannels.id, channel.id))
        await tx.insert(inventoryEvents).values({
          id: newId('inv'),
          eventId: channel.eventId,
          action: 'channel_deleted',
          detail: { channelId: channel.id, name: channel.name },
          actorType: actorFor(ctx.session).type,
          actorId: ctx.session.user.id,
          actorName: ctx.session.user.name,
        })
      })
      return { ok: true as const }
    }),

  // Allocates tables to a channel, or back to Ticketeur with channelId null.
  allocateTables: organizerProcedure
    .input(
      z.object({
        eventId: z.string(),
        tableIds: z.array(z.string()).min(1).max(500),
        channelId: z.string().nullable(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const ev = await managedEvent(ctx.db, ctx.session, input.eventId)
      if (input.channelId) {
        const [channel] = await ctx.db
          .select({ id: eventSalesChannels.id })
          .from(eventSalesChannels)
          .where(
            and(
              eq(eventSalesChannels.id, input.channelId),
              eq(eventSalesChannels.eventId, ev.id)
            )
          )
          .limit(1)
        if (!channel) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Channel not found' })
        }
      }
      try {
        const moved = await ctx.db.transaction((tx) =>
          allocateTables(tx, {
            eventId: ev.id,
            tableIds: input.tableIds,
            channelId: input.channelId,
            actor: actorFor(ctx.session),
          })
        )
        return { moved }
      } catch (err) {
        throw asTRPCError(err)
      }
    }),

  // The inventory audit trail, newest first.
  activity: organizerProcedure
    .input(
      z.object({
        eventId: z.string(),
        limit: z.number().int().min(1).max(200).default(50),
      })
    )
    .query(async ({ ctx, input }) => {
      const ev = await managedEvent(ctx.db, ctx.session, input.eventId)
      return ctx.db
        .select({
          id: inventoryEvents.id,
          action: inventoryEvents.action,
          detail: inventoryEvents.detail,
          orderId: inventoryEvents.orderId,
          actorType: inventoryEvents.actorType,
          actorName: inventoryEvents.actorName,
          createdAt: inventoryEvents.createdAt,
        })
        .from(inventoryEvents)
        .where(eq(inventoryEvents.eventId, ev.id))
        .orderBy(desc(inventoryEvents.createdAt))
        .limit(input.limit)
    }),
})
