import { z } from 'zod'
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  or,
  sql,
} from 'drizzle-orm'
import { TRPCError } from '@trpc/server'

import { events, orderItems, orders, tickets, user } from '@ticketur/db'

import { adminProcedure, createTRPCRouter } from '../../trpc'
import { PAID, tierSummarySql } from '../../lib/predicates'
import { recordDiscrepancyOrThrow } from '../../lib/payment-discrepancies'
import { cancelOrderSeats, loadOrderSeats } from '../../lib/seating/inventory'

const SORT_FIELDS = ['date', 'amount', 'fee'] as const
const DIR_VALUES = ['asc', 'desc'] as const

const listSchema = z.object({
  q: z.string().default(''),
  sort: z.enum(SORT_FIELDS).default('date'),
  dir: z.enum(DIR_VALUES).default('desc'),
  page: z.number().int().positive().default(1),
  pageSize: z.number().int().positive().max(100).default(10),
})

function makeReference(id: string) {
  return `TXN-${id.slice(0, 8).toUpperCase()}`
}

export const adminTransactionsRouter = createTRPCRouter({
  stats: adminProcedure.query(async ({ ctx }) => {
    const [row] = await ctx.db
      .select({
        totalRevenue:
          sql<number>`coalesce(sum(${orders.totalMinor}), 0)`.mapWith(Number),
        totalFees: sql<number>`coalesce(sum(${orders.feeMinor}), 0)`.mapWith(
          Number
        ),
      })
      .from(orders)
      .where(PAID)

    return {
      totalRevenue: Number(row?.totalRevenue ?? 0),
      totalFees: Number(row?.totalFees ?? 0),
    }
  }),

  list: adminProcedure.input(listSchema).query(async ({ ctx, input }) => {
    const { q, sort, dir, page, pageSize } = input

    const filters = [PAID]
    if (q.trim().length > 0) {
      const needle = `%${q.trim()}%`
      filters.push(
        or(
          ilike(orders.buyerName, needle),
          ilike(orders.buyerEmail, needle),
          ilike(events.title, needle),
          ilike(orders.flwTxRef, needle)
        )!
      )
    }
    const where = and(...filters)

    const orderBy = (() => {
      const col =
        sort === 'amount'
          ? orders.totalMinor
          : sort === 'fee'
            ? orders.feeMinor
            : orders.paidAt
      return dir === 'asc' ? asc(col) : desc(col)
    })()

    const [rows, totalRow] = await Promise.all([
      ctx.db
        .select({
          id: orders.id,
          createdAt: orders.createdAt,
          paidAt: orders.paidAt,
          quantity: orders.quantity,
          totalMinor: orders.totalMinor,
          feeMinor: orders.feeMinor,
          buyerName: orders.buyerName,
          buyerEmail: orders.buyerEmail,
          eventTitle: events.title,
          tierSummary: tierSummarySql,
          buyerImage: user.image,
        })
        .from(orders)
        .innerJoin(events, eq(orders.eventId, events.id))
        .leftJoin(user, eq(orders.buyerId, user.id))
        .where(where)
        .orderBy(orderBy)
        .limit(pageSize)
        .offset((page - 1) * pageSize),
      ctx.db
        .select({ value: count(orders.id) })
        .from(orders)
        .innerJoin(events, eq(orders.eventId, events.id))
        .where(where),
    ])

    const total = Number(totalRow[0]?.value ?? 0)

    return {
      rows: rows.map((r) => ({
        id: r.id,
        reference: makeReference(r.id),
        attendeeName: r.buyerName || 'Guest',
        attendeeEmail: r.buyerEmail,
        attendeeAvatarUrl: r.buyerImage ?? null,
        eventName: r.eventTitle,
        tier: r.tierSummary,
        qty: r.quantity,
        amount: r.totalMinor,
        fee: r.feeMinor,
        date: (r.paidAt ?? r.createdAt).toISOString(),
      })),
      total,
    }
  }),

  byId: adminProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select({
          id: orders.id,
          createdAt: orders.createdAt,
          paidAt: orders.paidAt,
          quantity: orders.quantity,
          subtotalMinor: orders.subtotalMinor,
          totalMinor: orders.totalMinor,
          feeMinor: orders.feeMinor,
          buyerName: orders.buyerName,
          buyerEmail: orders.buyerEmail,
          buyerImage: user.image,
          status: orders.status,
          eventTitle: events.title,
          eventDate: events.eventDate,
          endDate: events.endDate,
          eventTime: events.eventTime,
          eventLocation: events.location,
        })
        .from(orders)
        .innerJoin(events, eq(orders.eventId, events.id))
        .leftJoin(user, eq(orders.buyerId, user.id))
        // Not only paid orders: a booking an admin just cancelled must still
        // open (its status shows why it left the paid list).
        .where(
          and(
            eq(orders.id, input.id),
            inArray(orders.status, ['paid', 'cancelled', 'refunded'])
          )
        )
        .limit(1)

      if (!row) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Transaction not found',
        })
      }

      // Per-tier breakdown for the order.
      const itemRows = await ctx.db
        .select({
          tierName: orderItems.tierName,
          unitPriceMinor: orderItems.unitPriceMinor,
          quantity: orderItems.quantity,
          unit: orderItems.unit,
        })
        .from(orderItems)
        .where(eq(orderItems.orderId, input.id))
        .orderBy(asc(orderItems.unitPriceMinor))

      // A table or seat booking: its seats, by table. An admin can cancel
      // such a booking (cancelSeatBooking).
      const seats = await loadOrderSeats(ctx.db, input.id)

      const paidAt = row.paidAt ?? row.createdAt

      return {
        id: row.id,
        reference: makeReference(row.id),
        date: paidAt.toISOString(),
        amount: row.totalMinor,
        fee: row.feeMinor,
        subtotal: row.subtotalMinor,
        // Flutterwave doesn't get persisted yet; default for now.
        paymentMethod: 'Card' as const,
        attendee: {
          name: row.buyerName || 'Guest',
          email: row.buyerEmail,
          avatarUrl: row.buyerImage ?? null,
        },
        event: {
          name: row.eventTitle,
          date: row.eventDate,
          endDate: row.endDate,
          time: row.eventTime,
          location: row.eventLocation,
        },
        totalQty: row.quantity,
        seats: seats.map((st) => ({
          label: st.seatLabel,
          tableLabel: st.tableLabel,
          unit: st.unit,
        })),
        status: row.status,
        canCancelSeats: row.status === 'paid' && seats.length > 0,
        items: itemRows.map((it) => ({
          tier: it.tierName,
          qty: it.quantity,
          unit: it.unit,
          unitAmount: it.unitPriceMinor,
          amount: it.unitPriceMinor * it.quantity,
        })),
      }
    }),

  // Cancels a paid table or seat booking (section 16). Only an admin can:
  // the refund is made by hand in Flutterwave, so this puts it on Refunds
  // Owed for whoever issues it. Every pass on the order is revoked and its
  // seats go back on sale, except a seat whose guest had already checked in,
  // which is blocked instead for the organizer to release. The order leaves
  // the organizer's earnings; if they had already withdrawn it, their
  // balance goes negative until it is made up.
  cancelSeatBooking: adminProcedure
    .input(
      z.object({
        id: z.string().min(1),
        note: z.string().trim().max(500).default(''),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const admin = ctx.session.user
      return ctx.db.transaction(async (tx) => {
        const [order] = await tx
          .select()
          .from(orders)
          .where(eq(orders.id, input.id))
          .for('update')
          .limit(1)
        if (!order) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' })
        }
        if (order.status !== 'paid' || order.type !== 'ticket') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Only a paid booking can be cancelled.',
          })
        }
        const passes = await tx
          .select({
            seatId: tickets.seatId,
            checkedIn: tickets.checkedIn,
          })
          .from(tickets)
          .where(and(eq(tickets.orderId, order.id), isNull(tickets.revokedAt)))
        if (!passes.some((p) => p.seatId)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'This order has no seats. Only table and seat bookings can be cancelled here.',
          })
        }

        const result = await cancelOrderSeats(tx, {
          orderId: order.id,
          eventId: order.eventId,
          checkedInSeatIds: passes
            .filter((p) => p.checkedIn && p.seatId)
            .map((p) => p.seatId!),
          actor: { type: 'admin', id: admin.id, name: admin.name },
        })
        const now = new Date()
        await tx
          .update(tickets)
          .set({ revokedAt: now })
          .where(and(eq(tickets.orderId, order.id), isNull(tickets.revokedAt)))
        await tx
          .update(orders)
          .set({ status: 'cancelled' })
          .where(eq(orders.id, order.id))

        // The money goes back by hand: on Refunds Owed until someone records
        // the refund. A free booking, or a sale recorded from another
        // channel, took no money here and owes none.
        let refundOwed = false
        if (order.totalMinor > 0 && order.flwTransactionId) {
          await recordDiscrepancyOrThrow(tx, {
            kind: 'booking_cancelled',
            orderId: order.id,
            orderType: order.type,
            eventId: order.eventId,
            buyerEmail: order.buyerEmail,
            buyerName: order.buyerName,
            flwTxRef: order.flwTxRef,
            flwTransactionId: order.flwTransactionId,
            expectedMinor: order.totalMinor,
            paidMinor: order.totalMinor,
            paidCurrency: 'NGN',
            owedMinor: order.totalMinor,
            reason: 'booking_cancelled',
            detail:
              `Cancelled by ${admin.name}${input.note ? `: ${input.note}` : ''}. ${result.labels.length} seat${result.labels.length === 1 ? '' : 's'} (${result.labels.slice(0, 12).join(', ')}${result.labels.length > 12 ? ', …' : ''}).`.slice(
                0,
                500
              ),
          })
          refundOwed = true
        }
        return {
          released: result.released,
          keptBlocked: result.blocked,
          refundOwed,
        }
      })
    }),
})
