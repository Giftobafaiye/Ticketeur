'use client'

import { useState } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  Add01Icon,
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  Remove01Icon,
  TableRoundIcon,
  UserGroupIcon,
} from '@hugeicons/core-free-icons'

import { cn } from '@ticketur/ui/lib/utils'
import { Button } from '@ticketur/ui/components/button'

import { TABLE_LIMITS } from '@ticketur/api/lib/seating/config'

import { formatNaira } from '@/lib/event-display'

// The table tiers on the event page. Each tier offers what its booking mode
// allows: a whole table (the buyer picks which, from the tables still
// entirely free) and/or single seats (a count; the server seats the group,
// together where it can). Availability comes from the seat claims on the
// server (public.events.bySlug → seating); nothing here is trusted — the
// checkout re-reads it under a lock.

export type TableTierSeating = {
  bookingMode: 'individual_only' | 'table_only' | 'flexible' | null
  seatsPerTable: number
  seatPriceMinor: number | null
  tablePriceMinor: number | null
  availableSeats: number
  availableTables: { id: string; label: string; capacity: number }[]
}

export type TableTierInfo = { id: string; name: string } & TableTierSeating

export type SeatSelection =
  | { tierId: string; unit: 'table'; tableIds: string[] }
  | { tierId: string; unit: 'seat'; quantity: number }

// "tierId~table~id1.id2" or "tierId~seat~3". Ids never contain '~' or '.'.
export function serializeSelection(s: SeatSelection): string {
  return s.unit === 'table'
    ? `${s.tierId}~table~${s.tableIds.join('.')}`
    : `${s.tierId}~seat~${s.quantity}`
}

export function parseSelection(raw: string | null): SeatSelection | null {
  if (!raw) return null
  const [tierId, unit, rest] = raw.split('~')
  if (!tierId || !rest) return null
  if (unit === 'table') {
    const tableIds = rest.split('.').filter(Boolean)
    return tableIds.length > 0 ? { tierId, unit, tableIds } : null
  }
  if (unit === 'seat') {
    const quantity = Number(rest)
    return Number.isInteger(quantity) && quantity > 0
      ? { tierId, unit, quantity }
      : null
  }
  return null
}

export function TableTiersSection({
  tiers,
  onSelect,
}: {
  tiers: TableTierInfo[]
  onSelect: (selection: SeatSelection) => void
}) {
  if (tiers.length === 0) return null
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="font-heading text-foreground text-2xl font-bold">
          Tables &amp; seats
        </h2>
        <p className="text-muted-foreground text-sm md:text-base">
          Book a whole table for your group, or single seats.
        </p>
      </div>
      {tiers.map((tier) => (
        <TableTierCard key={tier.id} tier={tier} onSelect={onSelect} />
      ))}
    </div>
  )
}

function TableTierCard({
  tier,
  onSelect,
}: {
  tier: TableTierInfo
  onSelect: (selection: SeatSelection) => void
}) {
  const [picking, setPicking] = useState(false)
  const [picked, setPicked] = useState<string[]>([])
  const [seats, setSeats] = useState(0)

  const sellsTables = tier.tablePriceMinor !== null
  const sellsSeats = tier.seatPriceMinor !== null
  const freeTables = tier.availableTables
  const soldOut =
    (!sellsSeats || tier.availableSeats === 0) &&
    (!sellsTables || freeTables.length === 0)
  const maxSeats = Math.min(tier.availableSeats, TABLE_LIMITS.maxSeatsPerOrder)

  const pickedTables = freeTables.filter((t) => picked.includes(t.id))
  const pickedGuests = pickedTables.reduce((n, t) => n + t.capacity, 0)
  const toggle = (id: string) =>
    setPicked((cur) =>
      cur.includes(id)
        ? cur.filter((x) => x !== id)
        : cur.length >= TABLE_LIMITS.maxTablesPerOrder
          ? cur
          : [...cur, id]
    )

  const availability = [
    sellsTables
      ? `${freeTables.length} whole table${freeTables.length === 1 ? '' : 's'} free`
      : null,
    sellsSeats
      ? `${tier.availableSeats} seat${tier.availableSeats === 1 ? '' : 's'} left`
      : null,
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div
      className={cn(
        'bg-card border-border flex flex-col gap-4 rounded-2xl border p-4 md:p-5',
        soldOut && 'opacity-75'
      )}
    >
      <div className="flex items-start gap-4">
        <div className="text-primary dark:bg-primary/15 flex size-14 shrink-0 items-center justify-center rounded-lg bg-[#f1ebff]">
          <HugeiconsIcon
            icon={TableRoundIcon}
            className="size-6"
            strokeWidth={1.8}
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-heading text-foreground text-base font-semibold md:text-lg">
              {tier.name}
            </h3>
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-semibold before:block before:size-1.5 before:rounded-full',
                soldOut
                  ? 'bg-[#fef2f2] text-[#dc2626] before:bg-[#dc2626] dark:bg-[#dc2626]/15'
                  : 'bg-[#dcfce7] text-[#16a34a] before:bg-[#16a34a] dark:bg-[#16a34a]/15'
              )}
            >
              {soldOut ? 'Sold Out' : 'Available'}
            </span>
          </div>
          <p className="text-muted-foreground text-sm">
            {tier.seatsPerTable} seats per table
            {availability ? ` · ${availability}` : ''}
          </p>
        </div>
      </div>

      {sellsTables ? (
        <div className="border-border/70 flex flex-col gap-3 rounded-xl border p-3 md:p-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-0.5">
              <span className="text-foreground flex items-center gap-1.5 text-sm font-semibold">
                <HugeiconsIcon
                  icon={UserGroupIcon}
                  className="text-primary size-4"
                  strokeWidth={1.8}
                />
                Whole table
              </span>
              <span className="text-muted-foreground text-xs">
                {tier.seatsPerTable} guests · one pass each
              </span>
            </div>
            <div className="flex items-center gap-3">
              <span className="font-heading text-primary text-lg font-bold">
                {tier.tablePriceMinor === 0
                  ? 'Free'
                  : formatNaira(tier.tablePriceMinor ?? 0)}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={freeTables.length === 0}
                onClick={() => setPicking((p) => !p)}
                className="gap-1"
                aria-expanded={picking}
              >
                {freeTables.length === 0 ? 'None free' : 'Choose a table'}
                <HugeiconsIcon
                  icon={ArrowDown01Icon}
                  className={cn(
                    'size-4 transition-transform',
                    picking && 'rotate-180'
                  )}
                  strokeWidth={2}
                />
              </Button>
            </div>
          </div>

          {picking && freeTables.length > 0 ? (
            <div className="flex flex-col gap-3">
              <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
                {freeTables.map((t) => {
                  const on = picked.includes(t.id)
                  return (
                    <li key={t.id}>
                      <button
                        type="button"
                        onClick={() => toggle(t.id)}
                        aria-pressed={on}
                        className={cn(
                          'flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors',
                          on
                            ? 'border-primary bg-primary/5 text-foreground'
                            : 'border-border hover:border-primary/60'
                        )}
                      >
                        <span className="flex flex-col">
                          <span className="font-semibold tabular-nums">
                            {t.label}
                          </span>
                          <span className="text-muted-foreground text-xs">
                            {t.capacity} seats
                          </span>
                        </span>
                        {on ? (
                          <HugeiconsIcon
                            icon={CheckmarkCircle02Icon}
                            className="text-primary size-4 shrink-0"
                            strokeWidth={2}
                          />
                        ) : null}
                      </button>
                    </li>
                  )
                })}
              </ul>
              <Button
                type="button"
                disabled={picked.length === 0}
                onClick={() =>
                  onSelect({ tierId: tier.id, unit: 'table', tableIds: picked })
                }
              >
                {picked.length === 0
                  ? 'Pick one or more tables'
                  : `Book ${picked.length} table${picked.length === 1 ? '' : 's'} · ${pickedGuests} guests · ${
                      tier.tablePriceMinor === 0
                        ? 'Free'
                        : formatNaira(
                            (tier.tablePriceMinor ?? 0) * picked.length
                          )
                    }`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {sellsSeats ? (
        <div className="border-border/70 flex flex-col gap-3 rounded-xl border p-3 sm:flex-row sm:items-center sm:justify-between md:p-4">
          <div className="flex flex-col gap-0.5">
            <span className="text-foreground text-sm font-semibold">
              Single seats
            </span>
            <span className="text-muted-foreground text-xs">
              {tier.seatPriceMinor === 0
                ? 'Free'
                : `${formatNaira(tier.seatPriceMinor ?? 0)} per seat`}{' '}
              · we seat your group together where we can
            </span>
          </div>
          <div className="flex items-center gap-3 self-end sm:self-center">
            <StepButton
              ariaLabel="Fewer seats"
              disabled={seats <= 0}
              onClick={() => setSeats((n) => Math.max(0, n - 1))}
            >
              <HugeiconsIcon
                icon={Remove01Icon}
                className="size-4"
                strokeWidth={2}
              />
            </StepButton>
            <span className="text-foreground min-w-6 text-center font-semibold tabular-nums">
              {seats}
            </span>
            <StepButton
              ariaLabel="More seats"
              disabled={seats >= maxSeats}
              onClick={() => setSeats((n) => Math.min(maxSeats, n + 1))}
            >
              <HugeiconsIcon
                icon={Add01Icon}
                className="size-4"
                strokeWidth={2}
              />
            </StepButton>
            <Button
              type="button"
              disabled={seats === 0}
              onClick={() =>
                onSelect({ tierId: tier.id, unit: 'seat', quantity: seats })
              }
            >
              Book {seats > 0 ? seats : ''} seat{seats === 1 ? '' : 's'}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function StepButton({
  children,
  disabled,
  onClick,
  ariaLabel,
}: {
  children: React.ReactNode
  disabled?: boolean
  onClick: () => void
  ariaLabel: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      className={cn(
        'border-border bg-background text-foreground flex size-9 items-center justify-center rounded-full border transition-colors',
        disabled
          ? 'pointer-events-none opacity-40'
          : 'hover:border-primary hover:text-primary'
      )}
    >
      {children}
    </button>
  )
}
