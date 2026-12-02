import { sql } from 'drizzle-orm'

import type { DbExecutor, DbTransaction } from '../payouts/transitions'

// Who is owed an email when an event is postponed, and when its organizer is
// paid out while it is still postponed. Queued into event_notices (see
// schema/notices.ts), in the caller's transaction, so the change and its
// notices commit together. Imports no database client and no environment:
// callers pass the transaction they are already in. Used by the API (both
// apps) and, through transitionPayout, by the Trigger.dev payout worker.
//
// "Postponed" means: postponed_at is set (the organizer postponed it, or an
// approved edit moved its date later after tickets sold), or its date is TBD.
// It stays postponed until it has taken place (its last day is before today,
// UTC, the same rule as hasEnded in packages/api/src/lib/predicates.ts).

const today = () => new Date().toISOString().slice(0, 10)

/** SQL condition: event `e` is postponed and hasn't taken place. */
function postponedAndUpcoming(day: string) {
  return sql`(e.postponed_at is not null or e.event_date is null)
    and (e.event_date is null or coalesce(e.end_date, e.event_date) >= ${day})`
}

/** One sending's key: a person is told about one postponement once. */
export function postponementBatchKey(
  eventId: string,
  postponedAt: Date
): string {
  return `pp:${eventId}:${postponedAt.getTime()}`
}

/**
 * Everyone holding a live pass to the event, and everyone who paid for one,
 * each address once: told the event was postponed. Free tickets and sales
 * recorded from other channels are included (they have passes too).
 * Returns how many were queued.
 */
export async function enqueuePostponementNotices(
  tx: DbTransaction,
  args: { eventId: string; batchKey: string }
): Promise<number> {
  const rows = await tx.execute(sql`
    insert into event_notices (id, kind, event_id, batch_key, email, name)
    select 'ntc_' || gen_random_uuid()::text, 'event_postponed', ${args.eventId},
           ${args.batchKey}, d.email, d.name
      from (
        select distinct on (lower(p.email)) p.email, p.name
          from (
            select coalesce(nullif(trim(t.recipient_email), ''), o.buyer_email) as email,
                   coalesce(nullif(trim(t.recipient_name), ''), o.buyer_name, '') as name
              from tickets t
              join orders o on o.id = t.order_id
             where t.event_id = ${args.eventId}
               and o.status = 'paid'
               and t.revoked_at is null
            union all
            select o.buyer_email, o.buyer_name
              from orders o
             where o.event_id = ${args.eventId}
               and o.type = 'ticket'
               and o.status = 'paid'
          ) p
         where p.email is not null and position('@' in p.email) > 1
         order by lower(p.email), length(p.name) desc
      ) d
    on conflict do nothing
    returning id
  `)
  return rows.length
}

/** Each admin, told an organizer postponed an event. */
export async function enqueueAdminPostponedNotices(
  tx: DbTransaction,
  args: { eventId: string; batchKey: string }
): Promise<number> {
  const rows = await tx.execute(sql`
    insert into event_notices (id, kind, event_id, batch_key, email, name)
    select 'ntc_' || gen_random_uuid()::text, 'admin_event_postponed',
           ${args.eventId}, ${`admin:${args.batchKey}`}, u.email, u.name
      from "user" u
     where u.role = 'admin' and position('@' in u.email) > 1
    on conflict do nothing
    returning id
  `)
  return rows.length
}

/**
 * The organizer was just paid out: every buyer who paid (more than ₦0) for a
 * ticket to one of their postponed events that hasn't taken place is told,
 * once per payout and at most once a day per event. Called by
 * transitionPayout, in the transaction that marks the payout paid, whichever
 * path got it there (an admin recording a manual payment, or the transfer
 * worker). Returns how many were queued.
 */
export async function enqueuePayoutNotices(
  tx: DbTransaction,
  payout: { id: string; organizerId: string }
): Promise<number> {
  const rows = await tx.execute(sql`
    insert into event_notices (id, kind, event_id, payout_id, batch_key, email, name)
    select 'ntc_' || gen_random_uuid()::text, 'organizer_paid', b.event_id,
           ${payout.id}, 'po:' || ${payout.id} || ':' || b.event_id, b.email, b.name
      from (
        select distinct on (o.event_id, lower(o.buyer_email))
               o.event_id, o.buyer_email as email, o.buyer_name as name
          from orders o
          join events e on e.id = o.event_id
         where e.organizer_id = ${payout.organizerId}
           and ${postponedAndUpcoming(today())}
           and o.type = 'ticket'
           and o.status = 'paid'
           and o.total_minor > 0
           and position('@' in o.buyer_email) > 1
         order by o.event_id, lower(o.buyer_email), o.created_at desc
      ) b
     where not exists (
       select 1 from event_notices n
        where n.event_id = b.event_id
          and n.kind = 'organizer_paid'
          and lower(n.email) = lower(b.email)
          and n.created_at > now() - interval '24 hours'
     )
    on conflict do nothing
    returning id
  `)
  return rows.length
}

export type PostponedEventSummary = {
  id: string
  title: string
  eventDate: string | null
  postponedFromDate: string | null
  // Distinct buyers who paid more than ₦0: who a payout would email.
  payingBuyers: number
}

/**
 * The organizer's postponed events that haven't taken place, with how many
 * paying buyers each has: what the organizer and the admin are warned about
 * before a payout.
 */
export async function loadPostponedEvents(
  db: DbExecutor,
  organizerId: string
): Promise<PostponedEventSummary[]> {
  const rows = (await db.execute(sql`
    select e.id, e.title, e.event_date, e.postponed_from_date,
           count(distinct lower(o.buyer_email)) filter (
             where o.type = 'ticket' and o.status = 'paid' and o.total_minor > 0
           )::int as paying_buyers
      from events e
      left join orders o on o.event_id = e.id
     where e.organizer_id = ${organizerId}
       and e.status in ('upcoming', 'suspended', 'archived')
       and ${postponedAndUpcoming(today())}
     group by e.id
     order by e.event_date nulls first, e.title
  `)) as unknown as {
    id: string
    title: string
    event_date: string | null
    postponed_from_date: string | null
    paying_buyers: number
  }[]
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    eventDate: r.event_date,
    postponedFromDate: r.postponed_from_date,
    payingBuyers: Number(r.paying_buyers),
  }))
}

/**
 * How many people a postponement of this event would email (each address
 * once): every live pass holder and every paying buyer.
 */
export async function countPostponementRecipients(
  db: DbExecutor,
  eventId: string
): Promise<number> {
  const rows = (await db.execute(sql`
    select count(distinct lower(p.email))::int as n
      from (
        select coalesce(nullif(trim(t.recipient_email), ''), o.buyer_email) as email
          from tickets t
          join orders o on o.id = t.order_id
         where t.event_id = ${eventId}
           and o.status = 'paid'
           and t.revoked_at is null
        union all
        select o.buyer_email
          from orders o
         where o.event_id = ${eventId}
           and o.type = 'ticket'
           and o.status = 'paid'
      ) p
     where p.email is not null and position('@' in p.email) > 1
  `)) as unknown as { n: number }[]
  return Number(rows[0]?.n ?? 0)
}

/** Whether the event has any paid ticket order (anyone to tell). */
export async function hasPaidTicketOrders(
  db: DbExecutor,
  eventId: string
): Promise<boolean> {
  const rows = await db.execute(sql`
    select 1 from orders
     where event_id = ${eventId} and type = 'ticket' and status = 'paid'
     limit 1
  `)
  return rows.length > 0
}
