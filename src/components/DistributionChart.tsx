'use client'

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Coefficients } from '@/domain/distribution'
import { costNow, prepare, restLimit, SLIPPAGE, targetAtStrikes, volAtPrice, type BookOption, type Prepared, type Refusal, type Specs } from '@/domain/orders'
import { binForOutcome, fitShares, formatPrice, lean, middleSlope, movedShareAtOrAbove, peak as sharpened, tilt, priceCurve, rangeEdges, reshape, shareAtOrAbove, smoothShareAtOrAbove, type RangeBin } from '@/domain/ranges'

import { Trade } from './Trade'

const LEFT = 8, RIGHT = 8, TOP = 24, BOTTOM = 51
/** The plot runs past the outermost strikes to where the curve leaves this much chance, at most this share of the strike span. */
const TAIL_CHANCE = .005, TAIL_REACH = .25

/** Metalog's PositionChart over prices: the market's share per range, a curve fitted through it, and the user's own curve. */
type Props = {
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
  /** The live book and the asset's trading rules, for preparing orders. */
  book?: readonly BookOption[]
  specs?: Specs
  /** Shares per range if these options' best bids stood at these vols. */
  reprice?: (bids: Record<string, number>) => number[] | null
  /** The expiry's forward price and the years left to it. */
  forward?: number
  years?: number
}

/**
 * While a hand is reshaping the curve, the market under it is held as it was when the gesture began: a tick would
 * rescale the frame and move the curve by itself. The live picture returns when the hand lets go.
 */
export function DistributionChart(props: Props) {
  const [held, setHeld] = useState<Pick<Props, 'ranges' | 'shares' | 'now' | 'band'> | null>(null)
  return <Chart {...props} {...held} onShaping={on => setHeld(on ? { ranges: props.ranges, shares: props.shares, now: props.now, band: props.band } : null)} />
}

function Chart({ ranges, shares, now, band, mine, onMine, book, specs, reprice, forward, years, onShaping }: Props & { onShaping: (on: boolean) => void }) {
  const drag = useRef<{ x: number; y: number; width: number; moved: boolean; armed: boolean; timer?: ReturnType<typeof setTimeout>; from: Coefficients; median: number; grab: 'body' | 'left' | 'right'; at: number } | null>(null)
  // A finger must rest on the chart for a moment before it shapes the curve, so a swipe still scrolls the page.
  const HOLD_MS = 180
  const [held, setHeld] = useState(false)
  // True while a drag or pinch is reshaping the curve: the trade below waits for the hand to let go.
  const [shaping, setShaping] = useState(false)
  const release = () => { clearTimeout(drag.current?.timer); drag.current = null; setHeld(false); if (shaping) { setShaping(false); onShaping(false) } }
  // Two fingers pinch the curve narrower or spread it wider, by how far apart they are against where they started.
  const fingers = useRef(new Map<number, { x: number; y: number }>())
  const pinch = useRef<{ apart: number; from: Coefficients; upright: boolean } | null>(null)
  const upright = () => { const [a, b] = [...fingers.current.values()]; return !!a && !!b && Math.abs(a.y - b.y) > Math.abs(a.x - b.x) }
  const apart = () => { const [a, b] = [...fingers.current.values()]; return a && b ? Math.max(24, Math.hypot(a.x - b.x, a.y - b.y)) : 0 }
  const lift = (event: { pointerId: number }) => { fingers.current.delete(event.pointerId); pinch.current = null; release() }
  // What the wheel listener below reshapes: it is attached once, so it reads the latest shape from here.
  const reshaping = useRef<{ shape: Coefficients | null; move?: (from: Coefficients, times: number, spread: number) => void }>({ shape: null })
  useEffect(() => {
    const chart = element.current
    // Once the hold has registered, the page must not scroll under the finger. React's own touch listeners cannot stop it.
    const stay = (event: TouchEvent) => { if ((drag.current?.armed || pinch.current) && event.cancelable) event.preventDefault() }
    // A trackpad pinch arrives as a wheel event with the control key set. Without this the browser zooms the page.
    const squeeze = (event: WheelEvent) => {
      const { shape, move } = reshaping.current
      if (!event.ctrlKey || !shape || !move) return
      event.preventDefault()
      move(shape, 1, Math.exp(Math.max(-.5, Math.min(.5, -event.deltaY * .01))))
    }
    chart?.addEventListener('touchmove', stay, { passive: false })
    chart?.addEventListener('wheel', squeeze, { passive: false })
    return () => { chart?.removeEventListener('touchmove', stay); chart?.removeEventListener('wheel', squeeze) }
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
  const [mode, setMode] = useState<'take' | 'rest'>('take')
  // The trade is a quote, held still while the book ticks under it: it is prepared again when the shape, the amount
  // or the mode changes, every ten seconds, or when the user asks. Live prices show beside the button, not in the orders.
  const [asked, setAsked] = useState(0)
  // Left alone, the quote is prepared again every ten seconds, counted from the user's last change.
  const editing = mine != null
  useEffect(() => {
    if (!editing) return
    const again = setInterval(() => setAsked(count => count + 1), 10_000)
    return () => clearInterval(again)
  }, [editing, mine, amount, mode])
  const key = mine && market && own?.shares && book && specs && now ? `${mine.join()}|${amount}|${mode}|${asked}` : ''
  const [trade, setTrade] = useState<{ key: string; prepared: Prepared | Refusal; after: number[] | null } | null>(null)
  if ((trade?.key ?? '') !== key && !(shaping && trade)) {
    if (!key || !mine || !market || !own?.shares || !book || !specs || !now) setTrade(null)
    else {
      const user = priceCurve(mine)
      // A Take is sized a little under the amount, so the book can move against it before the press and still fit.
      const prepared = prepare({ knots: targetAtStrikes(ranges, shares, own.shares), book, specs, spot: now, amount: Number(amount) / (mode === 'take' ? 1 + SLIPPAGE : 1), mode, limit: option => restLimit(option, user, market, specs.tick) })
      // Resting buys become the best bids, which is how they move the shape everyone sees. If any bid's vol cannot be
      // found, the moved shape is withheld.
      const bids = mode === 'rest' && 'legs' in prepared && forward && years ? prepared.legs.map(leg => [leg.option.name, volAtPrice(leg.option, leg.price, forward, years)] as const) : []
      const after = bids.length && bids.every(([, vol]) => vol > 0) ? reprice?.(Object.fromEntries(bids)) ?? null : null
      setTrade({ key, prepared, after })
    }
  }
  const live = trade && 'legs' in trade.prepared && mode === 'take' && book && specs && now ? costNow(trade.prepared.legs, book, specs, now) : undefined
  // The user's shape starts as the market's: the first drag or arrow key makes it theirs, with nothing to switch on.
  const shape = onMine ? mine ?? fit : null
  // Every gesture reshapes through here. The shape may be a third as wide as the market's or four times as wide, no
  // further: it stops there like a wall, so it never outgrows the chart or flattens out of sight.
  const NARROWEST = 1 / 3, WIDEST = 4
  const move = (from: Coefficients, times: number, spread: number) => {
    const now = fit && fit[1] > 0 ? from[1] / fit[1] : null
    onMine?.(reshape(from, times, now ? Math.min(WIDEST / now, Math.max(NARROWEST / now, spread)) : spread))
  }
  // The middle may stand a fifth as tall as the market's or five times as tall.
  const sharpen = (from: Coefficients, times: number) => {
    const tall = fit ? middleSlope(fit) / middleSlope(from) : null
    return sharpened(from, tall ? Math.min(5 / tall, Math.max(.2 / tall, times)) : times)
  }
  useEffect(() => { reshaping.current = { shape, move } })
  // The frame grows to hold the user's curve whole, so its peak is never cut off at the top.
  const peak = Math.max(marketPeak, ...bands.map(item => item.highest), ...(own ? own.line.map(bucket => bucket.density) : []))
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
          if (event.pointerType === 'touch') {
            fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
            if (fingers.current.size === 2 && shape) { release(); pinch.current = { apart: apart(), from: shape, upright: upright() }; setShaping(true); onShaping(true); return }
          }
          selectAt(event.clientX)
          if (!shape || event.button !== 0) return
          const touch = event.pointerType === 'touch'
          // Where the curve is grabbed decides what moves: its middle moves the whole shape, an outer fifth pulls that tail alone.
          const bounds = event.currentTarget.getBoundingClientRect()
          const at = clamp(low + ((event.clientX - bounds.left) / bounds.width * width - plotLeft) / plotWidth * span)
          const below = priceCurve(shape).cdf(at)
          const grab = below < .2 ? 'left' as const : below > .8 ? 'right' as const : 'body' as const
          const start = { x: event.clientX, y: event.clientY, grab, at, width: event.currentTarget.getBoundingClientRect().width, moved: false, armed: !touch,
            timer: touch ? setTimeout(() => { start.armed = true; setHeld(true); navigator.vibrate?.(8) }, HOLD_MS) : undefined, from: shape, median: priceCurve(shape).quantile(.5) }
          drag.current = start
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={event => {
          if (fingers.current.has(event.pointerId)) fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
          if (pinch.current) {
            // Fingers side by side squeeze the width; one above the other stretch the middle taller or press it flat.
            const by = apart() / pinch.current.apart
            if (!pinch.current.upright) move(pinch.current.from, 1, by)
            else onMine?.(sharpen(pinch.current.from, by))
            return
          }
          const start = drag.current
          if (!start) return selectAt(event.clientX)
          // A finger that moves before the hold registers is scrolling or pointing, not shaping.
          if (!start.armed) { if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) release(); return }
          // As in Metalog, a press that barely moves is a tap, not a drag.
          // The drag is measured from where it becomes one, so the curve starts moving from rest, not with a hop.
          if (!start.moved) {
            if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) return
            start.moved = true; start.x = event.clientX; start.y = event.clientY
            setShaping(true); onShaping(true)
            return
          }
          // Sideways moves the curve by the same distance on the price axis. Its peak follows the pointer: up makes it
          // taller and narrower, down flatter and wider.
          const moved = (event.clientX - start.x) / start.width * width / plotWidth * span
          const grab = start.grab
          if (grab !== 'body') {
            // A tail follows the pointer both ways: sideways it reaches further or pulls in, and lifted it draws the
            // centre toward itself with the far side held still, pressed down it sends the centre back. Small
            // vertical wobble is ignored.
            const lift = event.clientY - start.y, rise = Math.sign(lift) * Math.max(0, Math.abs(lift) - 12)
            // The centre travels as far on the price axis as the pointer rises on screen. A shape that would not be
            // valid is not drawn: the curve waits where it was until the pointer comes back into reach.
            const toward = (grab === 'left' ? rise : -rise) / start.width * width / plotWidth * span / start.median
            const pulled = lean(start.from, grab, Math.max(.2, 1 + moved / start.at))
            const next = pulled && tilt(pulled, grab, Math.max(.5, 1 + toward))
            // Pressing a tail down narrows the curve, and it stops at the same narrowest width as every other gesture.
            if (next && !(fit && next[1] < NARROWEST * fit[1] && next[1] < start.from[1])) onMine?.(next)
            return
          }
          // With Shift held, up and down sharpen or flatten the middle instead of narrowing or widening the whole shape.
          if (event.shiftKey) { onMine?.(sharpen(start.from, Math.exp((start.y - event.clientY) / 140))); return }
          move(start.from, Math.max(.05, 1 + moved / start.median), Math.exp(Math.max(-2, Math.min(2, (event.clientY - start.y) / 140))))
        }}
        onPointerUp={lift} onPointerCancel={lift} onLostPointerCapture={lift}
        onKeyDown={event => {
          // Metalog's keys while a shape is drawn: arrows move it, Shift or up and down change its spread.
          if (shape && onMine && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
            event.preventDefault()
            const up = ['ArrowUp', 'ArrowRight'].includes(event.key)
            const wider = event.key === 'ArrowDown' || event.key === 'ArrowRight'
            return event.shiftKey || ['ArrowUp', 'ArrowDown'].includes(event.key) ? move(shape, 1, wider ? 1.05 : 1 / 1.05) : move(shape, up ? 1.015 : 1 / 1.015, 1)
          }
          if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
          event.preventDefault()
          const step = event.key === 'ArrowLeft' ? -1 : 1
          setEdgeAt(curve ? ask(edge + span * .015 * step) : edges[Math.min(edges.length - 1, Math.max(0, edges.indexOf(edge) + step))])
        }}>
        <desc id={descriptionId}>Bars show the chance of each price range divided by its width; the line is a smooth curve through them. The dashed bars at either end are the tails beyond the listed strikes. Point at a price to ask the chance of ending at or above it.{shape ? ' Drag to draw your own shape: sideways to move it, up to make it taller and narrower, down to make it flatter and wider. Drag one of its tails sideways to pull that tail alone, or lift it to draw the centre toward that side. Pinch with one finger above the other, or hold Shift and drag up or down, to sharpen or flatten the middle. Pinch to narrow it or spread to widen it. The left and right arrows move it; up and down do the same as dragging.' : ' The arrow keys move the price asked.'}</desc>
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
        {trade?.after && <path className="chart-after" pointerEvents="none" d={bars.filter(bar => !bar.tail).map((bar, index) => {
          const level = y(Math.min(peak, trade.after![ranges.indexOf(bar.range)] / (bar.to - bar.from)))
          return `${index ? 'L' : 'M'}${x(bar.from)},${level} L${x(bar.to)},${level}`
        }).join(' ')} />}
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
      {trade?.after && <span className="distribution-after">Market with your orders</span>}
      {own && <span className="distribution-mine">You{onMine && <button type="button" onClick={() => onMine(null)}>Reset</button>}</span>}
      {/* A tail with no curve to shape it has no bar, so its share is stated here instead of dropped. */}
      {ranges.filter(range => (range.lower === null || range.upper === null) && !bars.some(bar => bar.range === range))
        .map(range => <span key={range.tierId}>{describe(range)}</span>)}
    </div>
    {onMine && (fit || mine) && <div className="chart-tools">
      {shape && !mine && <span className="hint"><span className="touch-only">Hold and drag</span><span className="mouse-only">Drag</span> the chart to draw your own shape.</span>}
      {own?.widest && Math.abs(own.widest.mine - own.widest.market) >= .005 && <span aria-live="polite">Biggest difference: {own.widest.range.label}. Market {percent(own.widest.market)}, you {percent(own.widest.mine)}.</span>}
    </div>}
    {mine && onMine && trade && <Trade prepared={trade.prepared} live={live} onRequote={() => setAsked(asked + 1)} amount={amount} onAmount={setAmount} mode={mode} onMode={setMode}
      tick={specs?.tick ?? .01} x={x} width={width} left={LEFT} right={RIGHT} low={low} high={high} now={now} />}
    <div className="distribution-selection" role="status" aria-label="Selected range">{selected ? describe(selected.range) : ''}</div>
  </>
}
