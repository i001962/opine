import type { Metadata } from 'next'
import Link from 'next/link'
import './globals.css'

export const metadata: Metadata = { title: 'Probility', description: 'Price probability distributions from the Derive options book.' }

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>
    <a className="skip-link" href="#main">Skip to content</a>
    <header className="site-header"><Link href="/" className="wordmark">Probility</Link></header>
    <main id="main">{children}</main>
    <footer><span>Powered by <a href="https://derive.xyz" target="_blank" rel="noreferrer">Derive</a></span></footer>
  </body></html>
}
