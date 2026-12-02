import { createHash, timingSafeEqual } from 'node:crypto'

import { NextResponse } from 'next/server'
import { env } from '@ticketur/env/core'

// Shared by the cron routes the Trigger.dev worker calls with
// `Authorization: Bearer $CRON_SECRET`.

// A shorter CRON_SECRET is treated as unset rather than trusted.
const MIN_SECRET_LENGTH = 32

function bearerMatches(header: string | null, secret: string): boolean {
  if (!header) return false
  // Hashing both sides gives timingSafeEqual the equal lengths it needs.
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`))
}

/** null when the caller may proceed; otherwise the response to send. */
export function refuseUnlessCron(
  req: Request,
  tag: string
): NextResponse | null {
  const secret = env.CRON_SECRET
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    // Fail closed: without a usable secret no caller can be authenticated.
    console.error(`[${tag}] CRON_SECRET is missing or too short`, {
      configured: Boolean(secret),
    })
    return NextResponse.json(
      { ok: false, error: 'not configured' },
      { status: 503 }
    )
  }
  const authorization = req.headers.get('authorization')
  if (!bearerMatches(authorization, secret)) {
    console.error(`[${tag}] request rejected`, {
      reason: authorization ? 'bearer mismatch' : 'missing authorization',
    })
    return NextResponse.json({ ok: false }, { status: 401 })
  }
  return null
}
