import type { Metadata } from 'next'
import Link from 'next/link'
import { TRADING } from '@/lib/derive-wire'
import './globals.css'

// Every page is rendered per request, so each response carries its own script nonce (see proxy.ts).
export const dynamic = 'force-dynamic'
const description = 'See where option prices say an asset will be, and draw where you think it will.'
// The share card's picture is opengraph-image.png beside this file.
export const metadata: Metadata = {
  metadataBase: new URL('https://opine.money'),
  title: 'Opine: What do we think?',
  description,
  openGraph: { title: 'Opine: What do we think?', description, siteName: 'Opine', type: 'website', url: '/' },
  twitter: { card: 'summary_large_image' },
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>
    <a className="skip-link" href="#main">Skip to content</a>
    <header className="site-header"><Link href="/" className="wordmark" aria-label="Opine"><span aria-hidden="true">🌲</span><b>O</b>pine</Link>{TRADING && <Link href="/positions" className="site-link">Your positions</Link>}</header>
    <main id="main">{children}</main>
    <footer><span>Powered by <a href="https://derive.xyz" target="_blank" rel="noreferrer">Derive</a></span></footer>
  </body></html>
}
