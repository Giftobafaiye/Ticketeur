import {
  pgTable,
  text,
  timestamp,
  integer,
  index,
  uniqueIndex,
  check,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'

import { events } from './events'

// ─── Event notices ──────────────────────────────────────────────────────────
//
// Emails Ticketeur owes the people who bought tickets to an event, queued one
// row per person so they can be sent in bulk (through Brevo: Resend's free
// plan stops at about 200 a day) and retried without ever sending one twice.
// Rows are written in the same transaction as the change that makes them due,
// so a postponement or a payout can't happen without its notices queued.
//
//   event_postponed        the organizer postponed the event (to every
//                          ticket holder and paying buyer)
//   organizer_paid         the organizer was paid out while the event is
//                          postponed (to every buyer who paid for a ticket)
//   admin_event_postponed  an organizer postponed an event (to each admin)
//
// See packages/db/src/notices for who gets which, and
// packages/api/src/lib/event-notices.ts for the sending.

export type EventNoticeKind =
  'event_postponed' | 'organizer_paid' | 'admin_event_postponed'

/**
 *   pending  waiting to be sent (also after a failed attempt, until the
 *            attempts run out)
 *   sending  claimed by a sender; back to pending if it never finishes
 *   sent     Brevo accepted it
 *   failed   gave up after repeated refusals
 */
export type EventNoticeStatus = 'pending' | 'sending' | 'sent' | 'failed'

export const eventNotices = pgTable(
  'event_notices',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<EventNoticeKind>().notNull(),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    // The payout that made an organizer_paid notice due (soft pointer).
    payoutId: text('payout_id'),
    // One sending: every row with the same key carries the same message, so a
    // person is told about one postponement, or one payout, once.
    batchKey: text('batch_key').notNull(),
    email: text('email').notNull(),
    name: text('name').notNull().default(''),
    status: text('status')
      .$type<EventNoticeStatus>()
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error').notNull().default(''),
    // Brevo's id for the message, once sent.
    messageId: text('message_id'),
    claimedAt: timestamp('claimed_at'),
    sentAt: timestamp('sent_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('event_notices_batch_email_idx').on(
      t.batchKey,
      sql`lower(${t.email})`
    ),
    index('event_notices_status_idx').on(t.status, t.createdAt),
    index('event_notices_recent_idx').on(t.eventId, t.kind, t.createdAt),
    index('event_notices_payout_idx').on(t.payoutId),
    check(
      'event_notices_kind_valid',
      sql`${t.kind} in ('event_postponed', 'organizer_paid', 'admin_event_postponed')`
    ),
    check(
      'event_notices_status_valid',
      sql`${t.status} in ('pending', 'sending', 'sent', 'failed')`
    ),
  ]
)
