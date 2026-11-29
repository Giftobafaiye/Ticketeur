import { TRPCError } from '@trpc/server'

// Why an inventory operation was refused. The codes follow the PRD's error
// table; the message is written for the person who will read it (a buyer at
// checkout, or an organizer on the seating page).
export type InventoryErrorCode =
  | 'TABLE_NOT_FOUND'
  | 'INVALID_QUANTITY'
  | 'BOOKING_MODE_NOT_ALLOWED'
  | 'INVENTORY_UNAVAILABLE'
  | 'ALLOCATION_CONFLICT'
  // An edit that would change seats someone holds: fewer tables than are
  // taken, a new seat count or prefix on a tier with claims.
  | 'CONFIG_CONFLICT'
  // The database disagrees with itself (a table whose seats don't add up to
  // its capacity). Never the caller's fault.
  | 'INVENTORY_INTEGRITY_ERROR'

export class InventoryError extends Error {
  constructor(
    public readonly code: InventoryErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'InventoryError'
  }
}

const TRPC_CODE: Record<InventoryErrorCode, TRPCError['code']> = {
  TABLE_NOT_FOUND: 'NOT_FOUND',
  INVALID_QUANTITY: 'BAD_REQUEST',
  BOOKING_MODE_NOT_ALLOWED: 'BAD_REQUEST',
  INVENTORY_UNAVAILABLE: 'CONFLICT',
  ALLOCATION_CONFLICT: 'CONFLICT',
  CONFIG_CONFLICT: 'BAD_REQUEST',
  INVENTORY_INTEGRITY_ERROR: 'INTERNAL_SERVER_ERROR',
}

/** An InventoryError as the tRPC error a router throws; anything else as is. */
export function asTRPCError(err: unknown): unknown {
  if (!(err instanceof InventoryError)) return err
  if (err.code === 'INVENTORY_INTEGRITY_ERROR') {
    console.error('[seating] inventory integrity error', {
      message: err.message,
    })
    return new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message:
        'Something is wrong with this event’s seating. Please try again.',
    })
  }
  return new TRPCError({ code: TRPC_CODE[err.code], message: err.message })
}
