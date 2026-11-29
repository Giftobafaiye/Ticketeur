import {
  pgTable,
  text,
  timestamp,
  integer,
  jsonb,
  index,
  uniqueIndex,
  check,
} from 'drizzle-orm/pg-core'
import { relations, sql } from 'drizzle-orm'

import { events, orders, ticketTiers } from './events'

// ─── Seating: tables, seats, and the claims on them ────────────────────────
//
// A 'table' ticket tier (ticket_tiers.kind) sells seats at tables. The same
// physical seats are sold two ways, singly and as whole tables, so both draw
// from ONE inventory: the rows below. Nothing here keeps a "tables left"
// counter. Whether a seat or a table is free is read off the claims, every
// time, so the two ways of selling can never disagree.
//
//   event_tables   one row per physical table (G-001, G-002 …)
//   event_seats    one row per seat at it (G-001-S01 …), created with the
//                  table, in the same transaction
//   seat_claims    who has a seat: a checkout's hold, a booking, or an
//                  organizer's block. At most ONE active claim per seat —
//                  a partial unique index, so the database itself refuses a
//                  second one, whatever the application does.
//   inventory_events  the audit trail of every change to the above
//
// The rules that use these live in packages/api/src/lib/seating.

/** What a tier sells: counted tickets, or seats at tables. */
export type TicketTierKind = 'general' | 'table'

/**
 * How a table tier's seats may be bought:
 *   individual_only  single seats only
 *   table_only       whole tables only
 *   flexible         both, from the same seats
 */
export type TableBookingMode = 'individual_only' | 'table_only' | 'flexible'

/** An organizer can take a whole table off sale ('blocked'). */
export type EventTableStatus = 'active' | 'blocked'

/**
 *   hold     a checkout is paying for it; lapses at expires_at
 *   booked   paid for (or recorded as sold through another channel)
 *   blocked  the organizer took this one seat off sale
 */
export type SeatClaimKind = 'hold' | 'booked' | 'blocked'

/**
 * Which way a hold or booking bought the seat: on its own, or as part of a
 * whole table. Blocks have no unit.
 */
export type SeatClaimUnit = 'seat' | 'table'

/** Why an active claim ended. */
export type SeatClaimReleaseReason =
  // The hold lapsed before payment arrived.
  | 'expired'
  // The buyer gave the seats up before paying.
  | 'cancelled'
  // Every payment attempt failed, or the charge was rejected.
  | 'payment_failed'
  // The organizer put a blocked seat back on sale.
  | 'unblocked'
  // An admin cancelled a paid booking.
  | 'booking_cancelled'

/** Who changed the inventory, for the audit trail. */
export type InventoryActorType = 'organizer' | 'admin' | 'buyer' | 'system'

// ─── Sales channels ─────────────────────────────────────────────────────────

// Somewhere other than Ticketeur that sells some of an event's tables, such as
// the organizer's own website or a corporate sales desk. A table allocated to
// a channel (event_tables.channel_id) is that channel's alone: it is not on
// sale here, and its seats go with it. Ticketeur cannot see into another
// system, so the organizer records those sales here to keep the inventory
// true (an order at ₦0 with sales_channel_id set).
export const eventSalesChannels = pgTable(
  'event_sales_channels',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    name: text('name').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('event_sales_channels_name_idx').on(
      t.eventId,
      sql`lower(${t.name})`
    ),
  ]
)

// ─── Tables ─────────────────────────────────────────────────────────────────

export const eventTables = pgTable(
  'event_tables',
  {
    id: text('id').primaryKey(),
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
    // The table number guests see: the tier's prefix and the position,
    // e.g. 'G-001'. Unique within the event.
    label: text('label').notNull(),
    // 1, 2, 3 … within the tier. New tables are added at the end, and a tier
    // shrinks from the end.
    position: integer('position').notNull(),
    // Seats at this table. Always equals the number of event_seats rows for
    // it; the seat generator keeps them in step.
    capacity: integer('capacity').notNull(),
    status: text('status')
      .$type<EventTableStatus>()
      .notNull()
      .default('active'),
    // NULL: sold on Ticketeur. Otherwise the channel this table belongs to.
    channelId: text('channel_id').references(() => eventSalesChannels.id, {
      onDelete: 'restrict',
      onUpdate: 'cascade',
    }),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('event_tables_label_idx').on(t.eventId, t.label),
    uniqueIndex('event_tables_position_idx').on(t.tierId, t.position),
    index('event_tables_tier_idx').on(t.tierId),
    check('event_tables_capacity_positive', sql`${t.capacity} > 0`),
    check(
      'event_tables_status_valid',
      sql`${t.status} in ('active', 'blocked')`
    ),
  ]
)

// ─── Seats ──────────────────────────────────────────────────────────────────

export const eventSeats = pgTable(
  'event_seats',
  {
    id: text('id').primaryKey(),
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
    tableId: text('table_id')
      .notNull()
      .references(() => eventTables.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    // 1 … capacity at its table.
    number: integer('number').notNull(),
    // e.g. 'G-001-S01'. Unique within the event.
    label: text('label').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('event_seats_number_idx').on(t.tableId, t.number),
    uniqueIndex('event_seats_label_idx').on(t.eventId, t.label),
    index('event_seats_tier_idx').on(t.tierId),
  ]
)

// ─── Claims ─────────────────────────────────────────────────────────────────

// The single source of truth for who has a seat. A claim is active while
// released_at is NULL. A hold past its expires_at is still active in this
// table until someone releases it, but it counts as free everywhere
// availability is read, and the next checkout on that tier releases it first.
//
// Rows are never deleted (only released), so the history of every seat stays
// readable. The one exception is the cascade when an organizer removes a
// table that nobody holds.
export const seatClaims = pgTable(
  'seat_claims',
  {
    id: text('id').primaryKey(),
    seatId: text('seat_id')
      .notNull()
      .references(() => eventSeats.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    // Copied from the seat so availability can be read per table or per tier
    // without a join.
    tableId: text('table_id')
      .notNull()
      .references(() => eventTables.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    tierId: text('tier_id')
      .notNull()
      .references(() => ticketTiers.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    kind: text('kind').$type<SeatClaimKind>().notNull(),
    // How a hold or booking bought this seat. NULL for a block.
    unit: text('unit').$type<SeatClaimUnit>(),
    // The order a hold or booking belongs to. NULL for a block.
    orderId: text('order_id').references(() => orders.id, {
      onDelete: 'cascade',
      onUpdate: 'cascade',
    }),
    // Holds only: when the hold lapses (database clock).
    expiresAt: timestamp('expires_at'),
    releasedAt: timestamp('released_at'),
    releaseReason: text('release_reason').$type<SeatClaimReleaseReason>(),
    // Free text from the organizer, e.g. why a seat is blocked.
    note: text('note').notNull().default(''),
    // Soft pointer to the user who made a block. NULL for buyers' claims.
    createdBy: text('created_by'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    // The invariant everything else rests on: one active claim per seat.
    // Two checkouts racing for the same seat cannot both insert a claim; the
    // second waits for the first to commit and is then refused.
    uniqueIndex('seat_claims_active_seat_idx')
      .on(t.seatId)
      .where(sql`${t.releasedAt} is null`),
    index('seat_claims_active_table_idx')
      .on(t.tableId)
      .where(sql`${t.releasedAt} is null`),
    index('seat_claims_active_tier_idx')
      .on(t.tierId)
      .where(sql`${t.releasedAt} is null`),
    index('seat_claims_order_idx').on(t.orderId),
    index('seat_claims_hold_expiry_idx')
      .on(t.expiresAt)
      .where(sql`${t.kind} = 'hold' and ${t.releasedAt} is null`),
    check(
      'seat_claims_kind_valid',
      sql`${t.kind} in ('hold', 'booked', 'blocked')`
    ),
    // Holds and bookings belong to an order and say how the seat was bought;
    // blocks have neither.
    check(
      'seat_claims_owner',
      sql`(${t.kind} = 'blocked') = (${t.orderId} is null) and (${t.kind} = 'blocked') = (${t.unit} is null)`
    ),
    check(
      'seat_claims_unit_valid',
      sql`${t.unit} is null or ${t.unit} in ('seat', 'table')`
    ),
    // Only a hold lapses.
    check(
      'seat_claims_hold_expiry',
      sql`(${t.kind} = 'hold') = (${t.expiresAt} is not null)`
    ),
    check(
      'seat_claims_release',
      sql`(${t.releasedAt} is null) = (${t.releaseReason} is null)`
    ),
  ]
)

// ─── Audit ──────────────────────────────────────────────────────────────────

// Append-only record of every inventory change: tables added or removed,
// blocks, channel moves, holds, bookings, releases, cancellations. Soft
// pointers (no foreign keys), so a row still reads correctly after a table
// it names has been removed.
export const inventoryEvents = pgTable(
  'inventory_events',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    tierId: text('tier_id'),
    tableId: text('table_id'),
    seatId: text('seat_id'),
    orderId: text('order_id'),
    // e.g. 'tables_created', 'hold_created', 'booking_confirmed'.
    action: text('action').notNull(),
    // What changed: labels, counts, previous and new state.
    detail: jsonb('detail')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    actorType: text('actor_type').$type<InventoryActorType>().notNull(),
    actorId: text('actor_id'),
    actorName: text('actor_name').notNull().default(''),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    index('inventory_events_event_idx').on(t.eventId, t.createdAt),
    index('inventory_events_order_idx').on(t.orderId),
  ]
)

// ─── Relations ──────────────────────────────────────────────────────────────

export const eventSalesChannelsRelations = relations(
  eventSalesChannels,
  ({ one, many }) => ({
    event: one(events, {
      fields: [eventSalesChannels.eventId],
      references: [events.id],
    }),
    tables: many(eventTables),
  })
)

export const eventTablesRelations = relations(eventTables, ({ one, many }) => ({
  event: one(events, {
    fields: [eventTables.eventId],
    references: [events.id],
  }),
  tier: one(ticketTiers, {
    fields: [eventTables.tierId],
    references: [ticketTiers.id],
  }),
  channel: one(eventSalesChannels, {
    fields: [eventTables.channelId],
    references: [eventSalesChannels.id],
  }),
  seats: many(eventSeats),
}))

export const eventSeatsRelations = relations(eventSeats, ({ one, many }) => ({
  table: one(eventTables, {
    fields: [eventSeats.tableId],
    references: [eventTables.id],
  }),
  claims: many(seatClaims),
}))

export const seatClaimsRelations = relations(seatClaims, ({ one }) => ({
  seat: one(eventSeats, {
    fields: [seatClaims.seatId],
    references: [eventSeats.id],
  }),
  order: one(orders, {
    fields: [seatClaims.orderId],
    references: [orders.id],
  }),
}))
