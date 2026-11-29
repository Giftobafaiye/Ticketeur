'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  ArrowLeft01Icon,
  Delete02Icon,
  PlusSignIcon,
} from '@hugeicons/core-free-icons'

import { cn } from '@ticketur/ui/lib/utils'
import { Button } from '@ticketur/ui/components/button'
import { Input } from '@ticketur/ui/components/input'
import { Checkbox } from '@ticketur/ui/components/checkbox'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@ticketur/ui/components/select'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ticketur/ui/components/sheet'
import type { RouterOutputs } from '@ticketur/api'

import { BOOKING_MODE_LABEL } from '@ticketur/api/lib/seating/config'
import {
  SEAT_STATUS_LABEL,
  TABLE_STATUS_LABEL,
  type SeatStatus,
  type TableStatus,
} from '@ticketur/api/lib/seating/status'

import { useTRPC } from '@/lib/trpc'
import { formatNaira } from '@/lib/event-display'

// The organizer's seating page (PRD SC-13, SC-14, SC-15, SC-16): every table
// and seat with its status, the sales report, and the controls an organizer
// has — blocking tables and seats, allocating tables to other sales channels
// and recording the sales those channels make. Statuses are derived on the
// server from the seat claims; this page only shows them.

type Overview = RouterOutputs['org']['seating']['overview']
type TierView = Overview['tiers'][number]
type TableView = TierView['tables'][number]

const SEAT_TONE: Record<SeatStatus, string> = {
  available: 'border-emerald-500/60 bg-emerald-500/15',
  held: 'border-amber-500/70 bg-amber-400/40',
  booked: 'border-primary bg-primary',
  blocked: 'border-zinc-400 bg-zinc-300 dark:bg-zinc-600',
}

const TABLE_TONE: Record<TableStatus, string> = {
  available: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  partially_occupied: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  held: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  booked: 'bg-primary/10 text-primary',
  unavailable: 'bg-primary/10 text-primary',
  blocked: 'bg-zinc-500/15 text-zinc-700 dark:text-zinc-300',
}

function timeOf(d: Date | string | null): string {
  if (!d) return ''
  return new Date(d).toLocaleTimeString('en-NG', {
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function EventSeating({ id }: { id: string }) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const overviewKey = trpc.org.seating.overview.queryKey({ eventId: id })
  const { data, isLoading, error } = useQuery(
    trpc.org.seating.overview.queryOptions(
      { eventId: id },
      // Holds come and go while buyers check out.
      { refetchInterval: 30_000 }
    )
  )
  const [openTable, setOpenTable] = useState<{
    tierId: string
    tableId: string
  } | null>(null)

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: overviewKey })
    void queryClient.invalidateQueries({
      queryKey: trpc.org.seating.activity.queryKey({ eventId: id }),
    })
  }

  if (isLoading) {
    return (
      <div className="flex flex-col gap-4">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="bg-muted h-40 animate-pulse rounded-2xl" />
        ))}
      </div>
    )
  }
  if (error || !data) {
    return (
      <p className="text-muted-foreground text-sm">
        {error?.message ?? 'Event not found.'}
      </p>
    )
  }

  const tier = openTable
    ? data.tiers.find((t) => t.id === openTable.tierId)
    : undefined
  const table = tier?.tables.find((t) => t.id === openTable?.tableId)

  return (
    <div className="flex min-h-0 flex-1 [scrollbar-width:none] flex-col gap-6 overflow-y-auto md:gap-8 [&::-webkit-scrollbar]:hidden">
      <div className="flex flex-col gap-3">
        <Link
          href={`/org/events/${id}`}
          className="text-foreground hover:text-primary inline-flex w-fit items-center gap-1.5 text-sm font-medium transition-colors"
        >
          <HugeiconsIcon
            icon={ArrowLeft01Icon}
            className="size-4"
            strokeWidth={2}
          />
          Back to event
        </Link>
        <div className="flex flex-col gap-1">
          <h1 className="font-heading text-foreground text-2xl font-bold tracking-tight md:text-[28px]">
            Seating
          </h1>
          <p className="text-muted-foreground text-sm md:text-base">
            {data.event.title}
          </p>
        </div>
      </div>

      {data.tiers.length === 0 ? (
        <div className="border-border bg-muted/20 flex flex-col items-center gap-2 rounded-2xl border border-dashed p-10 text-center">
          <p className="font-heading text-foreground text-lg font-semibold">
            No table tiers yet
          </p>
          <p className="text-muted-foreground text-sm">
            Add a table tier from Edit Event to sell seats and whole tables.
          </p>
        </div>
      ) : (
        data.tiers.map((t) => (
          <TierSection
            key={t.id}
            tier={t}
            channels={data.channels}
            onOpenTable={(tableId) => setOpenTable({ tierId: t.id, tableId })}
          />
        ))
      )}

      {data.tiers.length > 0 ? (
        <ChannelsPanel
          eventId={id}
          channels={data.channels}
          onChange={refresh}
        />
      ) : null}
      <ActivityPanel eventId={id} />

      <Sheet
        open={Boolean(table)}
        onOpenChange={(open) => !open && setOpenTable(null)}
      >
        <SheetContent className="w-full overflow-y-auto sm:max-w-md">
          {tier && table ? (
            <TablePanel
              eventId={id}
              tier={tier}
              table={table}
              channels={data.channels}
              orders={data.orders}
              onChange={refresh}
            />
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  )
}

function TierSection({
  tier,
  channels,
  onOpenTable,
}: {
  tier: TierView
  channels: Overview['channels']
  onOpenTable: (tableId: string) => void
}) {
  const r = tier.report
  const prices = [
    tier.seatPriceMinor !== null
      ? `Seat ${formatNaira(tier.seatPriceMinor)}`
      : null,
    tier.tablePriceMinor !== null
      ? `Table ${formatNaira(tier.tablePriceMinor)}`
      : null,
  ]
    .filter(Boolean)
    .join(' · ')
  const channelName = (id: string | null) =>
    id ? (channels.find((c) => c.id === id)?.name ?? 'Other channel') : null

  return (
    <section className="border-border/60 bg-background flex flex-col gap-5 rounded-2xl border p-4 md:p-6">
      <div className="flex flex-col gap-1">
        <h2 className="font-heading text-foreground text-lg font-semibold md:text-xl">
          {tier.name}
        </h2>
        <p className="text-muted-foreground text-sm">
          {tier.tables.length} tables × {tier.seatsPerTable} seats ·{' '}
          {tier.bookingMode ? BOOKING_MODE_LABEL[tier.bookingMode] : ''}
          {prices ? ` · ${prices}` : ''}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Seats available" value={r.availableSeats} />
        <Stat label="Whole tables free" value={r.availableFullTables} />
        <Stat label="Held at checkout" value={r.heldSeats} />
        <Stat label="Guests booked" value={r.totalAdmissionsSold} />
        <Stat label="Checked in" value={r.checkedInGuests} />
        <Stat label="Capacity left" value={r.remainingCapacity} />
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Stat
          label="Whole tables sold"
          value={r.fullTablesSold}
          sub={`${r.tableGuestAdmissions} guests · ${formatNaira(r.fullTableRevenueMinor)}`}
        />
        <Stat
          label="Single seats sold"
          value={r.individualSeatsSold}
          sub={formatNaira(r.individualSeatRevenueMinor)}
        />
        <Stat
          label="Revenue"
          value={formatNaira(r.totalRevenueMinor)}
          sub={
            r.externalUnits > 0
              ? `plus ${r.externalUnits} sold through other channels`
              : 'counted once per booking'
          }
        />
      </div>

      <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {(['available', 'held', 'booked', 'blocked'] as const).map((s) => (
          <span key={s} className="inline-flex items-center gap-1.5">
            <span
              className={cn('size-2.5 rounded-full border', SEAT_TONE[s])}
            />
            {SEAT_STATUS_LABEL[s]}
          </span>
        ))}
      </div>

      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6">
        {tier.tables.map((t) => (
          <li key={t.id}>
            <button
              type="button"
              onClick={() => onOpenTable(t.id)}
              className="border-border hover:border-primary/60 bg-card flex w-full flex-col gap-2 rounded-xl border p-3 text-left transition-colors"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-heading text-foreground text-sm font-bold tabular-nums">
                  {t.label}
                </span>
                <span
                  className={cn(
                    'rounded px-1.5 py-0.5 text-[10px] font-semibold',
                    TABLE_TONE[t.status]
                  )}
                >
                  {TABLE_STATUS_LABEL[t.status]}
                </span>
              </div>
              <div className="flex flex-wrap gap-1" aria-hidden>
                {t.seats.map((s) => (
                  <span
                    key={s.id}
                    className={cn(
                      'size-2.5 rounded-full border',
                      SEAT_TONE[s.status]
                    )}
                  />
                ))}
              </div>
              <span className="text-muted-foreground truncate text-[11px]">
                {channelName(t.channelId) ??
                  `${t.counts.available} of ${t.capacity} free`}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

function Stat({
  label,
  value,
  sub,
}: {
  label: string
  value: number | string
  sub?: string
}) {
  return (
    <div className="border-border/60 bg-card flex flex-col gap-0.5 rounded-xl border p-3">
      <span className="text-muted-foreground text-xs">{label}</span>
      <span className="font-heading text-foreground text-lg font-bold tabular-nums">
        {value}
      </span>
      {sub ? (
        <span className="text-muted-foreground text-[11px]">{sub}</span>
      ) : null}
    </div>
  )
}

function TablePanel({
  eventId,
  tier,
  table,
  channels,
  orders,
  onChange,
}: {
  eventId: string
  tier: TierView
  table: TableView
  channels: Overview['channels']
  orders: Overview['orders']
  onChange: () => void
}) {
  const trpc = useTRPC()
  const onError = (err: { message: string }) =>
    toast.error('That didn’t work', { description: err.message })

  const blockTable = useMutation(
    trpc.org.seating.setTableBlocked.mutationOptions({
      onSuccess: onChange,
      onError,
    })
  )
  const blockSeat = useMutation(
    trpc.org.seating.setSeatBlocked.mutationOptions({
      onSuccess: onChange,
      onError,
    })
  )
  const allocate = useMutation(
    trpc.org.seating.allocateTables.mutationOptions({
      onSuccess: () => {
        toast.success('Table moved')
        onChange()
      },
      onError,
    })
  )

  const channel = table.channelId
    ? channels.find((c) => c.id === table.channelId)
    : null
  const busy = table.counts.held + table.counts.booked > 0

  return (
    <div className="flex flex-col gap-5 p-1">
      <SheetHeader className="p-0">
        <SheetTitle className="font-heading flex items-center gap-2 text-xl">
          {table.label}
          <span
            className={cn(
              'rounded px-1.5 py-0.5 text-[11px] font-semibold',
              TABLE_TONE[table.status]
            )}
          >
            {TABLE_STATUS_LABEL[table.status]}
          </span>
        </SheetTitle>
        <SheetDescription>
          {tier.name} · {table.capacity} seats · sold on{' '}
          {channel ? channel.name : 'Ticketeur'}
        </SheetDescription>
      </SheetHeader>

      <div className="flex flex-col gap-2">
        <span className="text-foreground text-sm font-semibold">
          Sales channel
        </span>
        <Select
          value={table.channelId ?? 'ticketeur'}
          disabled={allocate.isPending}
          onValueChange={(v) =>
            allocate.mutate({
              eventId,
              tableIds: [table.id],
              channelId: v === 'ticketeur' ? null : v,
            })
          }
        >
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="ticketeur">
              Ticketeur (sold online here)
            </SelectItem>
            {channels.map((c) => (
              <SelectItem key={c.id} value={c.id}>
                {c.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-muted-foreground text-xs">
          {busy
            ? 'Seats here are held or booked, so this table can’t move channel right now.'
            : 'A table belongs to one channel at a time; its seats go with it.'}
        </p>
      </div>

      <Button
        variant="outline"
        disabled={blockTable.isPending}
        onClick={() =>
          blockTable.mutate({ tableId: table.id, blocked: !table.blocked })
        }
      >
        {table.blocked ? 'Put this table back on sale' : 'Block this table'}
      </Button>

      {channel ? (
        <ExternalSaleForm
          eventId={eventId}
          tier={tier}
          table={table}
          channelId={channel.id}
          channelName={channel.name}
          onDone={onChange}
        />
      ) : null}

      <div className="flex flex-col gap-2">
        <span className="text-foreground text-sm font-semibold">Seats</span>
        <ul className="divide-border/60 border-border/60 divide-y rounded-xl border">
          {table.seats.map((s) => {
            const order = s.orderId ? orders[s.orderId] : undefined
            return (
              <li
                key={s.id}
                className="flex items-center justify-between gap-3 px-3 py-2.5"
              >
                <div className="flex min-w-0 flex-col">
                  <span className="text-foreground flex items-center gap-2 text-sm font-medium tabular-nums">
                    <span
                      className={cn(
                        'size-2.5 shrink-0 rounded-full border',
                        SEAT_TONE[s.status]
                      )}
                    />
                    Seat {s.number}
                    <span className="text-muted-foreground text-xs font-normal">
                      {SEAT_STATUS_LABEL[s.status]}
                    </span>
                  </span>
                  <span className="text-muted-foreground truncate text-xs">
                    {s.status === 'booked' && order
                      ? `${order.buyerName || order.buyerEmail || 'Buyer'}${s.unit === 'table' ? ' · whole table' : ''}`
                      : s.status === 'held'
                        ? `${order?.buyerName || 'A buyer'} is paying · held until ${timeOf(s.holdExpiresAt)}`
                        : s.seatBlocked
                          ? s.note || 'Blocked'
                          : table.blocked
                            ? 'Table blocked'
                            : ''}
                  </span>
                </div>
                {s.status === 'available' || s.seatBlocked ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={blockSeat.isPending}
                    onClick={() => {
                      if (s.seatBlocked) {
                        blockSeat.mutate({ seatId: s.id, blocked: false })
                      } else {
                        const note =
                          window.prompt(
                            `Why block seat ${s.number}? (optional)`,
                            ''
                          ) ?? undefined
                        if (note === undefined) return
                        blockSeat.mutate({ seatId: s.id, blocked: true, note })
                      }
                    }}
                  >
                    {s.seatBlocked ? 'Unblock' : 'Block'}
                  </Button>
                ) : null}
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}

function ExternalSaleForm({
  eventId,
  tier,
  table,
  channelId,
  channelName,
  onDone,
}: {
  eventId: string
  tier: TierView
  table: TableView
  channelId: string
  channelName: string
  onDone: () => void
}) {
  const trpc = useTRPC()
  const free = table.counts.available
  const wholeFree = free === table.capacity && !table.blocked
  const [unit, setUnit] = useState<'table' | 'seat'>(
    wholeFree ? 'table' : 'seat'
  )
  const [quantity, setQuantity] = useState(1)
  const [buyer, setBuyer] = useState({ name: '', email: '', phone: '' })
  const [sendPasses, setSendPasses] = useState(true)

  const record = useMutation(
    trpc.org.seating.recordExternalSale.mutationOptions({
      onSuccess: (res) => {
        toast.success(
          `Recorded ${res.seats} seat${res.seats === 1 ? '' : 's'} sold through ${channelName}`
        )
        setBuyer({ name: '', email: '', phone: '' })
        onDone()
      },
      onError: (err) =>
        toast.error('Could not record the sale', { description: err.message }),
    })
  )

  if (free === 0 || table.blocked) return null

  return (
    <form
      className="border-border/60 flex flex-col gap-3 rounded-xl border p-3"
      onSubmit={(e) => {
        e.preventDefault()
        record.mutate({
          eventId,
          channelId,
          tierId: tier.id,
          request:
            unit === 'table'
              ? { unit, tableIds: [table.id] }
              : { unit, quantity },
          buyerName: buyer.name.trim(),
          buyerEmail: buyer.email.trim(),
          buyerPhone: buyer.phone.trim(),
          sendPasses: sendPasses && buyer.email.trim().length > 0,
        })
      }}
    >
      <div className="flex flex-col gap-0.5">
        <span className="text-foreground text-sm font-semibold">
          Record a sale from {channelName}
        </span>
        <span className="text-muted-foreground text-xs">
          Keeps this table’s seats true and gives each guest a pass. Recorded at
          ₦0: the money was taken by {channelName}.
        </span>
      </div>
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant={unit === 'table' ? 'default' : 'outline'}
          disabled={!wholeFree}
          onClick={() => setUnit('table')}
        >
          Whole table
        </Button>
        <Button
          type="button"
          size="sm"
          variant={unit === 'seat' ? 'default' : 'outline'}
          onClick={() => setUnit('seat')}
        >
          Seats
        </Button>
        {unit === 'seat' ? (
          <Input
            type="number"
            min={1}
            max={free}
            value={quantity}
            onChange={(e) =>
              setQuantity(
                Math.max(1, Math.min(free, Number(e.target.value) || 1))
              )
            }
            className="w-20"
            aria-label="Number of seats"
          />
        ) : null}
      </div>
      <Input
        placeholder="Buyer or company name"
        value={buyer.name}
        onChange={(e) => setBuyer({ ...buyer, name: e.target.value })}
        required
      />
      <Input
        type="email"
        placeholder="Email (optional)"
        value={buyer.email}
        onChange={(e) => setBuyer({ ...buyer, email: e.target.value })}
      />
      <Input
        type="tel"
        placeholder="Phone (optional)"
        value={buyer.phone}
        onChange={(e) => setBuyer({ ...buyer, phone: e.target.value })}
      />
      <label className="text-muted-foreground flex items-center gap-2 text-xs">
        <Checkbox
          checked={sendPasses}
          onCheckedChange={(v) => setSendPasses(v === true)}
          disabled={!buyer.email.trim()}
        />
        Email the passes to the buyer
      </label>
      <Button type="submit" disabled={record.isPending || !buyer.name.trim()}>
        {record.isPending ? 'Recording…' : 'Record sale'}
      </Button>
    </form>
  )
}

function ChannelsPanel({
  eventId,
  channels,
  onChange,
}: {
  eventId: string
  channels: Overview['channels']
  onChange: () => void
}) {
  const trpc = useTRPC()
  const [name, setName] = useState('')
  const create = useMutation(
    trpc.org.seating.createChannel.mutationOptions({
      onSuccess: () => {
        setName('')
        onChange()
      },
      onError: (err) =>
        toast.error('Could not add the channel', { description: err.message }),
    })
  )
  const remove = useMutation(
    trpc.org.seating.deleteChannel.mutationOptions({
      onSuccess: onChange,
      onError: (err) =>
        toast.error('Could not remove the channel', {
          description: err.message,
        }),
    })
  )

  return (
    <section className="border-border/60 bg-background flex flex-col gap-4 rounded-2xl border p-4 md:p-6">
      <div className="flex flex-col gap-1">
        <h2 className="font-heading text-foreground text-lg font-semibold">
          Sales channels
        </h2>
        <p className="text-muted-foreground text-sm">
          Selling some tables somewhere else (your website, a corporate desk)?
          Add the channel, then move tables to it from each table’s panel. Those
          tables come off sale here, so nothing is sold twice.
        </p>
      </div>
      {channels.length > 0 ? (
        <ul className="divide-border/60 border-border/60 divide-y rounded-xl border">
          {channels.map((c) => (
            <li
              key={c.id}
              className="flex items-center justify-between gap-3 px-3 py-2.5"
            >
              <span className="text-foreground text-sm font-medium">
                {c.name}
                <span className="text-muted-foreground ml-2 text-xs font-normal">
                  {c.tableCount} table{c.tableCount === 1 ? '' : 's'}
                </span>
              </span>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Remove ${c.name}`}
                disabled={remove.isPending}
                onClick={() => remove.mutate({ channelId: c.id })}
              >
                <HugeiconsIcon
                  icon={Delete02Icon}
                  className="size-4"
                  strokeWidth={1.8}
                />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim()) create.mutate({ eventId, name: name.trim() })
        }}
      >
        <Input
          placeholder="e.g. Gala website"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={60}
        />
        <Button
          type="submit"
          variant="outline"
          disabled={create.isPending || !name.trim()}
          className="gap-1"
        >
          <HugeiconsIcon
            icon={PlusSignIcon}
            className="size-4"
            strokeWidth={2}
          />
          Add
        </Button>
      </form>
    </section>
  )
}

type ActivityRow = RouterOutputs['org']['seating']['activity'][number]

function describe(row: ActivityRow): string {
  const d = row.detail as Record<string, unknown>
  const n = (k: string) => Number(d[k] ?? 0)
  const s = (k: string) => String(d[k] ?? '')
  const seats = (k = 'seats') => `${n(k)} seat${n(k) === 1 ? '' : 's'}`
  switch (row.action) {
    case 'tables_created':
      return `Created ${n('tables')} tables (${s('first')}–${s('last')}), ${seats()}`
    case 'tables_changed':
      return `Changed the tables: ${Object.keys(d).join(', ')}`
    case 'hold_created':
      return `A buyer is holding ${seats()} at checkout`
    case 'hold_expired':
      return `A hold on ${seats()} lapsed`
    case 'hold_released':
      return `${seats()} released (${s('reason').replace(/_/g, ' ')})`
    case 'booking_confirmed':
      return `${seats()} booked`
    case 'booking_reclaimed':
      return `Late payment: ${seats()} taken again`
    case 'booking_cancelled':
      return `Booking cancelled: ${seats()} back on sale`
    case 'table_blocked':
      return `Blocked table ${s('label')}`
    case 'table_unblocked':
      return `Put table ${s('label')} back on sale`
    case 'seat_blocked':
      return `Blocked seat ${s('label')}${s('note') ? ` (${s('note')})` : ''}`
    case 'seat_unblocked':
      return `Put seat ${s('label')} back on sale`
    case 'tables_allocated':
      return `Moved ${(d.tables as unknown[] | undefined)?.length ?? 0} table(s) to ${d.channelId ? 'a sales channel' : 'Ticketeur'}`
    case 'channel_created':
      return `Added the channel ${s('name')}`
    case 'channel_deleted':
      return `Removed the channel ${s('name')}`
    case 'external_sale':
      return `Recorded ${seats()} sold through ${s('channel')} (${s('buyer')})`
    default:
      return row.action.replace(/_/g, ' ')
  }
}

function ActivityPanel({ eventId }: { eventId: string }) {
  const trpc = useTRPC()
  const { data } = useQuery(
    trpc.org.seating.activity.queryOptions({ eventId, limit: 40 })
  )
  if (!data || data.length === 0) return null
  return (
    <section className="border-border/60 bg-background flex flex-col gap-3 rounded-2xl border p-4 md:p-6">
      <h2 className="font-heading text-foreground text-lg font-semibold">
        Activity
      </h2>
      <ul className="flex flex-col gap-2">
        {data.map((row) => (
          <li
            key={row.id}
            className="flex items-baseline justify-between gap-4 text-sm"
          >
            <span className="text-foreground">
              {describe(row)}
              {row.actorName && row.actorType !== 'system' ? (
                <span className="text-muted-foreground">
                  {' '}
                  · {row.actorName}
                </span>
              ) : null}
            </span>
            <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
              {new Date(row.createdAt).toLocaleString('en-NG', {
                dateStyle: 'medium',
                timeStyle: 'short',
              })}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}
