import { formatPrice, plotOf, type RangeBin } from '@/domain/ranges'

const WIDTH = 320, HEIGHT = 150, TOP = 6, AXIS = 126

/** The market's shape at a glance: the big chart's bars and curve, small and still. */
export function MiniChart({ id, ranges, shares, now }: { id: string; ranges: readonly RangeBin[]; shares: readonly number[]; now?: number }) {
  const { low, high, bars, line, marketPeak } = plotOf(ranges, shares)
  const x = (value: number) => Math.round((value - low) / (high - low) * WIDTH * 10) / 10
  const y = (density: number) => Math.round((AXIS - Math.min(density, marketPeak) / marketPeak * (AXIS - TOP)) * 10) / 10
  return <svg className="mini" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} aria-hidden="true">
    <defs><pattern id={id} width="7" height="7" patternUnits="userSpaceOnUse">
      <circle cx="2" cy="2" r="1.7" className="dot-a" /><circle cx="5.5" cy="5" r="1.5" className="dot-b" /><circle cx="5" cy="1.5" r=".9" className="dot-c" />
    </pattern></defs>
    {bars.map(bar => <polygon key={bar.range.tierId} className={bar.tail ? 'chart-crowd-bar chart-tail' : 'chart-crowd-bar'} fill={`url(#${id})`}
      points={`${x(bar.from)},${AXIS} ${x(bar.from)},${y(bar.density)} ${x(bar.to)},${y(bar.density)} ${x(bar.to)},${AXIS}`} />)}
    {now !== undefined && now > low && now < high && <line className="mini-now" x1={x(now)} x2={x(now)} y1={AXIS} y2={TOP} />}
    {line && <path className="chart-crowd-curve" d={line.map((bucket, index) => `${index ? 'L' : 'M'}${x((bucket.lower + bucket.upper) / 2)},${y(bucket.density)}`).join(' ')} />}
    <line className="chart-axis" x1="0" x2={WIDTH} y1={AXIS} y2={AXIS} />
    <text x="0" y={HEIGHT - 6}>{formatPrice(low)}</text>
    <text x={WIDTH} y={HEIGHT - 6} textAnchor="end">{formatPrice(high)}</text>
  </svg>
}
