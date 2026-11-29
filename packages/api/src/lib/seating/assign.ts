// Choosing seats for buyers who ask for N single seats without picking them.
// Pure, so the strategy is unit-tested without a database.
//
// The order of preference:
//   1. A table that is already partly taken and fits the whole group: the
//      tightest fit (fewest free seats). The group sits together, and partly
//      sold tables fill up before untouched ones, which keeps whole tables
//      free for people who want a whole table.
//   2. Otherwise an untouched table that fits the group, the lowest-numbered.
//   3. Otherwise the group can't sit together and is split: partly taken
//      tables first (the emptiest first, so it splits as little as
//      possible), then untouched tables, in table order.
// Within a table, the lowest-numbered free seats.

export type AssignableTable = {
  id: string
  position: number
  capacity: number
  // Free seats at this table, in any order.
  freeSeats: { id: string; number: number }[]
}

export type AssignedSeat = { tableId: string; seatId: string; number: number }

function takeLowest(table: AssignableTable, count: number): AssignedSeat[] {
  return [...table.freeSeats]
    .sort((a, b) => a.number - b.number)
    .slice(0, count)
    .map((s) => ({ tableId: table.id, seatId: s.id, number: s.number }))
}

/**
 * `count` seats from `tables`, or null when there aren't that many free.
 * Only pass tables whose seats may be sold singly right now (active, on sale
 * through the right channel).
 */
export function assignSeats(
  tables: AssignableTable[],
  count: number
): AssignedSeat[] | null {
  if (!Number.isInteger(count) || count < 1) return null
  const withRoom = tables.filter((t) => t.freeSeats.length > 0)
  const totalFree = withRoom.reduce((n, t) => n + t.freeSeats.length, 0)
  if (totalFree < count) return null

  const isUntouched = (t: AssignableTable) => t.freeSeats.length >= t.capacity
  const partial = withRoom.filter((t) => !isUntouched(t))
  const untouched = withRoom
    .filter(isUntouched)
    .sort((a, b) => a.position - b.position)

  // 1. The tightest partly taken table that fits everyone.
  const fitting = partial
    .filter((t) => t.freeSeats.length >= count)
    .sort(
      (a, b) =>
        a.freeSeats.length - b.freeSeats.length || a.position - b.position
    )
  if (fitting[0]) return takeLowest(fitting[0], count)

  // 2. The first untouched table that fits everyone.
  const fresh = untouched.find((t) => t.freeSeats.length >= count)
  if (fresh) return takeLowest(fresh, count)

  // 3. Split: emptiest partly taken tables first, then untouched ones.
  const order = [
    ...[...partial].sort(
      (a, b) =>
        b.freeSeats.length - a.freeSeats.length || a.position - b.position
    ),
    ...untouched,
  ]
  const picked: AssignedSeat[] = []
  for (const table of order) {
    const need = count - picked.length
    if (need <= 0) break
    picked.push(...takeLowest(table, need))
  }
  return picked.length === count ? picked : null
}
