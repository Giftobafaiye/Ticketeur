// Table and seat checkout end to end, against Flutterwave's SANDBOX and a
// running copy of the web app on a LOCAL database. Nothing here is faked on
// the payment side: seats are held through the app's real tRPC endpoint,
// Flutterwave creates the real hosted payment page, the payment is really
// made in the sandbox (its mock bank account), and it is confirmed by the
// app's own webhook route, /checkout/return page and reconciliation cron.
//
// Refuses to run unless DATABASE_URL is local and FLW_SECRET_KEY is a TEST
// key. The app must be running with the same database, test key,
// FLW_SECRET_HASH and CRON_SECRET (and its outbound email/storage keys set to
// dummies, so nothing is sent). From the repo root:
//
//   export FLW_SECRET_KEY=FLWSECK_TEST-… FLW_SECRET_HASH=… CRON_SECRET=…
//   (start apps/web on E2E_BASE_URL with those, see the seating README)
//   (cd packages/api && E2E_BASE_URL=http://localhost:3100 \
//     RESEND_API_KEY=re_placeholder \
//     BETTER_AUTH_SECRET=placeholder-placeholder-placeholder-42chars \
//     node ../../node_modules/.pnpm/tsx@4.23.15/node_modules/tsx/dist/cli.mjs \
//     src/seating.sandbox.ts)
//
// It commits its own users and event (tagged with this run) and deletes them
// at the end. The sandbox transactions stay in Flutterwave's test dashboard.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

import superjson from 'superjson'

const databaseUrl = process.env.DATABASE_URL ?? ''
if (!/@(localhost|127\.0\.0\.1):\d+\//.test(databaseUrl)) {
  console.error('Refusing to run: DATABASE_URL is not a local database.')
  process.exit(1)
}
const FLW_KEY = process.env.FLW_SECRET_KEY ?? ''
if (!FLW_KEY.startsWith('FLWSECK_TEST-')) {
  console.error(
    'Refusing to run: FLW_SECRET_KEY is not a Flutterwave TEST key.'
  )
  process.exit(1)
}
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:3100'
const HASH = process.env.FLW_SECRET_HASH ?? ''
const CRON = process.env.CRON_SECRET ?? ''
if (!HASH || CRON.length < 16) {
  console.error(
    'Set FLW_SECRET_HASH and CRON_SECRET (≥16 chars) as the app has them.'
  )
  process.exit(1)
}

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
const { and, eq, inArray, isNull } = await import('drizzle-orm')
const { appRouter } = await import('./routers/_app')
const { createCallerFactory } = await import('./trpc')
const { toFlutterwaveAmount } = await import('./lib/payment-amount')

const run = Date.now().toString(36)
const tag = (p: string) => `${p}_sbx_${run}_${randomUUID().slice(0, 6)}`
const now = new Date()
let checks = 0
async function check(label: string, fn: () => unknown | Promise<unknown>) {
  await fn()
  checks++
  console.log(`  ✔ ${label}`)
}

// ─── The app over HTTP ──────────────────────────────────────────────────────

class TrpcHttpError extends Error {
  constructor(
    public code: string,
    message: string
  ) {
    super(message)
  }
}

async function trpc<T>(
  kind: 'query' | 'mutation',
  path: string,
  input: unknown
): Promise<T> {
  const payload = superjson.serialize(input)
  const res =
    kind === 'query'
      ? await fetch(
          `${BASE}/api/trpc/${path}?input=${encodeURIComponent(JSON.stringify(payload))}`
        )
      : await fetch(`${BASE}/api/trpc/${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
  const body = (await res.json()) as {
    result?: { data: { json: unknown; meta?: unknown } }
    error?: { json: { message: string; data?: { code?: string } } }
  }
  if (body.error) {
    throw new TrpcHttpError(
      body.error.json.data?.code ?? 'UNKNOWN',
      body.error.json.message
    )
  }
  return superjson.deserialize(body.result!.data as never) as T
}

type Reserved = {
  orderId: string
  txRef: string | null
  paymentUrl: string | null
  free: boolean
  holdExpiresAt: Date | null
  seats: { label: string; tableLabel: string; seatNumber: number }[]
}

const buyer = (n: number) => ({
  buyerName: `Sandbox Buyer ${n}`,
  buyerEmail: `sandbox${n}_${run}@example.com`,
  buyerPhone: '08000000000',
})

function reserve(input: {
  eventId: string
  tierId: string
  request: unknown
  n: number
}) {
  return trpc<Reserved>('mutation', 'public.checkout.reserveSeats', {
    eventId: input.eventId,
    tierId: input.tierId,
    request: input.request,
    ...buyer(input.n),
    idempotencyKey: `sbx_${randomUUID()}`,
  })
}

async function page(path: string): Promise<string> {
  const res = await fetch(`${BASE}${path}`)
  return res.text()
}

async function webhook(id: number, txRef: string) {
  const res = await fetch(`${BASE}/api/flutterwave/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'verif-hash': HASH },
    body: JSON.stringify({
      event: 'charge.completed',
      data: { id, tx_ref: txRef, status: 'successful' },
    }),
  })
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  }
}

// ─── Paying in Flutterwave's sandbox ────────────────────────────────────────

const FLW = 'https://api.flutterwave.com/v3'
const flwHeaders = {
  Authorization: `Bearer ${FLW_KEY}`,
  'content-type': 'application/json',
}

// Pays `amountNaira` against `txRef` with the sandbox's mock bank account
// (Access Bank 0690000031): the charge, then the mock bank's authorisation
// form, then waits for Flutterwave to report the transaction successful.
async function payInSandbox(
  txRef: string,
  amountNaira: number
): Promise<number> {
  const charge = (await (
    await fetch(`${FLW}/charges?type=debit_ng_account`, {
      method: 'POST',
      headers: flwHeaders,
      body: JSON.stringify({
        tx_ref: txRef,
        amount: amountNaira,
        currency: 'NGN',
        account_bank: '044',
        account_number: '0690000031',
        email: `payer_${run}@example.com`,
        phone_number: '08000000000',
        fullname: 'Sandbox Payer',
      }),
    })
  ).json()) as {
    status: string
    message: string
    data?: { id: number; auth_url?: string }
  }
  assert.equal(
    charge.status,
    'success',
    `sandbox charge refused: ${charge.message}`
  )
  const { id, auth_url } = charge.data!
  assert.ok(auth_url, 'sandbox charge gave no authorisation page')
  await fetch(`${auth_url}&submitting_mock_form=12344`)
  for (let i = 0; i < 20; i++) {
    const v = (await (
      await fetch(`${FLW}/transactions/${id}/verify`, { headers: flwHeaders })
    ).json()) as {
      data?: { status: string }
    }
    if (v.data?.status === 'successful') return id
    if (v.data?.status === 'failed')
      throw new Error(`sandbox payment ${id} failed`)
    await new Promise((r) => setTimeout(r, 1500))
  }
  throw new Error(`sandbox payment ${id} never completed`)
}

async function orderRow(orderId: string) {
  const [o] = await db.select().from(orders).where(eq(orders.id, orderId))
  return o!
}
async function passes(orderId: string) {
  return db.select().from(tickets).where(eq(tickets.orderId, orderId))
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

// ─── In-process callers for the organizer and admin sides ──────────────────

const createCaller = createCallerFactory(appRouter)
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
const org = {
  id: tag('usr'),
  role: 'organizer',
  name: 'Sandbox Organizer',
  email: `${tag('o')}@example.com`,
}
const admin = {
  id: tag('usr'),
  role: 'admin',
  name: 'Sandbox Admin',
  email: `${tag('a')}@example.com`,
}
const asOrg = createCaller({
  session: sessionFor(org),
  db: db as never,
  headers: null,
})
const asAdmin = createCaller({
  session: sessionFor(admin),
  db: db as never,
  headers: null,
})

const eventIds: string[] = []
try {
  const health = await fetch(`${BASE}/api/health`).catch(() => null)
  assert.ok(health?.ok, `the app isn't answering at ${BASE}`)

  for (const u of [org, admin]) {
    await db
      .insert(user)
      .values({ ...u, emailVerified: true, createdAt: now, updatedAt: now })
  }
  const { id: eventId } = await asOrg.org.events.create({
    title: `Sandbox Gala ${run}`,
    description: 'Seated gala for the Flutterwave sandbox run.',
    date: '2099-12-31',
    time: '19:00',
    location: 'Lagos',
    category: null,
    features: [],
    status: 'draft',
    tiers: [
      {
        name: 'Gold',
        quantity: 1,
        priceMinor: 500_000,
        kind: 'table',
        table: {
          bookingMode: 'flexible',
          tableCount: 4,
          seatsPerTable: 4,
          prefix: 'G',
          tablePriceMinor: 1_800_000,
        },
      },
      {
        name: 'Silver',
        quantity: 1,
        priceMinor: 250_000,
        kind: 'table',
        table: {
          bookingMode: 'individual_only',
          tableCount: 2,
          seatsPerTable: 4,
          prefix: 'S',
          tablePriceMinor: null,
        },
      },
    ],
    assignedVendorIds: [],
    externalInvites: [],
  })
  eventIds.push(eventId)
  await db
    .update(events)
    .set({ status: 'upcoming' })
    .where(eq(events.id, eventId))
  const [ev] = await db.select().from(events).where(eq(events.id, eventId))
  const tiers = await db
    .select()
    .from(ticketTiers)
    .where(eq(ticketTiers.eventId, eventId))
  const gold = tiers.find((t) => t.name === 'Gold')!.id
  const silver = tiers.find((t) => t.name === 'Silver')!.id
  const goldTables = await db
    .select()
    .from(eventTables)
    .where(eq(eventTables.tierId, gold))
    .orderBy(eventTables.position)
  const g1 = goldTables[0]!.id
  type Seating = {
    availableSeats: number
    availableTables: { id: string; label: string }[]
  }
  const seating = async (tierId: string) =>
    (
      await trpc<{ seating: Record<string, Seating> }>(
        'query',
        'public.events.bySlug',
        { slug: ev!.slug }
      )
    ).seating[tierId]!

  console.log(`app at ${BASE}, Flutterwave sandbox, event ${ev!.slug}`)

  await check('the event page offers 4 whole tables and 16 seats', async () => {
    const s = await seating(gold)
    assert.equal(s.availableTables.length, 4)
    assert.equal(s.availableSeats, 16)
  })

  console.log('1. a whole table, paid in the sandbox, confirmed by the webhook')
  const t1 = await reserve({
    eventId,
    tierId: gold,
    request: { unit: 'table', tableIds: [g1] },
    n: 1,
  })
  await check(
    'holding G-001 returns a real Flutterwave sandbox payment page',
    () => {
      assert.match(
        t1.paymentUrl ?? '',
        /^https:\/\/checkout(-v2)?\.dev-flutterwave\.com\//
      )
      assert.equal(t1.seats.length, 4)
      const mins = (new Date(t1.holdExpiresAt!).getTime() - Date.now()) / 60_000
      assert.ok(mins > 14 && mins <= 15)
    }
  )
  const t1o = await orderRow(t1.orderId)
  const t1pay = await payInSandbox(
    t1.txRef!,
    toFlutterwaveAmount(t1o.totalMinor)
  )
  await check(
    `paid ₦${toFlutterwaveAmount(t1o.totalMinor).toLocaleString()} in the sandbox (transaction ${t1pay})`,
    () => {}
  )
  await check(
    'the webhook books the table: 4 seats booked, 4 passes with their seats',
    async () => {
      const hook = await webhook(t1pay, t1.txRef!)
      assert.equal(hook.status, 200, JSON.stringify(hook.body))
      assert.equal(hook.body.alreadyFulfilled, false)
      const o = await orderRow(t1.orderId)
      assert.equal(o.status, 'paid')
      assert.equal(o.flwTransactionId, String(t1pay))
      const claims = await activeClaims(t1.orderId)
      assert.equal(claims.length, 4)
      assert.ok(claims.every((c) => c.kind === 'booked' && c.unit === 'table'))
      const ps = await passes(t1.orderId)
      assert.equal(ps.length, 4)
      assert.equal(new Set(ps.map((p) => p.seatId)).size, 4)
    }
  )
  await check(
    'Flutterwave retrying the webhook books nothing twice',
    async () => {
      const hook = await webhook(t1pay, t1.txRef!)
      assert.equal(hook.status, 200)
      assert.equal(hook.body.alreadyFulfilled, true)
      assert.equal((await passes(t1.orderId)).length, 4)
    }
  )
  await check('a forged webhook (wrong hash) is refused', async () => {
    const res = await fetch(`${BASE}/api/flutterwave/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'verif-hash': 'not-the-hash',
      },
      body: JSON.stringify({
        event: 'charge.completed',
        data: { id: t1pay, tx_ref: t1.txRef },
      }),
    })
    assert.equal(res.status, 401)
  })
  await check(
    'the buyer’s order page shows the passes with their seats',
    async () => {
      const html = await page(`/tickets/${t1.orderId}`)
      assert.ok(html.includes('Table G-001'), 'seat line missing')
      assert.ok(html.includes('Who is this pass for?'), 'guest form missing')
    }
  )
  await check('G-001 is gone from the event page', async () => {
    const s = await seating(gold)
    assert.ok(!s.availableTables.some((t) => t.id === g1))
    assert.equal(s.availableSeats, 12)
  })

  console.log('2. single seats, confirmed by the return page')
  const s2 = await reserve({
    eventId,
    tierId: gold,
    request: { unit: 'seat', quantity: 2 },
    n: 2,
  })
  const s2pay = await payInSandbox(
    s2.txRef!,
    toFlutterwaveAmount((await orderRow(s2.orderId)).totalMinor)
  )
  await check(
    'the return page verifies with Flutterwave and books the seats',
    async () => {
      const html = await page(
        `/checkout/return?status=successful&tx_ref=${encodeURIComponent(s2.txRef!)}&transaction_id=${s2pay}`
      )
      assert.ok(html.includes('Payment Successful'), 'no success screen')
      assert.ok(html.includes('G-00'), 'no table on the success screen')
      const o = await orderRow(s2.orderId)
      assert.equal(o.status, 'paid')
      assert.equal((await passes(s2.orderId)).length, 2)
    }
  )

  console.log('3. the buyer backs out of the payment')
  const s3 = await reserve({
    eventId,
    tierId: silver,
    request: { unit: 'seat', quantity: 1 },
    n: 3,
  })
  await check(
    '/checkout/return?status=cancelled shows the seat still held, with the way back',
    async () => {
      const html = await page(
        `/checkout/return?status=cancelled&tx_ref=${encodeURIComponent(s3.txRef!)}`
      )
      assert.ok(html.includes('your seats are still held'), 'no hold screen')
      assert.ok(html.includes(s3.seats[0]!.label), 'held seat not named')
      assert.ok(
        html.includes('Try paying again') && html.includes('Release my seats')
      )
    }
  )
  await check('“Release my seats” gives the seat back at once', async () => {
    const before = (await seating(silver)).availableSeats
    const res = await trpc<{ released: number }>(
      'mutation',
      'public.checkout.releaseReservation',
      { txRef: s3.txRef }
    )
    assert.equal(res.released, 1)
    assert.equal((await seating(silver)).availableSeats, before + 1)
    assert.equal((await orderRow(s3.orderId)).status, 'cancelled')
  })

  console.log('4. late payment: the hold lapsed, the table is still free')
  // Whichever whole tables are still free (step 2's seats were seated at
  // the first untouched table, as they should be).
  const [g2, g3] = (await seating(gold)).availableTables.map((t) => t.id) as [
    string,
    string,
  ]
  assert.ok(g2 && g3, 'need two free tables')
  const t4 = await reserve({
    eventId,
    tierId: gold,
    request: { unit: 'table', tableIds: [g2] },
    n: 4,
  })
  await lapse(t4.orderId)
  await check(
    'a lapsed hold puts the table back on the event page straight away',
    async () => {
      assert.ok((await seating(gold)).availableTables.some((t) => t.id === g2))
    }
  )
  const t4pay = await payInSandbox(
    t4.txRef!,
    toFlutterwaveAmount((await orderRow(t4.orderId)).totalMinor)
  )
  await check(
    'the late payment takes the same table again and books it',
    async () => {
      const hook = await webhook(t4pay, t4.txRef!)
      assert.equal(hook.status, 200, JSON.stringify(hook.body))
      assert.equal((await orderRow(t4.orderId)).status, 'paid')
      const claims = await activeClaims(t4.orderId)
      assert.equal(claims.length, 4)
      assert.ok(claims.every((c) => c.tableId === g2 && c.kind === 'booked'))
    }
  )

  console.log('5. late payment: the table went to someone else')
  const t5 = await reserve({
    eventId,
    tierId: gold,
    request: { unit: 'table', tableIds: [g3] },
    n: 5,
  })
  await lapse(t5.orderId)
  const t5b = await reserve({
    eventId,
    tierId: gold,
    request: { unit: 'table', tableIds: [g3] },
    n: 55,
  })
  const t5pay = await payInSandbox(
    t5.txRef!,
    toFlutterwaveAmount((await orderRow(t5.orderId)).totalMinor)
  )
  await check(
    'the payment is refused, recorded as owed back, and the other buyer keeps the table',
    async () => {
      const hook = await webhook(t5pay, t5.txRef!)
      assert.equal(hook.status, 422, JSON.stringify(hook.body))
      const o = await orderRow(t5.orderId)
      assert.equal(o.status, 'failed')
      assert.equal(o.flwTransactionId, String(t5pay))
      const owed = await db
        .select()
        .from(paymentDiscrepancies)
        .where(eq(paymentDiscrepancies.orderId, t5.orderId))
      assert.equal(owed.length, 1)
      assert.equal(owed[0]!.kind, 'undelivered')
      assert.equal(owed[0]!.reason, 'seats_unavailable')
      assert.equal(owed[0]!.flwTransactionId, String(t5pay))
      assert.equal((await passes(t5.orderId)).length, 0)
      assert.equal((await activeClaims(t5b.orderId)).length, 4)
    }
  )

  console.log('6. an underpayment')
  const s6 = await reserve({
    eventId,
    tierId: silver,
    request: { unit: 'seat', quantity: 2 },
    n: 6,
  })
  const s6due = toFlutterwaveAmount((await orderRow(s6.orderId)).totalMinor)
  const s6pay = await payInSandbox(s6.txRef!, s6due - 500)
  await check(
    `₦${(s6due - 500).toLocaleString()} paid for ₦${s6due.toLocaleString()}: refused, seats released, refund recorded`,
    async () => {
      const hook = await webhook(s6pay, s6.txRef!)
      assert.equal(hook.status, 422)
      assert.equal((await orderRow(s6.orderId)).status, 'failed')
      assert.equal((await activeClaims(s6.orderId)).length, 0)
      const owed = await db
        .select()
        .from(paymentDiscrepancies)
        .where(eq(paymentDiscrepancies.orderId, s6.orderId))
      assert.equal(owed[0]?.kind, 'rejected_charge')
    }
  )

  console.log('7. the webhook never arrives: the reconciliation job')
  const s7 = await reserve({
    eventId,
    tierId: silver,
    request: { unit: 'seat', quantity: 1 },
    n: 7,
  })
  await payInSandbox(
    s7.txRef!,
    toFlutterwaveAmount((await orderRow(s7.orderId)).totalMinor)
  )
  // The job only looks at orders at least 10 minutes old.
  await db
    .update(orders)
    .set({ createdAt: new Date(Date.now() - 11 * 60_000) })
    .where(eq(orders.id, s7.orderId))
  await check(
    'the cron finds the paid charge at Flutterwave and books the seat',
    async () => {
      const res = await fetch(`${BASE}/api/cron/reconcile-orders`, {
        method: 'POST',
        headers: { authorization: `Bearer ${CRON}` },
      })
      const body = (await res.json()) as {
        summary?: Record<string, number>
      } & Record<string, unknown>
      assert.equal(res.status, 200, JSON.stringify(body))
      assert.equal((await orderRow(s7.orderId)).status, 'paid')
      assert.equal((await passes(s7.orderId)).length, 1)
    }
  )

  console.log('8. at the door, and an admin cancellation')
  const [door] = await passes(t1.orderId)
  await check(
    'a pass checks in once; the second scan is a repeat',
    async () => {
      const a = await asOrg.org.events.setCheckedIn({
        code: door!.code,
        checkedIn: true,
        eventId,
      })
      const b = await asOrg.org.events.setCheckedIn({
        code: door!.code,
        checkedIn: true,
        eventId,
      })
      assert.equal(a.changed, true)
      assert.equal(b.changed, false)
      assert.match(a.seat ?? '', /^Table G-001 · Seat \d$/)
    }
  )
  await check(
    'an admin cancels the G-001 booking: passes revoked, refund owed, order page says so',
    async () => {
      const res = await asAdmin.admin.transactions.cancelSeatBooking({
        id: t1.orderId,
        note: 'Sandbox run',
      })
      assert.equal(res.refundOwed, true)
      assert.equal(res.keptBlocked, 1)
      assert.ok((await passes(t1.orderId)).every((p) => p.revokedAt))
      const html = await page(`/tickets/${t1.orderId}`)
      assert.ok(
        html.includes('Booking cancelled'),
        'order page not showing the cancellation'
      )
      const owed = await db
        .select()
        .from(paymentDiscrepancies)
        .where(
          and(
            eq(paymentDiscrepancies.orderId, t1.orderId),
            eq(paymentDiscrepancies.kind, 'booking_cancelled')
          )
        )
      assert.equal(owed[0]?.flwTransactionId, String(t1pay))
    }
  )

  console.log(`\n${checks} checks passed against the Flutterwave sandbox.`)
} catch (err) {
  console.error(`\nFAILED after ${checks} checks:`, err)
  process.exitCode = 1
} finally {
  if (eventIds.length > 0) {
    // Refund records don't cascade with the event (on purpose): remove this run's.
    await db
      .delete(paymentDiscrepancies)
      .where(inArray(paymentDiscrepancies.eventId, eventIds))
    await db.delete(events).where(inArray(events.id, eventIds))
  }
  await db.delete(user).where(inArray(user.id, [org.id, admin.id]))
  process.exit(process.exitCode ?? 0)
}
