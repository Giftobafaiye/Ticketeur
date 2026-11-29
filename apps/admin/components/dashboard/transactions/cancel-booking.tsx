'use client'

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@ticketur/ui/components/alert-dialog'
import { Button } from '@ticketur/ui/components/button'
import { Textarea } from '@ticketur/ui/components/textarea'

import { useTRPC } from '@/lib/trpc'

// Cancelling a paid table or seat booking. Admins only (the decision is
// Ticketeur's, and the refund is made by hand in Flutterwave afterwards).
export function CancelBooking({
  orderId,
  amountLabel,
  seatCount,
  free,
}: {
  orderId: string
  amountLabel: string
  seatCount: number
  free: boolean
}) {
  const trpc = useTRPC()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')

  const cancel = useMutation(
    trpc.admin.transactions.cancelSeatBooking.mutationOptions({
      onSuccess: (res) => {
        setOpen(false)
        toast.success('Booking cancelled', {
          description: [
            `${res.released} seat${res.released === 1 ? '' : 's'} back on sale.`,
            res.keptBlocked > 0
              ? `${res.keptBlocked} kept blocked (the guest had checked in).`
              : null,
            res.refundOwed ? 'The refund is now on Refunds Owed.' : null,
          ]
            .filter(Boolean)
            .join(' '),
        })
        void queryClient.invalidateQueries({
          queryKey: trpc.admin.transactions.byId.queryKey({ id: orderId }),
        })
      },
      onError: (err) =>
        toast.error('Could not cancel the booking', {
          description: err.message,
        }),
    })
  )

  return (
    <section className="border-destructive/30 bg-destructive/5 flex flex-col gap-3 rounded-2xl border p-5 md:flex-row md:items-center md:justify-between md:p-6">
      <div className="flex flex-col gap-1">
        <h3 className="text-foreground text-base font-semibold">
          Cancel this booking
        </h3>
        <p className="text-muted-foreground text-sm">
          Revokes all {seatCount} pass{seatCount === 1 ? '' : 'es'} and puts the
          seats back on sale.
          {free
            ? ''
            : ` The ${amountLabel} refund is then made by hand in Flutterwave.`}
        </p>
      </div>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogTrigger asChild>
          <Button variant="destructive" className="shrink-0">
            Cancel booking
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel this booking?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-2 text-sm">
                <p>
                  Every pass on this order stops working at once, and its seats
                  go back on sale. A seat whose guest has already checked in is
                  blocked instead, for the organizer to release.
                </p>
                {free ? null : (
                  <p>
                    The {amountLabel} the buyer paid goes onto{' '}
                    <strong>Refunds Owed</strong>. Refund it in Flutterwave,
                    then record it there. If the organizer has already withdrawn
                    this money, their balance goes negative until it is made up.
                  </p>
                )}
                <p>This can’t be undone.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Why (optional) — kept with the refund record"
            maxLength={500}
            rows={3}
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancel.isPending}>
              Keep booking
            </AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={cancel.isPending}
              onClick={() => cancel.mutate({ id: orderId, note })}
            >
              {cancel.isPending ? 'Cancelling…' : 'Cancel booking'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
