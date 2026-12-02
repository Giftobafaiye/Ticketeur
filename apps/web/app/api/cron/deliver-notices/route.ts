import { NextResponse } from 'next/server'
import { deliverEventNotices } from '@ticketur/api/lib/event-notices'

import { refuseUnlessCron } from '@/lib/cron-auth'

export const dynamic = 'force-dynamic'

// Sends the queued event notices (postponements, and buyers told an
// organizer was paid out while their event is postponed): see
// packages/api/src/lib/event-notices.ts. Called by the Trigger.dev worker's
// `deliver-event-notices` task right after it settles a transfer, with
// `Authorization: Bearer $CRON_SECRET`. The sending runs here because Brevo's
// key is configured for this app, not for the worker.
export const maxDuration = 60
const RUN_BUDGET_MS = 45_000

export async function POST(req: Request) {
  const refused = refuseUnlessCron(req, 'notices')
  if (refused) return refused
  try {
    const summary = await deliverEventNotices({ budgetMs: RUN_BUDGET_MS })
    return NextResponse.json({ ok: true, summary })
  } catch (err) {
    console.error('[notices] delivery run failed', { error: err })
    return NextResponse.json(
      { ok: false, error: (err as Error).message },
      { status: 500 }
    )
  }
}
