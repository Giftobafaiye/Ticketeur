import assert from 'node:assert/strict'
import { test } from 'node:test'

import { assignSeats, type AssignableTable } from './assign'
import {
  normalizePrefix,
  seatLabel,
  tableConfigProblem,
  tableLabel,
  tablePricing,
  tableTierColumns,
} from './config'
import { seatStatus, tableStatus, type ClaimView } from './status'

// A table of `capacity` seats with the listed seat numbers taken.
function table(
  id: string,
  position: number,
  capacity: number,
  taken: number[] = []
): AssignableTable {
  const freeSeats = []
  for (let n = 1; n <= capacity; n++) {
    if (!taken.includes(n)) freeSeats.push({ id: `${id}-s${n}`, number: n })
  }
  return { id, position, capacity, freeSeats }
}

const tablesUsed = (seats: { tableId: string }[] | null) => [
  ...new Set((seats ?? []).map((s) => s.tableId)),
]

test('a group sits together at a partly taken table before an untouched one (TC-026)', () => {
  const tables = [
    table('A', 1, 10),
    table('B', 2, 10, [1, 2, 3, 4, 5, 6]), // 4 free
    table('C', 3, 10),
  ]
  const seats = assignSeats(tables, 3)
  assert.deepEqual(tablesUsed(seats), ['B'])
  assert.deepEqual(
    seats?.map((s) => s.number),
    [7, 8, 9]
  )
})

test('the tightest partly taken table wins, keeping roomier ones for bigger groups', () => {
  const tables = [
    table('A', 1, 10, [1, 2]), // 8 free
    table('B', 2, 10, [1, 2, 3, 4, 5, 6, 7]), // 3 free
  ]
  assert.deepEqual(tablesUsed(assignSeats(tables, 2)), ['B'])
})

test('a group that fits no partly taken table opens the first untouched one', () => {
  const tables = [
    table('A', 1, 10, [1, 2, 3, 4, 5, 6, 7, 8]), // 2 free
    table('B', 2, 10),
    table('C', 3, 10),
  ]
  assert.deepEqual(tablesUsed(assignSeats(tables, 4)), ['B'])
})

test('a group too big for any one table is split, emptiest partly taken tables first', () => {
  const tables = [
    table('A', 1, 4, [1, 2, 3]), // 1 free
    table('B', 2, 4, [1]), // 3 free
    table('C', 3, 4),
  ]
  const seats = assignSeats(tables, 6)
  assert.equal(seats?.length, 6)
  // B (3) then A (1), then 2 from the untouched C.
  assert.deepEqual(
    seats?.map((s) => s.tableId),
    ['B', 'B', 'B', 'A', 'C', 'C']
  )
})

test('not enough free seats, or a silly count, assigns nothing', () => {
  assert.equal(assignSeats([table('A', 1, 2, [1])], 2), null)
  assert.equal(assignSeats([table('A', 1, 2)], 0), null)
  assert.equal(assignSeats([], 1), null)
})

test('labels: prefix and zero-padded positions', () => {
  assert.equal(normalizePrefix(' g-old!table '), 'GOLDTA')
  assert.equal(tableLabel('G', 1), 'G-001')
  assert.equal(seatLabel(tableLabel('G', 1), 10), 'G-001-S10')
})

test('config rules: what each booking mode needs', () => {
  const base = {
    tableCount: 5,
    seatsPerTable: 10,
    prefix: 'G',
    tablePriceMinor: 500_000_000,
  }
  assert.equal(
    tableConfigProblem({ ...base, bookingMode: 'flexible' }, 50_000_000),
    null
  )
  assert.match(
    tableConfigProblem(
      { ...base, bookingMode: 'flexible', tablePriceMinor: null },
      1
    ) ?? '',
    /whole table/
  )
  assert.equal(
    tableConfigProblem(
      { ...base, bookingMode: 'individual_only', tablePriceMinor: null },
      1
    ),
    null
  )
  assert.match(
    tableConfigProblem(
      { ...base, bookingMode: 'flexible', seatsPerTable: 0 },
      1
    ) ?? '',
    /Seats per table/
  )
  assert.match(
    tableConfigProblem({ ...base, bookingMode: 'flexible', prefix: '--' }, 1) ??
      '',
    /prefix/
  )
})

test('stored columns: quantity is every seat, price_minor the cheapest thing on sale', () => {
  const flexible = tableTierColumns(
    {
      bookingMode: 'flexible',
      tableCount: 5,
      seatsPerTable: 10,
      prefix: 'g',
      tablePriceMinor: 500_000_000,
    },
    50_000_000
  )
  assert.equal(flexible.quantity, 50)
  assert.equal(flexible.priceMinor, 50_000_000)
  assert.equal(flexible.tablePrefix, 'G')
  assert.deepEqual(tablePricing(flexible), {
    seatPriceMinor: 50_000_000,
    tablePriceMinor: 500_000_000,
  })

  const tableOnly = tableTierColumns(
    {
      bookingMode: 'table_only',
      tableCount: 2,
      seatsPerTable: 8,
      prefix: 'V',
      tablePriceMinor: 3_000_000_000,
    },
    0
  )
  // ₦30M: past the old int4 ceiling.
  assert.equal(tableOnly.priceMinor, 3_000_000_000)
  assert.deepEqual(tablePricing(tableOnly), {
    seatPriceMinor: null,
    tablePriceMinor: 3_000_000_000,
  })

  const singles = tableTierColumns(
    {
      bookingMode: 'individual_only',
      tableCount: 1,
      seatsPerTable: 4,
      prefix: 'S',
      tablePriceMinor: 99,
    },
    10_000
  )
  assert.equal(singles.tablePriceMinor, null)
  assert.deepEqual(tablePricing(singles), {
    seatPriceMinor: 10_000,
    tablePriceMinor: null,
  })
})

const now = new Date('2026-12-01T10:00:00Z')
const later = new Date('2026-12-01T10:15:00Z')
const earlier = new Date('2026-12-01T09:45:00Z')
const hold = (
  orderId: string,
  unit: 'seat' | 'table',
  expiresAt = later
): ClaimView => ({
  kind: 'hold',
  unit,
  orderId,
  expiresAt,
})
const booked = (orderId: string, unit: 'seat' | 'table'): ClaimView => ({
  kind: 'booked',
  unit,
  orderId,
  expiresAt: null,
})
const blocked: ClaimView = {
  kind: 'blocked',
  unit: null,
  orderId: null,
  expiresAt: null,
}
const seats = (...claims: (ClaimView | null)[]) =>
  claims.map((claim) => ({ claim }))

test('seat status: a lapsed hold is free again (TC-009)', () => {
  const active = { status: 'active' as const }
  assert.equal(seatStatus(null, active, now), 'available')
  assert.equal(seatStatus(hold('o1', 'seat'), active, now), 'held')
  assert.equal(
    seatStatus(hold('o1', 'seat', earlier), active, now),
    'available'
  )
  assert.equal(seatStatus(booked('o1', 'seat'), active, now), 'booked')
  assert.equal(seatStatus(blocked, active, now), 'blocked')
  assert.equal(seatStatus(null, { status: 'blocked' }, now), 'blocked')
})

test('table status follows the PRD matrix (7.1, 8.2)', () => {
  const active = 'active' as const
  assert.equal(
    tableStatus({ status: active, seats: seats(null, null, null) }, now),
    'available'
  )
  assert.equal(
    tableStatus(
      { status: active, seats: seats(hold('o1', 'seat'), null, null) },
      now
    ),
    'partially_occupied'
  )
  assert.equal(
    tableStatus({ status: active, seats: seats(blocked, null, null) }, now),
    'partially_occupied'
  )
  assert.equal(
    tableStatus(
      {
        status: active,
        seats: seats(
          hold('o1', 'table'),
          hold('o1', 'table'),
          hold('o1', 'table')
        ),
      },
      now
    ),
    'held'
  )
  assert.equal(
    tableStatus(
      {
        status: active,
        seats: seats(
          booked('o1', 'table'),
          booked('o1', 'table'),
          booked('o1', 'table')
        ),
      },
      now
    ),
    'booked'
  )
  // Every seat taken, singly: full, but not a whole-table booking.
  assert.equal(
    tableStatus(
      {
        status: active,
        seats: seats(
          booked('o1', 'seat'),
          booked('o2', 'seat'),
          hold('o3', 'seat')
        ),
      },
      now
    ),
    'unavailable'
  )
  // A whole-table hold that lapsed: the table is free again (TC-010).
  assert.equal(
    tableStatus(
      {
        status: active,
        seats: seats(
          hold('o1', 'table', earlier),
          hold('o1', 'table', earlier)
        ),
      },
      now
    ),
    'available'
  )
  assert.equal(
    tableStatus({ status: 'blocked', seats: seats(null) }, now),
    'blocked'
  )
})
