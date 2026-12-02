// Sending the emails queued in event_notices (packages/db/src/notices): when
// an event is postponed, and when its organizer is paid out while it is still
// postponed. Runs in the web app, where Brevo's key is.
//
// Called straight after the change that queued them (the postpone action, an
// admin recording a payout as paid), by POST /api/cron/deliver-notices (which
// the Trigger.dev worker calls when it settles a transfer), and by the
// 15-minute reconciliation cron as the backstop. Any number of these can run
// at once: rows are claimed with FOR UPDATE SKIP LOCKED, so each is sent by
// one sender. A row a sender claimed and never finished goes back to pending
// after an hour. A row Brevo refuses waits RETRY_AFTER before it is tried
// again (so one run doesn't spend all its attempts in seconds), and is marked
// failed after 5 tries.

import { eq, inArray, sql } from 'drizzle-orm'

import { db, eventNotices, events, payouts, user } from '@ticketur/db'

import { getBaseUrl } from './base-url'
import {
  BREVO_BATCH_SIZE,
  sendBrevoBatch,
  type BrevoVersion,
} from './brevo-batch'
import {
  renderAdminPostponedEmail,
  renderOrganizerPaidEmail,
  renderPostponedEmail,
  type NoticeEvent,
} from './notice-emails'

const MAX_ATTEMPTS = 5
const CLAIM_SIZE = 200
const RETRY_AFTER = sql.raw(`interval '5 minutes'`)

type NoticeRow = typeof eventNotices.$inferSelect

export type DeliverySummary = {
  sent: number
  // Refused this time, to be tried again.
  retrying: number
  // Refused too often: given up on.
  failed: number
  // Still waiting when the run stopped.
  remaining: number
}

function chunk<T>(rows: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size))
  return out
}

async function claim(): Promise<NoticeRow[]> {
  return db
    .update(eventNotices)
    .set({
      status: 'sending',
      claimedAt: sql`now()`,
      attempts: sql`${eventNotices.attempts} + 1`,
    })
    .where(
      inArray(
        eventNotices.id,
        sql`(select id from ${eventNotices} where status = 'pending' and (claimed_at is null or claimed_at < now() - ${RETRY_AFTER}) order by created_at limit ${CLAIM_SIZE} for update skip locked)`
      )
    )
    .returning()
}

type BatchContext = {
  event: NoticeEvent
  organizerName: string
  organizerEmail: string
  paidOutOn: Date | null
  holdersNotified: number
}

async function loadContext(rows: NoticeRow[]): Promise<BatchContext | null> {
  const first = rows[0]!
  const [ev] = await db
    .select({
      title: events.title,
      slug: events.slug,
      eventDate: events.eventDate,
      endDate: events.endDate,
      eventTime: events.eventTime,
      location: events.location,
      postponedFromDate: events.postponedFromDate,
      postponementNote: events.postponementNote,
      organizerName: user.orgName,
      organizerPersonName: user.name,
      organizerEmail: user.email,
    })
    .from(events)
    .innerJoin(user, eq(user.id, events.organizerId))
    .where(eq(events.id, first.eventId))
    .limit(1)
  if (!ev) return null

  let paidOutOn: Date | null = null
  if (first.kind === 'organizer_paid' && first.payoutId) {
    const [p] = await db
      .select({ paidAt: payouts.paidAt, updatedAt: payouts.updatedAt })
      .from(payouts)
      .where(eq(payouts.id, first.payoutId))
      .limit(1)
    paidOutOn = p?.paidAt ?? p?.updatedAt ?? first.createdAt
  }

  let holdersNotified = 0
  if (first.kind === 'admin_event_postponed') {
    const [row] = await db
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(eventNotices)
      .where(eq(eventNotices.batchKey, first.batchKey.replace(/^admin:/, '')))
    holdersNotified = row?.n ?? 0
  }

  return {
    event: {
      title: ev.title,
      slug: ev.slug,
      eventDate: ev.eventDate,
      endDate: ev.endDate,
      eventTime: ev.eventTime,
      location: ev.location,
      postponedFromDate: ev.postponedFromDate,
      postponementNote: ev.postponementNote,
    },
    organizerName: ev.organizerName || ev.organizerPersonName,
    organizerEmail: ev.organizerEmail,
    paidOutOn,
    holdersNotified,
  }
}

function render(
  row: NoticeRow,
  ctx: BatchContext,
  baseUrl: string
): BrevoVersion {
  const recipient = { email: row.email, name: row.name || undefined }
  const common = {
    recipientName: row.name,
    organizerName: ctx.organizerName,
    event: ctx.event,
    baseUrl,
  }
  const mail =
    row.kind === 'organizer_paid'
      ? renderOrganizerPaidEmail({
          ...common,
          paidOutOn: ctx.paidOutOn ?? row.createdAt,
        })
      : row.kind === 'admin_event_postponed'
        ? renderAdminPostponedEmail({
            ...common,
            organizerEmail: ctx.organizerEmail,
            holdersNotified: ctx.holdersNotified,
          })
        : renderPostponedEmail(common)
  return {
    to: recipient,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
  }
}

async function markSent(ids: string[], messageIds: string[]): Promise<void> {
  for (const [i, id] of ids.entries()) {
    await db
      .update(eventNotices)
      .set({
        status: 'sent',
        sentAt: new Date(),
        messageId: messageIds[i] || null,
        lastError: '',
      })
      .where(eq(eventNotices.id, id))
  }
}

async function markRefused(
  ids: string[],
  error: string
): Promise<{ retrying: number; failed: number }> {
  const rows = await db
    .update(eventNotices)
    .set({
      status: sql`case when ${eventNotices.attempts} >= ${MAX_ATTEMPTS} then 'failed' else 'pending' end`,
      lastError: error.slice(0, 500),
      // Kept: the claim time is when it was last tried, and the next try
      // waits RETRY_AFTER from it.
    })
    .where(inArray(eventNotices.id, ids))
    .returning({ status: eventNotices.status })
  const failed = rows.filter((r) => r.status === 'failed').length
  return { retrying: rows.length - failed, failed }
}

/** Sends what is queued, until the queue is empty or the time is up. */
export async function deliverEventNotices(
  opts: { budgetMs?: number; baseUrl?: string } = {}
): Promise<DeliverySummary> {
  const deadline = Date.now() + (opts.budgetMs ?? 20_000)
  const baseUrl = opts.baseUrl ?? getBaseUrl()
  const summary: DeliverySummary = {
    sent: 0,
    retrying: 0,
    failed: 0,
    remaining: 0,
  }

  // A sender that died mid-send left its rows claimed: give them back.
  await db
    .update(eventNotices)
    .set({ status: 'pending', claimedAt: null })
    .where(
      sql`${eventNotices.status} = 'sending' and ${eventNotices.claimedAt} < now() - interval '1 hour'`
    )

  while (Date.now() < deadline) {
    const claimed = await claim()
    if (claimed.length === 0) break

    const byBatch = new Map<string, NoticeRow[]>()
    for (const row of claimed) {
      const list = byBatch.get(row.batchKey) ?? []
      list.push(row)
      byBatch.set(row.batchKey, list)
    }

    for (const rows of byBatch.values()) {
      const ctx = await loadContext(rows).catch((err: unknown) => {
        console.error('[notices] could not load a batch', {
          batchKey: rows[0]?.batchKey,
          error: err,
        })
        return undefined
      })
      if (ctx === undefined) {
        const r = await markRefused(
          rows.map((r) => r.id),
          'could not load the event'
        )
        summary.retrying += r.retrying
        summary.failed += r.failed
        continue
      }
      if (ctx === null) {
        // The event is gone; its notices went with it (cascade). Nothing to do.
        continue
      }
      // Replies reach the organizer, who handles refunds. Admin notices
      // reply to nobody in particular.
      const replyTo =
        rows[0]!.kind !== 'admin_event_postponed' && ctx.organizerEmail
          ? { email: ctx.organizerEmail, name: ctx.organizerName || undefined }
          : null
      for (const part of chunk(rows, BREVO_BATCH_SIZE)) {
        try {
          const ids = await sendBrevoBatch({
            versions: part.map((row) => render(row, ctx, baseUrl)),
            replyTo,
            tags: [part[0]!.kind],
          })
          await markSent(
            part.map((r) => r.id),
            ids
          )
          summary.sent += part.length
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[notices] Brevo refused a batch', {
            batchKey: part[0]!.batchKey,
            kind: part[0]!.kind,
            recipients: part.length,
            error: message,
          })
          const r = await markRefused(
            part.map((p) => p.id),
            message
          )
          summary.retrying += r.retrying
          summary.failed += r.failed
        }
      }
    }
  }

  const [left] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(eventNotices)
    .where(eq(eventNotices.status, 'pending'))
  summary.remaining = left?.n ?? 0
  return summary
}

/** Sends what is queued without letting a failure reach the caller. */
export async function deliverEventNoticesSafely(
  opts: { budgetMs?: number; baseUrl?: string } = {}
): Promise<DeliverySummary | null> {
  try {
    return await deliverEventNotices(opts)
  } catch (err) {
    console.error('[notices] delivery run failed', { error: err })
    return null
  }
}
