'use client'

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { bet, profitRegions } from '@/domain/bet'
import type { Coefficients } from '@/domain/distribution'
import { binForOutcome, fitShares, formatPrice, movedShareAtOrAbove, priceCurve, rangeEdges, reshape, shareAtOrAbove, smoothShareAtOrAbove, type RangeBin } from '@/domain/ranges'

const LEFT = 8, RIGHT = 8, TOP = 24, BOTTOM = 51
/** The plot runs past the outermost strikes to where the curve leaves this much chance, at most this share of the strike span. */
const TAIL_CHANCE = .005, TAIL_REACH = .25

/** Metalog's PositionChart over prices: the market's share per range, a curve fitted through it, and the user's own curve. */
export function DistributionChart({ ranges, shares, now, band, mine, onMine }: {
  ranges: RangeBin[]
  /** Probability per range. */
  shares: number[]
  /** The price now. */
  now?: number
  /** Shares per range for the narrowest and the widest shape the book's bids and asks allow. */
  band?: readonly [number[], number[]]
  /** The user's own shape, as metalog coefficients of log price. */
  mine?: Coefficients | null
  onMine?: (mine: Coefficients | null) => void
}) {
  const drag = useRef<{ x: number; y: number; width: number; moved: boolean; armed: boolean; timer?: ReturnType<typeof setTimeout>; from: Coefficients; median: number } | null>(null)
  // A finger must rest on the chart for a moment before it shapes the curve, so a swipe still scrolls the page.
  const HOLD_MS = 180
  const [held, setHeld] = useState(false)
  const release = () => { clearTimeout(drag.current?.timer); drag.current = null; setHeld(false) }
  useEffect(() => {
    const chart = element.current
    // Once the hold has registered, the page must not scroll under the finger. React's own touch listeners cannot stop it.
    const stay = (event: TouchEvent) => { if (drag.current?.armed && event.cancelable) event.preventDefault() }
    chart?.addEventListener('touchmove', stay, { passive: false })
    return () => chart?.removeEventListener('touchmove', stay)
  }, [])
  const element = useRef<SVGSVGElement>(null)
  const descriptionId = useId()
  const dots = `dots${useId().replace(/\W/g, '')}`
  const [width, setWidth] = useState(860)
  const HEIGHT = width < 700 ? 290 : 380
  const [selectedTier, setSelectedTier] = useState<number | null>(null)
  const [callout, setCallout] = useState(false)
  // One question instead of every bar: the chance the price ends at or above (or below) a value.
  const [edgeAt, setEdgeAt] = useState<number | null>(null)
  const [below, setBelow] = useState(false)
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(300, entry.contentRect.width)))
    if (element.current) observer.observe(element.current)
    return () => observer.disconnect()
  }, [])
  const { edges, fit, curve, low, high, bars, line, marketPeak } = useMemo(() => {
    const edges = rangeEdges(ranges), first = edges[0], last = edges[edges.length - 1]
    const fit = fitShares(ranges, shares), curve = fit && priceCurve(fit)
    // A price has no overflow bucket: its tails run on, down to zero and up without limit. With a curve the axis follows
    // them past the outermost strikes; without one the tails have no shape to draw and stay off the plot.
    const reach = (last - first) * TAIL_REACH
    // Snapped outward to a twentieth of the strike span, so the axis holds still while a live curve breathes.
    const step = (last - first) / 20
    const low = curve ? Math.max(0, first - reach, Math.floor(Math.min(first, curve.quantile(TAIL_CHANCE)) / step) * step) : first
    const high = curve ? Math.min(last + reach, Math.ceil(Math.max(last, curve.quantile(1 - TAIL_CHANCE)) / step) * step) : last
    // A tail bar spreads the part of the tail's exact share that the curve places on the plot.
    const bars = ranges.flatMap((range, index) => {
      const from = range.lower ?? low, to = range.upper ?? high
      if (!(to > from)) return []
      const whole = curve ? curve.cdf(range.upper ?? Infinity) - curve.cdf(range.lower ?? 0) : 0
      const shown = range.lower !== null && range.upper !== null ? 1 : whole > 0 ? (curve!.cdf(to) - curve!.cdf(from)) / whole : 0
      return [{ range, from, to, share: shares[index], density: shares[index] * shown / (to - from), tail: range.lower === null || range.upper === null }]
    })
    const line = !curve ? null : Array.from({ length: 300 }, (_, index) => {
      const lower = low + (high - low) * index / 300, upper = low + (high - low) * (index + 1) / 300
      return { lower, upper, density: (curve.cdf(upper) - curve.cdf(lower)) / (upper - lower) }
    })
    const marketPeak = Math.max(...bars.map(bar => bar.density), ...(line ?? []).map(bucket => bucket.density)) || 1
    return { edges, fit, curve, low, high, bars, line, marketPeak }
  }, [ranges, shares])
  const market = curve
  const own = useMemo(() => {
    if (!mine) return null
    const curve = priceCurve(mine)
    const line = Array.from({ length: 300 }, (_, index) => {
      const lower = low + (high - low) * index / 300, upper = low + (high - low) * (index + 1) / 300
      return { lower, upper, density: (curve.cdf(upper) - curve.cdf(lower)) / (upper - lower) }
    })
    // Without a market curve there is nothing to compare against, so the user's numbers are withheld, not guessed.
    if (!market) return { line }
    const above = (price: number | null, open: number) => price === null ? open : movedShareAtOrAbove(ranges, shares, market, curve, price)
    // The range where the user and the market differ most, to read the disagreement back.
    const gaps = ranges.map((range, index) => ({ range, market: shares[index], mine: above(range.lower, 1) - above(range.upper, 0) }))
    return { line, above, shares: gaps.map(gap => gap.mine), widest: gaps.reduce((best, gap) => Math.abs(gap.mine - gap.market) > Math.abs(best.mine - best.market) ? gap : best) }
  }, [mine, market, ranges, shares, low, high])
  // The band's reach on each bar that has both edges: the lowest and highest density the two shapes and the estimate give it.
  const bands = band ? bars.flatMap(bar => {
    if (bar.tail) return []
    const index = ranges.indexOf(bar.range), densities = [bar.density, ...band.map(side => side[index] / (bar.to - bar.from))]
    return [{ bar, lowest: Math.min(...densities), highest: Math.max(...densities) }]
  }) : []
  // How much the user puts behind their shape: the most they can lose.
  const [amount, setAmount] = useState('100')
  const pnl = own?.shares ? bet(shares, own.shares, Number(amount)) : null
  const money = (value: number) => `${value < 0 ? '-' : ''}$${Math.round(Math.abs(value)).toLocaleString('en-US')}`
  // The user's shape starts as the market's: the first drag or arrow key makes it theirs, with nothing to switch on.
  const shape = onMine ? mine ?? fit : null
  // The user's curve may stand up to twice as tall as the market before it runs off the top.
  const peak = Math.max(marketPeak, ...bands.map(item => item.highest), Math.min(marketPeak * 2, ...(own ? [Math.max(...own.line.map(bucket => bucket.density))] : [0])))
  const span = high - low
  const plotLeft = LEFT, plotWidth = width - LEFT - RIGHT, plotHeight = HEIGHT - TOP - BOTTOM
  const axis = HEIGHT - BOTTOM
  // Rounded so the server's markup and the browser's agree to the last digit.
  const round = (value: number) => Math.round(value * 100) / 100
  const x = (value: number) => round(plotLeft + (value - low) / span * plotWidth)
  const y = (value: number) => round(axis - value / peak * plotHeight)
  const clamp = (value: number) => Math.min(high, Math.max(low, value))
  const percent = (share: number) => share > 0 && share < .01 ? '<1%' : share < 1 && share > .99 ? '>99%' : `${Math.round(share * 100)}%`
  const describe = (range: RangeBin) => `${range.label}: ${(shares[ranges.indexOf(range)] * 100).toFixed(1)}%`
  const selected = bars.find(bar => bar.range.tierId === selectedTier) ?? bars[Math.floor(bars.length / 2)]
  // Every bar edge is labeled; on narrow or many-range charts every nth, keeping the last edge.
  const LABEL_SPACE = 64
  const every = Math.max(1, Math.ceil(LABEL_SPACE / (plotWidth * (edges[edges.length - 1] - edges[0]) / span / Math.max(1, edges.length - 1))))
  const ticks = edges.filter((edge, index) => index === edges.length - 1
    || (index % every === 0 && Math.abs(x(edge) - x(edges[edges.length - 1])) >= LABEL_SPACE))
  const nearestEdge = (value: number) => edges.reduce((best, item) => Math.abs(item - value) < Math.abs(best - value) ? item : best, edges[0])
  // With the fitted curve any price has an answer; without it only the edges between ranges do.
  const ask = (value: number) => curve ? Number(clamp(value).toPrecision(4)) : nearestEdge(value)

  function selectAt(clientX: number) {
    const bounds = element.current?.getBoundingClientRect()
    if (!bounds || bounds.width <= 0) return
    const outcome = clamp(low + ((clientX - bounds.left) / bounds.width * width - plotLeft) / plotWidth * span)
    setEdgeAt(ask(outcome))
    setSelectedTier(binForOutcome(ranges, outcome).tierId)
    setCallout(true)
  }
  const steps = (path: { lower: number; upper: number; density: number }[]) =>
    path.map((bucket, index) => `${index ? 'L' : 'M'}${x(bucket.lower)},${y(Math.min(bucket.density, peak))} L${x(bucket.upper)},${y(Math.min(bucket.density, peak))}`).join(' ')

  // The asked price, defaulting to the price now.
  const edge = edgeAt ?? ask(now ?? (low + high) / 2)
  const above = curve ? smoothShareAtOrAbove(ranges, shares, curve.cdf, edge) : shareAtOrAbove(ranges, shares, edge)
  const answer = below ? 1 - above : above
  return <>
    <div className="chart-frame">
      <p className="chart-ask" aria-live="polite">
        <strong>{percent(answer)}</strong>
        <span>chance it ends <button type="button" onClick={() => setBelow(!below)}>{below ? 'below' : 'at or above'}</button> {formatPrice(edge)}</span>
        {own?.above && <span className="chart-ask-mine">You say <b>{percent(below ? 1 - own.above(edge, 1) : own.above(edge, 1))}</b></span>}
      </p>
      <svg ref={element} className="chart" data-editing={shape ? 'true' : undefined} data-held={held ? 'true' : undefined} viewBox={`0 0 ${width} ${HEIGHT}`} role="img" aria-label="Probability distribution of the price at expiry" tabIndex={0} aria-describedby={descriptionId}
        onPointerLeave={event => { if (event.pointerType === 'mouse') setCallout(false) }}
        onPointerDown={event => {
          selectAt(event.clientX)
          if (!shape || event.button !== 0) return
          const touch = event.pointerType === 'touch'
          const start = { x: event.clientX, y: event.clientY, width: event.currentTarget.getBoundingClientRect().width, moved: false, armed: !touch,
            timer: touch ? setTimeout(() => { start.armed = true; setHeld(true); navigator.vibrate?.(8) }, HOLD_MS) : undefined, from: shape, median: priceCurve(shape).quantile(.5) }
          drag.current = start
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={event => {
          const start = drag.current
          if (!start) return selectAt(event.clientX)
          // A finger that moves before the hold registers is scrolling or pointing, not shaping.
          if (!start.armed) { if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) release(); return }
          // As in Metalog, a press that barely moves is a tap, not a drag.
          if (!start.moved && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) return
          start.moved = true
          // Sideways moves the curve by the same distance on the price axis; up widens it, down narrows it.
          const moved = (event.clientX - start.x) / start.width * width / plotWidth * span
          onMine?.(reshape(start.from, Math.max(.05, 1 + moved / start.median), Math.exp(Math.max(-2, Math.min(2, (start.y - event.clientY) / 140)))))
        }}
        onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}
        onKeyDown={event => {
          // Metalog's keys while a shape is drawn: arrows move it, Shift or up and down change its spread.
          if (shape && onMine && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
            event.preventDefault()
            const up = ['ArrowUp', 'ArrowRight'].includes(event.key)
            return onMine(event.shiftKey || ['ArrowUp', 'ArrowDown'].includes(event.key) ? reshape(shape, 1, up ? 1.05 : 1 / 1.05) : reshape(shape, up ? 1.015 : 1 / 1.015, 1))
          }
          if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
          event.preventDefault()
          const step = event.key === 'ArrowLeft' ? -1 : 1
          setEdgeAt(curve ? ask(edge + span * .015 * step) : edges[Math.min(edges.length - 1, Math.max(0, edges.indexOf(edge) + step))])
        }}>
        <desc id={descriptionId}>Bars show the chance of each price range divided by its width; the line is a smooth curve through them. The dashed bars at either end are the tails beyond the listed strikes. Point at a price to ask the chance of ending at or above it.{shape ? ' Drag to draw your own shape: sideways to move it, up to widen, down to narrow. Arrow keys move it; Shift and arrow keys change its spread.' : ' The arrow keys move the price asked.'}</desc>
        <defs><pattern id={dots} width="7" height="7" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="1.7" className="dot-a" /><circle cx="5.5" cy="5" r="1.5" className="dot-b" /><circle cx="5" cy="1.5" r=".9" className="dot-c" />
        </pattern></defs>
        {bars.map(bar => {
          const left = x(bar.from), right = x(bar.to), top = y(bar.density), inset = right - left > 3 ? 1 : 0
          return <polygon key={bar.range.tierId} className={bar.tail ? 'chart-crowd-bar chart-tail' : 'chart-crowd-bar'} fill={`url(#${dots})`}
            data-selected={callout && selected?.range.tierId === bar.range.tierId}
            points={`${left + inset},${axis} ${left + inset},${top} ${right - inset},${top} ${right - inset},${axis}`}
            tabIndex={0} aria-label={describe(bar.range)} onFocus={() => { setSelectedTier(bar.range.tierId); setEdgeAt(ask(bar.range.lower ?? bar.to)); setCallout(true) }} />
        })}
        {bands.map(({ bar, lowest, highest }) => <rect key={bar.range.tierId} className="chart-band" pointerEvents="none"
          x={x(bar.from)} width={Math.max(0, round(x(bar.to) - x(bar.from)))} y={y(highest)} height={Math.max(1, round(y(lowest) - y(highest)))} />)}
        {/* The asked side is shaded and the price is named on the axis, so the line reads as the question. */}
        <g className="chart-edge" pointerEvents="none">
          <polygon points={`${x(edge)},${TOP} ${below ? LEFT : width - RIGHT},${TOP} ${below ? LEFT : width - RIGHT},${axis} ${x(edge)},${axis}`} />
          <line x1={x(edge)} x2={x(edge)} y1={axis} y2={TOP} />
          {!ticks.includes(edge) && <text x={x(edge)} y={HEIGHT - 28} textAnchor={x(edge) < 40 ? 'start' : x(edge) > width - 40 ? 'end' : 'middle'}>{formatPrice(edge)}</text>}
        </g>
        {now !== undefined && (() => {
          const at = x(clamp(now))
          const anchor = at < width * .15 ? 'start' : at > width * .85 ? 'end' : 'middle'
          return <g className="chart-now" pointerEvents="none">
            <line x1={at} x2={at} y1={axis} y2={TOP} />
            <text x={at} y={TOP - 8} textAnchor={anchor}>Now {formatPrice(now)}</text>
          </g>
        })()}
        {line && <path className="chart-crowd-curve" pointerEvents="none" d={steps(line)} />}
        {own && <path className="chart-mine-curve" pointerEvents="none" d={steps(own.line)} />}
        <line x1={LEFT} x2={width - RIGHT} y1={axis} y2={axis} className="chart-axis" />
        {ticks.filter(tick => tick === edge || Math.abs(x(tick) - x(edge)) > 56).map(tick => <text key={tick}
          x={x(tick)} y={HEIGHT - 28} textAnchor={x(tick) < 40 ? 'start' : x(tick) > width - 40 ? 'end' : 'middle'} className={tick === edge ? 'chart-tick-asked' : undefined}>
          {formatPrice(tick)}
        </text>)}
        <text x={plotLeft + plotWidth / 2} y={HEIGHT - 6} textAnchor="middle">Price at expiry (USD)</text>
      </svg>
      {callout && selected && <div className="chart-callout" aria-hidden="true" style={{
        left: `${Math.min(88, Math.max(12, (x(selected.from) + x(selected.to)) / 2 / width * 100))}%`,
        top: `${Math.max(0, y(selected.density) / HEIGHT * 100)}%`,
      }}>
        <strong>{selected.range.label}</strong>
        <span><b>{(selected.share * 100).toFixed(1)}%</b> chance</span>
      </div>}
    </div>
    <div className="distribution-legend">
      <span className="distribution-crowd">Market</span>
      {bars.some(bar => bar.tail) && <span className="distribution-tail">Past the last strike</span>}
      {bands.length > 0 && <span className="distribution-band">Bid to ask</span>}
      {own && <span className="distribution-mine">You{onMine && <button type="button" onClick={() => onMine(null)}>Reset</button>}</span>}
      {/* A tail with no curve to shape it has no bar, so its share is stated here instead of dropped. */}
      {ranges.filter(range => (range.lower === null || range.upper === null) && !bars.some(bar => bar.range === range))
        .map(range => <span key={range.tierId}>{describe(range)}</span>)}
    </div>
    {onMine && (fit || mine) && <div className="chart-tools">
      {shape && !mine && <span className="hint"><span className="touch-only">Hold and drag</span><span className="mouse-only">Drag</span> the chart to draw your own shape.</span>}
      {own?.widest && Math.abs(own.widest.mine - own.widest.market) >= .005 && <span aria-live="polite">Biggest difference: {own.widest.range.label}. Market {percent(own.widest.market)}, you {percent(own.widest.mine)}.</span>}
    </div>}
    {mine && onMine && <section className="bet" aria-label="Your trade">
      <div className="bet-row">
        <label>Back it with <span className="bet-amount">$<input type="number" inputMode="decimal" min="1" step="1" value={amount} onChange={event => setAmount(event.target.value)} /></span></label>
        {/* Trading is not connected yet. */}
        <button type="button" disabled>Execute</button>
      </div>
      {pnl && (() => {
        const most = Math.max(...pnl), stake = Number(amount)
        // Drawn on the chart's own price axis. A long shot's profit is cut off at eight times the stake so the loss stays visible.
        const PANEL = 150, top = 12, bottom = PANEL - 12, high = Math.min(most, stake * 8), low = -stake
        const at = (value: number) => round(top + (high - Math.min(high, value)) / (high - low) * (bottom - top))
        const steps = bars.map(bar => ({ bar, value: pnl[ranges.indexOf(bar.range)] }))
        return <>
          <dl className="bet-stats">
            <div><dt>Max loss</dt><dd className="loss">{money(stake)}</dd></div>
            <div><dt>Profit if it ends</dt><dd>{profitRegions(ranges, pnl)}</dd></div>
            <div><dt>Max profit</dt><dd className="profit">{money(most)}</dd></div>
          </dl>
          <svg className="bet-chart" viewBox={`0 0 ${width} ${PANEL}`} role="img" aria-label={`Profit or loss by price at expiry: lose up to ${money(stake)}, win up to ${money(most)}`}>
            {steps.map(({ bar, value }) => <rect key={bar.range.tierId} className={value > 0 ? 'profit' : 'loss'}
              x={x(bar.from)} width={Math.max(0, round(x(bar.to) - x(bar.from)))} y={Math.min(at(0), at(value))} height={Math.abs(at(value) - at(0))} />)}
            <line className="bet-zero" x1={LEFT} x2={width - RIGHT} y1={at(0)} y2={at(0)} />
            {now !== undefined && <line className="bet-now" x1={x(clamp(now))} x2={x(clamp(now))} y1={top} y2={bottom} />}
            <path className="bet-line" d={steps.map(({ bar, value }, index) => `${index ? 'L' : 'M'}${x(bar.from)},${at(value)} L${x(bar.to)},${at(value)}`).join(' ')} />
            <text x={LEFT + 4} y={top + 10}>{money(high)}{high < most ? ' or more' : ''}</text>
            <text x={LEFT + 4} y={at(0) - 4}>$0</text>
            <text x={LEFT + 4} y={bottom - 3}>{money(-stake)}</text>
          </svg>
          <p className="hint">Estimated at current market prices, before fees and spread.</p>
        </>
      })()}
    </section>}
    <div className="distribution-selection" role="status" aria-label="Selected range">{selected ? describe(selected.range) : ''}</div>
  </>
}
