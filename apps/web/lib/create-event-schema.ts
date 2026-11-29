import { z } from 'zod'

import { EVENT_CATEGORIES } from '@ticketur/api/lib/event-categories'
import {
  TABLE_BOOKING_MODES,
  TABLE_LIMITS,
  normalizePrefix,
  sellsSeats,
  sellsTables,
  tableConfigProblem,
  tableLabel,
} from '@ticketur/api/lib/seating/config'

export const FEATURE_OPTIONS = [
  'Live DJ Sets',
  'Laser Show',
  'Open VIP Bar',
  'Mascots',
  'Games',
  'Food & Drink',
  'Workshops',
  'Networking',
  'Live Music',
  'Photo Booth',
] as const

// What a tier sells: counted tickets ('general'), or seats at numbered tables
// ('table'). See packages/api/src/lib/seating/config.ts for the table rules.
export const TIER_KINDS = ['general', 'table'] as const
export type TierKind = (typeof TIER_KINDS)[number]

// A table tier's layout and table price, as the server takes them.
export type TableConfig = Parameters<typeof tableConfigProblem>[0]
export type TableBookingMode = TableConfig['bookingMode']

export function isBookingMode(value: string): value is TableBookingMode {
  return (TABLE_BOOKING_MODES as readonly string[]).includes(value)
}

// The form holds prices in naira; the server takes kobo.
export function nairaToKobo(naira: number): number {
  return Math.round(naira * 100)
}

const ticketTierFields = z.object({
  // Present only when editing an existing event — carries the tier's id so the
  // server can reconcile edits against already-sold tickets. Absent for new
  // tiers (both on create and when adding a tier during an edit).
  id: z.string().optional(),
  // Tickets already sold for this tier (edit mode only); for a table tier, the
  // seats booked. Lets the form guard against removing a sold tier or shrinking
  // it below what's sold; the server enforces the same rules authoritatively.
  sold: z.number().int().min(0).optional(),
  kind: z.enum(TIER_KINDS),
  name: z.string().trim().min(1, 'Tier name required'),
  // A ticket tier's tickets on sale. A table tier's size comes from its layout
  // (tables × seats), so this is ignored for one, and not checked.
  quantity: z.number(),
  // Naira: a ticket's price, or a table tier's price for one seat.
  price: z.number(),
  // A table tier's layout and table price. Every row carries them, so a new
  // row can switch between Tickets and Tables without losing what was typed;
  // a ticket tier ignores them. A cleared number input holds null.
  bookingMode: z.enum(TABLE_BOOKING_MODES),
  tableCount: z.number().nullable(),
  seatsPerTable: z.number().nullable(),
  prefix: z.string(),
  tablePrice: z.number().nullable(),
})

type TicketTierFields = z.infer<typeof ticketTierFields>

// A table row as the server takes it: the layout, and the seat price in kobo
// (0 for a table-only tier, which sells no single seats).
function tableSetup(t: TicketTierFields): {
  config: TableConfig
  seatPriceMinor: number
} {
  return {
    config: {
      bookingMode: t.bookingMode,
      tableCount: t.tableCount ?? 0,
      seatsPerTable: t.seatsPerTable ?? 0,
      prefix: normalizePrefix(t.prefix),
      tablePriceMinor:
        sellsTables(t.bookingMode) && t.tablePrice !== null
          ? nairaToKobo(t.tablePrice)
          : null,
    },
    seatPriceMinor: sellsSeats(t.bookingMode) ? nairaToKobo(t.price) : 0,
  }
}

type TableField = 'tableCount' | 'seatsPerTable' | 'prefix' | 'price' | 'tablePrice'

// tableConfigProblem names the first thing wrong with a whole table setup, but
// the form shows each problem under its own input. So each input is checked on
// its own, inside a setup that is otherwise fine: the server's rules, in the
// server's words.
function tableFieldProblems(t: TicketTierFields): [TableField, string][] {
  const { config, seatPriceMinor } = tableSetup(t)
  const fine: TableConfig = {
    bookingMode: t.bookingMode,
    tableCount: 1,
    seatsPerTable: 1,
    prefix: 'A',
    tablePriceMinor: 0,
  }
  const checks: [TableField, TableConfig, number][] = [
    ['tableCount', { ...fine, tableCount: config.tableCount }, 0],
    ['seatsPerTable', { ...fine, seatsPerTable: config.seatsPerTable }, 0],
    ['prefix', { ...fine, prefix: config.prefix }, 0],
    ['price', fine, seatPriceMinor],
    ['tablePrice', { ...fine, tablePriceMinor: config.tablePriceMinor }, 0],
  ]
  const problems: [TableField, string][] = []
  for (const [field, probe, seatMinor] of checks) {
    const problem = tableConfigProblem(probe, seatMinor)
    if (problem) problems.push([field, problem])
  }
  // A rule the checks above don't isolate still stops the form.
  if (problems.length === 0) {
    const problem = tableConfigProblem(config, seatPriceMinor)
    if (problem) problems.push(['tableCount', problem])
  }
  return problems
}

function checkTier(t: TicketTierFields, ctx: z.RefinementCtx) {
  const flag = (field: keyof TicketTierFields, message: string) =>
    ctx.addIssue({ code: 'custom', path: [field], message })

  if (t.kind === 'general') {
    if (!Number.isInteger(t.quantity)) flag('quantity', 'Enter a whole number')
    else if (t.quantity < 1) flag('quantity', 'Min 1 ticket')
    if (t.price < 0) flag('price', 'Price must be 0 or more')
    return
  }

  const problems = tableFieldProblems(t)
  for (const [field, message] of problems) flag(field, message)

  // Seats already booked have to fit (the server refuses a smaller layout).
  const sold = t.sold ?? 0
  const { tableCount, seatsPerTable } = t
  const sized = !problems.some(
    ([field]) => field === 'tableCount' || field === 'seatsPerTable'
  )
  if (
    sold > 0 &&
    sized &&
    tableCount !== null &&
    seatsPerTable !== null &&
    tableCount * seatsPerTable < sold
  ) {
    const atLeast = Math.ceil(sold / seatsPerTable)
    flag(
      'tableCount',
      `${countOf(sold, 'seat')} booked, so keep at least ${countOf(atLeast, 'table')}.`
    )
  }
}

export const ticketTierSchema = ticketTierFields.superRefine(checkTier)

// Table numbers are unique within an event, so two table tiers can't share a
// prefix (both would have a G-001). The server refuses it in the same words.
function checkTablePrefixes(tiers: TicketTierFields[], ctx: z.RefinementCtx) {
  const seen = new Set<string>()
  tiers.forEach((t, i) => {
    if (t.kind !== 'table') return
    const prefix = normalizePrefix(t.prefix)
    if (!prefix) return
    if (seen.has(prefix)) {
      ctx.addIssue({
        code: 'custom',
        path: [i, 'prefix'],
        message: `Another table tier already uses the prefix ${prefix}.`,
      })
    }
    seen.add(prefix)
  })
}

export const externalVendorSchema = z.object({
  businessName: z.string().trim().min(1, 'Business name required'),
  contactName: z.string().trim().min(1, 'Contact name required'),
  email: z.email('Enter a valid email'),
  phone: z.string().trim().min(1, 'Phone number required'),
})

export const createEventSchema = z
  .object({
    title: z.string().trim().min(1, 'Event title required'),
    description: z
      .string()
      .trim()
      .min(10, 'Add at least 10 characters describing the event'),
    date: z.string().min(1, 'Date required'),
    // ISO end date for multi-day events. Null means single-day; the event
    // runs only on `date`. Always present in form values (kept null when
    // the user picks the Single-day toggle) so RHF types stay stable.
    endDate: z.string().nullable(),
    time: z.string().min(1, 'Time required'),
    location: z.string().trim().min(1, 'Location required'),
    // Nullable so the form can start empty (and so an event from before
    // categories existed loads), but it has to be picked before saving: it is
    // what buyers filter the marketplace by.
    category: z
      .enum(EVENT_CATEGORIES)
      .nullable()
      .refine((v) => Boolean(v), 'Pick a category'),
    features: z.array(z.string().trim()),
    tiers: z
      .array(ticketTierSchema)
      .min(1, 'At least one ticket tier')
      .superRefine(checkTablePrefixes),
    assignedVendorIds: z.array(z.string()),
    externalInvites: z.array(externalVendorSchema),
  })
  .refine((v) => !v.endDate || v.endDate >= v.date, {
    path: ['endDate'],
    message: 'End date must be on or after the start date',
  })

export type TicketTierValues = z.infer<typeof ticketTierSchema>
export type ExternalVendorValues = z.infer<typeof externalVendorSchema>
export type CreateEventValues = z.infer<typeof createEventSchema>

// A new tier row. A table tier starts as 10 tables of 10, selling single
// seats and whole tables; its prefix and table price are left to the
// organizer.
export function newTier(kind: TierKind): TicketTierValues {
  return {
    kind,
    name: '',
    quantity: 100,
    price: 0,
    bookingMode: 'flexible',
    tableCount: 10,
    seatsPerTable: 10,
    prefix: '',
    tablePrice: null,
  }
}

// A tier as org.events.create / update take it: kobo, and a table tier's
// layout. The server stores tables × seats as a table tier's quantity, but
// still wants a whole number ≥ 1 there, so that is what's sent.
export type TierPayload = {
  name: string
  kind: TierKind
  quantity: number
  priceMinor: number
  table: TableConfig | null
}

export function tierPayload(t: TicketTierValues): TierPayload {
  if (t.kind !== 'table') {
    return {
      name: t.name,
      kind: 'general',
      quantity: t.quantity,
      priceMinor: nairaToKobo(t.price),
      table: null,
    }
  }
  const { config, seatPriceMinor } = tableSetup(t)
  return {
    name: t.name,
    kind: 'table',
    quantity: config.tableCount * config.seatsPerTable,
    priceMinor: seatPriceMinor,
    table: config,
  }
}

// "1 table", "12 seats", "1,000 guests".
export function countOf(n: number, noun: string) {
  return `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`
}

function isCount(n: number | null, max: number): n is number {
  return n !== null && Number.isInteger(n) && n >= 1 && n <= max
}

/**
 * A table row's layout for display — sizes "5 tables × 10 seats", guests
 * "50 guests", range "G-001 to G-005" (null until there's a prefix) — or null
 * while its counts aren't valid.
 */
export function tableLayout(
  t: Pick<TicketTierValues, 'tableCount' | 'seatsPerTable' | 'prefix'>
): { sizes: string; guests: string; range: string | null } | null {
  const { tableCount, seatsPerTable } = t
  if (
    !isCount(tableCount, TABLE_LIMITS.maxTables) ||
    !isCount(seatsPerTable, TABLE_LIMITS.maxSeatsPerTable)
  ) {
    return null
  }
  const prefix = normalizePrefix(t.prefix)
  const first = tableLabel(prefix, 1)
  return {
    sizes: `${countOf(tableCount, 'table')} × ${countOf(seatsPerTable, 'seat')}`,
    guests: countOf(tableCount * seatsPerTable, 'guest'),
    range: !prefix
      ? null
      : tableCount === 1
        ? first
        : `${first} to ${tableLabel(prefix, tableCount)}`,
  }
}

export const CREATE_EVENT_DEFAULTS: CreateEventValues = {
  title: '',
  description: '',
  date: '',
  endDate: null,
  time: '',
  location: '',
  category: null,
  features: [],
  tiers: [{ ...newTier('general'), name: 'Early Bird', price: 5000 }],
  assignedVendorIds: [],
  externalInvites: [],
}

export type RegisteredVendor = {
  id: string
  name: string
  category: string
  description: string
  status: 'verified' | 'pending'
}

export const REGISTERED_VENDORS: RegisteredVendor[] = [
  {
    id: 'neon-bites',
    name: 'Neon Bites',
    category: 'Food & Drink',
    description:
      'Serving award-winning wagyu sliders and truffle fries throughout the event.',
    status: 'verified',
  },
  {
    id: 'glow-threads',
    name: 'Glow Threads',
    category: 'Apparel',
    description:
      'Exclusive LED-integrated apparel and limited edition artist collaborations.',
    status: 'verified',
  },
  {
    id: 'liquid-dreams',
    name: 'Liquid Dreams',
    category: 'Beverages',
    description:
      'Experience our signature “Neon Rush” & other molecular delights.',
    status: 'verified',
  },
  {
    id: 'prism-arts',
    name: 'Prism Arts',
    category: 'Decor',
    description:
      'Browse and purchase unique digital collectibles and interactive physical pieces.',
    status: 'pending',
  },
  {
    id: 'aurora-stage',
    name: 'Aurora Stage',
    category: 'Entertainment',
    description:
      'Touring stage-design specialists with bespoke visual installations.',
    status: 'verified',
  },
  {
    id: 'pulse-print',
    name: 'Pulse Print',
    category: 'Merchandise',
    description:
      'Custom event merch, on-site printing, and limited drops for fans.',
    status: 'verified',
  },
]

export const VENDOR_CATEGORIES = [
  'All Categories',
  'Food & Drink',
  'Apparel',
  'Beverages',
  'Decor',
  'Entertainment',
  'Merchandise',
] as const
