import Link from 'next/link'
import { byOrderliness, impliedDistribution } from '@/domain/implied'
import { fitShares, formatPrice } from '@/domain/ranges'
import { listAssets, readAsset, readTickers } from '@/lib/derive'
import { fullDay, parseChain, type Expiry } from '@/lib/derive-wire'
import { MiniChart } from './MiniChart'
import { Pick } from './Pick'

const WEEK = 7 * 24 * 60 * 60
const message = (error: unknown) => error instanceof Error ? error.message : 'Derive could not be read.'

async function load(wanted?: string) {
  let listed: { asset: string; expiries: Expiry[] }[]
  try {
    listed = await Promise.all((await listAssets()).map(async asset => ({ asset, expiries: await readAsset(asset).then(read => read.expiries, () => []) })))
  } catch (error) {
    return { error: message(error) }
  }
  // No date is listed for every asset, so the cover opens on the one most assets share, at least a week out.
  const dates = new Map<string, Expiry & { assets: number }>()
  for (const { expiries } of listed) for (const expiry of expiries) dates.set(expiry.date, { ...expiry, assets: (dates.get(expiry.date)?.assets ?? 0) + 1 })
  const choices = [...dates.values()].sort((a, b) => a.at - b.at)
  const far = choices.filter(item => item.at - Date.now() / 1000 >= WEEK)
  const expiry = dates.get(wanted ?? '') ?? (far.length ? far : choices).reduce<typeof choices[number] | undefined>((best, item) => best && best.assets >= item.assets ? best : item, undefined)
  if (!expiry) return { error: 'Derive lists no option markets right now.' }

  const cards = await Promise.all(listed.filter(item => item.expiries.some(each => each.date === expiry.date)).map(async ({ asset }) => {
    try {
      const chain = parseChain(await readTickers(asset, expiry), expiry.at), implied = impliedDistribution(chain)
      return { asset, implied, smooth: !!fitShares(implied.ranges, implied.shares), spot: chain.spot || undefined }
    } catch (error) {
      return { asset, error: message(error) }
    }
  }))
  // The most orderly books lead: those a smooth curve fits, best quoted first. Unreadable ones go last.
  cards.sort((a, b) => !a.implied || !b.implied ? Number(!a.implied) - Number(!b.implied) : Number(b.smooth) - Number(a.smooth) || byOrderliness(a.implied, b.implied))
  return { choices, expiry, cards, absent: listed.filter(item => !item.expiries.some(each => each.date === expiry.date)) }
}


/** One date, and every asset's odds for it. Read once on the server: the cover holds no sockets. */
export async function Cover({ wanted }: { wanted?: string }) {
  const { choices, expiry, cards, absent, error } = await load(wanted)
  if (!expiry) return <p className="error" role="alert">{error}</p>
  return <>
    <h2 className="cover-date">On{' '}
      <Pick key={expiry.date} label="Date" value={expiry.date} options={choices.map(item => ({ value: item.date, text: fullDay.format(item.at * 1000), href: `/?expiry=${item.date}` }))} />
    </h2>
    <ul className="cover-grid">
      {cards.map(card => <li key={card.asset}>
        <Link className="cover-card" href={`/?asset=${card.asset}&expiry=${expiry.date}`}>
          <span className="cover-card-head"><b>{card.asset}</b>{card.spot !== undefined && <span>Now {formatPrice(card.spot)}</span>}</span>
          {card.implied ? <MiniChart id={`mini-${card.asset}`} ranges={card.implied.ranges} shares={card.implied.shares} now={card.spot} /> : <span className="cover-card-error">{card.error}</span>}
        </Link>
      </li>)}
    </ul>
    {absent.length > 0 && <p className="cover-absent">No options that day:{' '}
      {absent.map((item, index) => <span key={item.asset}>{index ? ', ' : ''}<Link href={`/?asset=${item.asset}`}>{item.asset}</Link></span>)}
    </p>}
  </>
}
