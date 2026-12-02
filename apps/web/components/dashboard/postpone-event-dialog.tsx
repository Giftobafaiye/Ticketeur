'use client'

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { cn } from '@ticketur/ui/lib/utils'
import { Button } from '@ticketur/ui/components/button'
import { Input } from '@ticketur/ui/components/input'
import { Textarea } from '@ticketur/ui/components/textarea'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ticketur/ui/components/dialog'

import { useTRPC } from '@/lib/trpc'

// Postponing a live event: to a later date, or "date to be announced". Takes
// effect at once and emails everyone holding a ticket. From then until the
// event takes place, everyone who paid for a ticket is also emailed whenever
// the organizer is paid out — the dialog says so before anything happens.

export function PostponeEventDialog({
  open,
  onOpenChange,
  eventId,
  currentDate,
  currentTime,
  recipients,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  eventId: string
  currentDate: string | null
  currentTime: string
  recipients: number
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [mode, setMode] = useState<'date' | 'tba'>('date')
  const [date, setDate] = useState('')
  const [time, setTime] = useState(currentTime)
  const [note, setNote] = useState('')

  const today = new Date().toISOString().slice(0, 10)
  // A postponement moves the event later than it is now.
  const minDate =
    currentDate && currentDate >= today ? nextDay(currentDate) : today
  const dateOk = mode === 'tba' ? currentDate !== null : date >= minDate

  const postpone = useMutation(
    trpc.org.events.postpone.mutationOptions({
      onSuccess: (res) => {
        toast.success('Event postponed', {
          description: [
            `${res.notified} ${res.notified === 1 ? 'person is' : 'people are'} being emailed.`,
            res.pendingWithdrawn
              ? 'Your changes that were waiting for approval were withdrawn; send them again once the new date is set.'
              : null,
          ]
            .filter(Boolean)
            .join(' '),
        })
        void queryClient.invalidateQueries({
          queryKey: trpc.org.events.byId.queryKey({ id: eventId }),
        })
        void queryClient.invalidateQueries({
          queryKey: trpc.org.events.list.queryKey(),
        })
        onOpenChange(false)
      },
      onError: (err) =>
        toast.error('Could not postpone', { description: err.message }),
    })
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Postpone this event</DialogTitle>
          <DialogDescription>
            It takes effect straight away, and{' '}
            {recipients > 0
              ? `the ${recipients} ${recipients === 1 ? 'person' : 'people'} holding tickets are emailed.`
              : 'anyone who buys a ticket will see the new date.'}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <div
            className="grid grid-cols-2 gap-2"
            role="radiogroup"
            aria-label="New date"
          >
            {(
              [
                ['date', 'Move to a new date'],
                ['tba', 'Date to be announced'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={mode === value}
                disabled={value === 'tba' && currentDate === null}
                onClick={() => setMode(value)}
                className={cn(
                  'rounded-lg border px-3 py-2.5 text-left text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                  mode === value
                    ? 'border-primary bg-primary/5 text-foreground'
                    : 'border-border hover:border-primary/60'
                )}
              >
                {label}
              </button>
            ))}
          </div>

          {mode === 'date' ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5 text-sm font-semibold">
                New date
                <Input
                  type="date"
                  min={minDate}
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1.5 text-sm font-semibold">
                Time
                <Input
                  value={time}
                  onChange={(e) => setTime(e.target.value)}
                  placeholder="7:00 PM"
                  maxLength={40}
                />
              </label>
            </div>
          ) : null}

          <label className="flex flex-col gap-1.5 text-sm font-semibold">
            Message to ticket holders (optional)
            <Textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Why it moved, and what happens next"
              maxLength={1000}
              rows={4}
            />
          </label>

          <div className="border-primary/25 bg-primary/5 rounded-lg border px-3 py-2.5 text-xs leading-5">
            While the event is postponed, everyone who paid for a ticket is also
            emailed whenever you are paid out, so they know the money has
            reached you. Refunds for a postponed event are yours to handle;
            replies to those emails come to you.
          </div>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={postpone.isPending}
          >
            Cancel
          </Button>
          <Button
            disabled={!dateOk || postpone.isPending}
            onClick={() =>
              postpone.mutate({
                id: eventId,
                date: mode === 'tba' ? null : date,
                ...(mode === 'date' && time.trim()
                  ? { time: time.trim() }
                  : {}),
                note: note.trim(),
              })
            }
          >
            {postpone.isPending ? 'Postponing…' : 'Postpone event'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function nextDay(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}
