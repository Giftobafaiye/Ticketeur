import QRCode from 'qrcode'

import { env } from '@ticketur/env/core'

// One guest's pass, emailed when the buyer of a table or seats names the
// guest and presses "send". Sent through Brevo, not Resend: Resend is on its
// free plan (about 200 emails a day, shared with every ticket confirmation),
// and a table's worth of passes would eat into that. Brevo is the paid
// account kept for sends like this; its key is a shared Vercel variable, so
// this runs in the web app itself rather than as a Trigger.dev task.
//
// Brevo has no inline (cid:) images, so the QR code travels as an attached
// PNG next to a link to the pass page, which shows the same code.

const ENDPOINT = 'https://api.brevo.com/v3/smtp/email'
const SENDER = { name: 'Ticketeur', email: 'noreply@useticketeur.com' }

export class GuestPassEmailError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GuestPassEmailError'
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export async function sendGuestPassEmail(input: {
  to: { email: string; name: string }
  buyerName: string
  eventTitle: string
  eventWhen: string
  eventLocation: string
  tierName: string
  seat: string | null
  passUrl: string
  code: string
}): Promise<string> {
  const apiKey = env.BREVO_API_KEY
  if (!apiKey) {
    throw new GuestPassEmailError(
      'Email sending is not set up (BREVO_API_KEY).'
    )
  }

  const qr = await QRCode.toBuffer(input.passUrl, { width: 480, margin: 1 })
  const first = input.to.name.trim().split(/\s+/)[0] || 'there'
  const e = {
    first: escapeHtml(first),
    buyer: escapeHtml(input.buyerName || 'Your host'),
    event: escapeHtml(input.eventTitle),
    when: escapeHtml(input.eventWhen),
    where: escapeHtml(input.eventLocation),
    tier: escapeHtml(input.tierName),
    seat: input.seat ? escapeHtml(input.seat) : null,
    url: escapeHtml(input.passUrl),
  }
  const html = `<!doctype html>
<html><body style="margin:0;background:#f5f3ff;font-family:Helvetica,Arial,sans-serif;color:#1a0d42">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;padding:28px">
        <tr><td style="font-size:14px;font-weight:700;color:#6633ff;letter-spacing:.04em">TICKETEUR</td></tr>
        <tr><td style="padding-top:16px;font-size:22px;font-weight:700">Hi ${e.first}, you’re on the guest list</td></tr>
        <tr><td style="padding-top:10px;font-size:15px;line-height:1.6;color:#4b4b57">${e.buyer} has a place for you at <strong>${e.event}</strong>. This is your own pass: show its QR code at the door.</td></tr>
        <tr><td style="padding-top:18px">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f3ff;border-radius:12px;padding:16px">
            <tr><td style="font-size:13px;color:#6b7280">When</td><td style="font-size:14px;text-align:right">${e.when}</td></tr>
            <tr><td style="font-size:13px;color:#6b7280;padding-top:6px">Where</td><td style="font-size:14px;text-align:right;padding-top:6px">${e.where}</td></tr>
            <tr><td style="font-size:13px;color:#6b7280;padding-top:6px">Ticket</td><td style="font-size:14px;text-align:right;padding-top:6px">${e.tier}</td></tr>
            ${e.seat ? `<tr><td style="font-size:13px;color:#6b7280;padding-top:6px">Seat</td><td style="font-size:16px;font-weight:700;text-align:right;padding-top:6px">${e.seat}</td></tr>` : ''}
          </table>
        </td></tr>
        <tr><td align="center" style="padding-top:22px">
          <a href="${e.url}" style="display:inline-block;background:#6633ff;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 26px;border-radius:10px">View my pass</a>
        </td></tr>
        <tr><td style="padding-top:18px;font-size:12px;line-height:1.6;color:#6b7280;text-align:center">Your QR code is attached as well. One pass admits one guest, once.</td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`

  const text = [
    `Hi ${first}, you're on the guest list.`,
    `${input.buyerName || 'Your host'} has a place for you at ${input.eventTitle}.`,
    `When: ${input.eventWhen}`,
    `Where: ${input.eventLocation}`,
    `Ticket: ${input.tierName}`,
    input.seat ? `Seat: ${input.seat}` : '',
    `Your pass: ${input.passUrl}`,
  ]
    .filter(Boolean)
    .join('\n')

  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      sender: SENDER,
      to: [{ email: input.to.email, name: input.to.name }],
      subject: `Your pass for ${input.eventTitle}`,
      htmlContent: html,
      textContent: text,
      attachment: [{ name: 'pass-qr.png', content: qr.toString('base64') }],
      tags: ['guest-pass'],
    }),
    signal: AbortSignal.timeout(15_000),
  })
  const json = (await res.json().catch(() => ({}))) as {
    messageId?: string
    message?: string
  }
  if (!res.ok || !json.messageId) {
    throw new GuestPassEmailError(
      `Brevo refused the pass email (HTTP ${res.status}): ${json.message ?? 'no detail'}`
    )
  }
  return json.messageId
}
