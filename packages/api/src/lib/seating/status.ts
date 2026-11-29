// Seat and table statuses, derived from the claims. Nothing stores a status:
// a seat is whatever its one active claim says, and a table is whatever its
// seats add up to. Pure, so every surface (the organizer's seating page, the
// event page, reports) derives the same answer.

import type {
  EventTableStatus,
  SeatClaimKind,
  SeatClaimUnit,
} from '@ticketur/db/schema'

export type SeatStatus = 'available' | 'held' | 'booked' | 'blocked'

export type TableStatus =
  // Every seat is free.
  | 'available'
  // Some seats are taken, some are free.
  | 'partially_occupied'
  // Every seat is held by one whole-table checkout.
  | 'held'
  // Every seat is booked by one whole-table booking.
  | 'booked'
  // No seat is free, through a mix of holds, bookings and blocks.
  | 'unavailable'
  // The organizer took the whole table off sale.
  | 'blocked'

/** A seat's active claim as the derivations need it. */
export type ClaimView = {
  kind: SeatClaimKind
  unit: SeatClaimUnit | null
  orderId: string | null
  expiresAt: Date | null
}

/** A hold past its expiry counts as no claim at all. */
export function isLiveClaim(claim: ClaimView | null, now: Date): boolean {
  if (!claim) return false
  if (claim.kind !== 'hold') return true
  return claim.expiresAt !== null && claim.expiresAt.getTime() > now.getTime()
}

export function seatStatus(
  claim: ClaimView | null,
  table: { status: EventTableStatus },
  now: Date
): SeatStatus {
  const live = isLiveClaim(claim, now) ? claim : null
  if (live?.kind === 'booked') return 'booked'
  if (live?.kind === 'hold') return 'held'
  if (live?.kind === 'blocked' || table.status === 'blocked') return 'blocked'
  return 'available'
}

export function tableStatus(
  table: { status: EventTableStatus; seats: { claim: ClaimView | null }[] },
  now: Date
): TableStatus {
  if (table.status === 'blocked') return 'blocked'
  const live = table.seats.map((s) =>
    isLiveClaim(s.claim, now) ? s.claim : null
  )
  const taken = live.filter((c): c is ClaimView => c !== null)
  if (taken.length === 0) return 'available'
  if (taken.length < table.seats.length) return 'partially_occupied'

  // Every seat is taken. One whole-table order holding or owning all of them
  // is that table's held/booked state; anything else is a mix.
  const first = taken[0]!
  const oneTableOrder =
    first.unit === 'table' &&
    first.orderId !== null &&
    taken.every(
      (c) =>
        c.unit === 'table' &&
        c.orderId === first.orderId &&
        c.kind === first.kind
    )
  if (oneTableOrder && first.kind === 'hold') return 'held'
  if (oneTableOrder && first.kind === 'booked') return 'booked'
  return 'unavailable'
}

/** Counts of a set of seats by status. */
export function countSeats(statuses: SeatStatus[]): Record<SeatStatus, number> {
  const counts: Record<SeatStatus, number> = {
    available: 0,
    held: 0,
    booked: 0,
    blocked: 0,
  }
  for (const s of statuses) counts[s] += 1
  return counts
}

export const TABLE_STATUS_LABEL: Record<TableStatus, string> = {
  available: 'Available',
  partially_occupied: 'Partly taken',
  held: 'Held',
  booked: 'Booked',
  unavailable: 'Full',
  blocked: 'Blocked',
}

export const SEAT_STATUS_LABEL: Record<SeatStatus, string> = {
  available: 'Available',
  held: 'Held',
  booked: 'Booked',
  blocked: 'Blocked',
}
