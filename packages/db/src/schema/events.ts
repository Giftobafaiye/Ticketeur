import {
  pgTable,
  text,
  timestamp,
  integer,
  bigint,
  jsonb,
  index,
  uniqueIndex,
  check,
  boolean,
} from 'drizzle-orm/pg-core'
import { relations, sql } from 'drizzle-orm'

import { user } from './auth'
// Circular on purpose: seating.ts references tiers, orders and events, and a
// ticket references its seat. Every reference is a lazy callback, so neither
// module reads the other while it is still loading.
import {
  eventSeats,
  type TableBookingMode,
  type TicketTierKind,
} from './seating'

// ─── Events ────────────────────────────────────────────────────────────────

// 'suspended' is an admin moderation state: the event keeps its data but is
// hidden from every public surface (those all filter status = 'upcoming').
// Admin suspend/unsuspend toggles between 'upcoming' and 'suspended'.
export type EventStatus =
  'draft' | 'in-review' | 'upcoming' | 'archived' | 'suspended'

// A proposed edit to a live event, awaiting admin approval. Mirrors the
// updateEvent input minus the id — the whole payload including the tiers to
// reconcile. Stored on the event so the live columns stay untouched (and the
// public page keeps showing the current version) until an admin approves.
export type EventPendingChanges = {
  title: string
  description: string
  date: string
  endDate?: string | null
  time: string
  location: string
  // Absent on edits queued before events had a category: leave it as it is.
  category?: string | null
  bannerUrl?: string | null
  features: string[]
  tiers: EventTierInput[]
}

// A table tier's layout and prices, as the event form sends them. See
// packages/api/src/lib/seating/config.ts for the rules.
export type TierTableConfig = {
  bookingMode: TableBookingMode
  tableCount: number
  seatsPerTable: number
  // Table numbers are this plus the position: 'G' → G-001, G-002 …
  prefix: string
  // The price of a whole table; null when only single seats are sold.
  tablePriceMinor: number | null
}

// One tier in an event create/edit payload. `kind` is absent on edits queued
// before table tiers existed: those are all 'general'.
//
// For a table tier, `priceMinor` is the price of one seat and `quantity` is
// ignored: the server stores tableCount × seatsPerTable. A table-only tier
// sells no single seats, so its `priceMinor` is ignored too.
export type EventTierInput = {
  id?: string
  name: string
  quantity: number
  priceMinor: number
  kind?: TicketTierKind
  table?: TierTableConfig | null
}

export const events = pgTable(
  'events',
  {
    id: text('id').primaryKey(),
    organizerId: text('organizer_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    title: text('title').notNull(),
    // URL slug for the public event page (/events/[slug]). Unique platform-wide;
    // generated from the title at creation time. See packages/api/src/lib/slug.ts.
    slug: text('slug').notNull().unique(),
    description: text('description').notNull().default(''),
    // ISO date string (YYYY-MM-DD) — separate from time so the form can edit each independently.
    // NULL means the date is "TBD" (event postponed without a new date yet). The app
    // treats a null date as an upcoming/visible event; formatters render it as "TBD".
    eventDate: text('event_date'),
    // Multi-day events: ISO date for the last day. NULL means single-day,
    // in which case the event runs only on `eventDate`.
    endDate: text('end_date'),
    eventTime: text('event_time').notNull(),
    location: text('location').notNull(),
    // One of EVENT_CATEGORIES (packages/api/src/lib/event-categories.ts).
    // Null for events created before categories existed.
    category: text('category'),
    bannerUrl: text('banner_url'),
    features: jsonb('features').$type<string[]>().notNull().default([]),
    status: text('status').$type<EventStatus>().notNull().default('draft'),
    // Pending edit to a live (upcoming) event, awaiting admin approval. NULL
    // when nothing is pending. The columns above stay untouched until approval.
    pendingChanges: jsonb('pending_changes').$type<EventPendingChanges>(),
    pendingSubmittedAt: timestamp('pending_submitted_at'),
    // Postponement. Set when the organizer postpones the event (or an
    // approved edit moves a live event's date later after tickets sold).
    // NULL when it was never postponed. An event counts as postponed until
    // it has taken place, and so does one whose date is TBD (see
    // packages/db/src/notices). Its ticket holders are emailed when it is
    // postponed, and its paying buyers again whenever the organizer is paid
    // out while it is still postponed.
    postponedAt: timestamp('postponed_at'),
    // The date it was due to happen before it was first postponed.
    postponedFromDate: text('postponed_from_date'),
    // The organizer's message to ticket holders about the postponement.
    postponementNote: text('postponement_note').notNull().default(''),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('events_organizer_idx').on(t.organizerId),
    index('events_status_idx').on(t.status),
  ]
)

export const eventsRelations = relations(events, ({ many, one }) => ({
  organizer: one(user, {
    fields: [events.organizerId],
    references: [user.id],
  }),
  tiers: many(ticketTiers),
  vendors: many(eventVendors),
  externalInvites: many(externalVendorInvites),
  orders: many(orders),
  activity: many(activityLog),
}))

// ─── Ticket Tiers ──────────────────────────────────────────────────────────

export const ticketTiers = pgTable(
  'ticket_tiers',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    name: text('name').notNull(),
    // General tier: tickets on sale. Table tier: seats in all its tables
    // (tables × seats per table).
    quantity: integer('quantity').notNull(),
    // Stored in minor units (e.g., kobo / cents) to avoid float drift.
    // bigint: a table can cost more than int4's ₦21.47M ceiling.
    //
    // A table tier stores the price of the cheapest thing it sells, so every
    // "from ₦X" and price sort stays right without knowing about tables: the
    // seat price, or for a table-only tier the table price. Read a table
    // tier's prices through tablePricing() in packages/api/src/lib/seating.
    priceMinor: bigint('price_minor', { mode: 'number' }).notNull(),
    // General tier: tickets sold. Table tier: seats booked (paid, or recorded
    // as sold through another channel). Holds are not counted here.
    sold: integer('sold').notNull().default(0),
    sortOrder: integer('sort_order').notNull().default(0),

    // What the tier sells. 'table' tiers keep their inventory in
    // event_tables / event_seats / seat_claims (schema/seating.ts).
    kind: text('kind').$type<TicketTierKind>().notNull().default('general'),
    // Table tiers only (NULL on a general tier, enforced below).
    bookingMode: text('booking_mode').$type<TableBookingMode>(),
    seatsPerTable: integer('seats_per_table'),
    tablePrefix: text('table_prefix'),
    // The price of a whole table; NULL when only single seats are sold.
    tablePriceMinor: bigint('table_price_minor', { mode: 'number' }),
  },
  (t) => [
    index('ticket_tiers_event_idx').on(t.eventId),
    check('ticket_tiers_kind_valid', sql`${t.kind} in ('general', 'table')`),
    // A general tier carries no table settings; a table tier carries all of
    // them, a table price exactly when whole tables are on sale, and a seat
    // count that is a whole number of tables.
    check(
      'ticket_tiers_table_config',
      sql`(${t.kind} = 'general' and ${t.bookingMode} is null and ${t.seatsPerTable} is null and ${t.tablePrefix} is null and ${t.tablePriceMinor} is null) or (${t.kind} = 'table' and ${t.bookingMode} in ('individual_only', 'table_only', 'flexible') and ${t.seatsPerTable} > 0 and ${t.tablePrefix} is not null and (${t.bookingMode} = 'individual_only') = (${t.tablePriceMinor} is null) and ${t.quantity} % ${t.seatsPerTable} = 0)`
    ),
    check(
      'ticket_tiers_prices_non_negative',
      sql`${t.priceMinor} >= 0 and (${t.tablePriceMinor} is null or ${t.tablePriceMinor} >= 0)`
    ),
  ]
)

export const ticketTiersRelations = relations(ticketTiers, ({ one, many }) => ({
  event: one(events, {
    fields: [ticketTiers.eventId],
    references: [events.id],
  }),
  orders: many(orders),
}))

// ─── Event Vendors (registered vendors assigned/invited) ──────────────────

export type EventVendorStatus = 'invited' | 'accepted' | 'declined'

export const eventVendors = pgTable(
  'event_vendors',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    vendorId: text('vendor_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    status: text('status')
      .$type<EventVendorStatus>()
      .notNull()
      .default('invited'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('event_vendors_event_idx').on(t.eventId),
    index('event_vendors_vendor_idx').on(t.vendorId),
  ]
)

export const eventVendorsRelations = relations(eventVendors, ({ one }) => ({
  event: one(events, {
    fields: [eventVendors.eventId],
    references: [events.id],
  }),
  vendor: one(user, {
    fields: [eventVendors.vendorId],
    references: [user.id],
  }),
}))

// ─── External Vendor Invites (not registered on platform) ─────────────────

export type ExternalVendorInviteStatus = 'invited' | 'accepted' | 'declined'

export const externalVendorInvites = pgTable(
  'external_vendor_invites',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    businessName: text('business_name').notNull(),
    contactName: text('contact_name').notNull(),
    email: text('email').notNull(),
    phone: text('phone').notNull(),
    status: text('status')
      .$type<ExternalVendorInviteStatus>()
      .notNull()
      .default('invited'),
    // When the invite email went out (and the vendor was linked). Null until
    // an admin approves the event; see deliverExternalVendorInvites.
    sentAt: timestamp('sent_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [index('external_vendor_invites_event_idx').on(t.eventId)]
)

export const externalVendorInvitesRelations = relations(
  externalVendorInvites,
  ({ one }) => ({
    event: one(events, {
      fields: [externalVendorInvites.eventId],
      references: [events.id],
    }),
  })
)

// ─── Orders ───────────────────────────────────────────────────────────────

export type OrderStatus =
  'pending' | 'paid' | 'refunded' | 'cancelled' | 'failed'

// What an order pays for. 'ticket' orders carry their lines in order_items;
// the others point at the row they pay for through orders.referenceId.
export type OrderType =
  'ticket' | 'registration_fee' | 'vendor_fee' | 'vote_purchase'

export const orders = pgTable(
  'orders',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    // Every order placed before this column existed was a ticket order, so
    // 'ticket' is the default and the migration backfills them to it.
    type: text('type').$type<OrderType>().notNull().default('ticket'),
    // Points to the row `type` says the order pays for: a form submission for
    // 'registration_fee', the CONTEST for 'vote_purchase'. Not the entry —
    // buying votes grants a balance held per (contest, voter) in
    // vote_credits, and the voter chooses who to spend it on afterwards, so a
    // purchase names no entry. NULL for 'ticket' orders, whose lines live in
    // order_items.
    // Not declared as a real FK because it's polymorphic.
    referenceId: text('reference_id'),
    // Legacy single-tier pointer. Nullable since a multi-tier order carries
    // its lines in `order_items` instead; kept (and backfilled) so existing
    // single-tier orders still resolve a tier. New orders leave this null.
    tierId: text('tier_id').references(() => ticketTiers.id, {
      onDelete: 'cascade',
      onUpdate: 'cascade',
    }),
    buyerId: text('buyer_id').references(() => user.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    // Guest checkout — captured even when buyerId is set so we have a record
    // of what was entered at purchase time.
    buyerEmail: text('buyer_email').notNull().default(''),
    buyerName: text('buyer_name').notNull().default(''),
    buyerPhone: text('buyer_phone').notNull().default(''),
    quantity: integer('quantity').notNull(),
    // subtotalMinor = priceMinor × quantity (tickets only)
    // feeMinor      = platform service fee applied at checkout
    // totalMinor    = subtotalMinor + feeMinor (this is what the buyer pays)
    // bigint: an order of several tables passes int4's ₦21.47M ceiling.
    subtotalMinor: bigint('subtotal_minor', { mode: 'number' })
      .notNull()
      .default(0),
    // Voucher discount applied to the subtotal (minor units). 0 when none.
    discountMinor: bigint('discount_minor', { mode: 'number' })
      .notNull()
      .default(0),
    feeMinor: bigint('fee_minor', { mode: 'number' }).notNull().default(0),
    totalMinor: bigint('total_minor', { mode: 'number' }).notNull(),
    // Soft pointer to vouchers.id (no FK: vouchers references events, so a real
    // FK here would form an import cycle — same pattern as reports.subjectId).
    // The applied amount is captured in discountMinor regardless.
    voucherId: text('voucher_id'),
    // True while this order holds one of the voucher's uses (claimed at
    // checkout, given back if the order goes unpaid). See the redemption
    // accounting notes in packages/api/src/lib/vouchers.ts.
    voucherCounted: boolean('voucher_counted').notNull().default(false),
    // Group ("For Multiple") orders: the per-attendee recipients captured at
    // checkout. NULL for a "For Myself" order. Needed because paid orders mint
    // their tickets later (at webhook fulfillment), so the attendee list has to
    // survive between checkout and payment. Post-fulfillment the source of
    // truth is each ticket's recipient columns.
    attendees:
      jsonb('attendees').$type<
        { name: string; email: string; tierId: string }[]
      >(),
    status: text('status').$type<OrderStatus>().notNull().default('pending'),
    // Flutterwave correlation — tx_ref is what we send, transaction_id is
    // what FW returns once the customer pays. On a 'failed' order a
    // transaction_id is the charge fulfilment rejected (underpaid or wrong
    // currency) and still needs a refund; see fulfillOrder.
    flwTxRef: text('flw_tx_ref'),
    flwTransactionId: text('flw_transaction_id'),
    ticketsPdfUrl: text('tickets_pdf_url'),
    paidAt: timestamp('paid_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),

    // Seat orders only. Until this moment the order's seats are held for it
    // (seat_claims kind 'hold'); after it they go back on sale, and a payment
    // that lands later is honoured only if the seats can be taken again.
    holdExpiresAt: timestamp('hold_expires_at'),
    // The key the buyer's browser sent with a seat checkout, so a repeated
    // request (a double click, a retry after a dropped response) returns the
    // same order instead of holding a second set of seats. Unique.
    idempotencyKey: text('idempotency_key'),
    // Flutterwave's hosted payment page for this order, kept so the buyer can
    // go back to it while the seats are still held.
    checkoutUrl: text('checkout_url'),
    // Soft pointer to event_sales_channels.id: a sale the organizer recorded
    // from another channel. Such orders are paid at ₦0 on Ticketeur.
    salesChannelId: text('sales_channel_id'),
  },
  (t) => [
    index('orders_event_idx').on(t.eventId),
    uniqueIndex('orders_idempotency_key_idx')
      .on(t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    index('orders_buyer_idx').on(t.buyerId),
    index('orders_flw_tx_ref_idx').on(t.flwTxRef),
    index('orders_buyer_email_idx').on(t.buyerEmail),
    index('orders_reference_idx').on(t.type, t.referenceId),
  ]
)

export const ordersRelations = relations(orders, ({ one, many }) => ({
  event: one(events, {
    fields: [orders.eventId],
    references: [events.id],
  }),
  tier: one(ticketTiers, {
    fields: [orders.tierId],
    references: [ticketTiers.id],
  }),
  buyer: one(user, {
    fields: [orders.buyerId],
    references: [user.id],
  }),
  items: many(orderItems),
  tickets: many(tickets),
}))

// ─── Order Items (one line per tier within an order) ──────────────────────

export type OrderItemUnit = 'ticket' | 'seat' | 'table'

// An order can span multiple tiers (e.g. 2× VIP + 1× General). Each line
// snapshots the tier name and unit price at purchase time so receipts stay
// correct even if the tier is later renamed or repriced.
export const orderItems = pgTable(
  'order_items',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    tierId: text('tier_id')
      .notNull()
      .references(() => ticketTiers.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    tierName: text('tier_name').notNull(),
    // Snapshot of the price of one `unit` at purchase time (minor units).
    unitPriceMinor: bigint('unit_price_minor', { mode: 'number' }).notNull(),
    // How many `unit`s: tickets, seats or whole tables.
    quantity: integer('quantity').notNull(),
    // What one unit is: a 'ticket' of a general tier, or a 'seat' or a whole
    // 'table' of a table tier. A table line's quantity counts tables, so its
    // revenue is counted once per table, never per guest.
    unit: text('unit').$type<OrderItemUnit>().notNull().default('ticket'),
  },
  (t) => [
    index('order_items_order_idx').on(t.orderId),
    index('order_items_tier_idx').on(t.tierId),
  ]
)

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
  order: one(orders, {
    fields: [orderItems.orderId],
    references: [orders.id],
  }),
  tier: one(ticketTiers, {
    fields: [orderItems.tierId],
    references: [ticketTiers.id],
  }),
}))

// ─── Tickets ──────────────────────────────────────────────────────────────

export const tickets = pgTable(
  'tickets',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id')
      .notNull()
      .references(() => orders.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    tierId: text('tier_id')
      .notNull()
      .references(() => ticketTiers.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    // Opaque token used for QR + check-in. Distinct from the row id so we
    // can rotate it (e.g. on reissue) without breaking foreign keys.
    code: text('code').notNull().unique(),
    // Recipient of this specific ticket. For a "For Myself" order these mirror
    // the buyer; for a "For Multiple" (group) order each ticket carries its own
    // attendee, and the confirmation email goes to recipientEmail.
    recipientName: text('recipient_name'),
    recipientEmail: text('recipient_email'),
    checkedIn: boolean('checked_in').notNull().default(false),
    checkedInAt: timestamp('checked_in_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    // Table tiers: the seat this pass admits to. NULL for general tickets.
    seatId: text('seat_id').references(() => eventSeats.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    // Set when the pass is withdrawn (its booking was cancelled). A revoked
    // pass never admits anyone, whatever its order says.
    revokedAt: timestamp('revoked_at'),
    // When the buyer last emailed this pass to its guest (table bookings:
    // the buyer names each guest after paying and sends them their pass).
    // Also what keeps a pass from being re-sent over and over.
    passSentAt: timestamp('pass_sent_at'),
  },
  (t) => [
    index('tickets_order_idx').on(t.orderId),
    index('tickets_event_idx').on(t.eventId),
    index('tickets_code_idx').on(t.code),
    // One live pass per seat. A seat whose booking was cancelled can be sold
    // again; the old pass is revoked first.
    uniqueIndex('tickets_live_seat_idx')
      .on(t.seatId)
      .where(sql`${t.seatId} is not null and ${t.revokedAt} is null`),
  ]
)

export const ticketsRelations = relations(tickets, ({ one }) => ({
  seat: one(eventSeats, {
    fields: [tickets.seatId],
    references: [eventSeats.id],
  }),
  order: one(orders, {
    fields: [tickets.orderId],
    references: [orders.id],
  }),
  event: one(events, {
    fields: [tickets.eventId],
    references: [events.id],
  }),
  tier: one(ticketTiers, {
    fields: [tickets.tierId],
    references: [ticketTiers.id],
  }),
}))

// ─── Activity Log ─────────────────────────────────────────────────────────

export type ActivityType =
  | 'event.created'
  | 'event.updated'
  | 'event.archived'
  | 'event.published'
  | 'event.deleted'
  | 'event.edit_submitted'
  | 'event.edit_approved'
  | 'event.edit_rejected'
  | 'event.postponed'
  | 'order.placed'

export const activityLog = pgTable(
  'activity_log',
  {
    id: text('id').primaryKey(),
    organizerId: text('organizer_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    eventId: text('event_id').references(() => events.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    type: text('type').$type<ActivityType>().notNull(),
    payload: jsonb('payload')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('activity_log_organizer_idx').on(t.organizerId),
    index('activity_log_created_idx').on(t.createdAt),
  ]
)

export const activityLogRelations = relations(activityLog, ({ one }) => ({
  organizer: one(user, {
    fields: [activityLog.organizerId],
    references: [user.id],
  }),
  event: one(events, {
    fields: [activityLog.eventId],
    references: [events.id],
  }),
}))

// ─── Reports / Moderation Flags ───────────────────────────────────────────

export type ReportSubjectType = 'vendor' | 'organizer' | 'attendee' | 'event'
export type ReportStatus = 'open' | 'dismissed' | 'actioned'

export const reports = pgTable(
  'reports',
  {
    id: text('id').primaryKey(),
    subjectType: text('subject_type').$type<ReportSubjectType>().notNull(),
    // Points to user.id for {vendor, organizer, attendee} or events.id for event.
    // Not declared as a real FK because it's polymorphic.
    subjectId: text('subject_id').notNull(),
    reason: text('reason').notNull(),
    detail: text('detail').notNull().default(''),
    reportedBy: text('reported_by').references(() => user.id, {
      onDelete: 'set null',
      onUpdate: 'cascade',
    }),
    status: text('status').$type<ReportStatus>().notNull().default('open'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    resolvedAt: timestamp('resolved_at'),
  },
  (t) => [
    index('reports_status_idx').on(t.status),
    index('reports_subject_idx').on(t.subjectType, t.subjectId),
  ]
)

export const reportsRelations = relations(reports, ({ one }) => ({
  reporter: one(user, {
    fields: [reports.reportedBy],
    references: [user.id],
  }),
}))
