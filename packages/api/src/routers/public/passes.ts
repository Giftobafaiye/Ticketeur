import { TRPCError } from '@trpc/server'
import { and, eq, isNull, lt, or } from 'drizzle-orm'
import { z } from 'zod'

import {
  eventSeats,
  events,
  eventTables,
  orders,
  tickets,
  ticketTiers,
  type Database,
} from '@ticketur/db'

import { createTRPCRouter, publicProcedure } from '../../trpc'
import { getBaseUrl } from '../../lib/base-url'
import { formatEventDateRange } from '../../lib/dates'
import { sendGuestPassEmail } from '../../lib/guest-pass-email'
import { seatDisplay } from '../../lib/seating/config'
import { ticketUrl } from '../../lib/tickets-pdf'

// The buyer naming the guests on their passes and sending each guest their
// own pass (section 15: "The primary purchaser must be able to assign guest
// information after purchase"). Naming a guest changes who the pass is for,
// never how many there are or which seat it is.
//
// Who may do this: whoever holds the order's link. That is the same
// authority the order page (/tickets/[orderId]) already rests on — it shows
// every QR code on the order — so naming a guest gives nobody anything new.

// A pass can be re-sent this often, so the button can't be used to flood
// someone's inbox.
const RESEND_AFTER_MS = 10 * 60 * 1000

const passRef = z.object({
  orderId: z.string().min(1),
  ticketId: z.string().min(1),
})

async function loadPass(db: Database, input: z.infer<typeof passRef>) {
  const [row] = await db
    .select({
      id: tickets.id,
      code: tickets.code,
      checkedIn: tickets.checkedIn,
      revokedAt: tickets.revokedAt,
      passSentAt: tickets.passSentAt,
      recipientName: tickets.recipientName,
      recipientEmail: tickets.recipientEmail,
      orderStatus: orders.status,
      orderType: orders.type,
      buyerName: orders.buyerName,
      eventTitle: events.title,
      eventDate: events.eventDate,
      endDate: events.endDate,
      eventTime: events.eventTime,
      eventLocation: events.location,
      tierName: ticketTiers.name,
      tableLabel: eventTables.label,
      seatNumber: eventSeats.number,
    })
    .from(tickets)
    .innerJoin(orders, eq(orders.id, tickets.orderId))
    .innerJoin(events, eq(events.id, tickets.eventId))
    .leftJoin(ticketTiers, eq(ticketTiers.id, tickets.tierId))
    .leftJoin(eventSeats, eq(eventSeats.id, tickets.seatId))
    .leftJoin(eventTables, eq(eventTables.id, eventSeats.tableId))
    .where(
      and(eq(tickets.id, input.ticketId), eq(tickets.orderId, input.orderId))
    )
    .limit(1)
  if (!row || row.orderType !== 'ticket') {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Pass not found' })
  }
  // Revoked first: a cancelled booking's order isn't paid either, and this
  // is the reason the buyer needs to read.
  if (row.revokedAt) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'This pass was revoked — its booking was cancelled.',
    })
  }
  if (row.orderStatus !== 'paid') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'This order isn’t paid.',
    })
  }
  return row
}

export const publicPassesRouter = createTRPCRouter({
  assign: publicProcedure
    .input(
      passRef.extend({
        name: z.string().trim().min(1, 'Enter the guest’s name').max(120),
        email: z.email('Enter a valid email').max(200),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const pass = await loadPass(ctx.db, input)
      if (pass.checkedIn) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This guest has already checked in.',
        })
      }
      const email = input.email.trim().toLowerCase()
      const changedEmail = (pass.recipientEmail ?? '').toLowerCase() !== email
      await ctx.db
        .update(tickets)
        .set({
          recipientName: input.name,
          recipientEmail: email,
          // A new address can be sent to straight away.
          ...(changedEmail ? { passSentAt: null } : {}),
        })
        .where(eq(tickets.id, pass.id))
      return { id: pass.id, recipientName: input.name, recipientEmail: email }
    }),

  send: publicProcedure.input(passRef).mutation(async ({ ctx, input }) => {
    const pass = await loadPass(ctx.db, input)
    if (!pass.recipientEmail) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Add the guest’s email first.',
      })
    }
    // Claimed before sending, by a conditional update, so two clicks can't
    // both send.
    const now = new Date()
    const [claimed] = await ctx.db
      .update(tickets)
      .set({ passSentAt: now })
      .where(
        and(
          eq(tickets.id, pass.id),
          or(
            isNull(tickets.passSentAt),
            lt(tickets.passSentAt, new Date(now.getTime() - RESEND_AFTER_MS))
          )
        )
      )
      .returning({ id: tickets.id })
    if (!claimed) {
      throw new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: 'This pass was sent a few minutes ago. Try again shortly.',
      })
    }
    try {
      await sendGuestPassEmail({
        to: {
          email: pass.recipientEmail,
          name: pass.recipientName || pass.recipientEmail,
        },
        buyerName: pass.buyerName,
        eventTitle: pass.eventTitle,
        eventWhen: `${formatEventDateRange(pass.eventDate, pass.endDate, { weekday: true })} · ${pass.eventTime}`,
        eventLocation: pass.eventLocation,
        tierName: pass.tierName ?? 'Ticket',
        seat: pass.tableLabel
          ? seatDisplay(pass.tableLabel, pass.seatNumber)
          : null,
        passUrl: ticketUrl(getBaseUrl(), pass.code),
        code: pass.code,
      })
    } catch (err) {
      // Nothing went out: let the buyer try again at once.
      await ctx.db
        .update(tickets)
        .set({ passSentAt: pass.passSentAt })
        .where(eq(tickets.id, pass.id))
      console.error('[passes] could not send a guest pass', {
        ticketId: pass.id,
        error: err,
      })
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'We couldn’t send that pass. Please try again.',
      })
    }
    return { sentAt: now }
  }),
})
