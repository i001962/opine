import type { NextConfig } from 'next'
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants'

export default function config(phase: string): NextConfig {
  return {
    outputFileTracingRoot: process.cwd(),
    poweredByHeader: false,
    reactStrictMode: true,
    // NEXT_DIST lets a second dev server (testnet, say) run beside the first without sharing its build folder.
    distDir: process.env.NEXT_DIST ?? (phase === PHASE_DEVELOPMENT_SERVER ? '.next-dev' : '.next'),
    allowedDevOrigins: ['127.0.0.1'],
    async headers() {
      return [{ source: '/:path*', headers: [{ key: 'X-Content-Type-Options', value: 'nosniff' }, { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' }] }]
    },
  }
}
