import { AbortTaskRunError, logger, task } from '@trigger.dev/sdk'
import { env } from '@ticketur/env/core'

const ENDPOINT = '/api/cron/deliver-notices'

type DeliverResponse = {
  ok?: boolean
  summary?: Record<string, number>
  error?: string
}

// Has the web app send the queued event notices, straight after a payout is
// settled here: when an organizer is paid out while one of their events is
// postponed, every buyer who paid for a ticket to it is emailed
// (packages/db/src/notices queues them in the transaction that marks the
// payout paid). The sending runs in the web app, behind POST
// /api/cron/deliver-notices, because Brevo's key is configured there and not
// for this worker. The 15-minute reconciliation run sends anything left over,
// so a failure here only delays the emails.
//
// Needs, in the Trigger.dev environment: NEXT_PUBLIC_APP_URL and CRON_SECRET
// (the same ones reconcile-pending-orders uses).
export const deliverEventNoticesTask = task({
  id: 'deliver-event-notices',
  // One run at a time: the web app claims rows safely, but overlapping runs
  // would only compete for the same queue.
  queue: { concurrencyLimit: 1 },
  maxDuration: 120,
  run: async () => {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL
    const secret = env.CRON_SECRET
    if (!appUrl || !secret) {
      throw new AbortTaskRunError(
        'deliver-event-notices needs NEXT_PUBLIC_APP_URL and CRON_SECRET'
      )
    }
    const res = await fetch(new URL(ENDPOINT, appUrl), {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(90_000),
    })
    if (res.status === 401 || res.status === 503) {
      throw new AbortTaskRunError(
        `the web app refused the call (HTTP ${res.status}); CRON_SECRET must match`
      )
    }
    const body = (await res.json().catch(() => null)) as DeliverResponse | null
    if (!res.ok || !body?.summary) {
      // Retried with backoff.
      throw new Error(
        `deliver-notices failed (HTTP ${res.status}): ${body?.error ?? 'no summary'}`
      )
    }
    logger.log('event notices delivered', body.summary)
    return body.summary
  },
})
