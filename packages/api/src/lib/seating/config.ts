// Table tiers: their layout, prices and labels. Pure: no database here, so the
// event form (apps/web) imports the same rules the server enforces.
//
// A table tier sells seats at tables. The organizer sets how many tables, how
// many seats at each, a prefix for the table numbers, and how seats may be
// bought (TableBookingMode):
//   individual_only  single seats only, at the seat price
//   table_only       whole tables only, at the table price
//   flexible         both, from the same seats
//
// Stored on ticket_tiers as kind = 'table' plus booking_mode, seats_per_table,
// table_prefix and table_price_minor. quantity is tables × seats, and
// price_minor is the price of the cheapest thing on sale (see
// tableTierColumns), so code that knows nothing about tables still shows a
// correct "from ₦X".

import type { TableBookingMode, TierTableConfig } from '@ticketur/db/schema'

export const TABLE_BOOKING_MODES = [
  'individual_only',
  'table_only',
  'flexible',
] as const satisfies readonly TableBookingMode[]

export const BOOKING_MODE_LABEL: Record<TableBookingMode, string> = {
  individual_only: 'Single seats only',
  table_only: 'Whole tables only',
  flexible: 'Single seats and whole tables',
}

export const TABLE_LIMITS = {
  // Per tier.
  maxTables: 500,
  maxSeatsPerTable: 50,
  // Per checkout. A table order mints one pass per seat, all in one PDF and
  // one fulfilment transaction, so it is kept to a size that stays quick.
  maxTablesPerOrder: 10,
  maxSeatsPerOrder: 50,
  maxPassesPerOrder: 200,
  // Table numbers: 'G' → G-001.
  maxPrefixLength: 6,
} as const

/** How long a checkout holds its seats while the buyer pays. */
export const HOLD_MINUTES = 15

export function sellsSeats(mode: TableBookingMode): boolean {
  return mode !== 'table_only'
}

export function sellsTables(mode: TableBookingMode): boolean {
  return mode !== 'individual_only'
}

/** Upper-case letters and digits only, at most maxPrefixLength. */
export function normalizePrefix(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, TABLE_LIMITS.maxPrefixLength)
}

/** 'G', 7 → 'G-007'. Three digits covers maxTables. */
export function tableLabel(prefix: string, position: number): string {
  return `${prefix}-${String(position).padStart(3, '0')}`
}

/** 'G-007', 3 → 'G-007-S03'. Two digits covers maxSeatsPerTable. */
export function seatLabel(table: string, number: number): string {
  return `${table}-S${String(number).padStart(2, '0')}`
}

/** 'Table G-001 · Seat 3': how a pass names its seat everywhere. */
export function seatDisplay(
  tableLabel: string,
  seatNumber: number | null
): string {
  return seatNumber
    ? `Table ${tableLabel} · Seat ${seatNumber}`
    : `Table ${tableLabel}`
}

/**
 * Why a table tier's settings can't be saved, as one sentence for the
 * organizer, or null when they're fine. `seatPriceMinor` is the tier's
 * priceMinor as the form sends it (ignored when single seats aren't sold).
 */
export function tableConfigProblem(
  config: TierTableConfig,
  seatPriceMinor: number
): string | null {
  if (!TABLE_BOOKING_MODES.includes(config.bookingMode)) {
    return 'Choose how seats can be bought.'
  }
  if (
    !Number.isInteger(config.tableCount) ||
    config.tableCount < 1 ||
    config.tableCount > TABLE_LIMITS.maxTables
  ) {
    return `Number of tables must be between 1 and ${TABLE_LIMITS.maxTables}.`
  }
  if (
    !Number.isInteger(config.seatsPerTable) ||
    config.seatsPerTable < 1 ||
    config.seatsPerTable > TABLE_LIMITS.maxSeatsPerTable
  ) {
    return `Seats per table must be between 1 and ${TABLE_LIMITS.maxSeatsPerTable}.`
  }
  if (normalizePrefix(config.prefix).length === 0) {
    return 'Give the tables a prefix, like G for G-001.'
  }
  if (sellsSeats(config.bookingMode)) {
    if (!Number.isInteger(seatPriceMinor) || seatPriceMinor < 0) {
      return 'The seat price must be 0 or more.'
    }
  }
  if (sellsTables(config.bookingMode)) {
    if (
      config.tablePriceMinor === null ||
      !Number.isInteger(config.tablePriceMinor) ||
      config.tablePriceMinor < 0
    ) {
      return 'Set the price of a whole table (0 or more).'
    }
  }
  return null
}

/**
 * The ticket_tiers columns a table tier is stored with. Assumes
 * tableConfigProblem() returned null for this config.
 */
export function tableTierColumns(
  config: TierTableConfig,
  seatPriceMinor: number
) {
  const tablePriceMinor = sellsTables(config.bookingMode)
    ? (config.tablePriceMinor ?? 0)
    : null
  return {
    kind: 'table' as const,
    bookingMode: config.bookingMode,
    seatsPerTable: config.seatsPerTable,
    tablePrefix: normalizePrefix(config.prefix),
    tablePriceMinor,
    // The cheapest thing on sale: a seat, or for a table-only tier a table.
    priceMinor: sellsSeats(config.bookingMode)
      ? seatPriceMinor
      : (tablePriceMinor ?? 0),
    quantity: config.tableCount * config.seatsPerTable,
  }
}

/** The columns of a stored tier that tablePricing reads. */
export type TablePricingSource = {
  kind: string
  priceMinor: number
  bookingMode: TableBookingMode | null
  tablePriceMinor: number | null
}

/**
 * What a table tier charges for a seat and for a whole table, or null for
 * what it doesn't sell. Use this, not priceMinor, wherever the two matter.
 */
export function tablePricing(tier: TablePricingSource): {
  seatPriceMinor: number | null
  tablePriceMinor: number | null
} {
  if (tier.kind !== 'table' || !tier.bookingMode) {
    return { seatPriceMinor: tier.priceMinor, tablePriceMinor: null }
  }
  return {
    seatPriceMinor: sellsSeats(tier.bookingMode) ? tier.priceMinor : null,
    tablePriceMinor: sellsTables(tier.bookingMode)
      ? (tier.tablePriceMinor ?? 0)
      : null,
  }
}
