import type { Metadata } from 'next'
import Link from 'next/link'
import { TRADING } from '@/lib/derive-wire'
import './globals.css'

// Every page is rendered per request, so each response carries its own script nonce (see proxy.ts).
export const dynamic = 'force-dynamic'
export const metadata: Metadata = { title: 'Opine', description: 'What do we think? See where option prices say an asset will be, and draw where you think it will.' }

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>
    <a className="skip-link" href="#main">Skip to content</a>
    <header className="site-header"><Link href="/" className="wordmark">Opine</Link>{TRADING && <Link href="/positions" className="site-link">Your positions</Link>}</header>
    <main id="main">{children}</main>
    <footer><span>Powered by <a href="https://derive.xyz" target="_blank" rel="noreferrer">Derive</a></span></footer>
  </body></html>
}
