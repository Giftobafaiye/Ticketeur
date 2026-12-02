// The emails queued in event_notices, as subject, HTML and plain text. Pure:
// no database and no sending, so the wording is unit-tested.
//
// What these emails promise is kept to what is true. They never state an
// amount: an organizer's balance holds every one of their events, so a
// payout's size says nothing reliable about one event, and it is the
// organizer's own business. Questions about refunds go to the organizer, who
// handles them (terms 14.2, 15.3): replies to these emails reach the
// organizer directly (replyTo, set by the sender).

import { formatEventDateRange } from './dates'

export type NoticeEvent = {
  title: string
  slug: string
  eventDate: string | null
  endDate: string | null
  eventTime: string
  location: string
  postponedFromDate: string | null
  postponementNote: string
}

export type RenderedEmail = { subject: string; html: string; text: string }

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || 'there'
}

/** "Saturday, January 16, 2027 at 7pm" or null while the date is TBD. */
export function newDateLine(event: NoticeEvent): string | null {
  if (!event.eventDate) return null
  const when = formatEventDateRange(event.eventDate, event.endDate, {
    weekday: true,
  })
  return event.eventTime ? `${when} at ${event.eventTime}` : when
}

export function payoutDateLine(date: Date): string {
  return date.toLocaleDateString('en-GB', {
    timeZone: 'Africa/Lagos',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  })
}

// The shared frame: Ticketeur header, a heading, paragraphs, a details box,
// an optional quoted note and a button.
function layout(parts: {
  heading: string
  paragraphs: string[]
  details: [string, string][]
  note?: { from: string; text: string } | null
  button?: { label: string; url: string } | null
  footer: string
}): string {
  const rows = parts.details
    .map(
      ([k, v], i) =>
        `<tr><td style="font-size:13px;color:#6b7280;${i ? 'padding-top:6px;' : ''}">${escapeHtml(k)}</td><td style="font-size:14px;text-align:right;${i ? 'padding-top:6px;' : ''}">${escapeHtml(v)}</td></tr>`
    )
    .join('')
  const note = parts.note
    ? `<tr><td style="padding-top:16px"><div style="border-left:3px solid #6633ff;padding:4px 0 4px 12px;font-size:14px;line-height:1.6;color:#1a0d42"><div style="font-size:12px;color:#6b7280;margin-bottom:4px">A message from ${escapeHtml(parts.note.from)}</div>${escapeHtml(parts.note.text).replace(/\n/g, '<br>')}</div></td></tr>`
    : ''
  const button = parts.button
    ? `<tr><td align="center" style="padding-top:22px"><a href="${escapeHtml(parts.button.url)}" style="display:inline-block;background:#6633ff;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 26px;border-radius:10px">${escapeHtml(parts.button.label)}</a></td></tr>`
    : ''
  const paragraphs = parts.paragraphs
    .map(
      (p) =>
        `<tr><td style="padding-top:12px;font-size:15px;line-height:1.6;color:#4b4b57">${p}</td></tr>`
    )
    .join('')
  return `<!doctype html>
<html><body style="margin:0;background:#f5f3ff;font-family:Helvetica,Arial,sans-serif;color:#1a0d42">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px;background:#ffffff;border-radius:16px;padding:28px">
        <tr><td style="font-size:14px;font-weight:700;color:#6633ff;letter-spacing:.04em">TICKETEUR</td></tr>
        <tr><td style="padding-top:16px;font-size:22px;font-weight:700">${escapeHtml(parts.heading)}</td></tr>
        ${paragraphs}
        <tr><td style="padding-top:18px">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f3ff;border-radius:12px;padding:16px">${rows}</table>
        </td></tr>
        ${note}
        ${button}
        <tr><td style="padding-top:20px;font-size:12px;line-height:1.6;color:#6b7280">${parts.footer}</td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`
}

function text(lines: (string | null | false | undefined)[]): string {
  return lines.filter(Boolean).join('\n')
}

/** To ticket holders and buyers, when the event is postponed. */
export function renderPostponedEmail(args: {
  recipientName: string
  organizerName: string
  event: NoticeEvent
  baseUrl: string
}): RenderedEmail {
  const { event } = args
  const when = newDateLine(event)
  const organizer = args.organizerName || 'The organizer'
  const e = { title: escapeHtml(event.title), organizer: escapeHtml(organizer) }
  const details: [string, string][] = [
    ['Event', event.title],
    ...(event.postponedFromDate
      ? ([
          [
            'Was',
            formatEventDateRange(event.postponedFromDate, null, {
              weekday: true,
            }),
          ],
        ] as [string, string][])
      : []),
    ['Now', when ?? 'New date to be announced'],
    ['Where', event.location],
  ]
  const url = `${args.baseUrl}/events/${event.slug}`
  return {
    subject: `${event.title} has been postponed`,
    html: layout({
      heading: `${event.title} has been postponed`,
      paragraphs: [
        `Hi ${escapeHtml(firstName(args.recipientName))}, ${e.organizer} has postponed <strong>${e.title}</strong>.`,
        when
          ? `It will now take place on <strong>${escapeHtml(when)}</strong>.`
          : 'A new date hasn’t been set yet. We’ll email you again when it is.',
        'Your ticket stays valid for the new date. Keep it; you don’t need a new one.',
      ],
      details,
      note: event.postponementNote.trim()
        ? { from: organizer, text: event.postponementNote.trim() }
        : null,
      button: { label: 'View the event', url },
      footer: `Refunds for a postponed event are handled by the organizer. Reply to this email to reach ${e.organizer}.`,
    }),
    text: text([
      `Hi ${firstName(args.recipientName)}, ${organizer} has postponed ${event.title}.`,
      when
        ? `It will now take place on ${when}.`
        : 'A new date hasn’t been set yet. We’ll email you again when it is.',
      event.postponedFromDate &&
        `It was due on ${formatEventDateRange(event.postponedFromDate, null, { weekday: true })}.`,
      `Where: ${event.location}`,
      event.postponementNote.trim() &&
        `A message from ${organizer}: ${event.postponementNote.trim()}`,
      'Your ticket stays valid for the new date. Keep it; you don’t need a new one.',
      `Event page: ${url}`,
      `Refunds for a postponed event are handled by the organizer. Reply to this email to reach ${organizer}.`,
    ]),
  }
}

/**
 * To buyers who paid for tickets to a postponed event, when its organizer
 * has just been paid out by Ticketeur.
 */
export function renderOrganizerPaidEmail(args: {
  recipientName: string
  organizerName: string
  event: NoticeEvent
  paidOutOn: Date
  baseUrl: string
}): RenderedEmail {
  const { event } = args
  const when = newDateLine(event)
  const organizer = args.organizerName || 'The organizer'
  const day = payoutDateLine(args.paidOutOn)
  const e = { title: escapeHtml(event.title), organizer: escapeHtml(organizer) }
  const url = `${args.baseUrl}/events/${event.slug}`
  const status = when
    ? `is postponed and now takes place on <strong>${escapeHtml(when)}</strong>`
    : 'is postponed, and no new date has been set yet'
  return {
    subject: `Update on ${event.title}: the organizer has been paid out`,
    html: layout({
      heading: `An update on ${event.title}`,
      paragraphs: [
        `Hi ${escapeHtml(firstName(args.recipientName))}, you bought tickets to <strong>${e.title}</strong>, which ${status}.`,
        `On ${escapeHtml(day)}, Ticketeur paid ${e.organizer} out of their Ticketeur balance, where the ticket sales for this event are kept. We tell everyone who paid for a ticket whenever an organizer is paid while their event is postponed.`,
        'Your ticket is still valid for the new date.',
      ],
      details: [
        ['Event', event.title],
        [
          'Status',
          when ? `Postponed to ${when}` : 'Postponed, new date to be announced',
        ],
        ['Organizer paid out', day],
      ],
      button: { label: 'View the event', url },
      footer: `If you’d like a refund or have questions about the new date, the organizer handles that. Reply to this email to reach ${e.organizer}.`,
    }),
    text: text([
      `Hi ${firstName(args.recipientName)}, you bought tickets to ${event.title}, which ${when ? `is postponed and now takes place on ${when}` : 'is postponed, and no new date has been set yet'}.`,
      `On ${day}, Ticketeur paid ${organizer} out of their Ticketeur balance, where the ticket sales for this event are kept. We tell everyone who paid for a ticket whenever an organizer is paid while their event is postponed.`,
      'Your ticket is still valid for the new date.',
      `Event page: ${url}`,
      `If you’d like a refund or have questions about the new date, the organizer handles that. Reply to this email to reach ${organizer}.`,
    ]),
  }
}

/** To each admin, when an organizer postpones an event. */
export function renderAdminPostponedEmail(args: {
  recipientName: string
  organizerName: string
  organizerEmail: string
  event: NoticeEvent
  holdersNotified: number
  baseUrl: string
}): RenderedEmail {
  const { event } = args
  const when = newDateLine(event)
  const organizer = args.organizerName || args.organizerEmail || 'An organizer'
  const url = `${args.baseUrl}/events/${event.slug}`
  return {
    subject: `Postponed: ${event.title} (${organizer})`,
    html: layout({
      heading: `${event.title} was postponed`,
      paragraphs: [
        `Hi ${escapeHtml(firstName(args.recipientName))}, ${escapeHtml(organizer)} postponed <strong>${escapeHtml(event.title)}</strong>. Its ticket holders are being emailed.`,
      ],
      details: [
        [
          'Organizer',
          args.organizerEmail
            ? `${organizer} (${args.organizerEmail})`
            : organizer,
        ],
        [
          'Was',
          event.postponedFromDate
            ? formatEventDateRange(event.postponedFromDate, null)
            : '—',
        ],
        ['Now', when ?? 'New date to be announced'],
        ['People emailed', String(args.holdersNotified)],
      ],
      note: event.postponementNote.trim()
        ? { from: organizer, text: event.postponementNote.trim() }
        : null,
      button: { label: 'Open the event page', url },
      footer:
        'Whenever this organizer is paid out while the event is still postponed, everyone who paid for a ticket is emailed automatically.',
    }),
    text: text([
      `${organizer} postponed ${event.title}.`,
      `Was: ${event.postponedFromDate ?? '—'}`,
      `Now: ${when ?? 'New date to be announced'}`,
      `People emailed: ${args.holdersNotified}`,
      event.postponementNote.trim() &&
        `Message: ${event.postponementNote.trim()}`,
      url,
    ]),
  }
}
