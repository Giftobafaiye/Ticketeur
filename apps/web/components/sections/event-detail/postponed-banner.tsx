import { HugeiconsIcon } from '@hugeicons/react'
import { Calendar03Icon } from '@hugeicons/core-free-icons'

import { formatEventDate } from '@/lib/event-display'

// On a postponed event's public page: that it moved, when to (or that a new
// date is coming), and the organizer's message. Tickets stay valid.
export function PostponedBanner({
  eventDate,
  endDate,
  eventTime,
  postponedFromDate,
  note,
}: {
  eventDate: string | null
  endDate: string | null
  eventTime: string
  postponedFromDate: string | null
  note: string
}) {
  return (
    <section aria-label="Postponed" className="w-full px-5 md:px-10">
      <div className="mx-auto max-w-[1440px] pt-6 md:pt-8">
        <div className="flex flex-col gap-3 rounded-2xl border border-amber-300 bg-amber-50 p-4 md:flex-row md:items-start md:gap-4 md:p-5 dark:border-amber-500/40 dark:bg-amber-500/10">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-amber-500 text-white">
            <HugeiconsIcon
              icon={Calendar03Icon}
              className="size-5"
              strokeWidth={2}
            />
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            <p className="text-sm font-bold tracking-wide text-amber-800 uppercase dark:text-amber-300">
              Postponed
            </p>
            <p className="text-foreground text-base font-semibold">
              {eventDate
                ? `Now on ${formatEventDate(eventDate, endDate)}${eventTime ? ` · ${eventTime}` : ''}`
                : 'A new date will be announced'}
            </p>
            <p className="text-muted-foreground text-sm">
              {postponedFromDate
                ? `It was due on ${formatEventDate(postponedFromDate, null)}. `
                : ''}
              Tickets already bought stay valid for the new date.
            </p>
            {note.trim() ? (
              <blockquote className="text-foreground/90 mt-1 border-l-2 border-amber-400 pl-3 text-sm whitespace-pre-line">
                {note.trim()}
              </blockquote>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  )
}
