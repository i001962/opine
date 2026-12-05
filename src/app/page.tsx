import { Suspense } from 'react'
import { AssetDates, Cover, Dates } from '@/components/Cover'
import { CoverGhost, MarketGhost } from '@/components/Ghosts'
import { Market } from '@/components/Market'
import { listAssets, readAsset, readTickers } from '@/lib/derive'
import { serverNow } from '@/lib/derive-wire'

const WEEK = 7 * 24 * 60 * 60
const message = (error: unknown) => error instanceof Error ? error.message : 'Derive could not be read.'

/** Reads as far as it can: a failure part way still leaves the choices already read on the page. */
async function load(wanted: { asset?: string; expiry?: string }) {
  try {
    const assets = await listAssets()
    if (!assets.length) throw new Error('Derive lists no option markets right now.')
    const asset = assets.find(item => item === wanted.asset) ?? assets[0]
    try {
      const { expiries, specs } = await readAsset(asset)
      if (!expiries.length) throw new Error(`Derive lists no ${asset} option dates right now.`)
      // Default to the first date at least a week out: nearer ones are mostly today's noise.
      const expiry = expiries.find(item => item.date === wanted.expiry)
        ?? expiries.find(item => item.at - Date.now() / 1000 >= WEEK) ?? expiries.at(-1)!
      try {
        return { assets, asset, expiries, expiry, specs, tickers: await readTickers(asset, expiry) }
      } catch (error) {
        return { assets, asset, expiries, expiry, error: message(error) }
      }
    } catch (error) {
      return { assets, asset, expiries: [], error: message(error) }
    }
  } catch (error) {
    return { error: message(error) }
  }
}

export default async function HomePage({ searchParams }: { searchParams: Promise<{ asset?: string; expiry?: string }> }) {
  const wanted = await searchParams
  // Without an asset this is the cover. Its title shows at once; the odds follow when Derive has been read.
  if (!wanted.asset) return <div className="cover">
    <div className="cover-title">
      <span className="cover-pine" aria-hidden="true">🌲</span>
      <h1>Opine</h1>
      <p className="cover-tagline">What do we think?</p>
    </div>
    <Suspense key={wanted.expiry} fallback={<CoverGhost />}><Cover wanted={wanted.expiry} /></Suspense>
  </div>
  // An asset with its chart hidden is just its gallery of dates.
  if (wanted.expiry === 'all') return <Suspense key={wanted.asset} fallback={<CoverGhost asset={wanted.asset} />}><AssetDates wanted={wanted.asset} /></Suspense>
  // The asset page shows in outline the moment its link is pressed, and fills in when Derive has been read.
  return <Suspense key={`${wanted.asset}-${wanted.expiry}`} fallback={<MarketGhost asset={wanted.asset} expiry={wanted.expiry} />}><MarketPage wanted={wanted} /></Suspense>
}

async function MarketPage({ wanted }: { wanted: { asset?: string; expiry?: string } }) {
  const { assets, asset, expiries, expiry, specs, tickers, error } = await load(wanted)
  if (!assets) return <><h1>Where will it be?</h1><p className="error" role="alert">{error}</p></>
  return <Market key={`${asset}-${expiry?.date}`} assets={assets} asset={asset} expiries={expiries} expiry={expiry} tickers={tickers} specs={specs ?? undefined} error={error} now={serverNow()}>
    {/* The dates arrive on their own, so the chart never waits for them. */}
    <Suspense fallback={null}><Dates asset={asset} expiries={expiries} current={expiry?.date} /></Suspense>
  </Market>

}
