import type { Metadata } from 'next'
import { Positions } from '@/components/Positions'

export const metadata: Metadata = { title: 'Your positions, Opine' }

export default function PositionsPage() {
  return <><h1>Your positions</h1><Positions /></>
}
