'use client'

import { useEffect, useState } from 'react'
import { DERIVE_WS, tickerChannel, type Tickers } from './derive-wire'

/** The server's first read of some tickers, then kept current by Derive's socket. `live` is true while it is being heard. */
export function useLiveTickers(first: Tickers | undefined): { tickers: Tickers | undefined; live: boolean } {
  const [tickers, setTickers] = useState(first)
  const [live, setLive] = useState(false)
  useEffect(() => {
    if (!first) return
    const latest = { ...first }
    let socket: WebSocket | undefined, retry: ReturnType<typeof setTimeout> | undefined, changed = false, stopped = false, heardAt = 0
    const connect = () => {
      socket = new WebSocket(DERIVE_WS)
      socket.onopen = () => socket?.send(JSON.stringify({ method: 'subscribe', params: { channels: Object.keys(first).map(tickerChannel) }, id: 1 }))
      socket.onmessage = event => {
        try {
          const { params } = JSON.parse(String(event.data))
          const name = String(params?.channel).split('.')[1], ticker = params?.data?.instrument_ticker
          if (ticker && Object.hasOwn(latest, name)) { latest[name] = ticker; changed = true; heardAt = Date.now() }
        } catch { /* not a ticker */ }
      }
      socket.onclose = () => { heardAt = 0; setLive(false); if (!stopped) retry = setTimeout(connect, 3_000) }
    }
    connect()
    // Tickers arrive about a hundred a second; the page redraws once a second. "Live" means a ticker in the last 5 s
    // on a socket that is still open: a closed or silent socket is not live, whatever was heard before.
    const draw = setInterval(() => {
      setLive(Date.now() - heardAt < 5_000)
      if (changed) { changed = false; setTickers({ ...latest }) }
    }, 1_000)
    return () => { stopped = true; clearInterval(draw); clearTimeout(retry); socket?.close() }
  }, [first])
  return { tickers, live }
}
