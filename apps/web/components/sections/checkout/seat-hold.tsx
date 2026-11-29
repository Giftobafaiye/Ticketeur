'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { HugeiconsIcon } from '@hugeicons/react'
import { Clock01Icon, TableRoundIcon } from '@hugeicons/core-free-icons'

import { Button } from '@ticketur/ui/components/button'

import { useTRPC } from '@/lib/trpc'

// The return page for a seat checkout the buyer left without paying: their
// seats are still held until holdExpiresAt. They can go back to the same
// payment page, or give the seats up now so others can have them.

type HeldSeat = { label: string; tableLabel: string; seatNumber: number }

function remaining(until: number): number {
  return Math.max(0, Math.floor((until - Date.now()) / 1000))
}

export function SeatHoldScreen({
  txRef,
  eventTitle,
  eventSlug,
  holdExpiresAt,
  paymentUrl,
  seats,
  wholeTables,
  reason,
}: {
  txRef: string
  eventTitle: string
  eventSlug: string
  holdExpiresAt: string
  paymentUrl: string | null
  seats: HeldSeat[]
  wholeTables: boolean
  reason: 'cancelled' | 'failed'
}) {
  const trpc = useTRPC()
  const until = new Date(holdExpiresAt).getTime()
  const [secondsLeft, setSecondsLeft] = useState(() => remaining(until))
  const [released, setReleased] = useState(false)

  useEffect(() => {
    const timer = setInterval(() => setSecondsLeft(remaining(until)), 1000)
    return () => clearInterval(timer)
  }, [until])

  const release = useMutation(
    trpc.public.checkout.releaseReservation.mutationOptions({
      onSuccess: () => setReleased(true),
      onError: (err) =>
        toast.error('Could not release the seats', {
          description: err.message,
        }),
    })
  )

  const expired = secondsLeft === 0
  const minutes = Math.floor(secondsLeft / 60)
  const seconds = String(secondsLeft % 60).padStart(2, '0')
  const tables = [...new Set(seats.map((s) => s.tableLabel))]

  const heading = released
    ? 'Your seats are released'
    : expired
      ? 'Your hold has ended'
      : reason === 'cancelled'
        ? 'Payment cancelled — your seats are still held'
        : 'Payment didn’t go through — your seats are still held'

  return (
    <section className="mx-auto flex w-full max-w-160 flex-col items-center gap-8 px-5 py-14 text-center md:py-20">
      <span className="bg-primary/10 text-primary flex size-16 items-center justify-center rounded-full">
        <HugeiconsIcon
          icon={TableRoundIcon}
          className="size-8"
          strokeWidth={1.8}
        />
      </span>
      <div className="flex flex-col gap-2">
        <h1 className="font-heading text-foreground text-3xl font-bold tracking-tight md:text-4xl">
          {heading}
        </h1>
        <p className="text-muted-foreground text-sm md:text-base">
          {released || expired
            ? `They are back on sale for ${eventTitle}. You can choose again any time.`
            : `No charge was made. We’re keeping these for you at ${eventTitle} until the timer runs out.`}
        </p>
      </div>

      <div className="border-border bg-card flex w-full flex-col gap-4 rounded-2xl border p-5 text-left md:p-6">
        <div className="flex items-center justify-between gap-4">
          <span className="text-foreground text-sm font-semibold">
            {wholeTables
              ? `${tables.length === 1 ? 'Table' : 'Tables'} ${tables.join(', ')}`
              : `${seats.length} seat${seats.length === 1 ? '' : 's'}`}
          </span>
          {!released ? (
            <span
              className={
                expired
                  ? 'text-muted-foreground flex items-center gap-1.5 text-sm font-semibold tabular-nums'
                  : 'text-primary flex items-center gap-1.5 text-sm font-semibold tabular-nums'
              }
              aria-live="polite"
            >
              <HugeiconsIcon
                icon={Clock01Icon}
                className="size-4"
                strokeWidth={2}
              />
              {expired ? 'Hold ended' : `${minutes}:${seconds} left`}
            </span>
          ) : null}
        </div>
        <ul className="flex flex-wrap gap-1.5">
          {seats.map((s) => (
            <li
              key={s.label}
              className="bg-muted text-foreground rounded px-2 py-0.5 text-xs font-medium tabular-nums"
            >
              {s.label}
            </li>
          ))}
        </ul>
      </div>

      <div className="flex w-full flex-col gap-3 sm:flex-row">
        {!released && !expired && paymentUrl ? (
          <>
            <Button asChild size="xl" className="flex-1">
              <a href={paymentUrl}>Try paying again</a>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xl"
              className="flex-1"
              disabled={release.isPending}
              onClick={() => release.mutate({ txRef })}
            >
              {release.isPending ? 'Releasing…' : 'Release my seats'}
            </Button>
          </>
        ) : (
          <Button asChild size="xl" className="flex-1">
            <Link href={`/events/${eventSlug}`}>Choose seats again</Link>
          </Button>
        )}
      </div>
    </section>
  )
}
