// Linked table and seat inventory, end to end, against a real (LOCAL)
// Postgres. Covers the PRD's acceptance tests (section 21) through the real
// routers and fulfilment, including the concurrency ones, which need real
// concurrent transactions. So unlike payouts.integration.ts this COMMITS: it
// works on its own users and events (ids carry this run's tag) and deletes
// them at the end, cascading to everything they own.
//
// Not part of `npm test` (it needs a migrated database). From the repo root:
//
//   set -a && . ./.env; set +a
//   (cd packages/api && RESEND_API_KEY=re_placeholder \
//     BETTER_AUTH_SECRET=placeholder-placeholder-placeholder-42chars \
//     FLW_SECRET_KEY=FLWSECK_TEST-placeholder-X \
//     node ../../node_modules/.pnpm/tsx@4.23.15/node_modules/tsx/dist/cli.mjs \
//     src/seating.integration.ts)

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const databaseUrl = process.env.DATABASE_URL ?? ''
if (!/@(localhost|127\.0\.0\.1):\d+\//.test(databaseUrl)) {
  console.error('Refusing to run: DATABASE_URL is not a local database.')
  process.exit(1)
}

// Never the real Brevo account, whatever .env holds: the fake below answers.
process.env.BREVO_API_KEY = 'xkeysib-integration-test'

// Flutterwave's payment page, Brevo, and everything else (Trigger.dev, blob
// storage), answered in-process.
let paymentLinks = 0
const brevoSends: { to: string; subject: string }[] = []
globalThis.fetch = (async (
  input: string | URL | Request,
  init?: RequestInit
) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status })
  if (url.hostname === 'api.brevo.com') {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      to?: { email: string }[]
      subject?: string
    }
    brevoSends.push({
      to: body.to?.[0]?.email ?? '',
      subject: body.subject ?? '',
    })
    return reply(201, { messageId: `<m${brevoSends.length}@brevo>` })
  }
  if (
    url.hostname === 'api.flutterwave.com' &&
    url.pathname === '/v3/payments'
  ) {
    paymentLinks++
    return reply(200, {
      status: 'success',
      message: 'Hosted Link',
      data: { link: `https://checkout.example/pay/${paymentLinks}` },
    })
  }
  if (url.hostname === 'api.flutterwave.com')
    return reply(500, { status: 'error' })
  return reply(200, { id: 'run_fake' })
}) as typeof fetch
// The ticket email is queued fire-and-forget; with no Trigger.dev key here
// that promise may reject. It is not what this test is about.
process.on('unhandledRejection', () => {})

const {
  db,
  user,
  events,
  orders,
  tickets,
  ticketTiers,
  eventTables,
  seatClaims,
  paymentDiscrepancies,
} = await import('@ticketur/db')
const { and, eq, inArray, isNull, sql } = await import('drizzle-orm')
const { appRouter } = await import('./routers/_app')
const { createCallerFactory } = await import('./trpc')
const { fulfillOrder, OrderNotFulfillableError } = await import('./lib/orders')
const inventory = await import('./lib/seating/inventory')

const createCaller = createCallerFactory(appRouter)
const run = Date.now().toString(36)
const tag = (p: string) => `${p}_sit_${run}_${randomUUID().slice(0, 6)}`
const now = new Date()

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
  name: 'IT Organizer',
  email: `${tag('o')}@it.invalid`,
}
const other = {
  id: tag('usr'),
  role: 'organizer',
  name: 'IT Other',
  email: `${tag('x')}@it.invalid`,
}
const admin = {
  id: tag('usr'),
  role: 'admin',
  name: 'IT Admin',
  email: `${tag('a')}@it.invalid`,
}
const asOrg = caller(sessionFor(org))
const asOther = caller(sessionFor(other))
const asAdmin = caller(sessionFor(admin))
const asBuyer = caller(null)

const buyer = (n: number) => ({
  buyerName: `Buyer ${n}`,
  buyerEmail: `buyer${n}_${run}@it.invalid`,
  buyerPhone: '08000000000',
})
const key = () => `key_${randomUUID()}`

// A Flutterwave charge that pays exactly what the order asked for.
async function chargeFor(
  orderId: string,
  override: Partial<{ amount: number; status: string }> = {}
) {
  const [o] = await db.select().from(orders).where(eq(orders.id, orderId))
  return {
    id: Math.floor(Math.random() * 1e9),
    tx_ref: o!.flwTxRef!,
    status: override.status ?? 'successful',
    amount: override.amount ?? Math.round(o!.totalMinor / 100),
    currency: 'NGN',
    charged_amount: override.amount ?? Math.round(o!.totalMinor / 100),
  }
}

async function activeClaims(orderId: string) {
  return db
    .select()
    .from(seatClaims)
    .where(and(eq(seatClaims.orderId, orderId), isNull(seatClaims.releasedAt)))
}

async function lapse(orderId: string) {
  const past = new Date(Date.now() - 60_000)
  await db
    .update(seatClaims)
    .set({ expiresAt: past })
    .where(
      and(
        eq(seatClaims.orderId, orderId),
        eq(seatClaims.kind, 'hold'),
        isNull(seatClaims.releasedAt)
      )
    )
  await db
    .update(orders)
    .set({ holdExpiresAt: past })
    .where(eq(orders.id, orderId))
}

const eventIds: string[] = []
try {
  for (const u of [org, other, admin]) {
    await db
      .insert(user)
      .values({ ...u, emailVerified: true, createdAt: now, updatedAt: now })
  }

  console.log('creating tables (FR-01, FR-02)')
  const created = await asOrg.org.events.create({
    title: `Gala ${run}`,
    description: 'A seated gala for the integration test.',
    date: '2099-12-31',
    time: '19:00',
    location: 'Lagos',
    category: null,
    features: [],
    status: 'draft',
    tiers: [
      { name: 'General', quantity: 100, priceMinor: 1_000_000 },
      {
        name: 'Gold',
        quantity: 1,
        priceMinor: 5_000_000,
        kind: 'table',
        table: {
          bookingMode: 'flexible',
          tableCount: 4,
          seatsPerTable: 4,
          prefix: 'g',
          tablePriceMinor: 18_000_000,
        },
      },
      {
        name: 'Silver',
        quantity: 1,
        priceMinor: 2_000_000,
        kind: 'table',
        table: {
          bookingMode: 'individual_only',
          tableCount: 2,
          seatsPerTable: 3,
          prefix: 'S',
          tablePriceMinor: null,
        },
      },
      {
        name: 'Corporate',
        quantity: 1,
        priceMinor: 0,
        kind: 'table',
        table: {
          bookingMode: 'table_only',
          tableCount: 3,
          seatsPerTable: 10,
          prefix: 'C',
          tablePriceMinor: 1_200_000_000,
        },
      },
      {
        name: 'Guests',
        quantity: 1,
        priceMinor: 0,
        kind: 'table',
        table: {
          bookingMode: 'flexible',
          tableCount: 1,
          seatsPerTable: 2,
          prefix: 'F',
          tablePriceMinor: 0,
        },
      },
    ],
    assignedVendorIds: [],
    externalInvites: [],
  })
  const eventId = created.id
  eventIds.push(eventId)
  await db
    .update(events)
    .set({ status: 'upcoming' })
    .where(eq(events.id, eventId))
  const tiers = await db
    .select()
    .from(ticketTiers)
    .where(eq(ticketTiers.eventId, eventId))
  const tierId = (name: string) => tiers.find((t) => t.name === name)!.id
  const gold = tierId('Gold')
  const goldTables = await db
    .select()
    .from(eventTables)
    .where(eq(eventTables.tierId, gold))
    .orderBy(eventTables.position)
  const [g1, g2, g3, g4] = goldTables.map((t) => t.id) as [
    string,
    string,
    string,
    string,
  ]

  const slug = (
    await db
      .select({ slug: events.slug })
      .from(events)
      .where(eq(events.id, eventId))
  )[0]!.slug
  const seating = async (tier: string) =>
    (await asBuyer.public.events.bySlug({ slug }))!.seating[tier]!

  await check(
    'a 4×4 tier gets 4 tables and 16 seats, numbered G-001…, G-001-S01… (TC-001, TC-002)',
    async () => {
      assert.deepEqual(
        goldTables.map((t) => t.label),
        ['G-001', 'G-002', 'G-003', 'G-004']
      )
      const [row] = await db.execute(
        sql`select count(*)::int as n, min(label) as first from event_seats where tier_id = ${gold}`
      )
      assert.equal((row as { n: number }).n, 16)
      assert.equal((row as { first: string }).first, 'G-001-S01')
      const g = tiers.find((t) => t.id === gold)!
      assert.equal(g.quantity, 16)
      assert.equal(g.priceMinor, 5_000_000)
      assert.equal(g.tablePriceMinor, 18_000_000)
      const c = tiers.find((t) => t.name === 'Corporate')!
      assert.equal(
        c.priceMinor,
        1_200_000_000,
        'a table-only tier is priced by the table'
      )
    }
  )

  await check('the event page sees 16 seats and 4 whole tables', async () => {
    const s = await seating(gold)
    assert.equal(s.availableSeats, 16)
    assert.equal(s.availableTables.length, 4)
  })

  console.log('buying single seats (FR-04)')
  const r1 = await asBuyer.public.checkout.reserveSeats({
    eventId,
    tierId: gold,
    request: { unit: 'seat', quantity: 1 },
    ...buyer(1),
    idempotencyKey: key(),
  })
  await check(
    'one seat is held for 15 minutes and the buyer gets a payment link',
    async () => {
      assert.equal(r1.free, false)
      assert.ok(r1.paymentUrl?.startsWith('https://checkout.example/'))
      assert.deepEqual(
        r1.seats.map((s) => s.label),
        ['G-001-S01']
      )
      const mins = (r1.holdExpiresAt!.getTime() - Date.now()) / 60_000
      assert.ok(mins > 14 && mins <= 15, `hold of ${mins} minutes`)
    }
  )
  await check(
    'a table with one held seat is no longer sold whole (TC-003, rules matrix)',
    async () => {
      const s = await seating(gold)
      assert.equal(s.availableSeats, 15)
      assert.deepEqual(
        s.availableTables.map((t) => t.label),
        ['G-002', 'G-003', 'G-004']
      )
    }
  )
  const r2 = await asBuyer.public.checkout.reserveSeats({
    eventId,
    tierId: gold,
    request: { unit: 'seat', quantity: 2 },
    ...buyer(2),
    idempotencyKey: key(),
  })
  await check(
    'the next group fills the partly taken table first (TC-026)',
    () => {
      assert.deepEqual(
        r2.seats.map((s) => s.label),
        ['G-001-S02', 'G-001-S03']
      )
    }
  )
  await check('a partly taken table can’t be bought whole (TC-006)', () =>
    rejects(
      () =>
        asBuyer.public.checkout.reserveSeats({
          eventId,
          tierId: gold,
          request: { unit: 'table', tableIds: [g1] },
          ...buyer(3),
          idempotencyKey: key(),
        }),
      'CONFLICT',
      /no longer free/
    )
  )
  await check(
    'the same request sent twice returns the same reservation (TC-022)',
    async () => {
      const k = key()
      const a = await asBuyer.public.checkout.reserveSeats({
        eventId,
        tierId: gold,
        request: { unit: 'seat', quantity: 1 },
        ...buyer(4),
        idempotencyKey: k,
      })
      const b = await asBuyer.public.checkout.reserveSeats({
        eventId,
        tierId: gold,
        request: { unit: 'seat', quantity: 1 },
        ...buyer(4),
        idempotencyKey: k,
      })
      assert.equal(a.orderId, b.orderId)
      assert.equal((await activeClaims(a.orderId)).length, 1)
      assert.deepEqual(a.seats, b.seats)
    }
  )

  console.log('concurrency (section 12)')
  await check(
    'eight buyers racing for one table: exactly one gets it (TC-007)',
    async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) =>
          asBuyer.public.checkout.reserveSeats({
            eventId,
            tierId: gold,
            request: { unit: 'table', tableIds: [g2] },
            ...buyer(10 + i),
            idempotencyKey: key(),
          })
        )
      )
      const won = results.filter((r) => r.status === 'fulfilled')
      const lost = results.filter(
        (r) => r.status === 'rejected'
      ) as PromiseRejectedResult[]
      assert.equal(won.length, 1)
      assert.ok(
        lost.every((r) => (r.reason as { code?: string }).code === 'CONFLICT')
      )
    }
  )
  const tableOrder = (
    await db
      .select()
      .from(seatClaims)
      .where(and(eq(seatClaims.tableId, g2), isNull(seatClaims.releasedAt)))
  )[0]!.orderId!

  await check(
    'a whole-table request and single-seat requests racing never share a seat (TC-008)',
    async () => {
      const results = await Promise.allSettled([
        asBuyer.public.checkout.reserveSeats({
          eventId,
          tierId: gold,
          request: { unit: 'table', tableIds: [g3] },
          ...buyer(30),
          idempotencyKey: key(),
        }),
        ...Array.from({ length: 4 }, (_, i) =>
          asBuyer.public.checkout.reserveSeats({
            eventId,
            tierId: gold,
            request: { unit: 'seat', quantity: 2 },
            ...buyer(31 + i),
            idempotencyKey: key(),
          })
        ),
      ])
      const claimed = await db
        .select({ seatId: seatClaims.seatId })
        .from(seatClaims)
        .where(and(eq(seatClaims.tierId, gold), isNull(seatClaims.releasedAt)))
      assert.equal(
        new Set(claimed.map((c) => c.seatId)).size,
        claimed.length,
        'no seat claimed twice'
      )
      const ok = results.filter(
        (r) => r.status === 'fulfilled'
      ) as PromiseFulfilledResult<{ seats: unknown[] }>[]
      // 1 + 2 + 1 (TC-022's) earlier, 4 for G-002, plus everything just won.
      assert.equal(
        claimed.length,
        4 + 4 + ok.reduce((n, r) => n + r.value.seats.length, 0)
      )
      const g3claims = await db
        .select()
        .from(seatClaims)
        .where(and(eq(seatClaims.tableId, g3), isNull(seatClaims.releasedAt)))
      const wholeTable =
        g3claims.length === 4 && g3claims.every((c) => c.unit === 'table')
      const noTable = g3claims.every((c) => c.unit === 'seat')
      assert.ok(wholeTable || noTable, 'G-003 is held whole or not at all')
    }
  )

  console.log('payment (section 14)')
  await check(
    'a verified payment books the whole table: 4 seats, 4 passes (TC-004, TC-013)',
    async () => {
      const result = await fulfillOrder({
        orderId: tableOrder,
        charge: await chargeFor(tableOrder),
      })
      assert.equal(result?.outcome, 'fulfilled')
      const claims = await activeClaims(tableOrder)
      assert.equal(claims.length, 4)
      assert.ok(
        claims.every(
          (c) =>
            c.kind === 'booked' && c.unit === 'table' && c.expiresAt === null
        )
      )
      const passes = await db
        .select()
        .from(tickets)
        .where(eq(tickets.orderId, tableOrder))
      assert.equal(passes.length, 4)
      assert.equal(new Set(passes.map((p) => p.seatId)).size, 4)
      assert.equal(
        new Set(passes.map((p) => p.code)).size,
        4,
        'unique QR tokens'
      )
      const [g] = await db
        .select()
        .from(ticketTiers)
        .where(eq(ticketTiers.id, gold))
      assert.equal(g!.sold, 4)
    }
  )
  await check(
    'the same payment arriving again books nothing more (TC-011)',
    async () => {
      const charge = await chargeFor(tableOrder)
      const [o] = await db
        .select()
        .from(orders)
        .where(eq(orders.id, tableOrder))
      const again = await fulfillOrder({
        orderId: tableOrder,
        charge: { ...charge, id: Number(o!.flwTransactionId) },
      })
      assert.equal(again?.outcome, 'already_paid')
      assert.equal(
        (await db.select().from(tickets).where(eq(tickets.orderId, tableOrder)))
          .length,
        4
      )
    }
  )
  await check(
    'a booked table can’t be bought again, whole or by the seat (TC-005)',
    async () => {
      await rejects(
        () =>
          asBuyer.public.checkout.reserveSeats({
            eventId,
            tierId: gold,
            request: { unit: 'table', tableIds: [g2] },
            ...buyer(40),
            idempotencyKey: key(),
          }),
        'CONFLICT'
      )
      const s = await seating(gold)
      assert.ok(!s.availableTables.some((t) => t.id === g2))
    }
  )
  await check(
    'an underpayment books nothing and frees the held seats (TC-021)',
    async () => {
      const r = await asBuyer.public.checkout.reserveSeats({
        eventId,
        tierId: tierId('Silver'),
        request: { unit: 'seat', quantity: 2 },
        ...buyer(41),
        idempotencyKey: key(),
      })
      const res = await fulfillOrder({
        orderId: r.orderId,
        charge: await chargeFor(r.orderId, { amount: 1 }),
      })
      assert.equal(res?.outcome, 'rejected')
      const [o] = await db.select().from(orders).where(eq(orders.id, r.orderId))
      assert.equal(o!.status, 'failed')
      assert.equal((await activeClaims(r.orderId)).length, 0)
      assert.equal(
        (await db.select().from(tickets).where(eq(tickets.orderId, r.orderId)))
          .length,
        0
      )
    }
  )

  console.log('expiry and late payment (section 13)')
  const silver = tierId('Silver')
  const late1 = await asBuyer.public.checkout.reserveSeats({
    eventId,
    tierId: silver,
    request: { unit: 'seat', quantity: 2 },
    ...buyer(50),
    idempotencyKey: key(),
  })
  await check(
    'a lapsed hold counts as free at once, and the sweep releases it (TC-009)',
    async () => {
      const before = (await seating(silver)).availableSeats
      await lapse(late1.orderId)
      assert.equal((await seating(silver)).availableSeats, before + 2)
      const swept = await inventory.sweepLapsedHolds(db)
      assert.ok(swept >= 2)
      const released = await db
        .select()
        .from(seatClaims)
        .where(eq(seatClaims.orderId, late1.orderId))
      assert.ok(released.every((c) => c.releaseReason === 'expired'))
    }
  )
  await check(
    'a payment after the hold lapsed takes the same seats again if they are free (TC-012)',
    async () => {
      const res = await fulfillOrder({
        orderId: late1.orderId,
        charge: await chargeFor(late1.orderId),
      })
      assert.equal(res?.outcome, 'fulfilled')
      const booked = await inventory.loadOrderSeats(db, late1.orderId)
      assert.deepEqual(
        booked.map((b) => b.seatLabel),
        late1.seats.map((s) => s.label)
      )
    }
  )
  await check(
    '…and is refused, owed back and failed when they are gone (TC-012)',
    async () => {
      const t = await asBuyer.public.checkout.reserveSeats({
        eventId,
        tierId: tierId('Corporate'),
        request: {
          unit: 'table',
          tableIds: [
            (
              await db
                .select()
                .from(eventTables)
                .where(eq(eventTables.tierId, tierId('Corporate')))
                .orderBy(eventTables.position)
            )[0]!.id,
          ],
        },
        ...buyer(51),
        idempotencyKey: key(),
      })
      await lapse(t.orderId)
      // Someone else buys that same table once the hold has lapsed.
      const thief = await asBuyer.public.checkout.reserveSeats({
        eventId,
        tierId: tierId('Corporate'),
        request: {
          unit: 'table',
          tableIds: [
            (
              await db
                .select()
                .from(eventTables)
                .where(eq(eventTables.tierId, tierId('Corporate')))
                .orderBy(eventTables.position)
            )[0]!.id,
          ],
        },
        ...buyer(52),
        idempotencyKey: key(),
      })
      assert.ok(thief.orderId)
      await assert.rejects(
        fulfillOrder({
          orderId: t.orderId,
          charge: await chargeFor(t.orderId),
        }),
        (err: unknown) =>
          err instanceof OrderNotFulfillableError &&
          err.reason === 'seats_unavailable'
      )
      const [o] = await db.select().from(orders).where(eq(orders.id, t.orderId))
      assert.equal(o!.status, 'failed')
      const owed = await db
        .select()
        .from(paymentDiscrepancies)
        .where(eq(paymentDiscrepancies.orderId, t.orderId))
      assert.equal(owed.length, 1)
      assert.equal(owed[0]!.kind, 'undelivered')
      assert.equal(owed[0]!.reason, 'seats_unavailable')
      assert.equal(
        (await db.select().from(tickets).where(eq(tickets.orderId, t.orderId)))
          .length,
        0
      )
    }
  )
  await check(
    'the expiry sweep and the payment racing: exactly one valid outcome (TC-028)',
    async () => {
      const r = await asBuyer.public.checkout.reserveSeats({
        eventId,
        tierId: silver,
        request: { unit: 'seat', quantity: 1 },
        ...buyer(53),
        idempotencyKey: key(),
      })
      await lapse(r.orderId)
      const charge = await chargeFor(r.orderId)
      const [pay] = await Promise.allSettled([
        fulfillOrder({ orderId: r.orderId, charge }),
        inventory.sweepLapsedHolds(db),
      ])
      assert.equal(pay.status, 'fulfilled')
      const booked = await inventory.loadOrderSeats(db, r.orderId)
      assert.equal(booked.length, 1)
      assert.equal(
        (await db.select().from(tickets).where(eq(tickets.orderId, r.orderId)))
          .length,
        1
      )
    }
  )
  await check(
    'a buyer who gives up releases the seats at once (unpaid reservation cancelled)',
    async () => {
      const r = await asBuyer.public.checkout.reserveSeats({
        eventId,
        tierId: silver,
        request: { unit: 'seat', quantity: 1 },
        ...buyer(54),
        idempotencyKey: key(),
      })
      const before = (await seating(silver)).availableSeats
      const res = await asBuyer.public.checkout.releaseReservation({
        txRef: r.txRef!,
      })
      assert.equal(res.released, 1)
      assert.equal((await seating(silver)).availableSeats, before + 1)
      const [o] = await db.select().from(orders).where(eq(orders.id, r.orderId))
      assert.equal(o!.status, 'cancelled')
    }
  )

  console.log('passes and check-in (section 15)')
  await check(
    'each pass checks in once; a second scan is a repeat (TC-014)',
    async () => {
      const [pass] = await db
        .select()
        .from(tickets)
        .where(eq(tickets.orderId, tableOrder))
        .limit(1)
      const first = await asOrg.org.events.setCheckedIn({
        code: pass!.code,
        checkedIn: true,
        eventId,
      })
      const second = await asOrg.org.events.setCheckedIn({
        code: pass!.code,
        checkedIn: true,
        eventId,
      })
      assert.equal(first.changed, true)
      assert.equal(second.changed, false)
    }
  )

  console.log('organizer controls (section 17, FR-03)')
  await check(
    'a blocked table is off sale, whole and by the seat (TC-016)',
    async () => {
      // Let every Gold hold lapse, so only G-002's booking is left.
      const held = await db
        .selectDistinct({ orderId: seatClaims.orderId })
        .from(seatClaims)
        .where(
          and(
            eq(seatClaims.tierId, gold),
            eq(seatClaims.kind, 'hold'),
            isNull(seatClaims.releasedAt)
          )
        )
      for (const h of held) await lapse(h.orderId!)
      await inventory.sweepLapsedHolds(db)
      const before = await seating(gold)
      assert.equal(before.availableSeats, 12)
      await asOrg.org.seating.setTableBlocked({ tableId: g4, blocked: true })
      const after = await seating(gold)
      assert.ok(!after.availableTables.some((t) => t.id === g4))
      assert.equal(after.availableSeats, before.availableSeats - 4)
      await rejects(
        () =>
          asBuyer.public.checkout.reserveSeats({
            eventId,
            tierId: gold,
            request: { unit: 'table', tableIds: [g4] },
            ...buyer(60),
            idempotencyKey: key(),
          }),
        'CONFLICT',
        /isn’t on sale/
      )
      await asOrg.org.seating.setTableBlocked({ tableId: g4, blocked: false })
      assert.equal((await seating(gold)).availableSeats, before.availableSeats)
    }
  )
  await check('a free seat can be blocked; a held one can’t', async () => {
    const fresh = await asBuyer.public.checkout.reserveSeats({
      eventId,
      tierId: gold,
      request: { unit: 'seat', quantity: 1 },
      ...buyer(64),
      idempotencyKey: key(),
    })
    assert.deepEqual(
      fresh.seats.map((s) => s.label),
      ['G-001-S01'],
      'the first untouched table'
    )
    const view = await asOrg.org.seating.overview({ eventId })
    const goldView = view.tiers.find((t) => t.id === gold)!
    const free = goldView.tables
      .flatMap((t) => t.seats)
      .find((s) => s.status === 'available')!
    const held = goldView.tables
      .flatMap((t) => t.seats)
      .find((s) => s.status === 'held')!
    await asOrg.org.seating.setSeatBlocked({
      seatId: free.id,
      blocked: true,
      note: 'Sponsor',
    })
    await rejects(
      () =>
        asOrg.org.seating.setSeatBlocked({ seatId: held.id, blocked: true }),
      'CONFLICT'
    )
    const again = await asOrg.org.seating.overview({ eventId })
    const seat = again.tiers
      .find((t) => t.id === gold)!
      .tables.flatMap((t) => t.seats)
      .find((s) => s.id === free.id)!
    assert.equal(seat.status, 'blocked')
    assert.equal(seat.note, 'Sponsor')
    await asOrg.org.seating.setSeatBlocked({ seatId: free.id, blocked: false })
  })
  await check(
    'the seating page derives table statuses from the seats (8.2)',
    async () => {
      const view = await asOrg.org.seating.overview({ eventId })
      const byLabel = new Map(
        view.tiers.find((t) => t.id === gold)!.tables.map((t) => [t.label, t])
      )
      assert.equal(byLabel.get('G-002')!.status, 'booked')
      assert.equal(byLabel.get('G-001')!.status, 'partially_occupied')
      assert.equal(byLabel.get('G-003')!.status, 'available')
    }
  )
  await check(
    'capacity or numbering can’t change under booked seats (TC-017)',
    async () => {
      const ev = await asOrg.org.events.byId({ id: eventId })
      const tiersIn = ev!.tiers.map((t) => ({
        id: t.id,
        name: t.name,
        quantity: t.quantity,
        priceMinor: t.priceMinor,
        kind: t.kind,
        table:
          t.kind === 'table'
            ? {
                bookingMode: t.bookingMode!,
                tableCount: t.quantity / t.seatsPerTable!,
                seatsPerTable: t.seatsPerTable!,
                prefix: t.tablePrefix!,
                tablePriceMinor: t.tablePriceMinor,
              }
            : null,
      }))
      const base = {
        id: eventId,
        title: ev!.event.title,
        description: ev!.event.description,
        date: ev!.event.eventDate!,
        endDate: null,
        time: ev!.event.eventTime,
        location: ev!.event.location,
        category: null,
        bannerUrl: null,
        features: [],
      }
      const withGold = (table: Record<string, unknown>) =>
        tiersIn.map((t) =>
          t.id === gold ? { ...t, table: { ...t.table!, ...table } } : t
        )
      // Admin edits apply at once (an organizer's would queue for approval).
      await rejects(
        () =>
          asAdmin.org.events.update({
            ...base,
            tiers: withGold({ seatsPerTable: 6 }),
          }),
        'BAD_REQUEST',
        /seats per table/
      )
      await rejects(
        () =>
          asAdmin.org.events.update({
            ...base,
            tiers: withGold({ prefix: 'Z' }),
          }),
        'BAD_REQUEST',
        /table numbers/
      )
      await rejects(
        () =>
          asAdmin.org.events.update({
            ...base,
            tiers: withGold({ tableCount: 1 }),
          }),
        'BAD_REQUEST',
        /G-00[234]/
      )
      // More tables is always fine, and so is trimming a free one off the end.
      await asAdmin.org.events.update({
        ...base,
        tiers: withGold({ tableCount: 6 }),
      })
      let count = (
        await db.select().from(eventTables).where(eq(eventTables.tierId, gold))
      ).length
      assert.equal(count, 6)
      await asAdmin.org.events.update({
        ...base,
        tiers: withGold({ tableCount: 5 }),
      })
      count = (
        await db.select().from(eventTables).where(eq(eventTables.tierId, gold))
      ).length
      assert.equal(count, 5)
      const [g] = await db
        .select()
        .from(ticketTiers)
        .where(eq(ticketTiers.id, gold))
      assert.equal(g!.quantity, 20)
    }
  )
  await check(
    'allocations: a table is in one channel, and moves only while nobody holds a seat (TC-018, TC-019)',
    async () => {
      const chan = await asOrg.org.seating.createChannel({
        eventId,
        name: 'Gala website',
      })
      await rejects(
        () =>
          asOrg.org.seating.createChannel({ eventId, name: 'gala WEBSITE' }),
        'CONFLICT'
      )
      await rejects(
        () =>
          asOrg.org.seating.allocateTables({
            eventId,
            tableIds: [g2],
            channelId: chan.id,
          }),
        'CONFLICT',
        /held or booked/
      )
      await asOrg.org.seating.allocateTables({
        eventId,
        tableIds: [g4],
        channelId: chan.id,
      })
      assert.ok(
        !(await seating(gold)).availableTables.some((t) => t.id === g4),
        'not on sale on Ticketeur'
      )
      await rejects(
        () =>
          asBuyer.public.checkout.reserveSeats({
            eventId,
            tierId: gold,
            request: { unit: 'table', tableIds: [g4] },
            ...buyer(61),
            idempotencyKey: key(),
          }),
        'CONFLICT'
      )
      await rejects(
        () => asOrg.org.seating.deleteChannel({ channelId: chan.id }),
        'BAD_REQUEST'
      )
      await asOrg.org.seating.allocateTables({
        eventId,
        tableIds: [g4],
        channelId: null,
      })
      await asOrg.org.seating.deleteChannel({ channelId: chan.id })
    }
  )
  await check('booking modes are enforced (TC-029)', async () => {
    const silverTable = (
      await db.select().from(eventTables).where(eq(eventTables.tierId, silver))
    )[0]!.id
    await rejects(
      () =>
        asBuyer.public.checkout.reserveSeats({
          eventId,
          tierId: silver,
          request: { unit: 'table', tableIds: [silverTable] },
          ...buyer(62),
          idempotencyKey: key(),
        }),
      'BAD_REQUEST',
      /single seats only/
    )
    await rejects(
      () =>
        asBuyer.public.checkout.reserveSeats({
          eventId,
          tierId: tierId('Corporate'),
          request: { unit: 'seat', quantity: 1 },
          ...buyer(63),
          idempotencyKey: key(),
        }),
      'BAD_REQUEST',
      /whole tables only/
    )
  })
  await check(
    'another organizer can’t touch this seating (TC-030)',
    async () => {
      await rejects(
        () =>
          asOther.org.seating.setTableBlocked({ tableId: g1, blocked: true }),
        'FORBIDDEN'
      )
      await rejects(
        () => asOther.org.seating.overview({ eventId }),
        'FORBIDDEN'
      )
      await rejects(
        () => asBuyer.org.seating.overview({ eventId }),
        'UNAUTHORIZED'
      )
    }
  )

  console.log('money and compatibility')
  await check(
    'two ₦12M tables: an order past the old ₦21.47M ceiling is saved exactly (phase 0)',
    async () => {
      const corp = await db
        .select()
        .from(eventTables)
        .where(eq(eventTables.tierId, tierId('Corporate')))
        .orderBy(eventTables.position)
      const r = await asBuyer.public.checkout.reserveSeats({
        eventId,
        tierId: tierId('Corporate'),
        request: { unit: 'table', tableIds: [corp[1]!.id, corp[2]!.id] },
        ...buyer(70),
        idempotencyKey: key(),
      })
      const [o] = await db.select().from(orders).where(eq(orders.id, r.orderId))
      assert.equal(o!.subtotalMinor, 2_400_000_000)
      assert.ok(o!.totalMinor > 2_147_483_647)
      assert.equal(o!.quantity, 20, 'one pass per seat')
    }
  )
  await check('a free table is booked at once, passes and all', async () => {
    const free = await db
      .select()
      .from(eventTables)
      .where(eq(eventTables.tierId, tierId('Guests')))
    const r = await asBuyer.public.checkout.reserveSeats({
      eventId,
      tierId: tierId('Guests'),
      request: { unit: 'table', tableIds: [free[0]!.id] },
      ...buyer(71),
      idempotencyKey: key(),
    })
    assert.equal(r.free, true)
    assert.equal(r.paymentUrl, null)
    const passes = await db
      .select()
      .from(tickets)
      .where(eq(tickets.orderId, r.orderId))
    assert.equal(passes.length, 2)
    assert.ok(passes.every((p) => p.seatId))
  })
  await check(
    'general tickets still check out as before, and can’t buy a table tier (TC-025)',
    async () => {
      const r = await asBuyer.public.checkout.start({
        eventId,
        mode: 'self',
        items: [{ tierId: tierId('General'), quantity: 2 }],
        ...buyer(80),
      })
      assert.ok(r.paymentUrl)
      await rejects(
        () =>
          asBuyer.public.checkout.start({
            eventId,
            mode: 'self',
            items: [{ tierId: gold, quantity: 1 }],
            ...buyer(81),
          }),
        'BAD_REQUEST',
        /sold by table and seat/
      )
    }
  )
  console.log(
    'reports, cancellation, channels and guest passes (sections 15–18)'
  )
  const goldReport = async () =>
    (await asOrg.org.seating.overview({ eventId })).tiers.find(
      (t) => t.id === gold
    )!
  await check(
    'one whole table: one table sale, its guests counted once each, its price once (TC-024)',
    async () => {
      const g = await goldReport()
      assert.equal(g.report.fullTablesSold, 1)
      assert.equal(g.report.tableGuestAdmissions, 4)
      assert.equal(g.report.fullTableRevenueMinor, 18_000_000)
      assert.equal(
        g.report.totalRevenueMinor,
        g.report.individualSeatRevenueMinor + g.report.fullTableRevenueMinor
      )
      assert.equal(g.report.availableFullTables, g.tableCounts.available)
    }
  )
  await check(
    'a table filled by single seats is full but not a table sale; each seat is an admission (TC-023)',
    async () => {
      const before = await goldReport()
      const r = await asBuyer.public.checkout.reserveSeats({
        eventId,
        tierId: gold,
        request: { unit: 'seat', quantity: 4 },
        ...buyer(90),
        idempotencyKey: key(),
      })
      assert.deepEqual(
        [...new Set(r.seats.map((x) => x.tableLabel))],
        ['G-003']
      )
      await fulfillOrder({
        orderId: r.orderId,
        charge: await chargeFor(r.orderId),
      })
      const after = await goldReport()
      assert.equal(
        after.tables.find((t) => t.label === 'G-003')!.status,
        'unavailable'
      )
      assert.equal(
        after.report.individualSeatsSold,
        before.report.individualSeatsSold + 4
      )
      assert.equal(
        after.report.totalAdmissionsSold,
        before.report.totalAdmissionsSold + 4
      )
      assert.equal(after.report.fullTablesSold, before.report.fullTablesSold)
      assert.ok(!(await seating(gold)).availableTables.some((t) => t.id === g3))
    }
  )
  await check(
    'an admin cancels the whole-table booking: passes revoked, seats back, refund owed (TC-015)',
    async () => {
      const [orderBefore] = await db
        .select()
        .from(orders)
        .where(eq(orders.id, tableOrder))
      const [tierBefore] = await db
        .select()
        .from(ticketTiers)
        .where(eq(ticketTiers.id, gold))
      await rejects(
        () => asOrg.admin.transactions.cancelSeatBooking({ id: tableOrder }),
        'FORBIDDEN'
      )
      const res = await asAdmin.admin.transactions.cancelSeatBooking({
        id: tableOrder,
        note: 'Customer asked',
      })
      // One guest had checked in (TC-014): that seat is blocked, not resold.
      assert.equal(res.released, 3)
      assert.equal(res.keptBlocked, 1)
      assert.equal(res.refundOwed, true)
      const passes = await db
        .select()
        .from(tickets)
        .where(eq(tickets.orderId, tableOrder))
      assert.ok(passes.every((p) => p.revokedAt !== null))
      const [o] = await db
        .select()
        .from(orders)
        .where(eq(orders.id, tableOrder))
      assert.equal(o!.status, 'cancelled')
      const owed = await db
        .select()
        .from(paymentDiscrepancies)
        .where(
          and(
            eq(paymentDiscrepancies.orderId, tableOrder),
            eq(paymentDiscrepancies.kind, 'booking_cancelled')
          )
        )
      assert.equal(owed.length, 1)
      assert.equal(owed[0]!.owedMinor, orderBefore!.totalMinor)
      const [t] = await db
        .select()
        .from(ticketTiers)
        .where(eq(ticketTiers.id, gold))
      assert.equal(t!.sold, tierBefore!.sold - 4)
      const s = await seating(gold)
      assert.ok(
        !s.availableTables.some((x) => x.id === g2),
        'G-002 has a blocked seat, so it is not whole'
      )
      const view = await goldReport()
      assert.deepEqual(view.tables.find((x) => x.label === 'G-002')!.counts, {
        available: 3,
        held: 0,
        booked: 0,
        blocked: 1,
      })
      // A revoked pass never gets in again.
      await rejects(
        () =>
          asOrg.org.events.setCheckedIn({
            code: passes.find((p) => !p.checkedIn)!.code,
            checkedIn: true,
            eventId,
          }),
        'BAD_REQUEST',
        /revoked/
      )
      await rejects(
        () => asAdmin.admin.transactions.cancelSeatBooking({ id: tableOrder }),
        'BAD_REQUEST'
      )
    }
  )
  let externalOrder = ''
  await check(
    'a sale from another channel books its table at ₦0, with passes (section 17)',
    async () => {
      const chan = await asOrg.org.seating.createChannel({
        eventId,
        name: 'Corporate desk',
      })
      const g5 = (
        await db
          .select()
          .from(eventTables)
          .where(
            and(eq(eventTables.tierId, gold), eq(eventTables.label, 'G-005'))
          )
      )[0]!.id
      // Only a table allocated to the channel can be sold through it.
      await rejects(
        () =>
          asOrg.org.seating.recordExternalSale({
            eventId,
            channelId: chan.id,
            tierId: gold,
            request: { unit: 'table', tableIds: [g5] },
            buyerName: 'Acme Ltd',
          }),
        'CONFLICT',
        /isn’t on sale/
      )
      await asOrg.org.seating.allocateTables({
        eventId,
        tableIds: [g5],
        channelId: chan.id,
      })
      const res = await asOrg.org.seating.recordExternalSale({
        eventId,
        channelId: chan.id,
        tierId: gold,
        request: { unit: 'table', tableIds: [g5] },
        buyerName: 'Acme Ltd',
        buyerEmail: `acme_${run}@it.invalid`,
      })
      externalOrder = res.orderId
      assert.equal(res.seats, 4)
      const [o] = await db
        .select()
        .from(orders)
        .where(eq(orders.id, res.orderId))
      assert.equal(o!.totalMinor, 0)
      assert.equal(o!.salesChannelId, chan.id)
      assert.equal(
        (
          await db
            .select()
            .from(tickets)
            .where(eq(tickets.orderId, res.orderId))
        ).length,
        4
      )
      const g = await goldReport()
      assert.equal(g.report.externalUnits, 1)
      assert.equal(g.tables.find((x) => x.label === 'G-005')!.status, 'booked')
    }
  )
  await check(
    'the buyer names a guest and sends them their own pass, once per 10 minutes (section 15)',
    async () => {
      const [pass] = await db
        .select()
        .from(tickets)
        .where(eq(tickets.orderId, externalOrder))
        .limit(1)
      await asBuyer.public.passes.assign({
        orderId: externalOrder,
        ticketId: pass!.id,
        name: 'Ada Guest',
        email: `ada_${run}@it.invalid`,
      })
      const sent = await asBuyer.public.passes.send({
        orderId: externalOrder,
        ticketId: pass!.id,
      })
      assert.ok(sent.sentAt)
      assert.equal(brevoSends.at(-1)?.to, `ada_${run}@it.invalid`)
      await rejects(
        () =>
          asBuyer.public.passes.send({
            orderId: externalOrder,
            ticketId: pass!.id,
          }),
        'TOO_MANY_REQUESTS'
      )
      // Naming a guest moves no seat and adds no pass.
      assert.equal(
        (
          await db
            .select()
            .from(tickets)
            .where(eq(tickets.orderId, externalOrder))
        ).length,
        4
      )
      // The wrong order's id gets nothing.
      await rejects(
        () =>
          asBuyer.public.passes.assign({
            orderId: tableOrder,
            ticketId: pass!.id,
            name: 'X',
            email: 'x@it.invalid',
          }),
        'NOT_FOUND'
      )
      // A revoked pass can't be handed to anyone.
      const [revoked] = await db
        .select()
        .from(tickets)
        .where(eq(tickets.orderId, tableOrder))
        .limit(1)
      await rejects(
        () =>
          asBuyer.public.passes.assign({
            orderId: tableOrder,
            ticketId: revoked!.id,
            name: 'Y',
            email: 'y@it.invalid',
          }),
        'BAD_REQUEST',
        /revoked/
      )
    }
  )
  await check(
    'the audit trail recorded every kind of change (NFR-09)',
    async () => {
      const log = await asOrg.org.seating.activity({ eventId, limit: 200 })
      const actions = new Set(log.map((l) => l.action))
      for (const a of [
        'tables_created',
        'hold_created',
        'booking_confirmed',
        'hold_expired',
        'booking_reclaimed',
        'table_blocked',
        'seat_blocked',
        'tables_allocated',
        'tables_changed',
        'booking_cancelled',
        'external_sale',
      ]) {
        assert.ok(actions.has(a), `missing ${a}`)
      }
    }
  )

  await check(
    'invariants hold: one active claim per seat, holds+bookings+blocks ≤ capacity (7.2)',
    async () => {
      const dupes = await db.execute(
        sql`select seat_id from seat_claims where released_at is null group by seat_id having count(*) > 1`
      )
      assert.equal(dupes.length, 0)
      const over = await db.execute(
        sql`select t.id from event_tables t join seat_claims c on c.table_id = t.id and c.released_at is null where t.event_id = ${eventId} group by t.id, t.capacity having count(*) > t.capacity`
      )
      assert.equal(over.length, 0)
      const livePasses = await db.execute(
        sql`select seat_id from tickets where seat_id is not null and revoked_at is null and event_id = ${eventId} group by seat_id having count(*) > 1`
      )
      assert.equal(livePasses.length, 0)
    }
  )

  console.log(`\n${checks} checks passed.`)
} catch (err) {
  console.error(`\nFAILED after ${checks} checks:`, err)
  process.exitCode = 1
} finally {
  // Everything this run made hangs off its events and users.
  if (eventIds.length > 0) {
    // Refund records are soft pointers on purpose (they outlive their
    // orders), so they don't cascade with the event: remove this run's.
    await db
      .delete(paymentDiscrepancies)
      .where(inArray(paymentDiscrepancies.eventId, eventIds))
    await db.delete(events).where(inArray(events.id, eventIds))
  }
  await db.delete(user).where(inArray(user.id, [org.id, other.id, admin.id]))
  process.exit(process.exitCode ?? 0)
}
