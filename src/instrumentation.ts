/**
 * Keeps the home page's reads warm: the server asks itself for the home page every 30 seconds, which refreshes what
 * that page holds from Derive, so a visitor never waits for a cold read.
 * ponytail: a request to itself, so it warms exactly what the page reads; a refresher of its own if the page list grows.
 */
export function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs' || process.env.NODE_ENV !== 'production') return
  const warm = () => fetch(`http://127.0.0.1:${process.env.PORT ?? 8080}/`, { signal: AbortSignal.timeout(25_000) }).then(response => response.text()).catch(() => {})
  setTimeout(warm, 3_000)
  setInterval(warm, 30_000).unref()
}
