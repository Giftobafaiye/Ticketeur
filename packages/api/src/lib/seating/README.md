# Linked table and seat inventory

Tables and single seats sold from **one** physical inventory, so a seat can
never be sold twice and a table can never be sold whole once any of its seats
is taken. Built from the PRD "Ticketeur — Linked Table and Seat Inventory
Management" (v1.0).

## The model

A ticket tier with `kind = 'table'` sells seats at tables. Its layout:

| column | meaning |
|---|---|
| `booking_mode` | `individual_only` (single seats), `table_only` (whole tables), `flexible` (both) |
| `seats_per_table`, `table_prefix` | e.g. 10 and `G` → tables G-001…, seats G-001-S01… |
| `quantity` | every seat (tables × seats per table) |
| `sold` | seats booked (paid, or recorded as sold elsewhere); holds are not counted |
| `price_minor` | the cheapest thing on sale: the seat price, or the table price for `table_only` |
| `table_price_minor` | the price of a whole table; NULL when only single seats are sold |

Read a tier's two prices with `tablePricing()` (config.ts), never `price_minor`
alone.

The inventory (packages/db/src/schema/seating.ts):

- `event_tables`: one row per table. `status` active/blocked, `channel_id`
  (NULL = sold on Ticketeur).
- `event_seats`: one row per seat. Created in the same transaction as the
  table (FR-02).
- `seat_claims`: who has a seat. `kind` is `hold` (a checkout paying, lapses
  at `expires_at`), `booked`, or `blocked` (organizer). `unit` says whether it
  was bought singly (`seat`) or with its whole table (`table`). Released claims
  keep their row (`released_at`, `release_reason`), so every seat's history
  stays readable.
- `event_sales_channels`: other places that sell some tables.
- `inventory_events`: the audit trail of every change.

Orders, order items, tickets and refunds are the existing tables:

| PRD | here |
|---|---|
| reservation / booking | a `ticket` order: `pending` while held, `paid` when booked |
| booking items | `order_items`, with `unit` = `seat` or `table` (a table line counts tables, so its revenue is counted once) |
| guest pass | `tickets`, one per seat, `seat_id` set, `revoked_at` on cancellation |
| payment verification | `fulfillOrder` (orders.ts) |
| refund queue | `payment_discrepancies` (admin → Refunds Owed) |

Seat and table **status are derived** from the claims (status.ts), never
stored, so they can't drift. A lapsed hold counts as free everywhere
immediately, even before anything releases it.

## Invariants (PRD 7.2) and how they're held

- **One active claim per seat.** A partial unique index:
  `seat_claims(seat_id) WHERE released_at IS NULL`. Two transactions racing
  for one seat can't both commit a claim, whatever the code does.
- **One live pass per seat.** `tickets(seat_id) WHERE seat_id IS NOT NULL AND
  revoked_at IS NULL`.
- **Whole tables are all or nothing.** `pickSeats` requires every seat of each
  chosen table to be free; `claimSeats` throws if the index refuses any seat,
  and the caller's transaction rolls back.
- **No double booking for one request.** `orders.idempotency_key` is unique; a
  repeated `reserveSeats` with the same key returns the same order (TC-022).

## Concurrency (PRD 12)

Every operation that changes claims first locks the tier row(s) with `SELECT …
FOR UPDATE`, in id order (`lockTiers`). That serialises checkouts, bookings,
releases, blocks and allocations on one tier, so seats read as free are still
free when claimed. Lock order is always: order row (if the caller holds one),
then tiers by id, then claim rows. Nothing takes an order lock after a tier
lock, so there is no deadlock cycle. Claims are read **after** the lock is
taken: reading first let the expiry sweep release a hold in between, which
the integration test caught (TC-028).

No database lock is held during the payment; the hold is a row
(`seat_claims.kind = 'hold'`), as 12.2 requires.

Time: hold expiry is written and compared with the application clock (JS
`Date`, which drizzle stores as UTC), never the database's `now()`. The
timestamp columns have no time zone and the local database runs in
Africa/Lagos, so mixing the two would shift every expiry by an hour.

## Flows

**Checkout** (`public.checkout.reserveSeats`, routers/public/seat-checkout.ts):
lock tier → release lapsed holds → `pickSeats` (whole tables the buyer chose,
or N single seats via `assignSeats`) → insert the pending order and its line
→ claim the seats as holds for `HOLD_MINUTES` (15) → commit → create the
Flutterwave payment link (its session is set to lapse with the hold) → store
it on the order. A free order books at once and mints its passes in the same
transaction. If the payment link can't be created, the seats are released at
once.

**Auto-assignment** (assign.ts, FR-04, TC-026): a group goes to a partly
taken table that fits everyone (the tightest fit), else to the first
untouched table that fits, else it is split across the emptiest partly taken
tables and then untouched ones. Partly sold tables fill first, keeping whole
tables free.

**Payment** (fulfillOrder → mintSeatPasses → `bookOrderSeats`): under the
order lock and the tier lock, the order's held seats become `booked` and one
pass per seat is minted, all in fulfilment's transaction. A repeated payment
notification finds the order paid and does nothing (TC-011).

**Late payment** (13.3, TC-012): if the hold lapsed and was released, the
seats are taken again if still free. A whole table must be the same table,
entirely free. Single seats are the same seats where free, otherwise any free
seats of the tier (the buyer never chose them). If that fails, nothing is
delivered: the charge is recorded as `undelivered / seats_unavailable` on
Refunds Owed and the order is marked failed, so the reconciliation job stops
retrying it.

**Expiry**: checkouts release lapsed holds on their own tier before claiming;
the 15-minute reconciliation job (`reconcilePendingOrders`) also runs
`sweepLapsedHolds` for every tier. Rejected charges and orders whose every
payment attempt failed release their holds (`payment_failed`). A buyer who
backs out of Flutterwave sees their seats and the time left on
/checkout/return, with "Try paying again" and "Release my seats"
(`releaseReservation`).

**Cancellation** (16, TC-015): admins only, from the admin transaction page
(`admin.transactions.cancelSeatBooking`). It revokes every pass, releases the
seats, lowers the tier's `sold`, marks the order `cancelled` and writes a
`booking_cancelled` record on Refunds Owed for the refund made by hand in
Flutterwave. A seat whose guest had already checked in is not put back on
sale: it gets a block for the organizer to release. The cancelled order
leaves the organizer's earnings; if they had already withdrawn it, their
balance goes negative (payouts have no hold since 2026-11-28).

**Blocks** (TC-016): an organizer can block a whole table (`event_tables.status`)
or a single free seat (a `blocked` claim). Neither is on sale while blocked.

**Sales channels** (17, TC-018/019): a table belongs to one channel at a time
(`channel_id`), so allocations can't overlap. Moving a table is refused while
any of its seats is held or booked. A channel's tables are not on sale on
Ticketeur. The organizer records that channel's sales
(`org.seating.recordExternalSale`) as ₦0 paid orders with
`sales_channel_id`, so the seats show as booked, each guest gets a pass, and
none of it becomes withdrawable money.

**Guest passes** (15): after buying, the buyer names each pass's guest on
/tickets/[orderId] and sends them their own pass (`public.passes.assign` /
`send`). The email goes through **Brevo** from the web app (BREVO_API_KEY is
a shared Vercel variable), not Resend, whose free plan caps at about 200 a
day. A pass can be re-sent every 10 minutes (`tickets.pass_sent_at`). Naming
a guest never changes the seat or adds a pass.

## API (tRPC)

| procedure | who | what |
|---|---|---|
| `org.events.create` / `update` | organizer | tiers carry `kind` and `table: { bookingMode, tableCount, seatsPerTable, prefix, tablePriceMinor }` |
| `public.events.bySlug` → `seating[tierId]` | anyone | seats and whole tables on sale now |
| `public.checkout.reserveSeats` | anyone | `{ eventId, tierId, request: { unit: 'table', tableIds } \| { unit: 'seat', quantity }, buyer…, voucherCode?, idempotencyKey }` |
| `public.checkout.reservation` / `releaseReservation` | holder of the tx_ref | a held order's seats and time left / give them up |
| `public.passes.assign` / `send` | holder of the order link | name a pass's guest / email them the pass |
| `org.seating.overview` | organizer of the event, admin | tables, seats, derived statuses, report |
| `org.seating.setTableBlocked` / `setSeatBlocked` | " | blocks |
| `org.seating.createChannel` / `deleteChannel` / `allocateTables` | " | channels |
| `org.seating.recordExternalSale` | " | a sale made through a channel |
| `org.seating.activity` | " | audit trail |
| `admin.transactions.cancelSeatBooking` | admin | cancel a paid booking |

Errors use the PRD codes (errors.ts): `INVENTORY_UNAVAILABLE` and
`ALLOCATION_CONFLICT` → CONFLICT (409), `BOOKING_MODE_NOT_ALLOWED`,
`INVALID_QUANTITY`, `CONFIG_CONFLICT` → BAD_REQUEST, `TABLE_NOT_FOUND` →
NOT_FOUND, `INVENTORY_INTEGRITY_ERROR` → INTERNAL_SERVER_ERROR (logged).

## Reports (18)

`org.seating.overview` → `tiers[].report`, shown on the organizer's Seating
page: single seats sold, whole tables sold, table guest admissions, total
admissions, seats and whole tables available, held seats, seat revenue,
table revenue, total (counted once per booking, from order lines), checked-in
guests, remaining capacity, and units sold through other channels.

## Tests

- `seating.test.ts` (unit, part of `npm test`): assignment strategy, labels,
  config rules, statuses.
- `../../seating.integration.ts`: the PRD's acceptance tests against a LOCAL
  database through the real routers and fulfilment, including real concurrent
  races (eight buyers for one table, table-vs-seat races, expiry racing
  payment). It commits and cleans up after itself. Run from the repo root:

  ```sh
  set -a && . ./.env; set +a
  (cd packages/api && RESEND_API_KEY=re_placeholder \
    BETTER_AUTH_SECRET=placeholder-placeholder-placeholder-42chars \
    FLW_SECRET_KEY=FLWSECK_TEST-placeholder-X \
    node ../../node_modules/.pnpm/tsx@4.23.15/node_modules/tsx/dist/cli.mjs \
    src/seating.integration.ts)
  ```

- `../../seating.sandbox.ts`: the real thing against Flutterwave's
  **sandbox**: a running copy of the web app on the local database, seats
  held through its tRPC endpoint, real hosted payment pages, payments made
  with the sandbox's mock bank account (charge `type=debit_ng_account`,
  Access Bank 0690000031, then its mock authorisation form), and confirmed by
  the app's own webhook route, `/checkout/return` page and reconciliation
  cron. It covers a whole table, single seats, a buyer backing out, late
  payments (table still free, and table gone), an underpayment, a missed
  webhook, check-in and an admin cancellation (18 checks; passed on
  2026-11-29). It refuses a non-local database or a non-test key.

  1. Start the web app (after `next build`) on the test key, with outbound
     email, Trigger.dev, blob storage and log shipping pointed at dummies so
     nothing leaves the machine. `next start` also reads `apps/web/.env`, so
     every one of those must be overridden explicitly:

     ```sh
     (cd apps/web && env -u AXIOM_API_KEY DATABASE_URL=… \
       FLW_SECRET_KEY=FLWSECK_TEST-… FLW_SECRET_HASH=<any> CRON_SECRET=<≥16 chars> \
       NEXT_PUBLIC_APP_URL=http://localhost:3100 BETTER_AUTH_URL=http://localhost:3100 \
       APP_URLS=http://localhost:3100 BETTER_AUTH_SECRET=<32+ chars> \
       TRIGGER_SECRET_KEY=tr_dev_disabled TRIGGER_API_URL=http://127.0.0.1:1 \
       RESEND_API_KEY=re_disabled BREVO_API_KEY=xkeysib-disabled \
       BLOB_READ_WRITE_TOKEN=vercel_blob_rw_disabled_x AXIOM_TOKEN=disabled \
       RATE_LIMIT_ENABLED=false \
       node node_modules/next/dist/bin/next start -p 3100)
     ```

  2. Run the script with the same key, hash and cron secret:

     ```sh
     (cd packages/api && E2E_BASE_URL=http://localhost:3100 \
       FLW_SECRET_KEY=FLWSECK_TEST-… FLW_SECRET_HASH=<same> CRON_SECRET=<same> \
       RESEND_API_KEY=re_placeholder \
       BETTER_AUTH_SECRET=placeholder-placeholder-placeholder-42chars \
       TRIGGER_SECRET_KEY=tr_dev_disabled TRIGGER_API_URL=http://127.0.0.1:1 \
       node ../../node_modules/.pnpm/tsx@4.23.15/node_modules/tsx/dist/cli.mjs \
       src/seating.sandbox.ts)
     ```

  Its users, event and refund records are deleted at the end; the sandbox
  transactions stay in Flutterwave's test dashboard. Flutterwave's
  `configurations.session_duration` was confirmed there too: the hosted page
  reads "expired" once the hold's time is up.

## Deploying

Migrations 0033 (money columns to bigint), 0034 (seating) and 0035
(`tickets.pass_sent_at`) run with the landing app's install command on a
production deploy. They only add columns, tables and constraints, except 0033,
which rewrites the money columns' type (a brief lock on `orders` and the payout
tables). No new environment variables: BREVO_API_KEY is already shared.

Rollback: redeploying the previous build is safe. The old code ignores the new
tables and columns. While no table tier exists, nothing reads them at all. Do
not roll the migrations back while table orders exist: their seats and passes
live in the new tables.

What to watch in the logs: `[seating] inventory integrity error`,
`[orders] late payment: the seats are no longer free` (a refund is owed),
`[seat-checkout] could not create the payment link`, `[passes] could not send
a guest pass`, and the reconciliation summary's `seatHoldsReleased`.

## Where this differs from the PRD

- Statuses are derived from claims, not stored on seats and tables (the PRD
  allows it: "should be derived").
- Existing tables are reused instead of new reservations, bookings,
  guest_passes and payments tables (the PRD asks for this: "extend where
  applicable").
- tRPC procedures instead of REST endpoints.
- Channel allocation is per whole table, exclusive.
- Not built in v1: 24-hour assisted corporate reservations (PENDING_PAYMENT),
  dispute handling (Flutterwave chargebacks aren't integrated), seat maps (out
  of scope in the PRD), and cancelling an ordinary ticket order (cancellation
  is for table and seat bookings).
