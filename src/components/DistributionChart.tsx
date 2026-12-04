'use client'

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { binForOutcome, curveFromShares, formatPrice, rangeEdges, shareAtOrAbove, smoothShareAtOrAbove, type RangeBin } from '@/domain/ranges'

const LEFT = 8, RIGHT = 8, TOP = 24, BOTTOM = 51
/** The plot runs past the outermost strikes to where the curve leaves this much chance, at most this share of the strike span. */
const TAIL_CHANCE = .005, TAIL_REACH = .25

/** Metalog's PositionChart, showing one distribution: the market's share per range and a curve fitted through it. */
export function DistributionChart({ ranges, shares, now }: {
  ranges: RangeBin[]
  /** Probability per range. */
  shares: number[]
  /** The price now. */
  now?: number
}) {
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
  const { edges, curve, low, high, bars, line, peak } = useMemo(() => {
    const edges = rangeEdges(ranges), first = edges[0], last = edges[edges.length - 1]
    const curve = curveFromShares(ranges, shares)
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
    const line = curve && Array.from({ length: 300 }, (_, index) => {
      const lower = low + (high - low) * index / 300, upper = low + (high - low) * (index + 1) / 300
      return { lower, upper, density: (curve.cdf(upper) - curve.cdf(lower)) / (upper - lower) }
    })
    const peak = Math.max(...bars.map(bar => bar.density), ...(line ?? []).map(bucket => bucket.density)) || 1
    return { edges, curve, low, high, bars, line, peak }
  }, [ranges, shares])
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

  // The asked price, defaulting to the price now.
  const edge = edgeAt ?? ask(now ?? (low + high) / 2)
  const above = curve ? smoothShareAtOrAbove(ranges, shares, curve.cdf, edge) : shareAtOrAbove(ranges, shares, edge)
  const answer = below ? 1 - above : above
  return <>
    <div className="chart-frame">
      <p className="chart-ask" aria-live="polite">
        <strong>{percent(answer)}</strong>
        <span>chance it ends <button type="button" onClick={() => setBelow(!below)}>{below ? 'below' : 'at or above'}</button> {formatPrice(edge)}</span>
      </p>
      <svg ref={element} className="chart" viewBox={`0 0 ${width} ${HEIGHT}`} role="img" aria-label="Probability distribution of the price at expiry" tabIndex={0} aria-describedby={descriptionId}
        onPointerLeave={event => { if (event.pointerType === 'mouse') setCallout(false) }}
        onPointerDown={event => selectAt(event.clientX)}
        onPointerMove={event => selectAt(event.clientX)}
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
          event.preventDefault()
          const step = event.key === 'ArrowLeft' ? -1 : 1
          setEdgeAt(curve ? ask(edge + span * .015 * step) : edges[Math.min(edges.length - 1, Math.max(0, edges.indexOf(edge) + step))])
        }}>
        <desc id={descriptionId}>Bars show the chance of each price range divided by its width; the line is a smooth curve through them. The dashed bars at either end are the tails beyond the listed strikes. Point at a price, or use the arrow keys, to ask the chance of ending at or above it.</desc>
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
        {line && <path className="chart-crowd-curve" pointerEvents="none"
          d={line.map((bucket, index) => `${index ? 'L' : 'M'}${x(bucket.lower)},${y(bucket.density)} L${x(bucket.upper)},${y(bucket.density)}`).join(' ')} />}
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
      <span className="distribution-crowd">Market, per price range</span>
      {bars.some(bar => bar.tail) && <span className="distribution-tail">Beyond the listed strikes</span>}
      {curve && <span className="distribution-crowd-curve">Market curve</span>}
      {/* A tail with no curve to shape it has no bar, so its share is stated here instead of dropped. */}
      {ranges.filter(range => (range.lower === null || range.upper === null) && !bars.some(bar => bar.range === range))
        .map(range => <span key={range.tierId}>{describe(range)}</span>)}
    </div>
    <div className="distribution-selection" role="status" aria-label="Selected range">{selected ? describe(selected.range) : ''}</div>
  </>
}
