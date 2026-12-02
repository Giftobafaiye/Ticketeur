// Postponement and payout notices, end to end against a real (LOCAL)
// Postgres: the Postpone action, edits that postpone, who is emailed when an
// organizer is paid out while an event is postponed, the once-a-day rule, and
// the sending (Brevo answered in-process). Commits its own users and events
// and deletes them at the end.
//
//   set -a && . ./.env; set +a
//   (cd packages/api && RESEND_API_KEY=re_placeholder \
//     BETTER_AUTH_SECRET=placeholder-placeholder-placeholder-42chars \
//     PAYOUTS_MODE=manual FLW_SECRET_KEY=FLWSECK_TEST-placeholder-X \
//     node ../../node_modules/.pnpm/tsx@4.23.15/node_modules/tsx/dist/cli.mjs \
//     src/notices.integration.ts)

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const databaseUrl = process.env.DATABASE_URL ?? ''
if (!/@(localhost|127\.0\.0\.1):\d+\//.test(databaseUrl)) {
  console.error('Refusing to run: DATABASE_URL is not a local database.')
  process.exit(1)
}
// Never the real Brevo account: the fake below answers.
process.env.BREVO_API_KEY = 'xkeysib-integration-test'

type BrevoCall = {
  replyTo?: { email: string }
  tags?: string[]
  messageVersions: {
    to: { email: string; name?: string }[]
    subject: string
    htmlContent: string
    textContent: string
  }[]
}
const brevoCalls: BrevoCall[] = []
let brevoRefuses = false
globalThis.fetch = (async (
  input: string | URL | Request,
  init?: RequestInit
) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status })
  if (url.hostname === 'api.brevo.com') {
    if (brevoRefuses)
      return reply(400, {
        code: 'invalid_parameter',
        message: 'refused for the test',
      })
    const body = JSON.parse(String(init?.body ?? '{}')) as BrevoCall
    brevoCalls.push(body)
    return reply(201, {
      messageIds: body.messageVersions.map(
        (_, i) => `<m${brevoCalls.length}.${i}@brevo>`
      ),
    })
  }
  return reply(200, { id: 'run_fake' })
}) as typeof fetch
process.on('unhandledRejection', () => {})

const {
  db,
  user,
  events,
  orders,
  tickets,
  ticketTiers,
  payouts,
  eventNotices,
  activityLog,
} = await import('@ticketur/db')
const { and, eq, inArray, sql } = await import('drizzle-orm')
const { appRouter } = await import('./routers/_app')
const { createCallerFactory } = await import('./trpc')
const { deliverEventNotices } = await import('./lib/event-notices')
const { transitionPayout, SYSTEM_ACTOR } = await import('@ticketur/db/payouts')

const createCaller = createCallerFactory(appRouter)
const run = Date.now().toString(36)
const tag = (p: string) => `${p}_ntc_${run}_${randomUUID().slice(0, 6)}`
const now = new Date()
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)

let checks = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  await fn()
  checks++
  console.log(`  ✔ ${label}`)
}
async function rejects(
  fn: () => Promise<unknown>,
  code: string,
  match?: RegExp
) {
  try {
    await fn()
  } catch (err) {
    const e = err as { code?: string; message?: string }
    assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`)
    if (match) assert.match(e.message ?? '', match)
    return
  }
  assert.fail(`expected ${code}`)
}
function sessionFor(u: {
  id: string
  role: string
  name: string
  email: string
}) {
  return {
    user: {
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    },
    session: {
      id: `s_${u.id}`,
      userId: u.id,
      token: `t_${u.id}`,
      expiresAt: new Date(now.getTime() + 3_600_000),
      createdAt: now,
      updatedAt: now,
    },
  } as never
}
const caller = (session: unknown) =>
  createCaller({ session: session as never, db: db as never, headers: null })

const org = {
  id: tag('usr'),
  role: 'organizer',
  name: 'Ada Organizer',
  email: `${tag('org')}@it.invalid`,
}
const other = {
  id: tag('usr'),
  role: 'organizer',
  name: 'Other Organizer',
  email: `${tag('oth')}@it.invalid`,
}
const admin = {
  id: tag('usr'),
  role: 'admin',
  name: 'IT Admin',
  email: `${tag('adm')}@it.invalid`,
}
const asOrg = caller(sessionFor(org))
const asOther = caller(sessionFor(other))
const asAdmin = caller(sessionFor(admin))
const mail = (n: string) => `${n}_${run}@it.invalid`

// A paid (or other) ticket order with its passes.
async function order(args: {
  eventId: string
  tierId: string
  buyer: string
  total: number
  status?: 'paid' | 'cancelled' | 'pending'
  holders?: string[]
  salesChannelId?: string
}) {
  const id = tag('ord')
  await db.insert(orders).values({
    id,
    eventId: args.eventId,
    type: 'ticket',
    buyerEmail: mail(args.buyer),
    buyerName: args.buyer,
    quantity: (args.holders ?? [args.buyer]).length,
    subtotalMinor: args.total,
    totalMinor: args.total,
    status: args.status ?? 'paid',
    salesChannelId: args.salesChannelId ?? null,
  })
  for (const h of args.holders ?? [args.buyer]) {
    await db.insert(tickets).values({
      id: tag('tkt'),
      orderId: id,
      eventId: args.eventId,
      tierId: args.tierId,
      code: randomUUID().replace(/-/g, ''),
      recipientName: h,
      recipientEmail: mail(h),
    })
  }
  return id
}

async function newEvent(
  title: string,
  date: string | null,
  organizerId = org.id
) {
  const id = tag('evt')
  await db
    .insert(events)
    .values({
      id,
      organizerId,
      title,
      slug: tag('slug'),
      description: 'A test event for notices.',
      eventDate: date,
      eventTime: '19:00',
      location: 'Lagos',
      status: 'upcoming',
    })
  const tierId = tag('tier')
  await db
    .insert(ticketTiers)
    .values({
      id: tierId,
      eventId: id,
      name: 'General',
      quantity: 100,
      priceMinor: 500_000,
    })
  return { id, tierId }
}

async function payout(amountMinor: number) {
  const id = tag('pyt')
  await db.insert(payouts).values({
    id,
    organizerId: org.id,
    organizerName: org.name,
    organizerEmail: org.email,
    amountMinor,
    status: 'approved',
    bankCode: '044',
    bankName: 'Access Bank',
    accountNumber: '0690000031',
    accountName: 'ADA ORGANIZER',
  })
  return id
}

const noticesFor = (eventId: string, kind?: string) =>
  db
    .select()
    .from(eventNotices)
    .where(
      and(
        eq(eventNotices.eventId, eventId),
        kind ? eq(eventNotices.kind, kind as never) : undefined
      )
    )

const eventIds: string[] = []
try {
  for (const u of [org, other, admin]) {
    await db
      .insert(user)
      .values({
        ...u,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
        ...(u.role === 'organizer' ? { orgName: `${u.name} Ltd` } : {}),
      })
  }

  // The gala: paid and free tickets, a group order, a cancelled one, and a
  // sale recorded from another channel at ₦0.
  const gala = await newEvent(`Gala ${run}`, day(10))
  eventIds.push(gala.id)
  await order({
    eventId: gala.id,
    tierId: gala.tierId,
    buyer: 'amaka',
    total: 1_050_000,
    holders: ['amaka', 'chidi'],
  })
  await order({
    eventId: gala.id,
    tierId: gala.tierId,
    buyer: 'amaka',
    total: 525_000,
  })
  await order({
    eventId: gala.id,
    tierId: gala.tierId,
    buyer: 'bola',
    total: 0,
  })
  await order({
    eventId: gala.id,
    tierId: gala.tierId,
    buyer: 'dayo',
    total: 525_000,
    status: 'cancelled',
  })
  await order({
    eventId: gala.id,
    tierId: gala.tierId,
    buyer: 'emeka',
    total: 0,
    salesChannelId: 'chan_x',
  })
  // Another of the organizer's events, not postponed; and one postponed
  // that has already taken place.
  const concert = await newEvent(`Concert ${run}`, day(20))
  eventIds.push(concert.id)
  await order({
    eventId: concert.id,
    tierId: concert.tierId,
    buyer: 'funke',
    total: 525_000,
  })
  const past = await newEvent(`Past ${run}`, day(-3))
  eventIds.push(past.id)
  await db
    .update(events)
    .set({
      postponedAt: new Date(Date.now() - 10 * 86_400_000),
      postponedFromDate: day(-20),
    })
    .where(eq(events.id, past.id))
  await order({
    eventId: past.id,
    tierId: past.tierId,
    buyer: 'gozie',
    total: 525_000,
  })

  console.log('postponing')
  await check(
    'the Postpone action is refused for the wrong dates and the wrong people',
    async () => {
      await rejects(
        () => asOrg.org.events.postpone({ id: gala.id, date: day(5) }),
        'BAD_REQUEST',
        /later date/
      )
      await rejects(
        () => asOrg.org.events.postpone({ id: gala.id, date: day(-1) }),
        'BAD_REQUEST',
        /future/
      )
      await rejects(
        () => asOther.org.events.postpone({ id: gala.id, date: day(30) }),
        'FORBIDDEN'
      )
      await rejects(
        () => asOrg.org.events.postpone({ id: past.id, date: day(30) }),
        'BAD_REQUEST',
        /already taken place/
      )
      const draft = await newEvent(`Draft ${run}`, day(40))
      eventIds.push(draft.id)
      await db
        .update(events)
        .set({ status: 'draft' })
        .where(eq(events.id, draft.id))
      await rejects(
        () => asOrg.org.events.postpone({ id: draft.id, date: day(50) }),
        'BAD_REQUEST',
        /live event/
      )
    }
  )

  await check(
    'the Postpone dialog knows how many people it will email',
    async () => {
      const ev = await asOrg.org.events.byId({ id: gala.id })
      // amaka, chidi, bola, emeka (dayo's order was cancelled).
      assert.equal(ev!.postponementRecipients, 4)
    }
  )

  const res = await asOrg.org.events.postpone({
    id: gala.id,
    date: null,
    note: 'The venue flooded.\nNew date soon.',
  })
  await check(
    'postponing to "date to be announced" updates the event and emails every ticket holder once',
    async () => {
      assert.equal(res.notified, 4)
      const [ev] = await db.select().from(events).where(eq(events.id, gala.id))
      assert.equal(ev!.eventDate, null)
      assert.equal(ev!.postponedFromDate, day(10))
      assert.ok(ev!.postponedAt)
      const sent = await noticesFor(gala.id, 'event_postponed')
      assert.deepEqual(sent.map((n) => n.email).sort(), [
        mail('amaka'),
        mail('bola'),
        mail('chidi'),
        mail('emeka'),
      ])
      assert.ok(sent.every((n) => n.status === 'sent' && n.messageId))
      const adminNotice = await noticesFor(gala.id, 'admin_event_postponed')
      assert.ok(
        adminNotice.some((n) => n.email === admin.email && n.status === 'sent')
      )
    }
  )
  await check(
    'the postponement email: one recipient a copy, replies go to the organizer, the note is quoted',
    () => {
      const call = brevoCalls.find((c) => c.tags?.includes('event_postponed'))!
      assert.ok(call.messageVersions.every((v) => v.to.length === 1))
      assert.equal(call.replyTo?.email, org.email)
      const v = call.messageVersions[0]!
      assert.match(v.subject, /has been postponed/)
      assert.match(v.htmlContent, /The venue flooded\.<br>New date soon\./)
      assert.match(v.htmlContent, /A new date hasn’t been set yet/)
      assert.doesNotMatch(v.htmlContent, /₦/)
      const adminCall = brevoCalls.find((c) =>
        c.tags?.includes('admin_event_postponed')
      )!
      assert.equal(adminCall.replyTo, undefined)
      assert.match(adminCall.messageVersions[0]!.htmlContent, />4</)
    }
  )
  await check('the postponement is in the activity log', async () => {
    const [a] = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.eventId, gala.id),
          eq(activityLog.type, 'event.postponed')
        )
      )
    assert.ok(a)
  })
  await check('it can’t be postponed to "to be announced" twice', () =>
    rejects(
      () => asOrg.org.events.postpone({ id: gala.id, date: null }),
      'BAD_REQUEST',
      /already waiting/
    )
  )

  console.log('the organizer is paid out')
  await check(
    'the organizer and the admin are warned before the payout',
    async () => {
      const overview = await asOrg.org.payouts.overview()
      assert.deepEqual(
        overview.postponedEvents.map((e) => [e.title, e.payingBuyers]),
        [[`Gala ${run}`, 1]]
      )
      const p = await payout(1_000_000)
      const detail = await asAdmin.admin.payouts.byId({ id: p })
      assert.deepEqual(
        detail.postponedEvents.map((e) => e.payingBuyers),
        [1]
      )
      assert.deepEqual(detail.buyerNotices, { sent: 0, pending: 0, failed: 0 })
      await db.delete(payouts).where(eq(payouts.id, p))
    }
  )
  const p1 = await payout(1_000_000)
  await asAdmin.admin.payouts.markPaid({ id: p1, reference: 'FLW-MANUAL-1' })
  await check(
    'marking it paid emails only the buyers who paid for the postponed event',
    async () => {
      const paid = await noticesFor(gala.id, 'organizer_paid')
      // amaka paid (twice); bola's ticket was free, emeka's came from another
      // channel at ₦0, dayo's order was cancelled.
      assert.deepEqual(
        paid.map((n) => [n.email, n.status, n.payoutId]),
        [[mail('amaka'), 'sent', p1]]
      )
      assert.equal(
        (await noticesFor(concert.id)).length,
        0,
        'not postponed: nobody told'
      )
      assert.equal(
        (await noticesFor(past.id)).length,
        0,
        'already happened: nobody told'
      )
      const detail = await asAdmin.admin.payouts.byId({ id: p1 })
      assert.deepEqual(detail.buyerNotices, { sent: 1, pending: 0, failed: 0 })
    }
  )
  await check(
    'the payout email names no amount, says the event is postponed, and replies reach the organizer',
    () => {
      const call = brevoCalls.find((c) => c.tags?.includes('organizer_paid'))!
      assert.equal(call.replyTo?.email, org.email)
      const v = call.messageVersions[0]!
      assert.match(v.subject, /the organizer has been paid out/)
      assert.match(
        v.htmlContent,
        /is postponed, and no new date has been set yet/
      )
      assert.match(v.htmlContent, /Ada Organizer Ltd/)
      assert.doesNotMatch(v.htmlContent + v.textContent, /₦|10,000|1,000,000/)
    }
  )
  await check(
    'a second payout the same day doesn’t email the same buyer again',
    async () => {
      const p2 = await payout(500_000)
      await asAdmin.admin.payouts.markPaid({
        id: p2,
        reference: 'FLW-MANUAL-2',
      })
      assert.equal((await noticesFor(gala.id, 'organizer_paid')).length, 1)
    }
  )
  await check(
    'a payout the next day does, and so does one settled by the transfer worker',
    async () => {
      await db
        .update(eventNotices)
        .set({ createdAt: sql`now() - interval '25 hours'` })
        .where(
          and(
            eq(eventNotices.eventId, gala.id),
            eq(eventNotices.kind, 'organizer_paid')
          )
        )
      const p3 = await payout(200_000)
      // The worker's path: processing → paid through transitionPayout.
      await db
        .update(payouts)
        .set({ status: 'processing' })
        .where(eq(payouts.id, p3))
      await db.transaction((tx) =>
        transitionPayout(tx, {
          payoutId: p3,
          from: ['processing'],
          to: 'paid',
          actor: SYSTEM_ACTOR,
        })
      )
      const queued = (await noticesFor(gala.id, 'organizer_paid')).filter(
        (n) => n.payoutId === p3
      )
      assert.equal(queued.length, 1)
      assert.equal(
        queued[0]!.status,
        'pending',
        'queued in the payout transaction, sent by the web app'
      )
      const summary = await deliverEventNotices({ budgetMs: 10_000 })
      assert.ok(summary.sent >= 1)
    }
  )

  console.log('sending')
  await check(
    'Brevo refusing: retried, then given up on after 5 attempts',
    async () => {
      const extra = await newEvent(`Retry ${run}`, day(15))
      eventIds.push(extra.id)
      await order({
        eventId: extra.id,
        tierId: extra.tierId,
        buyer: 'hauwa',
        total: 525_000,
      })
      brevoRefuses = true
      try {
        await asOrg.org.events.postpone({ id: extra.id, date: day(25) })
        let [row] = await noticesFor(extra.id, 'event_postponed')
        assert.equal(row!.status, 'pending')
        assert.equal(row!.attempts, 1)
        assert.match(row!.lastError, /refused/)
        // Each retry waits 5 minutes after the last try; let that time pass.
        for (let i = 0; i < 4; i++) {
          await db
            .update(eventNotices)
            .set({ claimedAt: sql`now() - interval '10 minutes'` })
            .where(eq(eventNotices.eventId, extra.id))
          await deliverEventNotices({ budgetMs: 5_000 })
        }
        ;[row] = await noticesFor(extra.id, 'event_postponed')
        assert.equal(row!.status, 'failed')
        assert.equal(row!.attempts, 5)
      } finally {
        brevoRefuses = false
      }
    }
  )
  await check(
    'a sender that died mid-send gets its rows back after an hour',
    async () => {
      const extra = await newEvent(`Stuck ${run}`, day(16))
      eventIds.push(extra.id)
      await order({
        eventId: extra.id,
        tierId: extra.tierId,
        buyer: 'ifeoma',
        total: 525_000,
      })
      const before = brevoCalls.length
      brevoRefuses = true
      await asOrg.org.events.postpone({ id: extra.id, date: day(26) })
      brevoRefuses = false
      await db
        .update(eventNotices)
        .set({ status: 'sending', claimedAt: sql`now() - interval '2 hours'` })
        .where(eq(eventNotices.eventId, extra.id))
      await deliverEventNotices({ budgetMs: 5_000 })
      const rows = await noticesFor(extra.id)
      assert.ok(rows.every((r) => r.status === 'sent'))
      assert.ok(brevoCalls.length > before)
    }
  )

  console.log('edits that postpone')
  await check(
    'an approved edit moving a live event later, after sales, counts as a postponement',
    async () => {
      const ev = await asOrg.org.events.byId({ id: concert.id })
      const tiersIn = ev!.tiers.map((t) => ({
        id: t.id,
        name: t.name,
        quantity: t.quantity,
        priceMinor: t.priceMinor,
      }))
      const base = {
        id: concert.id,
        title: ev!.event.title,
        description: ev!.event.description,
        date: day(45),
        endDate: null,
        time: ev!.event.eventTime,
        location: ev!.event.location,
        category: null,
        bannerUrl: null,
        features: [],
        tiers: tiersIn,
      }
      const queued = await asOrg.org.events.update(base)
      assert.equal(queued.pending, true)
      assert.equal(
        (await noticesFor(concert.id)).length,
        0,
        'nothing until approved'
      )
      await asAdmin.admin.moderation.approveEventEdit({ id: concert.id })
      const [after] = await db
        .select()
        .from(events)
        .where(eq(events.id, concert.id))
      assert.equal(after!.eventDate, day(45))
      assert.equal(after!.postponedFromDate, day(20))
      assert.ok(after!.postponedAt)
      const told = await noticesFor(concert.id, 'event_postponed')
      assert.deepEqual(
        told.map((n) => [n.email, n.status]),
        [[mail('funke'), 'sent']]
      )
    }
  )
  await check(
    'postponing with a queued edit moves the edit to the new date',
    async () => {
      const ev = await asOrg.org.events.byId({ id: concert.id })
      const tiersIn = ev!.tiers.map((t) => ({
        id: t.id,
        name: t.name,
        quantity: t.quantity,
        priceMinor: t.priceMinor,
      }))
      await asOrg.org.events.update({
        id: concert.id,
        title: `Concert renamed ${run}`,
        description: ev!.event.description,
        date: day(45),
        endDate: null,
        time: '20:00',
        location: ev!.event.location,
        category: null,
        bannerUrl: null,
        features: [],
        tiers: tiersIn,
      })
      await asOrg.org.events.postpone({
        id: concert.id,
        date: day(60),
        note: 'Moving again',
      })
      const [after] = await db
        .select()
        .from(events)
        .where(eq(events.id, concert.id))
      assert.equal(after!.eventDate, day(60))
      assert.equal(after!.pendingChanges?.date, day(60))
      assert.equal(after!.pendingChanges?.title, `Concert renamed ${run}`)
      assert.equal(after!.postponedFromDate, day(20), 'still the original date')
    }
  )

  console.log(`\n${checks} checks passed.`)
} catch (err) {
  console.error(`\nFAILED after ${checks} checks:`, err)
  process.exitCode = 1
} finally {
  if (eventIds.length > 0) {
    await db.execute(
      sql`delete from payout_events where payout_id in (select id from payouts where organizer_id = ${org.id})`
    )
    await db.delete(payouts).where(eq(payouts.organizerId, org.id))
    await db.delete(events).where(inArray(events.id, eventIds))
  }
  await db.delete(activityLog).where(eq(activityLog.organizerId, org.id))
  await db.delete(user).where(inArray(user.id, [org.id, other.id, admin.id]))
  process.exit(process.exitCode ?? 0)
}
