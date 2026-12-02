import { env } from '@ticketur/env/core'

// Sending many emails at once through Brevo's transactional API, each
// recipient their own copy (messageVersions), so nobody sees anyone else's
// address. Brevo is the paid account kept for bulk sends: Resend's free plan
// stops at about 200 emails a day, shared with every ticket confirmation.
// Brevo's key is a shared Vercel variable, so this runs in the web app.
//
// Brevo has no idempotency key: a request that times out after Brevo
// accepted it can be sent again by a retry. The callers keep that window
// small (one request per chunk, claimed rows), and accept it for notices.

const ENDPOINT = 'https://api.brevo.com/v3/smtp/email'
export const NOTICE_SENDER = {
  name: 'Ticketeur',
  email: 'noreply@useticketeur.com',
}

// Brevo allows 2,000 recipients a request; smaller requests keep a failure
// (and its retry) small.
export const BREVO_BATCH_SIZE = 100

export class BrevoBatchError extends Error {
  constructor(
    message: string,
    public readonly status: number
  ) {
    super(message)
    this.name = 'BrevoBatchError'
  }
}

export type BrevoVersion = {
  to: { email: string; name?: string }
  subject: string
  html: string
  text: string
}

/**
 * Sends up to BREVO_BATCH_SIZE personalised copies in one request. Returns
 * Brevo's message ids, one per version, in order. Throws BrevoBatchError on
 * any refusal (nothing was sent) and lets network errors through (unknown
 * whether anything was sent).
 */
export async function sendBrevoBatch(args: {
  versions: BrevoVersion[]
  replyTo?: { email: string; name?: string } | null
  tags?: string[]
}): Promise<string[]> {
  const apiKey = env.BREVO_API_KEY
  if (!apiKey) throw new BrevoBatchError('BREVO_API_KEY is not set', 0)
  if (args.versions.length === 0) return []
  if (args.versions.length > BREVO_BATCH_SIZE) {
    throw new BrevoBatchError(
      `At most ${BREVO_BATCH_SIZE} recipients per request`,
      0
    )
  }
  const first = args.versions[0]!
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      sender: NOTICE_SENDER,
      // Brevo needs a global subject and body for versions to override.
      subject: first.subject,
      htmlContent: first.html,
      textContent: first.text,
      ...(args.replyTo ? { replyTo: args.replyTo } : {}),
      ...(args.tags?.length ? { tags: args.tags } : {}),
      messageVersions: args.versions.map((v) => ({
        to: [v.to],
        subject: v.subject,
        htmlContent: v.html,
        textContent: v.text,
      })),
    }),
    signal: AbortSignal.timeout(30_000),
  })
  const body = (await res.json().catch(() => ({}))) as {
    messageIds?: string[]
    messageId?: string
    message?: string
    code?: string
  }
  if (!res.ok) {
    throw new BrevoBatchError(
      `Brevo refused the batch (HTTP ${res.status}): ${body.message ?? body.code ?? 'no detail'}`,
      res.status
    )
  }
  const ids = body.messageIds ?? (body.messageId ? [body.messageId] : [])
  return args.versions.map((_, i) => ids[i] ?? ids[0] ?? '')
}
