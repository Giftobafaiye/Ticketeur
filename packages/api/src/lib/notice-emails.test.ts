import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  renderAdminPostponedEmail,
  renderOrganizerPaidEmail,
  renderPostponedEmail,
  type NoticeEvent,
} from './notice-emails'

const tba: NoticeEvent = {
  title: 'Lagos <Jazz> Night',
  slug: 'lagos-jazz-night',
  eventDate: null,
  endDate: null,
  eventTime: '7:00 PM',
  location: 'Eko Hotel',
  postponedFromDate: '2026-12-12',
  postponementNote: 'The venue flooded.\nSorry!',
}
const moved: NoticeEvent = {
  ...tba,
  eventDate: '2027-01-16',
  postponementNote: '',
}
const base = {
  recipientName: 'Amaka Obi',
  organizerName: 'Jazz & Co',
  baseUrl: 'https://www.useticketeur.com',
}

test('postponed, no new date yet: says so, quotes the note, escapes everything', () => {
  const m = renderPostponedEmail({ ...base, event: tba })
  assert.equal(m.subject, 'Lagos <Jazz> Night has been postponed')
  assert.match(m.html, /Hi Amaka,/)
  assert.match(m.html, /Lagos &lt;Jazz&gt; Night/)
  assert.doesNotMatch(m.html, /<Jazz>/)
  assert.match(m.html, /Jazz &amp; Co/)
  assert.match(m.html, /A new date hasn’t been set yet/)
  assert.match(m.html, /The venue flooded\.<br>Sorry!/)
  assert.match(m.html, /Saturday, December 12, 2026/)
  assert.match(
    m.html,
    /https:\/\/www\.useticketeur\.com\/events\/lagos-jazz-night/
  )
  assert.match(m.text, /Reply to this email to reach Jazz & Co/)
})

test('postponed to a date: names it, with the time', () => {
  const m = renderPostponedEmail({ ...base, event: moved })
  assert.match(
    m.html,
    /It will now take place on <strong>Saturday, January 16, 2027 at 7:00 PM<\/strong>/
  )
  assert.doesNotMatch(m.html, /A message from/)
})

test('organizer paid: the payout date, the status, and never an amount', () => {
  const m = renderOrganizerPaidEmail({
    ...base,
    event: tba,
    paidOutOn: new Date('2026-12-03T14:00:00Z'),
  })
  assert.equal(
    m.subject,
    'Update on Lagos <Jazz> Night: the organizer has been paid out'
  )
  assert.match(
    m.html,
    /On 3 December 2026, Ticketeur paid Jazz &amp; Co out of their Ticketeur balance/
  )
  assert.match(m.html, /is postponed, and no new date has been set yet/)
  assert.doesNotMatch(m.html + m.text, /₦|NGN|\d{1,3},\d{3}/)
  const dated = renderOrganizerPaidEmail({
    ...base,
    event: moved,
    paidOutOn: new Date('2026-12-03T14:00:00Z'),
  })
  assert.match(
    dated.text,
    /now takes place on Saturday, January 16, 2027 at 7:00 PM/
  )
})

test('admin notice: who, from when, to when, how many told', () => {
  const m = renderAdminPostponedEmail({
    ...base,
    organizerEmail: 'jazz@example.com',
    event: tba,
    holdersNotified: 42,
  })
  assert.equal(m.subject, 'Postponed: Lagos <Jazz> Night (Jazz & Co)')
  assert.match(m.html, /Jazz &amp; Co \(jazz@example\.com\)/)
  assert.match(m.html, />42</)
  assert.match(m.html, /New date to be announced/)
})
