import type { Metadata } from 'next'

import { EventSeating } from '@/components/dashboard/event-seating'

type RouteParams = Promise<{ id: string }>

export const metadata: Metadata = {
  title: 'Seating',
  description:
    'Tables, seats, sales channels and seating sales for your event.',
}

export default async function OrgEventSeatingPage({
  params,
}: {
  params: RouteParams
}) {
  const { id } = await params
  return <EventSeating id={id} />
}
