import Image from 'next/image'
import { format } from 'date-fns'

import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from '@ticketur/ui/components/avatar'
import type { RouterOutputs } from '@ticketur/api'

import {
  formatWeekdayDate as formatLongDate,
  formatEventDateRange,
  toDate,
} from '@/lib/date'
import { CancelBooking } from '@/components/dashboard/transactions/cancel-booking'

type Tx = RouterOutputs['admin']['transactions']['byId']

// Order amounts come from the API in minor units (kobo).
function formatNaira(minor: number) {
  return `₦${(minor / 100).toLocaleString('en-NG')}`
}

function formatPaidAt(iso: string) {
  const d = toDate(iso)
  if (!d) return ''
  return format(d, "MMMM d, yyyy 'at' h:mm:ss a")
}

function getInitials(name: string) {
  return (
    name
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((p) => p.charAt(0).toUpperCase())
      .join('') || '?'
  )
}

// "Gold × 2" for tickets; a table tier's line says what it counted.
function unitLabel(unit: string, qty: number): string {
  if (unit === 'table') return `${qty} table${qty === 1 ? '' : 's'}`
  if (unit === 'seat') return `${qty} seat${qty === 1 ? '' : 's'}`
  return String(qty)
}

export function TransactionDetail({ tx }: { tx: Tx }) {
  const tables = [...new Set(tx.seats.map((s) => s.tableLabel))]
  return (
    <div className="flex flex-col gap-6">
      <section className="border-border/60 bg-background flex flex-col gap-5 rounded-2xl border p-5 md:p-6">
        <div className="flex flex-col gap-1">
          <h2 className="font-heading text-foreground flex flex-wrap items-center gap-3 text-2xl font-bold tracking-tight md:text-3xl">
            {tx.reference}
            {tx.status !== 'paid' ? (
              <span className="bg-destructive/10 text-destructive rounded-md px-2 py-0.5 text-xs font-semibold tracking-wide uppercase">
                {tx.status}
              </span>
            ) : null}
          </h2>
          <p className="text-muted-foreground text-sm">
            {formatPaidAt(tx.date)}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-5 md:grid-cols-3 md:gap-10">
          <FieldBlock label="Total Amount" value={formatNaira(tx.amount)} />
          <FieldBlock label="Fee" value={formatNaira(tx.fee)} />
          <FieldBlock label="Payment Method" value={tx.paymentMethod} />
        </div>
      </section>

      <section className="border-border/60 bg-background flex flex-col gap-6 rounded-2xl border p-5 md:p-6">
        <div className="flex flex-col gap-3">
          <h3 className="text-foreground text-base font-semibold">
            Attendee Details
          </h3>
          <div className="flex items-center gap-3">
            <Avatar className="border-border/60 size-10 border">
              {tx.attendee.avatarUrl ? (
                <AvatarImage asChild src={tx.attendee.avatarUrl} alt="">
                  <Image
                    src={tx.attendee.avatarUrl}
                    alt=""
                    width={40}
                    height={40}
                    className="object-cover"
                  />
                </AvatarImage>
              ) : null}
              <AvatarFallback className="bg-primary/10 text-primary text-xs font-semibold">
                {getInitials(tx.attendee.name)}
              </AvatarFallback>
            </Avatar>
            <div className="flex flex-col">
              <span className="text-foreground text-sm font-semibold">
                {tx.attendee.name}
              </span>
              <span className="text-muted-foreground text-xs">
                {tx.attendee.email}
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <h3 className="text-foreground text-base font-semibold">
            Event Details
          </h3>
          <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 md:grid-cols-4">
            <FieldBlock label="Event Name" value={tx.event.name} />
            <FieldBlock
              label="Date"
              value={
                tx.event.endDate && tx.event.endDate !== tx.event.date
                  ? formatEventDateRange(tx.event.date, tx.event.endDate)
                  : formatLongDate(tx.event.date)
              }
            />
            <FieldBlock label="Time" value={tx.event.time} />
            <FieldBlock label="Location" value={tx.event.location} />
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <h3 className="text-foreground text-base font-semibold">
            Ticket Details
          </h3>
          <div className="border-border/60 divide-border/60 flex flex-col divide-y rounded-xl border">
            {tx.items.map((item, idx) => (
              <div
                key={`${item.tier}-${idx}`}
                className="flex items-center justify-between gap-4 px-4 py-3"
              >
                <div className="flex flex-col">
                  <span className="text-foreground text-sm font-semibold">
                    {item.tier}
                  </span>
                  <span className="text-muted-foreground text-xs">
                    {formatNaira(item.unitAmount)} ×{' '}
                    {unitLabel(item.unit, item.qty)}
                  </span>
                </div>
                <span className="text-foreground text-sm font-semibold">
                  {formatNaira(item.amount)}
                </span>
              </div>
            ))}
            {tx.seats.length > 0 ? (
              <div className="flex flex-col gap-2 px-4 py-3">
                <span className="text-muted-foreground text-xs">
                  {tables.length === 1 ? 'Table' : 'Tables'} {tables.join(', ')}{' '}
                  · {tx.seats.length} seat{tx.seats.length === 1 ? '' : 's'}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {tx.seats.map((s) => (
                    <span
                      key={s.label}
                      className="bg-muted text-foreground rounded px-2 py-0.5 text-xs tabular-nums"
                    >
                      {s.label}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <span className="text-muted-foreground text-sm">Subtotal</span>
              <span className="text-foreground text-sm font-semibold">
                {formatNaira(tx.subtotal)}
              </span>
            </div>
          </div>
        </div>
      </section>

      {tx.canCancelSeats ? (
        <CancelBooking
          orderId={tx.id}
          amountLabel={formatNaira(tx.amount)}
          seatCount={tx.seats.length}
          free={tx.amount === 0}
        />
      ) : null}
    </div>
  )
}

function FieldBlock({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-foreground text-sm font-semibold">{label}</span>
      <span className="text-muted-foreground text-sm">{value}</span>
    </div>
  )
}
