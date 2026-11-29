'use client'

import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { HugeiconsIcon } from '@hugeicons/react'
import { CheckmarkCircle02Icon, Mail01Icon } from '@hugeicons/core-free-icons'

import { Button } from '@ticketur/ui/components/button'
import { Input } from '@ticketur/ui/components/input'

import { useTRPC } from '@/lib/trpc'

// On the buyer's order page, under each pass of a table or seat booking: name
// the guest it's for and send them their own pass by email. Naming a guest
// never changes the seat or adds a pass; it only says who this one is for.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export function GuestPassForm({
  orderId,
  ticketId,
  initialName,
  initialEmail,
  sentAt,
  buyerEmail,
}: {
  orderId: string
  ticketId: string
  initialName: string
  initialEmail: string
  sentAt: string | null
  // The buyer's own address: a pass still addressed to them hasn't been
  // given to a guest yet.
  buyerEmail: string
}) {
  const trpc = useTRPC()
  const assigned =
    initialEmail && initialEmail.toLowerCase() !== buyerEmail.toLowerCase()
  const [name, setName] = useState(assigned ? initialName : '')
  const [email, setEmail] = useState(assigned ? initialEmail : '')
  const [saved, setSaved] = useState(
    assigned ? { name: initialName, email: initialEmail } : null
  )
  const [lastSent, setLastSent] = useState<string | null>(
    assigned ? sentAt : null
  )

  const assign = useMutation(
    trpc.public.passes.assign.mutationOptions({
      onSuccess: (res) => {
        setSaved({ name: res.recipientName, email: res.recipientEmail })
        if (saved?.email.toLowerCase() !== res.recipientEmail) setLastSent(null)
        toast.success(`This pass is now for ${res.recipientName}`)
      },
      onError: (err) =>
        toast.error('Could not save the guest', { description: err.message }),
    })
  )
  const send = useMutation(
    trpc.public.passes.send.mutationOptions({
      onSuccess: (res) => {
        setLastSent(new Date(res.sentAt).toISOString())
        toast.success(`Pass sent to ${saved?.email ?? email}`)
      },
      onError: (err) =>
        toast.error('Could not send the pass', { description: err.message }),
    })
  )

  const dirty =
    !saved ||
    saved.name !== name.trim() ||
    saved.email.toLowerCase() !== email.trim().toLowerCase()
  const valid = name.trim().length > 0 && EMAIL_RE.test(email.trim())

  return (
    <form
      className="border-border/60 bg-muted/30 flex flex-col gap-2 rounded-xl border p-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (valid && dirty) {
          assign.mutate({
            orderId,
            ticketId,
            name: name.trim(),
            email: email.trim(),
          })
        }
      }}
    >
      <span className="text-foreground text-xs font-semibold">
        Who is this pass for?
      </span>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          placeholder="Guest name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={120}
          aria-label="Guest name"
        />
        <Input
          type="email"
          placeholder="Guest email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          maxLength={200}
          aria-label="Guest email"
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          variant="outline"
          disabled={!valid || !dirty || assign.isPending}
        >
          {assign.isPending ? 'Saving…' : 'Save guest'}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!saved || dirty || send.isPending}
          onClick={() => send.mutate({ orderId, ticketId })}
          className="gap-1.5"
        >
          <HugeiconsIcon
            icon={Mail01Icon}
            className="size-4"
            strokeWidth={1.8}
          />
          {send.isPending ? 'Sending…' : lastSent ? 'Send again' : 'Send pass'}
        </Button>
        {lastSent ? (
          <span className="text-muted-foreground inline-flex items-center gap-1 text-xs">
            <HugeiconsIcon
              icon={CheckmarkCircle02Icon}
              className="size-3.5 text-emerald-600"
              strokeWidth={2}
            />
            Sent{' '}
            {new Date(lastSent).toLocaleString('en-NG', {
              dateStyle: 'medium',
              timeStyle: 'short',
            })}
          </span>
        ) : null}
      </div>
    </form>
  )
}
