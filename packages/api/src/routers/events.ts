import { TRPCError } from '@trpc/server'
import { and, asc, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'

import {
  eventSeats,
  events,
  eventTables,
  eventVendors,
  externalVendorInvites,
  orderItems,
  orders,
  ticketTiers,
  tickets,
  user,
} from '@ticketur/db'
import {
  countPostponementRecipients,
  enqueueAdminPostponedNotices,
  enqueuePostponementNotices,
  postponementBatchKey,
} from '@ticketur/db/notices'

import { createTRPCRouter, organizerProcedure } from '../trpc'
import { newId } from '../lib/ids'
import { generateUniqueEventSlug } from '../lib/slug'
import { logActivity } from '../lib/activity'
import { deliverExternalVendorInvites } from '../lib/vendor-invites'
import { applyEventEdit, assertEventEditAllowed } from '../lib/events'
import { deliverEventNoticesSafely } from '../lib/event-notices'
import { hasEnded } from '../lib/predicates'
import { seatDisplay } from '../lib/tickets-pdf'
import { EVENT_CATEGORIES } from '../lib/event-categories'
import {
  normalizePrefix,
  TABLE_BOOKING_MODES,
  TABLE_LIMITS,
  tableConfigProblem,
  tableTierColumns,
} from '../lib/seating/config'
import { asTRPCError } from '../lib/seating/errors'
import {
  createTierInventory,
  type InventoryActor,
} from '../lib/seating/inventory'

// ─── Creating an event: the status it starts in ────────────────────────────
//
// An event on the public site is one an admin approved. Every moderation
// control hangs off that: the public listings filter `status = 'upcoming'`,
// and a registration form can never be more visible than its event (see
// public/forms.ts). So the status a new event is stored with is decided here,
// by the server, from the caller's role — it is not whatever the client sent.
//
// What a client may ask for. 'archived' is not a state you create something
// in, and there is no 'suspended' here either: that is an admin verdict on an
// existing event, never an opening position.
const createStatusEnum = z.enum(['draft', 'in-review', 'upcoming'])

// The status actually stored. An allow-list: anything this doesn't name
// explicitly lands in the review queue, so a value added to EventStatus later
// cannot go live by default.
//
//   'draft'    — saved privately, visible to nobody, for anyone. A draft is
//                the organizer's own workspace; `events.publish` moves it on
//                to 'in-review', never straight to live.
//   'upcoming' — live on the public site. Admins only, mirroring the bypass
//                `events.update` already grants them ("they are the
//                moderators"). Narrow on purpose: `create` always sets
//                organizerId to the caller, so this lets an admin publish
//                their own event and nobody else's — unlike registration
//                forms, where managesEvent would let an admin push another
//                organizer's content live unseen, which is why form-review.ts
//                refuses an admin bypass there. And it grants no new power:
//                an admin can already put any event live in one call with
//                admin.moderation.approveEvent.
//   anything else, from anyone — 'in-review', the admin queue.
function resolveCreateStatus(
  role: string | null | undefined,
  requested: z.infer<typeof createStatusEnum>
): 'draft' | 'in-review' | 'upcoming' {
  if (requested === 'draft') return 'draft'
  if (requested === 'upcoming' && role === 'admin') return 'upcoming'
  return 'in-review'
}

// A table tier's layout (see lib/seating/config.ts for the rules).
const tableConfigInput = z.object({
  bookingMode: z.enum(TABLE_BOOKING_MODES),
  tableCount: z.number().int().min(1).max(TABLE_LIMITS.maxTables),
  seatsPerTable: z.number().int().min(1).max(TABLE_LIMITS.maxSeatsPerTable),
  prefix: z.string().trim().min(1).max(24),
  tablePriceMinor: z.number().int().min(0).nullable(),
})

const ticketTierFields = z.object({
  name: z.string().trim().min(1),
  quantity: z.number().int().min(1),
  // priceMinor: amount in minor units (e.g., kobo). A table tier's seat price.
  priceMinor: z.number().int().min(0),
  // Absent from older clients: a counted-ticket tier.
  kind: z.enum(['general', 'table']).default('general'),
  table: tableConfigInput.nullable().optional(),
})

type TierFields = z.infer<typeof ticketTierFields>

// A table tier needs its layout, and a valid one; a ticket tier has none.
function checkTier(t: TierFields, ctx: z.RefinementCtx) {
  if (t.kind === 'table') {
    const problem = t.table
      ? tableConfigProblem(t.table, t.priceMinor)
      : 'Set up the tables for this tier.'
    if (problem)
      ctx.addIssue({ code: 'custom', path: ['table'], message: problem })
  } else if (t.table) {
    ctx.addIssue({
      code: 'custom',
      path: ['table'],
      message: 'Only a table tier has tables.',
    })
  }
}

const ticketTierInput = ticketTierFields.superRefine(checkTier)

// On edit, existing tiers carry their `id` so we can reconcile against
// already-sold counts; new tiers added in the form come through without one.
const updateTicketTierInput = ticketTierFields
  .extend({ id: z.string().optional() })
  .superRefine(checkTier)

// Table numbers are unique within an event, so two table tiers can't share a
// prefix (both would have a G-001).
function checkTablePrefixes(tiers: TierFields[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>()
  for (const [i, t] of tiers.entries()) {
    if (t.kind !== 'table' || !t.table) continue
    const prefix = normalizePrefix(t.table.prefix)
    if (seen.has(prefix)) {
      ctx.addIssue({
        code: 'custom',
        path: ['tiers', i, 'table', 'prefix'],
        message: `Another table tier already uses the prefix ${prefix}.`,
      })
    }
    seen.add(prefix)
  }
}

// Who is changing the seating, for its audit trail.
function inventoryActor(session: {
  user: { id: string; name: string; role?: string | null }
}): InventoryActor {
  return {
    type: session.user.role === 'admin' ? 'admin' : 'organizer',
    id: session.user.id,
    name: session.user.name,
  }
}

const createEventInput = z
  .object({
    title: z.string().trim().min(1),
    description: z.string().trim().min(10),
    date: z.string().min(1),
    // ISO end date (YYYY-MM-DD) for multi-day events. Null/missing means
    // single-day; the event runs only on `date`.
    endDate: z.string().nullable().optional(),
    time: z.string().min(1),
    location: z.string().trim().min(1),
    category: z.enum(EVENT_CATEGORIES).nullable().optional(),
    bannerUrl: z.string().nullable().optional(),
    features: z.array(z.string().trim()).default([]),
    tiers: z.array(ticketTierInput).min(1),
    assignedVendorIds: z.array(z.string()).default([]),
    externalInvites: z
      .array(
        z.object({
          businessName: z.string().trim().min(1),
          contactName: z.string().trim().min(1),
          email: z.email(),
          phone: z.string().trim().min(1),
        })
      )
      .default([]),
    // A request, not an instruction: resolveCreateStatus decides what is
    // stored. An organizer asking to go live is answered with the review queue.
    status: createStatusEnum.default('in-review'),
  })
  .superRefine((v, ctx) => checkTablePrefixes(v.tiers, ctx))

// Editing never changes an event's status directly (publishing is a separate
// action) or its vendor roster, so this is the create shape minus those,
// plus the event id and tier ids.
const updateEventInput = z
  .object({
    id: z.string(),
    title: z.string().trim().min(1),
    description: z.string().trim().min(10),
    date: z.string().min(1),
    endDate: z.string().nullable().optional(),
    time: z.string().min(1),
    location: z.string().trim().min(1),
    category: z.enum(EVENT_CATEGORIES).nullable().optional(),
    bannerUrl: z.string().nullable().optional(),
    features: z.array(z.string().trim()).default([]),
    tiers: z.array(updateTicketTierInput).min(1),
  })
  .refine((v) => !v.endDate || v.endDate >= v.date, {
    path: ['endDate'],
    message: 'End date must be on or after the start date',
  })
  .superRefine((v, ctx) => checkTablePrefixes(v.tiers, ctx))

const guestsInput = z.object({
  eventId: z.string(),
  q: z.string().default(''),
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(20),
})

const setCheckedInInput = z.object({
  code: z.string().min(1),
  checkedIn: z.boolean(),
  // When passed, the ticket must belong to this event — guards a scanner
  // page scoped to one event against a valid code from a different event
  // the same organizer also runs.
  eventId: z.string().optional(),
})

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date')

// Postponing a live event: to a later date, or to "date to be announced"
// (date null). Takes effect at once; ticket holders and admins are emailed.
const postponeInput = z
  .object({
    id: z.string(),
    date: isoDay.nullable(),
    endDate: isoDay.nullable().optional(),
    time: z.string().trim().min(1).max(40).optional(),
    // Shown to ticket holders in the email and on the event page.
    note: z.string().trim().max(1000).default(''),
  })
  .refine((v) => !v.date || !v.endDate || v.endDate >= v.date, {
    path: ['endDate'],
    message: 'End date must be on or after the start date',
  })

const listInput = z.object({
  tab: z
    .enum(['all', 'upcoming', 'in-review', 'draft', 'archived'])
    .default('all'),
  q: z.string().default(''),
  sort: z.enum(['name', 'date', 'location', 'status', 'sales']).default('date'),
  dir: z.enum(['asc', 'desc']).default('desc'),
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(1).max(100).default(10),
})

export const eventsRouter = createTRPCRouter({
  // ─── Mutations ────────────────────────────────────────────────────────────

  create: organizerProcedure
    .input(createEventInput)
    .mutation(async ({ ctx, input }) => {
      const eventId = newId('evt')
      // Slug is derived from the title server-side (never client-supplied),
      // with -2/-3 suffixes appended on collision.
      const slug = await generateUniqueEventSlug(ctx.db, input.title)
      // Likewise the status: see resolveCreateStatus above. An organizer
      // cannot put an event on the public site, whatever they send.
      const status = resolveCreateStatus(ctx.session.user.role, input.status)

      await ctx.db.transaction(async (tx) => {
        await tx.insert(events).values({
          id: eventId,
          organizerId: ctx.session.user.id,
          title: input.title,
          slug,
          description: input.description,
          eventDate: input.date,
          endDate:
            input.endDate && input.endDate !== input.date
              ? input.endDate
              : null,
          eventTime: input.time,
          location: input.location,
          category: input.category ?? null,
          bannerUrl: input.bannerUrl ?? null,
          features: input.features,
          status,
        })

        // Tables and seats for a table tier are created in this same
        // transaction (FR-02): if any of it fails, the event isn't created.
        for (const [idx, tier] of input.tiers.entries()) {
          const tierId = newId('tier')
          if (tier.kind === 'table' && tier.table) {
            await tx.insert(ticketTiers).values({
              id: tierId,
              eventId,
              name: tier.name,
              sortOrder: idx,
              ...tableTierColumns(tier.table, tier.priceMinor),
            })
            await createTierInventory(tx, {
              eventId,
              tierId,
              config: tier.table,
              actor: inventoryActor(ctx.session),
            }).catch((err: unknown) => {
              throw asTRPCError(err)
            })
          } else {
            await tx.insert(ticketTiers).values({
              id: tierId,
              eventId,
              name: tier.name,
              quantity: tier.quantity,
              priceMinor: tier.priceMinor,
              sortOrder: idx,
            })
          }
        }

        if (input.assignedVendorIds.length > 0) {
          // Filter to vendors that actually exist + have vendor role
          const validVendors = await tx
            .select({ id: user.id })
            .from(user)
            .where(
              and(
                inArray(user.id, input.assignedVendorIds),
                eq(user.role, 'vendor')
              )
            )

          if (validVendors.length > 0) {
            await tx.insert(eventVendors).values(
              validVendors.map((v) => ({
                id: newId('evnd'),
                eventId,
                vendorId: v.id,
                status: 'invited' as const,
              }))
            )
          }
        }

        if (input.externalInvites.length > 0) {
          // Recorded only. No account is touched and nothing is emailed until
          // the event is approved — see deliverExternalVendorInvites.
          await tx.insert(externalVendorInvites).values(
            input.externalInvites.map((inv) => ({
              id: newId('einv'),
              eventId,
              businessName: inv.businessName,
              contactName: inv.contactName,
              email: inv.email.toLowerCase(),
              phone: inv.phone,
            }))
          )
        }
      })

      // An admin creating the event live is the approval, so the invites go
      // out now. Failures here must not undo the event creation.
      if (status === 'upcoming' && input.externalInvites.length > 0) {
        await deliverExternalVendorInvites(ctx.db, eventId).catch((error) => {
          console.error('[events] vendor invites failed to send', {
            eventId,
            error,
          })
        })
      }

      await logActivity(ctx, {
        organizerId: ctx.session.user.id,
        type: 'event.created',
        eventId,
        payload: { title: input.title },
      })

      // The status it actually got, not the one that was asked for, so the
      // caller tells the organizer the truth ("sent for review", not "live").
      return { id: eventId, status }
    }),

  update: organizerProcedure
    .input(updateEventInput)
    .mutation(async ({ ctx, input }) => {
      const found = await ctx.db
        .select({
          id: events.id,
          organizerId: events.organizerId,
          status: events.status,
        })
        .from(events)
        .where(eq(events.id, input.id))
        .limit(1)
      const ev = found[0]
      if (!ev) throw new TRPCError({ code: 'NOT_FOUND' })
      if (
        ev.organizerId !== ctx.session.user.id &&
        ctx.session.user.role !== 'admin'
      ) {
        throw new TRPCError({ code: 'FORBIDDEN' })
      }
      // Archived/suspended events are frozen — no edits once they leave the
      // organizer's control.
      if (ev.status === 'archived' || ev.status === 'suspended') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This event can no longer be edited.',
        })
      }

      const payload = {
        title: input.title,
        description: input.description,
        date: input.date,
        endDate: input.endDate ?? null,
        time: input.time,
        location: input.location,
        category: input.category,
        bannerUrl: input.bannerUrl ?? null,
        features: input.features,
        tiers: input.tiers,
      }

      // A live event that an organizer edits doesn't change on the public site
      // right away: the edit is queued for admin approval and the current
      // version keeps showing until approved. Admins editing directly bypass
      // the queue (they are the moderators), and draft/in-review events aren't
      // public so they apply immediately regardless.
      const needsApproval =
        ev.status === 'upcoming' && ctx.session.user.role !== 'admin'

      if (needsApproval) {
        await assertEventEditAllowed(ev.id, payload)
        await ctx.db
          .update(events)
          .set({ pendingChanges: payload, pendingSubmittedAt: new Date() })
          .where(eq(events.id, ev.id))
        await logActivity(ctx, {
          organizerId: ev.organizerId,
          type: 'event.edit_submitted',
          eventId: ev.id,
          payload: { title: payload.title },
        })
        return { id: ev.id, pending: true as const }
      }

      await ctx.db.transaction((tx) =>
        applyEventEdit(tx, ev.id, payload, inventoryActor(ctx.session))
      )
      // Moving a live event's date later postpones it, and queues emails to
      // its ticket holders (applyEventEdit); send them now.
      await deliverEventNoticesSafely({ budgetMs: 15_000 })
      await logActivity(ctx, {
        organizerId: ev.organizerId,
        type: 'event.updated',
        eventId: ev.id,
        payload: { title: payload.title },
      })
      return { id: ev.id, pending: false as const }
    }),

  // Postpones a live event, effective at once (buyers need to hear quickly):
  // moves it to a later date, or to "date to be announced", and emails every
  // ticket holder and paying buyer, and each admin. From then until it takes
  // place, every payout to its organizer also emails its paying buyers
  // (packages/db/src/notices). Postponing again (for instance once a new date
  // is known) emails them again.
  postpone: organizerProcedure
    .input(postponeInput)
    .mutation(async ({ ctx, input }) => {
      const today = new Date().toISOString().slice(0, 10)
      const result = await ctx.db.transaction(async (tx) => {
        const [ev] = await tx
          .select()
          .from(events)
          .where(eq(events.id, input.id))
          .for('update')
          .limit(1)
        if (!ev) throw new TRPCError({ code: 'NOT_FOUND' })
        if (
          ev.organizerId !== ctx.session.user.id &&
          ctx.session.user.role !== 'admin'
        ) {
          throw new TRPCError({ code: 'FORBIDDEN' })
        }
        if (ev.status !== 'upcoming') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Only a live event can be postponed. Edit it instead.',
          })
        }
        if (hasEnded(ev, today)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'This event has already taken place.',
          })
        }
        if (input.date) {
          if (input.date < today) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Pick a date in the future.',
            })
          }
          if (ev.eventDate && input.date <= ev.eventDate) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message:
                'A postponed event moves to a later date. To bring it forward, edit the event.',
            })
          }
        } else if (!ev.eventDate) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'This event is already waiting for a new date.',
          })
        }

        const now = new Date()
        const endDate =
          input.date && input.endDate && input.endDate !== input.date
            ? input.endDate
            : null
        const time = input.time ?? ev.eventTime
        // A queued edit must not undo the postponement when it's approved:
        // it moves with the new date, or, with no date to give it, is
        // withdrawn for the organizer to send again.
        const pending = ev.pendingChanges
        const pendingChanges = pending
          ? input.date
            ? { ...pending, date: input.date, endDate, time }
            : null
          : null
        await tx
          .update(events)
          .set({
            eventDate: input.date,
            endDate,
            eventTime: time,
            postponedAt: now,
            postponedFromDate: ev.postponedFromDate ?? ev.eventDate,
            postponementNote: input.note,
            pendingChanges,
            ...(pending && !pendingChanges ? { pendingSubmittedAt: null } : {}),
            updatedAt: now,
          })
          .where(eq(events.id, ev.id))

        const batchKey = postponementBatchKey(ev.id, now)
        const notified = await enqueuePostponementNotices(tx, {
          eventId: ev.id,
          batchKey,
        })
        await enqueueAdminPostponedNotices(tx, { eventId: ev.id, batchKey })
        return {
          organizerId: ev.organizerId,
          title: ev.title,
          from: ev.eventDate,
          notified,
          pendingWithdrawn: Boolean(pending && !pendingChanges),
        }
      })

      await logActivity(ctx, {
        organizerId: result.organizerId,
        type: 'event.postponed',
        eventId: input.id,
        payload: {
          title: result.title,
          from: result.from,
          to: input.date,
          notified: result.notified,
        },
      })
      await deliverEventNoticesSafely({ budgetMs: 20_000 })
      return {
        id: input.id,
        notified: result.notified,
        pendingWithdrawn: result.pendingWithdrawn,
      }
    }),

  publish: organizerProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const found = await ctx.db
        .select({
          id: events.id,
          organizerId: events.organizerId,
          title: events.title,
          status: events.status,
        })
        .from(events)
        .where(eq(events.id, input.id))
        .limit(1)
      const ev = found[0]
      if (!ev) throw new TRPCError({ code: 'NOT_FOUND' })
      if (
        ev.organizerId !== ctx.session.user.id &&
        ctx.session.user.role !== 'admin'
      ) {
        throw new TRPCError({ code: 'FORBIDDEN' })
      }
      if (ev.status !== 'draft') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Only draft events can be published.',
        })
      }

      // An event needs at least one ticket tier before it can go live.
      const [tierCount] = await ctx.db
        .select({ count: sql<number>`COUNT(*)::int` })
        .from(ticketTiers)
        .where(eq(ticketTiers.eventId, ev.id))
      if ((tierCount?.count ?? 0) === 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Add at least one ticket tier before publishing.',
        })
      }

      // Publishing submits the event into the admin review queue, mirroring
      // the "submit for review" path used when creating an event.
      await ctx.db
        .update(events)
        .set({ status: 'in-review', updatedAt: new Date() })
        .where(eq(events.id, ev.id))

      await logActivity(ctx, {
        organizerId: ev.organizerId,
        type: 'event.published',
        eventId: ev.id,
        payload: { title: ev.title },
      })

      return { id: ev.id, status: 'in-review' as const }
    }),

  archive: organizerProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const found = await ctx.db
        .select({
          id: events.id,
          organizerId: events.organizerId,
          title: events.title,
          status: events.status,
        })
        .from(events)
        .where(eq(events.id, input.id))
        .limit(1)
      const ev = found[0]
      if (!ev) throw new TRPCError({ code: 'NOT_FOUND' })
      if (
        ev.organizerId !== ctx.session.user.id &&
        ctx.session.user.role !== 'admin'
      ) {
        throw new TRPCError({ code: 'FORBIDDEN' })
      }

      // Archiving is the organizer clearing their own active list. It must not
      // double as a way out of moderation: an admin-suspended event that
      // archived itself would reappear publicly once its date passed, because
      // the past tab lists 'archived' (public/events.ts). The dashboard only
      // offers Archive on a live event; this is that same rule, enforced.
      if (ev.status !== 'upcoming') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            ev.status === 'suspended'
              ? 'This event has been suspended by Ticketeur and cannot be archived. Please contact support.'
              : 'Only a live event can be archived.',
        })
      }

      await ctx.db
        .update(events)
        .set({ status: 'archived', updatedAt: new Date() })
        .where(eq(events.id, input.id))

      await logActivity(ctx, {
        organizerId: ev.organizerId,
        type: 'event.archived',
        eventId: ev.id,
        payload: { title: ev.title },
      })

      return { id: ev.id }
    }),

  delete: organizerProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const found = await ctx.db
        .select({
          id: events.id,
          organizerId: events.organizerId,
          title: events.title,
          status: events.status,
        })
        .from(events)
        .where(eq(events.id, input.id))
        .limit(1)
      const ev = found[0]
      if (!ev) throw new TRPCError({ code: 'NOT_FOUND' })
      if (
        ev.organizerId !== ctx.session.user.id &&
        ctx.session.user.role !== 'admin'
      ) {
        throw new TRPCError({ code: 'FORBIDDEN' })
      }

      // Deleting an event cascades: orders, order_items, tickets, ticket_tiers,
      // forms, form_fields, form_price_options, submissions, vouchers and
      // vendor links all go with it — every one of those FKs is ON DELETE
      // cascade. So it is guarded twice.
      //
      // 1. Only from the two states the dashboard offers Delete in. Without
      //    this, a suspended event could be erased outright rather than
      //    answered for.
      if (ev.status !== 'draft' && ev.status !== 'archived') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            ev.status === 'suspended'
              ? 'This event has been suspended by Ticketeur and cannot be deleted. Please contact support.'
              : 'Archive this event before deleting it.',
        })
      }

      // 2. Never destroy the record of money that changed hands. A draft can't
      //    have sales, so this only bites on an archived event that sold —
      //    precisely the case where the cascade would take paid orders and the
      //    tickets their buyers are holding with it.
      const [paidOrders] = await ctx.db
        .select({ n: sql<number>`COUNT(*)::int` })
        .from(orders)
        .where(and(eq(orders.eventId, input.id), eq(orders.status, 'paid')))
      const [issuedTickets] = await ctx.db
        .select({ n: sql<number>`COUNT(*)::int` })
        .from(tickets)
        .where(eq(tickets.eventId, input.id))
      if ((paidOrders?.n ?? 0) > 0 || (issuedTickets?.n ?? 0) > 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'This event has sold tickets, so it cannot be deleted — the orders and the tickets people are holding are financial records. It stays archived instead.',
        })
      }

      await ctx.db.delete(events).where(eq(events.id, input.id))

      await logActivity(ctx, {
        organizerId: ev.organizerId,
        type: 'event.deleted',
        eventId: null,
        payload: { title: ev.title, eventId: ev.id },
      })

      return { id: ev.id }
    }),

  // ─── Queries ──────────────────────────────────────────────────────────────

  list: organizerProcedure.input(listInput).query(async ({ ctx, input }) => {
    const organizerId = ctx.session.user.id

    const filters = [eq(events.organizerId, organizerId)]
    if (input.tab !== 'all') filters.push(eq(events.status, input.tab))
    if (input.q.trim().length > 0) {
      filters.push(ilike(events.title, `%${input.q.trim()}%`))
    }

    // Aggregate sold/total per event
    const soldExpr = sql<number>`COALESCE(SUM(${ticketTiers.sold}), 0)::int`.as(
      'sold'
    )
    const totalExpr =
      sql<number>`COALESCE(SUM(${ticketTiers.quantity}), 0)::int`.as('total')

    const orderBy = (() => {
      const dir = input.dir === 'asc' ? sql`ASC` : sql`DESC`
      switch (input.sort) {
        case 'name':
          return sql`${events.title} ${dir}`
        case 'location':
          return sql`${events.location} ${dir}`
        case 'status':
          return sql`${events.status} ${dir}`
        case 'sales':
          return sql`${soldExpr} ${dir}`
        case 'date':
        default:
          return sql`${events.eventDate} ${dir}`
      }
    })()

    const rows = await ctx.db
      .select({
        id: events.id,
        // The organizer's list offers a copy-link action, so it needs the
        // public slug as well as the internal id.
        slug: events.slug,
        title: events.title,
        eventDate: events.eventDate,
        endDate: events.endDate,
        location: events.location,
        status: events.status,
        sold: soldExpr,
        total: totalExpr,
      })
      .from(events)
      .leftJoin(ticketTiers, eq(ticketTiers.eventId, events.id))
      .where(and(...filters))
      .groupBy(events.id)
      .orderBy(orderBy)
      .limit(input.pageSize)
      .offset((input.page - 1) * input.pageSize)

    const totalCountRows = await ctx.db
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(events)
      .where(and(...filters))

    return {
      rows,
      total: totalCountRows[0]?.count ?? 0,
      page: input.page,
      pageSize: input.pageSize,
    }
  }),

  byId: organizerProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const found = await ctx.db
        .select()
        .from(events)
        .where(eq(events.id, input.id))
        .limit(1)
      const ev = found[0]
      if (!ev) return null
      if (
        ev.organizerId !== ctx.session.user.id &&
        ctx.session.user.role !== 'admin'
      ) {
        return null
      }

      const tiers = await ctx.db
        .select()
        .from(ticketTiers)
        .where(eq(ticketTiers.eventId, ev.id))
        .orderBy(asc(ticketTiers.priceMinor), asc(ticketTiers.sortOrder))

      const vendors = await ctx.db
        .select({
          id: eventVendors.id,
          status: eventVendors.status,
          vendor: {
            id: user.id,
            businessName: user.businessName,
            businessCategory: user.businessCategory,
            businessDescription: user.businessDescription,
            image: user.image,
          },
        })
        .from(eventVendors)
        .innerJoin(user, eq(user.id, eventVendors.vendorId))
        .where(eq(eventVendors.eventId, ev.id))

      const externalInvites = await ctx.db
        .select()
        .from(externalVendorInvites)
        .where(eq(externalVendorInvites.eventId, ev.id))

      const totals = await ctx.db
        .select({
          sold: sql<number>`COALESCE(SUM(${ticketTiers.sold}), 0)::int`,
          total: sql<number>`COALESCE(SUM(${ticketTiers.quantity}), 0)::int`,
        })
        .from(ticketTiers)
        .where(eq(ticketTiers.eventId, ev.id))

      // Ticket sales at the prices paid: each paid order's lines, unit price
      // × units. A table line's unit is the table, so its revenue counts
      // once per table, not once per guest (sold × price would count a
      // table's seats at the table price). No ::int: past ₦21.47M the cast
      // overflows and the query fails.
      const [revenueRow] = await ctx.db
        .select({
          revenueMinor:
            sql<number>`COALESCE(SUM(${orderItems.unitPriceMinor} * ${orderItems.quantity}), 0)`.mapWith(
              Number
            ),
        })
        .from(orderItems)
        .innerJoin(orders, eq(orders.id, orderItems.orderId))
        .where(
          and(
            eq(orders.eventId, ev.id),
            eq(orders.status, 'paid'),
            eq(orders.type, 'ticket')
          )
        )

      const totalsRow = {
        sold: totals[0]?.sold ?? 0,
        total: totals[0]?.total ?? 0,
        revenueMinor: revenueRow?.revenueMinor ?? 0,
      }

      const ordersTotal = await ctx.db
        .select({ count: sql<number>`COUNT(*)::int` })
        .from(orders)
        .where(
          and(
            eq(orders.eventId, ev.id),
            eq(orders.status, 'paid'),
            // Ticket orders only, to match the ticket sales above: a
            // registration fee is an order too, but not a ticket sale.
            eq(orders.type, 'ticket')
          )
        )

      // Who a postponement would email: shown in the Postpone dialog.
      const postponementRecipients = await countPostponementRecipients(
        ctx.db,
        ev.id
      )

      return {
        event: ev,
        tiers,
        vendors,
        externalInvites,
        postponementRecipients,
        sold: totalsRow.sold,
        total: totalsRow.total,
        revenueMinor: totalsRow.revenueMinor,
        ordersCount: ordersTotal[0]?.count ?? 0,
      }
    }),

  // One row per ticket (not per order) — a group order's attendees each get
  // their own row, since a guest list names people, not purchases.
  guests: organizerProcedure
    .input(guestsInput)
    .query(async ({ ctx, input }) => {
      const found = await ctx.db
        .select({ id: events.id, organizerId: events.organizerId })
        .from(events)
        .where(eq(events.id, input.eventId))
        .limit(1)
      const ev = found[0]
      if (!ev) throw new TRPCError({ code: 'NOT_FOUND' })
      if (
        ev.organizerId !== ctx.session.user.id &&
        ctx.session.user.role !== 'admin'
      ) {
        throw new TRPCError({ code: 'FORBIDDEN' })
      }

      const filters = [eq(tickets.eventId, input.eventId)]
      const q = input.q.trim()
      if (q.length > 0) {
        const needle = `%${q}%`
        filters.push(
          or(
            ilike(tickets.recipientName, needle),
            ilike(tickets.recipientEmail, needle),
            ilike(tickets.code, needle),
            ilike(orders.buyerName, needle),
            ilike(orders.buyerEmail, needle)
          )!
        )
      }

      const rows = await ctx.db
        .select({
          id: tickets.id,
          code: tickets.code,
          recipientName: tickets.recipientName,
          recipientEmail: tickets.recipientEmail,
          buyerName: orders.buyerName,
          buyerEmail: orders.buyerEmail,
          tierName: ticketTiers.name,
          checkedIn: tickets.checkedIn,
          checkedInAt: tickets.checkedInAt,
          purchasedAt: orders.paidAt,
          tableLabel: eventTables.label,
          seatNumber: eventSeats.number,
          revokedAt: tickets.revokedAt,
        })
        .from(tickets)
        .innerJoin(orders, eq(orders.id, tickets.orderId))
        .leftJoin(ticketTiers, eq(ticketTiers.id, tickets.tierId))
        .leftJoin(eventSeats, eq(eventSeats.id, tickets.seatId))
        .leftJoin(eventTables, eq(eventTables.id, eventSeats.tableId))
        .where(and(...filters))
        .orderBy(asc(tickets.createdAt))
        .limit(input.pageSize)
        .offset((input.page - 1) * input.pageSize)

      const totalRows = await ctx.db
        .select({ count: sql<number>`COUNT(*)::int` })
        .from(tickets)
        .innerJoin(orders, eq(orders.id, tickets.orderId))
        .where(and(...filters))

      return {
        rows: rows.map((r) => ({
          id: r.id,
          code: r.code,
          name: r.recipientName || r.buyerName || 'Guest',
          email: r.recipientEmail || r.buyerEmail || '',
          tierName: r.tierName ?? 'General',
          checkedIn: r.checkedIn,
          checkedInAt: r.checkedInAt,
          purchasedAt: r.purchasedAt,
          seat: r.tableLabel ? seatDisplay(r.tableLabel, r.seatNumber) : null,
          revoked: r.revokedAt !== null,
        })),
        total: totalRows[0]?.count ?? 0,
        page: input.page,
        pageSize: input.pageSize,
      }
    }),

  // Toggles a ticket's check-in state by its QR/gate code — the code is
  // globally unique, so it alone resolves the event (and thus the organizer
  // check) without the caller needing to already know which event it's for.
  setCheckedIn: organizerProcedure
    .input(setCheckedInInput)
    .mutation(async ({ ctx, input }) => {
      const found = await ctx.db
        .select({
          id: tickets.id,
          eventId: tickets.eventId,
          checkedIn: tickets.checkedIn,
          checkedInAt: tickets.checkedInAt,
          organizerId: events.organizerId,
          orderStatus: orders.status,
          recipientName: tickets.recipientName,
          buyerName: orders.buyerName,
          tierName: ticketTiers.name,
          revokedAt: tickets.revokedAt,
          tableLabel: eventTables.label,
          seatNumber: eventSeats.number,
        })
        .from(tickets)
        .innerJoin(events, eq(events.id, tickets.eventId))
        .innerJoin(orders, eq(orders.id, tickets.orderId))
        .leftJoin(ticketTiers, eq(ticketTiers.id, tickets.tierId))
        .leftJoin(eventSeats, eq(eventSeats.id, tickets.seatId))
        .leftJoin(eventTables, eq(eventTables.id, eventSeats.tableId))
        .where(eq(tickets.code, input.code))
        .limit(1)
      const ticket = found[0]
      if (!ticket) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Ticket not found' })
      }
      if (
        ticket.organizerId !== ctx.session.user.id &&
        ctx.session.user.role !== 'admin'
      ) {
        throw new TRPCError({ code: 'FORBIDDEN' })
      }
      if (input.eventId && ticket.eventId !== input.eventId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This ticket is for a different event',
        })
      }

      const name = ticket.recipientName || ticket.buyerName || 'Guest'
      const tierName = ticket.tierName ?? 'General'
      const seat = ticket.tableLabel
        ? seatDisplay(ticket.tableLabel, ticket.seatNumber)
        : null

      // A revoked pass (its booking was cancelled) never admits anyone,
      // whatever its order says.
      if (input.checkedIn && ticket.revokedAt) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This pass was revoked — its booking was cancelled.',
        })
      }

      // A refunded, cancelled or failed order's tickets do not get in. Undoing
      // a check-in stays allowed so a mistaken scan can always be reversed.
      if (input.checkedIn && ticket.orderStatus !== 'paid') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `This ticket is void — its order is ${ticket.orderStatus}.`,
        })
      }

      // One conditional UPDATE decides who wins: it only matches a ticket
      // still in the other state. Two gates scanning copies of one ticket in
      // the same instant cannot both see it as fresh — the second UPDATE finds
      // no row and is answered as a repeat scan. (A read followed by a write
      // let both through.)
      const checkedInAt = input.checkedIn ? new Date() : null
      const [updated] = await ctx.db
        .update(tickets)
        .set({ checkedIn: input.checkedIn, checkedInAt })
        .where(
          and(
            eq(tickets.id, ticket.id),
            eq(tickets.checkedIn, !input.checkedIn)
          )
        )
        .returning({ checkedInAt: tickets.checkedInAt })

      if (!updated) {
        // Already in the requested state (a double-tap, the same QR scanned
        // twice, or another gate got there first) — tell the caller nothing
        // changed so a scanner can flag a repeat scan, with when it happened.
        const [current] = await ctx.db
          .select({ checkedInAt: tickets.checkedInAt })
          .from(tickets)
          .where(eq(tickets.id, ticket.id))
          .limit(1)
        return {
          id: ticket.id,
          checkedIn: input.checkedIn,
          checkedInAt: current?.checkedInAt ?? ticket.checkedInAt,
          changed: false,
          name,
          tierName,
          seat,
        }
      }

      return {
        id: ticket.id,
        checkedIn: input.checkedIn,
        checkedInAt: updated.checkedInAt,
        changed: true,
        name,
        tierName,
        seat,
      }
    }),
})

export type EventsRouter = typeof eventsRouter
