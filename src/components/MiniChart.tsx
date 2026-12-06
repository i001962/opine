'use client'

import { useState } from 'react'
import { chanceEitherSide, formatPrice, plotOf, type RangeBin } from '@/domain/ranges'

const WIDTH = 320, HEIGHT = 150, TOP = 18, AXIS = 126

/** The market's shape at a glance: the big chart's bars and curve, small. Under the pointer it reads the chance of ending either side of that price. */
export function MiniChart({ id, ranges, shares, now, priced, frame }: { id: string; ranges: readonly RangeBin[]; shares: readonly number[]; now?: number; /** Print the price now above its line. */ priced?: boolean; /** A price axis shared with the charts beside it. */ frame?: { low: number; high: number } }) {
  const { low, high, bars, line, curve, marketPeak } = plotOf(ranges, shares, frame)
  const [probe, setProbe] = useState<number | null>(null)
  const sides = probe !== null && curve ? chanceEitherSide(ranges, shares, curve, probe) : null
  const x = (value: number) => Math.round((value - low) / (high - low) * WIDTH * 10) / 10
  const y = (density: number) => Math.round((AXIS - Math.min(density, marketPeak) / marketPeak * (AXIS - TOP)) * 10) / 10
  return <svg className="mini" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} aria-hidden="true"
    onPointerMove={event => { const bounds = event.currentTarget.getBoundingClientRect(); setProbe(low + Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)) * (high - low)) }}
    onPointerLeave={() => setProbe(null)}>
    <defs><pattern id={id} width="7" height="7" patternUnits="userSpaceOnUse">
      <circle cx="2" cy="2" r="1.7" className="dot-a" /><circle cx="5.5" cy="5" r="1.5" className="dot-b" /><circle cx="5" cy="1.5" r=".9" className="dot-c" />
    </pattern></defs>
    {bars.map(bar => <polygon key={bar.range.tierId} className={bar.tail ? 'chart-crowd-bar chart-tail' : 'chart-crowd-bar'} fill={`url(#${id})`}
      points={`${x(bar.from)},${AXIS} ${x(bar.from)},${y(bar.density)} ${x(bar.to)},${y(bar.density)} ${x(bar.to)},${AXIS}`} />)}
    {now !== undefined && now > low && now < high && <>
      <line className="mini-now" x1={x(now)} x2={x(now)} y1={AXIS} y2={TOP} />
      {priced && <text className="mini-spot" x={x(now)} y={TOP - 6} textAnchor={x(now) < 40 ? 'start' : x(now) > WIDTH - 40 ? 'end' : 'middle'}>{formatPrice(now)}</text>}
    </>}
    {line && <path className="chart-crowd-curve" d={line.map((bucket, index) => `${index ? 'L' : 'M'}${x((bucket.lower + bucket.upper) / 2)},${y(bucket.density)}`).join(' ')} />}
    <line className="chart-axis" x1="0" x2={WIDTH} y1={AXIS} y2={AXIS} />
    {probe !== null && sides ? <>
      <line className="mini-probe" x1={x(probe)} x2={x(probe)} y1={AXIS} y2={TOP} />
      <text x="0" y={HEIGHT - 6}>{sides.below} below</text>
      <text className="mini-at" x={WIDTH / 2} y={HEIGHT - 6} textAnchor="middle">{formatPrice(probe)}</text>
      <text x={WIDTH} y={HEIGHT - 6} textAnchor="end">{sides.above} above</text>
    </> : <>
      <text x="0" y={HEIGHT - 6}>{formatPrice(low)}</text>
      <text x={WIDTH} y={HEIGHT - 6} textAnchor="end">{formatPrice(high)}</text>
    </>}
  </svg>
}
