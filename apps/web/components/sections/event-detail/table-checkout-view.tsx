'use client'

import { useRef, useState } from 'react'
import { motion } from 'motion/react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  ArrowRight01Icon,
  Clock01Icon,
  Shield01Icon,
  UserIcon,
} from '@hugeicons/core-free-icons'

import { cn } from '@ticketur/ui/lib/utils'
import { Button } from '@ticketur/ui/components/button'
import { Input } from '@ticketur/ui/components/input'

import { calculateFeeMinor } from '@ticketur/api/lib/fees'
import { HOLD_MINUTES } from '@ticketur/api/lib/seating/config'

import type { EventDetailData } from '@/components/sections/event-detail/types'
import type {
  SeatSelection,
  TableTierInfo,
} from '@/components/sections/event-detail/table-tiers'
import { useVoucher } from '@/components/sections/event-detail/use-voucher'
import { VoucherField } from '@/components/sections/event-detail/voucher-field'
import { formatNaira } from '@/lib/event-display'
import { useTRPC } from '@/lib/trpc'
import { useSession } from '@/lib/auth-client'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// One key per checkout attempt: the server answers a repeat of the same key
// with the same order, so a double click or a retried request can't hold a
// second set of seats. A fresh key after the server refuses an attempt.
function newAttemptKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
}

export function TableCheckoutView({
  event,
  slug,
  tier,
  selection,
  serviceFeeBps,
  onBack,
}: {
  event: EventDetailData
  slug: string
  tier: TableTierInfo
  selection: SeatSelection
  // DISPLAY only: the server re-reads the rate and that is what's charged.
  serviceFeeBps: number
  onBack: () => void
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const session = useSession()
  const sessionUser = session.data?.user ?? null
  const [form, setForm] = useState({ name: '', email: '', phone: '' })
  const [errors, setErrors] = useState<{
    name?: string
    email?: string
    phone?: string
  }>({})
  const attemptKey = useRef(newAttemptKey())

  const tables =
    selection.unit === 'table'
      ? tier.availableTables.filter((t) => selection.tableIds.includes(t.id))
      : []
  // A table someone else took since the page loaded is no longer listed.
  const missingTables =
    selection.unit === 'table' ? selection.tableIds.length - tables.length : 0
  const units = selection.unit === 'table' ? tables.length : selection.quantity
  const guests =
    selection.unit === 'table'
      ? tables.reduce((n, t) => n + t.capacity, 0)
      : selection.quantity
  const unitPriceMinor =
    (selection.unit === 'table' ? tier.tablePriceMinor : tier.seatPriceMinor) ??
    0
  const subtotalMinor = unitPriceMinor * units

  const voucher = useVoucher(event.id, subtotalMinor)
  const discountMinor = voucher.discountMinor
  const discountedMinor = Math.max(0, subtotalMinor - discountMinor)
  const feeMinor = calculateFeeMinor(discountedMinor, serviceFeeBps)
  const totalMinor = discountedMinor + feeMinor
  const isFree = totalMinor === 0 && units > 0

  const reserve = useMutation(
    trpc.public.checkout.reserveSeats.mutationOptions({
      onSuccess: ({ paymentUrl, orderId, free }) => {
        if (free) {
          window.location.href = `/tickets/${orderId}`
          return
        }
        if (paymentUrl) window.location.href = paymentUrl
      },
      onError: (err) => {
        // The server answered, so this attempt's key made no order: the
        // next try gets a new one. (A dropped connection keeps the key, so
        // retrying returns whatever the first request made.)
        if (err.data?.code) attemptKey.current = newAttemptKey()
        toast.error('Could not hold your seats', { description: err.message })
        if (err.data?.code === 'CONFLICT') {
          void queryClient.invalidateQueries({
            queryKey: trpc.public.events.bySlug.queryKey({ slug }),
          })
        }
      },
    })
  )

  function validate() {
    const e: typeof errors = {}
    if (!form.name.trim()) e.name = 'Required'
    if (!EMAIL_RE.test(form.email.trim())) e.email = 'Enter a valid email'
    if (form.phone.trim().length < 7) e.phone = 'Enter a valid phone'
    setErrors(e)
    return Object.keys(e).length === 0
  }

  function onSubmit(ev: React.FormEvent) {
    ev.preventDefault()
    if (!validate() || units === 0) return
    reserve.mutate({
      eventId: event.id,
      tierId: tier.id,
      request:
        selection.unit === 'table'
          ? { unit: 'table', tableIds: tables.map((t) => t.id) }
          : { unit: 'seat', quantity: selection.quantity },
      buyerName: form.name.trim(),
      buyerEmail: form.email.trim(),
      buyerPhone: form.phone.trim(),
      idempotencyKey: attemptKey.current,
      ...(voucher.code ? { voucherCode: voucher.code } : {}),
    })
  }

  const submitting = reserve.isPending
  const what =
    selection.unit === 'table'
      ? `${units} whole table${units === 1 ? '' : 's'} · ${guests} guests`
      : `${units} seat${units === 1 ? '' : 's'}`

  return (
    <div className="flex flex-col gap-6 md:gap-8">
      <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-sm">
        <button
          type="button"
          onClick={onBack}
          className="text-primary hover:text-primary-hover font-medium transition-colors"
        >
          Tickets
        </button>
        <HugeiconsIcon
          icon={ArrowRight01Icon}
          className="text-muted-foreground size-4"
          strokeWidth={2}
        />
        <span className="text-foreground font-semibold">Checkout</span>
      </nav>

      <form
        onSubmit={onSubmit}
        className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_400px] lg:gap-8"
      >
        <div className="flex flex-col gap-6">
          <motion.section
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
            className="border-border bg-card flex flex-col gap-5 rounded-2xl border p-5 md:p-6"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <HugeiconsIcon
                  icon={UserIcon}
                  className="text-primary size-5"
                  strokeWidth={1.8}
                />
                <h2 className="font-heading text-foreground text-lg font-semibold">
                  Purchaser Information
                </h2>
              </div>
              {sessionUser ? (
                <button
                  type="button"
                  onClick={() =>
                    setForm((f) => ({
                      ...f,
                      name: sessionUser.name ?? f.name,
                      email: sessionUser.email ?? f.email,
                    }))
                  }
                  className="text-primary hover:text-primary-hover bg-primary/10 hover:bg-primary/15 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors"
                >
                  Use my details
                </button>
              ) : null}
            </div>
            <Field label="Full Name" htmlFor="tk-name" error={errors.name}>
              <Input
                id="tk-name"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Alex Johnson"
                autoComplete="name"
                aria-invalid={!!errors.name}
                disabled={submitting}
              />
            </Field>
            <Field
              label="Purchaser Email"
              htmlFor="tk-email"
              helper={
                guests > 1
                  ? `All ${guests} passes come to this address. You can add each guest's name afterwards and send them their own pass.`
                  : 'Your pass will be sent to this email address.'
              }
              error={errors.email}
            >
              <Input
                id="tk-email"
                type="email"
                value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
                placeholder="alex@example.com"
                autoComplete="email"
                aria-invalid={!!errors.email}
                disabled={submitting}
              />
            </Field>
            <Field label="Phone Number" htmlFor="tk-phone" error={errors.phone}>
              <Input
                id="tk-phone"
                type="tel"
                value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
                placeholder="+234 000 000 0000"
                autoComplete="tel"
                aria-invalid={!!errors.phone}
                disabled={submitting}
              />
            </Field>
          </motion.section>

          {isFree ? null : (
            <div className="flex items-start gap-3 rounded-lg border border-[#bfdbfe] bg-[#eff6ff] p-4 dark:border-[#1e40af]/40 dark:bg-[#1e40af]/15">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-[#135bec] text-white">
                <HugeiconsIcon
                  icon={Clock01Icon}
                  className="size-4"
                  strokeWidth={2}
                />
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-sm font-semibold text-[#1e3a8a] dark:text-[#93c5fd]">
                  Held for {HOLD_MINUTES} minutes while you pay
                </span>
                <span className="text-xs text-[#1e3a8a]/80 dark:text-[#93c5fd]/80">
                  When you continue we reserve your{' '}
                  {selection.unit === 'table' ? 'table' : 'seats'} and open
                  Flutterwave&apos;s secure payment page. If you don&apos;t
                  finish in time, they go back on sale.
                </span>
              </div>
            </div>
          )}
        </div>

        <motion.aside
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.12, duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
          className="border-border bg-card flex flex-col gap-6 rounded-2xl border p-5 md:p-6 lg:sticky lg:top-24 lg:self-start"
        >
          <h2 className="font-heading text-foreground text-lg font-semibold">
            Order Summary
          </h2>

          <div className="flex flex-col gap-2">
            <span className="text-muted-foreground text-xs font-semibold tracking-wider uppercase">
              {tier.name}
            </span>
            <span className="font-heading text-foreground text-base font-semibold">
              {what}
            </span>
            {selection.unit === 'table' && tables.length > 0 ? (
              <ul className="flex flex-wrap gap-1.5">
                {tables.map((t) => (
                  <li
                    key={t.id}
                    className="bg-primary/10 text-primary rounded px-2 py-0.5 text-xs font-semibold tabular-nums"
                  >
                    {t.label}
                  </li>
                ))}
              </ul>
            ) : null}
            {selection.unit === 'seat' ? (
              <p className="text-muted-foreground text-xs">
                Seats are assigned when you continue; your group sits together
                where possible.
              </p>
            ) : null}
            {missingTables > 0 ? (
              <p className="text-destructive text-xs">
                {missingTables === 1
                  ? 'One table you picked was'
                  : `${missingTables} tables you picked were`}{' '}
                just taken. Go back to choose again.
              </p>
            ) : null}
          </div>

          {units > 0 && subtotalMinor > 0 ? (
            <div className="border-border border-t pt-4">
              <VoucherField
                voucher={voucher}
                discount={discountMinor / 100}
                disabled={submitting}
              />
            </div>
          ) : null}

          <div className="border-border flex flex-col gap-2 border-t pt-4">
            <Row
              label={`${formatNaira(unitPriceMinor)} × ${units} ${selection.unit === 'table' ? (units === 1 ? 'table' : 'tables') : units === 1 ? 'seat' : 'seats'}`}
              value={formatNaira(subtotalMinor)}
            />
            {discountMinor > 0 ? (
              <Row
                label={`Discount (${voucher.code})`}
                value={`−${formatNaira(discountMinor)}`}
                valueClassName="text-emerald-600 dark:text-emerald-400"
              />
            ) : null}
            {feeMinor > 0 ? (
              <Row label="Service Fee" value={formatNaira(feeMinor)} />
            ) : null}
          </div>

          <div className="border-border flex items-baseline justify-between gap-4 border-t pt-4">
            <span className="font-heading text-foreground text-base font-semibold md:text-lg">
              Total Amount
            </span>
            <span className="font-heading text-primary text-2xl font-bold md:text-3xl">
              {isFree ? 'Free' : formatNaira(totalMinor)}
            </span>
          </div>

          <div className="bg-muted/40 dark:bg-muted/20 flex flex-col gap-2 rounded-xl p-4">
            <Button
              type="submit"
              size="xl"
              disabled={units === 0 || submitting || missingTables > 0}
              className="w-full gap-2"
            >
              <HugeiconsIcon
                icon={Shield01Icon}
                className="size-5"
                strokeWidth={1.8}
              />
              {submitting
                ? 'Holding your seats…'
                : isFree
                  ? selection.unit === 'table'
                    ? 'Book table'
                    : 'Book seats'
                  : 'Hold & pay'}
            </Button>
            <p className="text-muted-foreground text-center text-xs">
              One QR pass per guest. All sales are final.
            </p>
          </div>
        </motion.aside>
      </form>
    </div>
  )
}

function Field({
  label,
  htmlFor,
  helper,
  error,
  children,
}: {
  label: string
  htmlFor: string
  helper?: string
  error?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-2">
      <label
        htmlFor={htmlFor}
        className="text-foreground text-sm font-semibold"
      >
        {label}
      </label>
      {children}
      {error ? (
        <p className="text-destructive text-xs">{error}</p>
      ) : helper ? (
        <p className="text-muted-foreground text-xs">{helper}</p>
      ) : null}
    </div>
  )
}

function Row({
  label,
  value,
  valueClassName,
}: {
  label: string
  value: string
  valueClassName?: string
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className={cn('text-foreground font-semibold', valueClassName)}>
        {value}
      </span>
    </div>
  )
}
