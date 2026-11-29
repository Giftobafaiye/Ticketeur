import { TRPCError } from '@trpc/server'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import { db, events, orderItems, orders, user } from '@ticketur/db'

import { publicProcedure } from '../../trpc'
import { newId } from '../../lib/ids'
import { getBaseUrl } from '../../lib/base-url'
import { createPayment } from '../../lib/flutterwave'
import { calculateFeeMinor } from '../../lib/fees'
import { mintOrderTickets, notifyOrderFulfilled } from '../../lib/orders'
import { PAYMENT_CURRENCY, toFlutterwaveAmount } from '../../lib/payment-amount'
import { getTicketFeeBps } from '../../lib/platform-settings'
import { hasEnded } from '../../lib/predicates'
import {
  HOLD_MINUTES,
  TABLE_LIMITS,
  tablePricing,
} from '../../lib/seating/config'
import { asTRPCError, InventoryError } from '../../lib/seating/errors'
import {
  claimSeats,
  loadOrderSeats,
  lockTiers,
  logInventory,
  pickSeats,
  releaseLapsedHolds,
  releaseOrderHolds,
  type PickedSeat,
} from '../../lib/seating/inventory'
import { claimVoucherRedemption, validateVoucher } from '../../lib/vouchers'

// Buying seats or whole tables of a table tier (FR-04, FR-05, section 12).
//
//   reserveSeats   picks the seats under the tier lock, holds them for
//                  HOLD_MINUTES against a new pending order, and hands the
//                  buyer to Flutterwave. Free orders are booked at once.
//   reservation    what a held order has, for the return page's countdown
//   releaseReservation  the buyer gives the seats up before paying
//
// The server prices everything (the client sends what it wants, never an
// amount) and nothing the page showed is trusted: the seats are re-read
// under the lock.

const seatRequest = z.discriminatedUnion('unit', [
  z.object({
    unit: z.literal('table'),
    tableIds: z.array(z.string()).min(1).max(TABLE_LIMITS.maxTablesPerOrder),
  }),
  z.object({
    unit: z.literal('seat'),
    quantity: z.number().int().min(1).max(TABLE_LIMITS.maxSeatsPerOrder),
  }),
])

const reserveInput = z.object({
  eventId: z.string(),
  tierId: z.string(),
  request: seatRequest,
  buyerName: z.string().trim().min(1, 'Name required'),
  buyerEmail: z.email('Enter a valid email'),
  buyerPhone: z.string().trim().min(7, 'Phone required'),
  voucherCode: z.string().trim().optional(),
  // Made by the buyer's browser for this attempt. The same key again returns
  // the same order (TC-022) instead of holding a second set of seats.
  idempotencyKey: z.string().trim().min(16).max(100),
})

type ReserveResult = {
  orderId: string
  txRef: string | null
  paymentUrl: string | null
  free: boolean
  holdExpiresAt: Date | null
  seats: { label: string; tableLabel: string; seatNumber: number }[]
}

// A unique-index refusal on the given index, as postgres.js reports it
// (drizzle wraps the driver's error in `cause`).
function isUniqueViolation(err: unknown, index: string): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 4; depth++) {
    const pg = e as { code?: string; constraint_name?: string; cause?: unknown }
    if (pg.code === '23505' && pg.constraint_name === index) return true
    e = pg.cause
  }
  return false
}

const seatsOut = (
  seats: { seatLabel: string; tableLabel: string; seatNumber: number }[]
) =>
  seats.map((s) => ({
    label: s.seatLabel,
    tableLabel: s.tableLabel,
    seatNumber: s.seatNumber,
  }))

// What a repeated request gets back: the order its key already made.
async function existingReservation(
  key: string,
  eventId: string
): Promise<ReserveResult | null> {
  const [order] = await db
    .select()
    .from(orders)
    .where(eq(orders.idempotencyKey, key))
    .limit(1)
  if (!order) return null
  if (order.eventId !== eventId) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'That checkout was for a different event. Please start again.',
    })
  }
  const free = order.status === 'paid' && order.totalMinor === 0
  if (!free && order.status === 'pending' && !order.checkoutUrl) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Your checkout is still being set up. Try again in a moment.',
    })
  }
  if (!free && order.status !== 'pending') {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'That checkout has already finished. Please start a new one.',
    })
  }
  const seats = await loadOrderSeats(db, order.id, ['hold', 'booked'])
  return {
    orderId: order.id,
    txRef: order.flwTxRef,
    paymentUrl: order.checkoutUrl,
    free,
    holdExpiresAt: order.holdExpiresAt,
    seats: seatsOut(seats),
  }
}

export const seatCheckoutProcedures = {
  reserveSeats: publicProcedure
    .input(reserveInput)
    .mutation(async ({ ctx, input }): Promise<ReserveResult> => {
      const baseUrl = getBaseUrl()

      const repeat = await existingReservation(
        input.idempotencyKey,
        input.eventId
      )
      if (repeat) return repeat

      const [event] = await ctx.db
        .select({
          id: events.id,
          title: events.title,
          eventDate: events.eventDate,
          endDate: events.endDate,
          status: events.status,
        })
        .from(events)
        .where(eq(events.id, input.eventId))
        .limit(1)
      if (!event) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Event not found' })
      }
      if (event.status !== 'upcoming') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Event is not on sale',
        })
      }
      if (hasEnded(event)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This event has already ended.',
        })
      }

      const feeBps = await getTicketFeeBps(ctx.db)
      const orderId = newId('ord')
      const txRef = `tckt_${orderId}_${Date.now()}`
      const holdExpiresAt = new Date(Date.now() + HOLD_MINUTES * 60_000)

      type Reserved = {
        seats: PickedSeat[]
        totalMinor: number
        tierName: string
        units: number
      }
      let reserved: Reserved
      try {
        reserved = await ctx.db.transaction(async (tx): Promise<Reserved> => {
          // The tier lock: every checkout on this tier waits its turn here,
          // so the seats picked below are still free when they are claimed.
          const [tier] = await lockTiers(tx, [input.tierId])
          if (!tier || tier.eventId !== event.id) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'That ticket tier is unavailable.',
            })
          }
          if (tier.kind !== 'table') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: `${tier.name} isn’t sold by table or seat.`,
            })
          }

          // Priced from the locked row, never from the client.
          const pricing = tablePricing(tier)
          const unitPriceMinor =
            input.request.unit === 'table'
              ? pricing.tablePriceMinor
              : pricing.seatPriceMinor
          if (unitPriceMinor === null) {
            throw new InventoryError(
              'BOOKING_MODE_NOT_ALLOWED',
              input.request.unit === 'table'
                ? `${tier.name} sells single seats only, not whole tables.`
                : `${tier.name} sells whole tables only, not single seats.`
            )
          }

          await releaseLapsedHolds(tx, tier.id)
          const seats = await pickSeats(tx, {
            tier,
            request: input.request,
            channelId: null,
          })
          if (seats.length > TABLE_LIMITS.maxPassesPerOrder) {
            throw new InventoryError(
              'INVALID_QUANTITY',
              `That is ${seats.length} guests; one order can have at most ${TABLE_LIMITS.maxPassesPerOrder}.`
            )
          }
          const units =
            input.request.unit === 'table'
              ? input.request.tableIds.length
              : seats.length
          const subtotalMinor = unitPriceMinor * units

          let discountMinor = 0
          let voucherId: string | null = null
          if (input.voucherCode) {
            const result = await validateVoucher(tx, {
              eventId: event.id,
              code: input.voucherCode,
              subtotalMinor,
            })
            if (!result.ok) {
              const message =
                result.reason === 'expired'
                  ? 'That voucher has expired.'
                  : result.reason === 'maxed'
                    ? 'That voucher has reached its redemption limit.'
                    : result.reason === 'not_started'
                      ? 'That voucher is not active yet.'
                      : 'That voucher code is not valid for this event.'
              throw new TRPCError({ code: 'BAD_REQUEST', message })
            }
            discountMinor = result.discountMinor
            voucherId = result.voucher.id
          }
          const discounted = Math.max(0, subtotalMinor - discountMinor)
          const feeMinor = calculateFeeMinor(discounted, feeBps)
          const totalMinor = discounted + feeMinor
          const isFree = totalMinor === 0

          const [existing] = await tx
            .select({ id: user.id })
            .from(user)
            .where(eq(user.email, input.buyerEmail))
            .limit(1)

          await tx.insert(orders).values({
            id: orderId,
            type: 'ticket',
            eventId: event.id,
            tierId: null,
            buyerId: existing?.id ?? null,
            buyerEmail: input.buyerEmail,
            buyerName: input.buyerName,
            buyerPhone: input.buyerPhone,
            // One pass per seat.
            quantity: seats.length,
            subtotalMinor,
            discountMinor,
            feeMinor,
            totalMinor,
            voucherId,
            voucherCounted: voucherId !== null,
            status: isFree ? 'paid' : 'pending',
            flwTxRef: isFree ? null : txRef,
            paidAt: isFree ? new Date() : null,
            holdExpiresAt: isFree ? null : holdExpiresAt,
            idempotencyKey: input.idempotencyKey,
          })
          if (voucherId && !(await claimVoucherRedemption(tx, voucherId))) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'That voucher has reached its redemption limit.',
            })
          }
          // One line: N tables at the table price, or N seats at the seat
          // price. A table's revenue is counted once here, not per guest.
          await tx.insert(orderItems).values({
            id: newId('oi'),
            orderId,
            tierId: tier.id,
            tierName: tier.name,
            unitPriceMinor,
            quantity: units,
            unit: input.request.unit,
          })

          await claimSeats(tx, {
            eventId: event.id,
            tierId: tier.id,
            orderId,
            seats,
            unit: input.request.unit,
            kind: isFree ? 'booked' : 'hold',
            expiresAt: isFree ? null : holdExpiresAt,
          })
          await logInventory(tx, {
            eventId: event.id,
            tierId: tier.id,
            orderId,
            action: isFree ? 'booking_confirmed' : 'hold_created',
            actor: { type: 'buyer', name: input.buyerName },
            detail: {
              unit: input.request.unit,
              seats: seats.length,
              tables: [...new Set(seats.map((s) => s.tableLabel))],
              labels: seats.map((s) => s.seatLabel),
              ...(isFree
                ? { free: true }
                : { expiresAt: holdExpiresAt.toISOString() }),
            },
          })

          // A free order is booked now: one pass per seat, in this
          // transaction, like the free path of a ticket checkout.
          if (isFree) {
            await mintOrderTickets(tx, {
              orderId,
              eventId: event.id,
              tickets: seats.map((s) => ({
                tierId: tier.id,
                tierName: tier.name,
                recipientName: input.buyerName,
                recipientEmail: input.buyerEmail,
                seatId: s.seatId,
              })),
            })
          }
          return { seats, totalMinor, tierName: tier.name, units }
        })
      } catch (err) {
        // The same key arriving twice at once: one insert won, this one
        // lost on the unique index. Answer with the order that won.
        if (isUniqueViolation(err, 'orders_idempotency_key_idx')) {
          const winner = await existingReservation(
            input.idempotencyKey,
            input.eventId
          )
          if (winner) return winner
        }
        throw asTRPCError(err)
      }

      if (reserved.totalMinor === 0) {
        await notifyOrderFulfilled({ orderId, baseUrl })
        return {
          orderId,
          txRef: null,
          paymentUrl: null,
          free: true,
          holdExpiresAt: null,
          seats: seatsOut(reserved.seats),
        }
      }

      const what =
        input.request.unit === 'table'
          ? `${reserved.units} table${reserved.units === 1 ? '' : 's'} (${reserved.seats.length} guests)`
          : `${reserved.units} seat${reserved.units === 1 ? '' : 's'}`
      let link: string
      try {
        ;({ link } = await createPayment({
          txRef,
          amount: toFlutterwaveAmount(reserved.totalMinor),
          currency: PAYMENT_CURRENCY,
          redirectUrl: `${baseUrl}/checkout/return`,
          customer: {
            email: input.buyerEmail,
            name: input.buyerName,
            phonenumber: input.buyerPhone,
          },
          meta: { orderId, eventId: input.eventId },
          customizations: {
            title: event.title,
            description: `${reserved.tierName} — ${what}`,
          },
          sessionDurationMinutes: HOLD_MINUTES,
        }))
      } catch (err) {
        // No payment page, so nobody can pay for these seats: give them back
        // now rather than leaving them held for the full hold.
        console.error('[seat-checkout] could not create the payment link', {
          orderId,
          error: err,
        })
        await ctx.db.transaction(async (tx) => {
          await tx
            .update(orders)
            .set({ status: 'failed', holdExpiresAt: null })
            .where(and(eq(orders.id, orderId), eq(orders.status, 'pending')))
          await releaseOrderHolds(tx, {
            orderId,
            reason: 'payment_failed',
            actor: { type: 'system' },
          })
        })
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message:
            'We couldn’t open the payment page. Your seats were released; please try again.',
        })
      }
      await ctx.db
        .update(orders)
        .set({ checkoutUrl: link })
        .where(eq(orders.id, orderId))

      return {
        orderId,
        txRef,
        paymentUrl: link,
        free: false,
        holdExpiresAt,
        seats: seatsOut(reserved.seats),
      }
    }),

  // What an unpaid seat order holds and until when. The tx_ref is the
  // buyer's proof: it is in their return URL and nowhere public.
  reservation: publicProcedure
    .input(z.object({ txRef: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const [order] = await ctx.db
        .select()
        .from(orders)
        .where(eq(orders.flwTxRef, input.txRef))
        .limit(1)
      if (!order || !order.holdExpiresAt) return null
      const seats = await loadOrderSeats(ctx.db, order.id, ['hold', 'booked'])
      const live =
        order.status === 'pending' && order.holdExpiresAt.getTime() > Date.now()
      return {
        orderId: order.id,
        status: order.status,
        holdExpiresAt: order.holdExpiresAt,
        held: live && seats.length > 0,
        paymentUrl: live ? order.checkoutUrl : null,
        seats: seatsOut(seats),
      }
    }),

  // The buyer gives the seats back before paying (section 16, unpaid
  // reservation cancelled). A payment that still lands later is handled as
  // a late payment.
  releaseReservation: publicProcedure
    .input(z.object({ txRef: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      return ctx.db.transaction(async (tx) => {
        const [order] = await tx
          .select({ id: orders.id, status: orders.status })
          .from(orders)
          .where(eq(orders.flwTxRef, input.txRef))
          .for('update')
          .limit(1)
        if (!order) throw new TRPCError({ code: 'NOT_FOUND' })
        if (order.status !== 'pending') return { released: 0 }
        const released = await releaseOrderHolds(tx, {
          orderId: order.id,
          reason: 'cancelled',
          actor: { type: 'buyer' },
        })
        await tx
          .update(orders)
          .set({ status: 'cancelled', holdExpiresAt: null })
          .where(eq(orders.id, order.id))
        return { released }
      })
    }),
}
