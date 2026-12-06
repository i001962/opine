'use client'

import { TRADING } from '@/lib/derive-wire'
import { Execute } from './Execute'
import { useId, useState } from 'react'
import { Pick } from './Pick'
import { partOf, SLIPPAGE, type Prepared, type Refusal } from '@/domain/orders'
import { formatPrice } from '@/domain/ranges'

const dollars = (value: number) => `${value < 0 ? '-' : ''}$${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const round = (value: number) => `${value < 0 ? '-' : ''}$${Math.round(Math.abs(value)).toLocaleString('en-US')}`
const REFUSALS: Record<Refusal['refused'], string> = {
  small: 'Too small to trade here. Try a larger amount.',
  unpriced: 'The book has no prices to build this trade right now.',
  agrees: 'Your shape matches the market, so there is nothing to trade.',
  'needs-selling': 'This view needs options sold, so it can only be taken now.',
}

/**
 * The trade behind a drawn shape: the amount, take or rest, what the prepared orders win or lose at each price, the
 * orders themselves, and the button that would send them. Drawn on the chart's own price axis.
 */
export function Trade({ probe, onProbe: setProbe, chance, prepared, live, onRequote, amount, onAmount, mode, onMode, tick, x, width, left, right, low, high, now, changing, snapshot, onTraded }: {
  /** The price pointed at, shared with the chart above so both read the same place. */
  probe: number | null
  onProbe: (price: number | null) => void
  /** How likely the profitable prices are. */
  chance?: { market: string; mine?: string }
  /** The person already holds a position here: the orders are the difference, and the numbers are the whole position's. */
  changing?: boolean
  snapshot?: Record<string, number>
  onTraded?: () => void
  /** Null until a shape has been drawn: the form is there from the start, with nothing to send yet. */
  prepared: Prepared | Refusal | null
  /** Take: what the held orders would cost on the book this second; null when the book cannot fill them. */
  live?: number | null
  onRequote: () => void
  amount: string
  onAmount: (amount: string) => void
  mode: 'take' | 'rest'
  onMode: (mode: 'take' | 'rest') => void
  /** The option's price step, which sets how many decimals a limit price needs. */
  tick: number
  /** The chart's price scale and frame. */
  x: (price: number) => number
  width: number
  left: number
  right: number
  low: number
  high: number
  now?: number
}) {
  const clip = `pnl${useId().replace(/\W/g, '')}`
  const [pressed, setPressed] = useState(false)
  // A sign-in, deposit or order under way keeps its button in place even if the quote goes stale meanwhile.
  const [engaged, setEngaged] = useState(false)
  const ready = prepared && 'legs' in prepared ? prepared : null
  const point = (event: React.PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const across = ((event.clientX - bounds.left) / bounds.width * width - left) / (width - left - right)
    setProbe(low + Math.min(1, Math.max(0, across)) * (high - low))
  }
  // The order pointed at in the list: its own line is drawn on the profit drawing.
  const [pointed, setPointed] = useState<string | null>(null)
  const part = ready?.legs.find(leg => leg.option.name === pointed)
  // A Take is sent with this ceiling on its total cost: the quote plus the allowed slip. The loss cannot pass it.
  const limit = ready ? ready.cost + (ready.slip ?? ready.cost * SLIPPAGE) : 0
  const slip = mode === 'take' ? limit - (ready?.cost ?? 0) : 0
  return <section className="trade" aria-label="Your trade">
    <div className="trade-row trade-setup">
      <span className="trade-mode"><Pick label="How to trade" value={mode} onPick={next => { setPressed(false); onMode(next as 'take' | 'rest') }}
        options={changing ? [{ value: 'take', text: 'Take' }] : [{ value: 'take', text: 'Take' }, { value: 'rest', text: 'Rest' }]} /></span>
      <label><span className="trade-amount">$<input aria-label="Amount in dollars" type="number" inputMode="decimal" min="1" step="1" value={amount} style={{ width: `${Math.max(2, amount.length) + .4}ch` }} onChange={event => { setPressed(false); onAmount(event.target.value) }} /></span></label>
      <span>{mode === 'take' ? 'now' : 'on the book'}</span>
      <span className="hint">{mode === 'take' ? 'Fills at the book\'s prices when you press, within your limit.' : 'Posts your own prices. You pay if someone sells to you.'}</span>
    </div>
    {!prepared && <>
      <div className="trade-view">
        <dl className="trade-stats">
          <div><dt>Max loss</dt><dd className="loss">{round(Math.max(0, Number(amount) || 0))}</dd></div>
          <div><dt>Max profit</dt><dd className="trade-unknown">?</dd></div>
        </dl>
        <svg className="trade-chart" viewBox={`0 0 ${width} 150`} aria-hidden="true"><line className="trade-zero" x1={left} x2={width - right} y1="100" y2="100" /></svg>
        <p className="trade-where">Draw your shape to see where you profit</p>
      </div>
      <div className="trade-row trade-idle"><button type="button" disabled>{mode === 'take' ? 'Take now' : 'Post resting orders'}</button></div>
    </>}
    {prepared && !ready && <p className="trade-refused" role="status">{REFUSALS[(prepared as Refusal).refused]} <button type="button" className="quiet" onClick={onRequote}>Try again</button></p>}
    {ready && (() => {
      // Straight between strikes, so these prices are every corner of the line.
      const prices = [low, ...new Set((ready.strikes ?? ready.legs.map(leg => leg.option.strike)).filter(strike => strike > low && strike < high).sort((a, b) => a - b)), high]
      const values = prices.map(ready.pnl)
      const PANEL = 150, top = 12, bottom = PANEL - 12
      // A long shot's profit is cut off at eight times the cost, so the loss stays visible.
      const ceiling = Math.max(1, Math.min(Math.max(...values), Math.max(ready.cost, ready.maxLoss) * 8)), floor = Math.min(0, ...values)
      const y = (value: number) => Math.round((top + (ceiling - Math.min(ceiling, value)) / (ceiling - floor) * (bottom - top)) * 100) / 100
      // One order's bend: its line with what it costs or pays up front left out, so it sits on zero where the option is worth nothing.
      const whole = part && partOf(part), side = part && (part.option.type === 'C' ? 'above' : 'below')
      const bend = whole && ((price: number) => whole(price) - whole(part.option.strike))
      // Drawn smaller when it would leave the drawing: the sentence gives its size, the line its place and direction.
      const far = bend ? bend(part.option.type === 'C' ? high : low) : 0
      const fit = Math.min(1, (far > 0 ? ceiling : -floor) * .9 / Math.abs(far || 1))
      const own = bend && ((price: number) => bend(price) * fit)
      const partLine = own && [low, part.option.strike, high].filter(price => price >= low && price <= high)
        .map(price => `${x(price)},${top + (ceiling - own(price)) / (ceiling - floor) * (bottom - top)}`).join(' ')
      const line = prices.map((price, index) => `${x(price)},${y(values[index])}`).join(' ')
      const area = `${x(low)},${y(0)} ${line} ${x(high)},${y(0)}`
      const regions = ready.regions.map(region => region.from === null ? `below ${formatPrice(region.to!)}` : region.to === null ? `above ${formatPrice(region.from)}`
        : `${formatPrice(region.from)} to ${formatPrice(region.to)}`).join(', ')
      // What is sent is exactly the prepared orders, as they stand when the button is pressed. Live price ticks must not restart a sign-in or a deposit under way.
      const sendingLegs = ready.legs.map(leg => ({ instrument: leg.option.name, side: leg.side, amount: leg.amount, price: leg.price }))
      const asset = ready.legs[0]?.option.name.split('-')[0] ?? ''
      const sells = ready.legs.filter(leg => leg.side === 'sell'), buys = ready.legs.length - sells.length
      return <>
        <div className="trade-view">
        <dl className="trade-stats">
          <div><dt>{mode === 'take' ? 'Max loss' : 'Max loss if all fill'}</dt><dd className="loss">{round(ready.maxLoss + slip)}</dd></div>
          <div><dt>Max profit</dt><dd className={ready.maxProfit < 0 ? 'loss' : 'profit'}>{Number.isFinite(ready.maxProfit) ? round(ready.maxProfit) : 'No limit'}</dd></div>
        </dl>
        <svg className="trade-chart" viewBox={`0 0 ${width} ${PANEL}`} role="img"
          onPointerDown={point} onPointerMove={point}
          // A finger leaves as soon as it lifts: its line stays where it was put, so the odds there can be read.
          onPointerLeave={event => { if (event.pointerType !== 'touch') setProbe(null) }}
          aria-label={`Profit or loss by price at expiry: lose up to ${round(ready.maxLoss)}, win ${Number.isFinite(ready.maxProfit) ? `up to ${round(ready.maxProfit)}` : 'without limit'}`}>
          <defs>
            <clipPath id={`${clip}a`}><rect x="0" y="0" width={width} height={y(0)} /></clipPath>
            <clipPath id={`${clip}c`}><rect x={left} y={top} width={width - left - right} height={bottom - top} /></clipPath>
            <clipPath id={`${clip}b`}><rect x="0" y={y(0)} width={width} height={PANEL - y(0)} /></clipPath>
            {/* The big chart's printed dots, twice the size because this drawing is shown at about half scale. */}
            {(['win', 'lose'] as const).map(tone => <pattern key={tone} id={`${clip}${tone}`} className={tone} width="14" height="14" patternUnits="userSpaceOnUse">
              <circle cx="4" cy="4" r="3.4" /><circle cx="11" cy="10" r="3" /><circle cx="10" cy="3" r="1.8" />
            </pattern>)}
          </defs>
          <polygon fill={`url(#${clip}win)`} points={area} clipPath={`url(#${clip}a)`} />
          <polygon fill={`url(#${clip}lose)`} points={area} clipPath={`url(#${clip}b)`} />
          <line className="trade-zero" x1={left} x2={width - right} y1={y(0)} y2={y(0)} />
          {now !== undefined && now > low && now < high && <line className="trade-now" x1={x(now)} x2={x(now)} y1={top} y2={bottom} />}
          <polyline className="trade-line" points={line} />
          {partLine && <polyline className="trade-part" points={partLine} clipPath={`url(#${clip}c)`} />}
          {probe !== null && <g className="trade-probe" pointerEvents="none">
            <line x1={x(probe)} x2={x(probe)} y1={top} y2={bottom} />
            <circle cx={x(probe)} cy={y(ready.pnl(probe))} r="7" />
          </g>}
          <text x={left + 6} y={top + 20}>{round(ceiling)}{ceiling < Math.max(...values) || !Number.isFinite(ready.maxProfit) ? ' or more' : ''}</text>
          <text x={left + 6} y={y(0) - 6}>$0</text>
          {/* The loss is stated above; its label is drawn only where it has room under the zero line. */}
          {bottom - y(0) > 28 && <text x={left + 6} y={bottom - 5}>{round(floor)}</text>}
        </svg>
        <p className="trade-where" aria-live="off">{probe === null ? <>Profit if it ends <b>{regions || 'nowhere'}</b>{regions && chance && `: ${chance.market} by the market${chance.mine ? `, ${chance.mine} by you` : ''}`}</>
          : <>At {formatPrice(probe)} you {ready.pnl(probe) >= 0 ? 'make' : 'lose'} <b className={ready.pnl(probe) >= 0 ? 'profit' : 'loss'}>{round(Math.abs(ready.pnl(probe)))}</b></>}</p>
        </div>
        {ready.legs.length === 0 ? <div className="trade-row trade-idle"><button type="button" disabled>Change now</button></div> : <>
        <details className="trade-orders">
          <summary>{ready.legs.length} order{ready.legs.length === 1 ? '' : 's'}, {dollars(ready.fees)} in fees</summary>
          <p className="hint">{!part ? 'Point at an order to see its part.' : part.side === 'buy'
            ? <>Makes <b>{dollars(part.amount)}</b> per $1 {side} {formatPrice(part.option.strike)}. Costs {dollars(part.amount * part.price)}.</>
            : <>Loses <b>{dollars(part.amount)}</b> per $1 {side} {formatPrice(part.option.strike)}. Pays you {dollars(part.amount * part.price)} now.</>}</p>
          <table>
            <thead><tr><th scope="col">Side</th><th scope="col">Option</th><th scope="col">Amount</th><th scope="col">Price</th></tr></thead>
            <tbody>{ready.legs.map(leg => <tr key={leg.option.name} tabIndex={0} aria-current={pointed === leg.option.name || undefined}
              onPointerMove={() => setPointed(leg.option.name)} onPointerLeave={event => event.pointerType === 'mouse' && setPointed(null)}
              onFocus={() => setPointed(leg.option.name)} onBlur={() => setPointed(null)}>
              <td className={leg.side}>{leg.side === 'buy' ? 'Buy' : 'Sell'}</td>
              <td>{formatPrice(leg.option.strike)} {leg.option.type === 'C' ? 'call' : 'put'}</td>
              <td>{leg.amount}{leg.thin && <small>More than the book shows</small>}</td>
              <td>${leg.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: Math.max(2, Math.ceil(-Math.log10(tick))) })}</td>
            </tr>)}</tbody>
          </table>
          <p className="hint trade-sum">{changing ? 'Together these orders turn your position into the line above.' : <>
            {buys === 1 ? 'The buy pays' : `The ${buys} buys pay`} where you see more chance than the market.{' '}
            {sells.length > 0 && <>{sells.length === 1 ? 'The sell brings' : `The ${sells.length} sells bring`} in {dollars(sells.reduce((sum, leg) => sum + leg.amount * leg.price, 0))} now by giving up profit where you see less.{' '}</>}
            Together: profit if it ends {regions}, and never lose more than {round(ready.maxLoss + slip)}.
          </>}</p>
        </details>
        {mode === 'rest' ? <div className="trade-row">
          {TRADING ? <Execute key={mode} label={`Post ${ready.legs.length} resting order${ready.legs.length === 1 ? '' : 's'}`} asset={asset} mode="rest" legs={sendingLegs} needs={ready.maxLoss} ceiling={ready.maxLoss} tick={tick} /> : <>
            <button type="button" onClick={() => setPressed(true)}>Post {ready.legs.length} resting order{ready.legs.length === 1 ? '' : 's'}</button>
            {pressed && <span role="status">Trading is not connected yet. Nothing was sent.</span>}
          </>}
        </div> : engaged || (live != null && live <= limit) ? <div className="trade-row">
          {/* One price: what these orders cost this second. The line under it is the promise that goes with it. */}
          {TRADING ? <Execute key={mode} label={!changing ? `Take now for ${dollars(live ?? ready.cost)}` : (live ?? ready.cost) >= 0 ? `Change now for ${dollars(live ?? ready.cost)}` : `Change now and get ${dollars(-(live ?? ready.cost))}`}
            asset={asset} mode="take" legs={sendingLegs} needs={Math.max(0, limit)} ceiling={limit} tick={tick} onEngaged={setEngaged} snapshot={changing ? snapshot : undefined} onDone={onTraded}
            note={<span className="trade-live">The price moves with the market. {limit >= 0 ? <>You never pay more than <b>{dollars(limit)}</b>.</> : <>You never get less than <b>{dollars(-limit)}</b>.</>}</span>} /> : <>
            <button type="button" onClick={() => setPressed(true)}>Take now for {dollars(live ?? ready.cost)}</button>
            <span className="trade-live" role={pressed ? 'status' : undefined}>{pressed ? 'Trading is not connected yet. Nothing was sent.' : <>The price moves with the market. You never pay more than <b>{dollars(limit)}</b>.</>}</span>
          </>}
        </div> : <div className="trade-row">
          <button type="button" className="quiet" onClick={() => { setPressed(false); onRequote() }}>Update prices</button>
          <span role="status">{live == null ? 'The book has thinned out under these orders.' : `The book moved past your ${dollars(limit)} limit.`}</span>
        </div>}
        </>}
      </>
    })()}
  </section>
}
