'use client'

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Coefficients } from '@/domain/distribution'
import { change, costNow, holding, prepare, restLimit, SLIPPAGE, targetAtStrikes, volAtPrice, type BookOption, type HeldLeg, type Prepared, type Refusal, type Specs } from '@/domain/orders'
import { densityLine, formatPrice, lean, middleSlope, movedShareAtOrAbove, peak as sharpened, plotOf, rangeEdges, tilt, priceCurve, reshape, type RangeBin, chanceEitherSide, chanceWithin, formatChance, middlePrice } from '@/domain/ranges'

import { Trade } from './Trade'

const LEFT = 8, RIGHT = 8, TOP = 24, BOTTOM = 51

/** Metalog's PositionChart over prices: the market's share per range, a curve fitted through it, and the user's own curve. */
type Props = {
  /** Shown under the chart, in its own column. */
  children?: ReactNode
  /** One line of fact about the market, shown first in the legend. */
  note?: string
  /** Folds the chart and its side panel away, leaving what sits under the chart. */
  hidden?: boolean
  /** How much money stands behind these odds, as one line under the note. */
  depth?: string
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
  /** What the person already holds on this asset and date, and the curve read back from it. Drawing away from that curve changes the position. */
  held?: HeldLeg[] | null
  base?: Coefficients | null
  onTraded?: () => void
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

function Chart({ note, hidden, depth, ranges, shares, now, band, mine, onMine, book, specs, reprice, forward, years, held: holdings, base, onTraded, onShaping, children }: Props & { onShaping: (on: boolean) => void }) {
  const drag = useRef<{ x: number; y: number; width: number; moved: boolean; armed: boolean; timer?: ReturnType<typeof setTimeout>; from: Coefficients; median: number; grab: 'body' | 'left' | 'right'; at: number; /** The anchor the press landed on, if any. */ on?: 'body' | 'left' | 'right' } | null>(null)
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
  // The three places a curve is held by: each tail and the middle. A tap picks one, and a handle appears through it.
  type Anchor = 'left' | 'body' | 'right'
  // The picked anchor and its handle: the vector, in the drawing's units, from the anchor to the handle's outer end.
  const [picked, setPicked] = useState<{ anchor: Anchor; dx: number; dy: number; /** While an end is pulled: where the hand is, so that end stays under it as the curve moves. */ tip?: readonly [number, number]; inner?: boolean } | null>(null)
  const handling = useRef<{ from: Coefficients; anchor: Anchor; ax: number; ay: number; v0: [number, number]; inner: boolean } | null>(null)
  const lift = (event: { pointerId: number }) => { fingers.current.delete(event.pointerId); pinch.current = null; release() }
  // What the wheel listener below reshapes: it is attached once, so it reads the latest shape from here.
  const reshaping = useRef<{ shape: Coefficients | null; move?: (from: Coefficients, times: number, spread: number) => void }>({ shape: null })
  useEffect(() => {
    const chart = element.current
    // Once the hold has registered, the page must not scroll under the finger. React's own touch listeners cannot stop it.
    const stay = (event: TouchEvent) => { if ((drag.current?.armed || pinch.current || handling.current) && event.cancelable) event.preventDefault() }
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
  // A press anywhere off the chart puts the handle away too.
  useEffect(() => {
    const away = (event: PointerEvent) => { if (!element.current?.contains(event.target as Node)) setPicked(null) }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [])
  const descriptionId = useId()
  const dots = `dots${useId().replace(/\W/g, '')}`
  const [width, setWidth] = useState(860)
  const HEIGHT = width < 700 ? 290 : 380
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(300, entry.contentRect.width)))
    if (element.current) observer.observe(element.current)
    return () => observer.disconnect()
  }, [])
  // The price axis is fixed by the first curve drawn over these strikes: live ticks reshape the curve inside it.
  const strikes = rangeEdges(ranges).join()
  const [frame, setFrame] = useState<{ strikes: string; low: number; high: number }>()
  const fixed = frame?.strikes === strikes ? frame : undefined
  const { edges, fit, curve, low, high, bars, line, marketPeak } = useMemo(() => plotOf(ranges, shares, fixed), [ranges, shares, fixed])
  if (curve && !fixed) setFrame({ strikes, low, high })
  const market = curve
  // The price under a mouse pointer, to read the chance of ending either side of it.
  const [probe, setProbe] = useState<number | null>(null)
  const own = useMemo(() => {
    if (!mine) return null
    const curve = priceCurve(mine)
    const line = densityLine(curve, low, high)
    // Without a market curve there is nothing to compare against, so the user's numbers are withheld, not guessed.
    if (!market) return { line }
    const above = (price: number | null, open: number) => price === null ? open : movedShareAtOrAbove(ranges, shares, market, curve, price)
    // The range where the user and the market differ most, to read the disagreement back.
    const gaps = ranges.map((range, index) => ({ range, market: shares[index], mine: above(range.lower, 1) - above(range.upper, 0) }))
    return { line, above, shares: gaps.map(gap => gap.mine) }
  }, [mine, market, ranges, shares, low, high])
  // The band's reach on each bar that has both edges: the lowest and highest density the two shapes and the estimate give it.
  const bands = band ? bars.flatMap(bar => {
    if (bar.tail) return []
    const index = ranges.indexOf(bar.range), densities = [bar.density, ...band.map(side => side[index] / (bar.to - bar.from))]
    return [{ bar, lowest: Math.min(...densities), highest: Math.max(...densities) }]
  }) : []
  // How much the user puts behind their shape: the most they can lose.
  const [amount, setAmount] = useState('100')
  const [chosen, setMode] = useState<'take' | 'rest'>('take')
  // A held position is changed by trading the difference now: selling part of it cannot wait on the book as a buy can.
  const changing = !!holdings?.length, mode = changing ? 'take' : chosen
  const holdKey = holdings?.map(leg => `${leg.option.name}:${leg.amount}`).join() ?? ''
  // The amount starts at what the position can lose as it stands, so leaving it alone asks for nothing more.
  const [sizedFor, setSizedFor] = useState('')
  if (sizedFor !== holdKey) {
    setSizedFor(holdKey)
    const stands = holdings?.length ? holding(holdings) : null
    if (stands) setAmount(String(Math.max(1, Math.ceil(stands.maxLoss))))
  }
  // Until the curve is moved off the one read from the position, the panel shows the position as it stands.
  const standing = changing && mine === (base ?? null) ? holding(holdings!) : null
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
  const key = mine && market && own?.shares && book && specs && now ? `${mine.join()}|${amount}|${mode}|${asked}|${holdKey}` : ''
  const [trade, setTrade] = useState<{ key: string; prepared: Prepared | Refusal; after: number[] | null } | null>(null)
  if ((trade?.key ?? '') !== key && !(shaping && trade)) {
    if (!key || !mine || !market || !own?.shares || !book || !specs || !now) setTrade(null)
    else {
      const user = priceCurve(mine)
      // A Take is sized a little under the amount, so the book can move against it before the press and still fit.
      const knots = targetAtStrikes(ranges, shares, own.shares)
      const prepared = changing ? change({ knots, book, specs, spot: now, amount: Number(amount), held: holdings! })
        : prepare({ knots, book, specs, spot: now, amount: Number(amount) / (mode === 'take' ? 1 + SLIPPAGE : 1), mode, limit: option => restLimit(option, user, market, specs.tick) })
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
  const describe = (range: RangeBin) => `${range.label}: ${(shares[ranges.indexOf(range)] * 100).toFixed(1)}%`
  // Bar edges are labeled left to right, skipping any that would sit on the label before it; the last edge always shows.
  const LABEL_SPACE = 64
  const ticks = edges.reduce<number[]>((kept, edge, index) => {
    const last = index === edges.length - 1
    if (last) while (kept.length && x(edge) - x(kept[kept.length - 1]) < LABEL_SPACE) kept.pop()
    return last || !kept.length || x(edge) - x(kept[kept.length - 1]) >= LABEL_SPACE ? [...kept, edge] : kept
  }, [])
  // Anchors sit on the line the hand shapes: the person's own once drawn, the market's until then.
  const held_ = own?.line ?? line
  const anchors = shape && held_ ? (() => {
    const curve = priceCurve(shape), topAt = held_.reduce((best, bucket, index) => bucket.density > held_[best].density ? index : best, 0)
    // The line is drawn in short steps, so its tallest step moves a whole step at a time. The peak's place is read
    // between steps, from the tallest and the two beside it, so the dot glides.
    const [a, b, c] = [held_[Math.max(0, topAt - 1)].density, held_[topAt].density, held_[Math.min(held_.length - 1, topAt + 1)].density]
    const wide = held_[topAt].upper - held_[topAt].lower, bend = a - 2 * b + c
    const summit = (held_[topAt].lower + held_[topAt].upper) / 2 + (bend < 0 ? Math.max(-.5, Math.min(.5, (a - c) / (2 * bend))) * wide : 0)
    const on = (price: number) => {
      const index = Math.max(0, held_.findIndex(bucket => bucket.upper >= price)), here = held_[index], next = held_[Math.min(held_.length - 1, index + 3)], before = held_[Math.max(0, index - 3)]
      // The line's direction here on screen, for a tail's handle to lie along.
      const slope = Math.atan2(y(Math.min(next.density, peak)) - y(Math.min(before.density, peak)), x(next.upper) - x(before.lower))
      return { x: x(price), y: y(Math.min(here.density, peak)), slope }
    }
    return { left: on(clamp(curve.quantile(.1))), body: { ...on(summit), x: x(summit), slope: 0 }, right: on(clamp(curve.quantile(.9))) }
  })() : null
  // Where a pointer is on the drawing, in the drawing's own units.
  const spot = (event: { clientX: number; clientY: number }) => {
    const bounds = element.current!.getBoundingClientRect()
    return [(event.clientX - bounds.left) / bounds.width * width, (event.clientY - bounds.top) / bounds.height * HEIGHT] as const
  }
  const anchorNear = (event: { clientX: number; clientY: number }) => {
    if (!anchors) return undefined
    const [sx, sy] = spot(event)
    const near = (['left', 'body', 'right'] as const).map(name => ({ name, far: Math.hypot(anchors[name].x - sx, anchors[name].y - sy) })).sort((a, b) => a.far - b.far)[0]
    return near.far <= 28 ? near.name : undefined
  }
  // Letting go of an anchor, tapped or dragged, shows its handle where the anchor now is. Letting go anywhere else puts it away.
  const tap = () => {
    const start = drag.current
    if (!start || !anchors) return
    if (!start.on) return setPicked(null)
    // A long handle is a long lever: the same move of the hand turns it less.
    const reach = start.on === 'body' ? 96 : 68, slope = anchors[start.on].slope, out = start.on === 'left' ? -1 : 1
    setPicked({ anchor: start.on, dx: Math.cos(slope) * reach * out, dy: Math.sin(slope) * reach * out })
  }
  // Pulling a handle's end. Longer or shorter: the middle flatter or sharper, a tail reaching further or pulled in.
  // Turned: the middle leans toward the raised end, a tail draws the centre toward itself.
  const pull = (event: { clientX: number; clientY: number }) => {
    const grab = handling.current
    if (!grab) return
    const [sx, sy] = spot(event), v = [sx - grab.ax, sy - grab.ay] as const, long = Math.hypot(v[0], v[1])
    if (long < 24) return
    const ratio = Math.min(4, Math.max(.25, long / Math.hypot(grab.v0[0], grab.v0[1])))
    let turn = Math.atan2(-v[1], v[0]) - Math.atan2(-grab.v0[1], grab.v0[0])
    turn = Math.max(-1.2, Math.min(1.2, Math.atan2(Math.sin(turn), Math.cos(turn))))
    let next: Coefficients | null
    if (grab.anchor === 'body') {
      // The peak moves toward the raised end: the tail behind it stretches out, and the median stays put. A lean that
      // would not be a valid curve is not drawn: the curve waits where it was, it never drops the lean and hops back.
      next = lean(sharpen(grab.from, ratio ** -.2), turn >= 0 ? 'left' : 'right', Math.exp(-.12 * turn))
    } else {
      const out = grab.anchor === 'right' ? 1 : -1
      const pulled = lean(grab.from, grab.anchor, ratio ** (.03 * out))
      next = pulled && tilt(pulled, grab.anchor, Math.max(.5, 1 + out * turn * .03))
      if (next && fit && next[1] < NARROWEST * fit[1] && next[1] < grab.from[1]) next = null
    }
    if (next) onMine?.(next)
    // The handle is drawn as long as it was pulled, within reason, so its end stays near the hand.
    const shown = Math.min(190, Math.max(48, long)) / long * (grab.inner ? -1 : 1)
    setPicked({ anchor: grab.anchor, dx: v[0] * shown, dy: v[1] * shown, tip: [sx, sy], inner: grab.inner })
  }
  const handleAt = anchors && picked && shape ? anchors[picked.anchor] : null
  // While pulled, the handle runs from the hand through the anchor wherever the curve has taken it.
  const reach = handleAt && picked ? picked.tip ? [(picked.tip[0] - handleAt.x) * (picked.inner ? -1 : 1), (picked.tip[1] - handleAt.y) * (picked.inner ? -1 : 1)] : [picked.dx, picked.dy] : null
  const handle = handleAt && reach ? { ends: [[handleAt.x + reach[0], handleAt.y + reach[1]], [handleAt.x - reach[0], handleAt.y - reach[1]]] } : null
  const grabKnob = (event: React.PointerEvent<SVGGElement>) => {
    if (event.button !== 0 || !handleAt || !picked || !shape) return
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    const inner = event.currentTarget.dataset.inner === '1'
    handling.current = { from: shape, anchor: picked.anchor, ax: handleAt.x, ay: handleAt.y, v0: inner ? [-picked.dx, -picked.dy] : [picked.dx, picked.dy], inner }
    setShaping(true); onShaping(true)
  }
  const dropKnob = (event: React.PointerEvent<SVGGElement>) => { event.stopPropagation(); handling.current = null; if (picked) setPicked({ anchor: picked.anchor, dx: picked.dx, dy: picked.dy }); release() }
  const steps = (path: { lower: number; upper: number; density: number }[]) =>
    path.map((bucket, index) => `${index ? 'L' : 'M'}${x(bucket.lower)},${y(Math.min(bucket.density, peak))} L${x(bucket.upper)},${y(Math.min(bucket.density, peak))}`).join(' ')

  // On a wide screen the trade sits beside the chart. Its column is there before a shape is drawn, so the chart
  // does not change width under the hand when the first drag begins.
  // Under the pointer, the chance either side of that price; left alone, either side of the market's middle price.
  const reading = market ? (() => {
    const at = probe ?? middlePrice(ranges, shares, market, low, high)
    return { at, sides: chanceEitherSide(ranges, shares, market, at), mineAbove: own?.above?.(at, 0) }
  })() : null
  // The side panel is a narrow prompt until a first shape is let go of (widening under a dragging hand would move the
  // chart it is drawing on), then stays wide until the shape is reset.
  const [drawn, setDrawn] = useState(false)
  // The key to the marks shows once the pointer has rested on the chart, and goes when it moves again.
  const [dwell, setDwell] = useState(false)
  const resting = useRef<ReturnType<typeof setTimeout>>(undefined)
  if (drawn !== (!!mine && (drawn || !shaping))) setDrawn(!drawn)
  const open = drawn || changing
  // Where the trade on show stops losing: marked on the chart, with the chance of ending on the winning side.
  const shown = standing ?? (mine && trade ? trade.prepared : null)
  const wins = shown && 'legs' in shown && market ? shown.regions : null
  const chance = wins?.length && market ? chanceWithin(wins, ranges, shares, market, own?.above) : undefined
  return <div className="chart-layout" data-side={onMine ? 'true' : undefined} data-open={open ? 'true' : undefined} data-hidden={hidden ? 'true' : undefined}>
    <div className="chart-main">
    <div className="chart-frame" data-dwell={dwell && !shaping ? 'true' : undefined}
      onPointerMove={() => { setDwell(false); clearTimeout(resting.current); resting.current = setTimeout(() => setDwell(true), 600) }}
      onPointerLeave={() => { setDwell(false); clearTimeout(resting.current) }}>
      <svg ref={element} className="chart" data-editing={shape ? 'true' : undefined} data-held={held ? 'true' : undefined} viewBox={`0 0 ${width} ${HEIGHT}`} role="img" aria-label="Probability distribution of the price at expiry" tabIndex={0} aria-describedby={descriptionId}
        onPointerDown={event => {
          if (event.pointerType === 'touch') {
            fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
            if (fingers.current.size === 2 && shape) { release(); pinch.current = { apart: apart(), from: shape, upright: upright() }; setShaping(true); onShaping(true); return }
          }
          if (!shape || event.button !== 0) return
          const touch = event.pointerType === 'touch'
          // Where the curve is grabbed decides what moves: its middle moves the whole shape, an outer fifth pulls that tail alone.
          const bounds = event.currentTarget.getBoundingClientRect()
          const at = clamp(low + ((event.clientX - bounds.left) / bounds.width * width - plotLeft) / plotWidth * span)
          const below = priceCurve(shape).cdf(at)
          const grab = below < .2 ? 'left' as const : below > .8 ? 'right' as const : 'body' as const
          if (touch) setProbe(null)
          const start = { on: anchorNear(event), x: event.clientX, y: event.clientY, grab, at, width: event.currentTarget.getBoundingClientRect().width, moved: false, armed: !touch,
            timer: touch ? setTimeout(() => { start.armed = true; setHeld(true); navigator.vibrate?.(8) }, HOLD_MS) : undefined, from: shape, median: priceCurve(shape).quantile(.5) }
          drag.current = start
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerLeave={() => setProbe(null)}
        onPointerMove={event => {
          if (event.pointerType !== 'touch') {
            const bounds = event.currentTarget.getBoundingClientRect()
            setProbe(clamp(low + ((event.clientX - bounds.left) / bounds.width * width - plotLeft) / plotWidth * span))
          }
          if (fingers.current.has(event.pointerId)) fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
          if (pinch.current) {
            // Fingers side by side squeeze the width; one above the other stretch the middle taller or press it flat.
            const by = apart() / pinch.current.apart
            if (!pinch.current.upright) move(pinch.current.from, 1, by)
            else onMine?.(sharpen(pinch.current.from, by))
            return
          }
          const start = drag.current
          if (!start) return
          // A finger that moves before the hold registers is scrolling or pointing, not shaping.
          if (!start.armed) { if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) release(); return }
          // As in Metalog, a press that barely moves is a tap, not a drag.
          // The drag is measured from where it becomes one, so the curve starts moving from rest, not with a hop.
          if (!start.moved) {
            if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) return
            start.moved = true; start.x = event.clientX; start.y = event.clientY
            // The handle steps aside while the line itself is dragged.
            setPicked(null)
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
        onPointerUp={event => { tap(); lift(event) }} onPointerCancel={lift} onLostPointerCapture={lift}
        onKeyDown={event => {
          // Metalog's keys while a shape is drawn: arrows move it, Shift or up and down change its spread.
          if (shape && onMine && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
            event.preventDefault()
            const up = ['ArrowUp', 'ArrowRight'].includes(event.key)
            const wider = event.key === 'ArrowDown' || event.key === 'ArrowRight'
            return event.shiftKey || ['ArrowUp', 'ArrowDown'].includes(event.key) ? move(shape, 1, wider ? 1.05 : 1 / 1.05) : move(shape, up ? 1.015 : 1 / 1.015, 1)
          }
        }}>
        <desc id={descriptionId}>Bars show the chance of each price range divided by its width; the line is a smooth curve through them. The dashed bars at either end are the tails beyond the listed strikes.{shape ? ' Drag to draw your own shape: sideways to move it, up to make it taller and narrower, down to make it flatter and wider. The three dots mark where it is held: tap one for a handle, then pull the handle longer or shorter, or turn it. Drag one of its tails sideways to pull that tail alone, or lift it to draw the centre toward that side. Pinch with one finger above the other, or hold Shift and drag up or down, to sharpen or flatten the middle. Pinch to narrow it or spread to widen it. The left and right arrows move it; up and down do the same as dragging.' : ''}</desc>
        <defs><pattern id={dots} width="7" height="7" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="1.7" className="dot-a" /><circle cx="5.5" cy="5" r="1.5" className="dot-b" /><circle cx="5" cy="1.5" r=".9" className="dot-c" />
        </pattern></defs>
        {bars.map(bar => {
          const left = x(bar.from), right = x(bar.to), top = y(bar.density), inset = right - left > 3 ? 1 : 0
          return <polygon key={bar.range.tierId} className={bar.tail ? 'chart-crowd-bar chart-tail' : 'chart-crowd-bar'} fill={`url(#${dots})`}
            points={`${left + inset},${axis} ${left + inset},${top} ${right - inset},${top} ${right - inset},${axis}`}
            tabIndex={0} aria-label={describe(bar.range)} />
        })}
        {bands.map(({ bar, lowest, highest }) => <rect key={bar.range.tierId} className="chart-band" pointerEvents="none"
          x={x(bar.from)} width={Math.max(0, round(x(bar.to) - x(bar.from)))} y={y(highest)} height={Math.max(1, round(y(lowest) - y(highest)))} />)}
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
        {anchors && (['left', 'body', 'right'] as const).map(name => <circle key={name} className="chart-anchor" pointerEvents="none" cx={anchors[name].x} cy={anchors[name].y} r="5"
          data-picked={picked?.anchor === name ? 'true' : undefined} />)}
        {handle && <g className="chart-handle">
          <line x1={handle.ends[0][0]} y1={handle.ends[0][1]} x2={handle.ends[1][0]} y2={handle.ends[1][1]} pointerEvents="none" />
          {handle.ends.map(([cx, cy], index) => <g key={index} data-inner={index} onPointerDown={grabKnob}
            onPointerMove={event => { event.stopPropagation(); pull(event) }}
            onPointerUp={dropKnob} onPointerCancel={dropKnob}>
            {/* A wide, unseen target around the small knob, for a finger. */}
            <circle className="chart-knob-reach" cx={cx} cy={cy} r="20" />
            <circle className="chart-knob" cx={cx} cy={cy} r="6" pointerEvents="none" />
          </g>)}
        </g>}
        {trade?.after && <path className="chart-after" pointerEvents="none" d={bars.filter(bar => !bar.tail).map((bar, index) => {
          const level = y(Math.min(peak, trade.after![ranges.indexOf(bar.range)] / (bar.to - bar.from)))
          return `${index ? 'L' : 'M'}${x(bar.from)},${level} L${x(bar.to)},${level}`
        }).join(' ')} />}
        <line x1={LEFT} x2={width - RIGHT} y1={axis} y2={axis} className="chart-axis" />
        {ticks.map(tick => <text key={tick}
          x={x(tick)} y={HEIGHT - 28} textAnchor={x(tick) < 40 ? 'start' : x(tick) > width - 40 ? 'end' : 'middle'}>
          {formatPrice(tick)}
        </text>)}
        {probe === null && open && wins?.flatMap(stretch => [stretch.from, stretch.to]).filter((price): price is number => price !== null && price > low && price < high)
          .map(price => <line key={price} className="chart-even" pointerEvents="none" x1={x(price)} x2={x(price)} y1={axis} y2={TOP} />)}
        {reading ? probe !== null && <line className="chart-probe" pointerEvents="none" x1={x(reading.at)} x2={x(reading.at)} y1={axis} y2={TOP} />
          : <text x={plotLeft + plotWidth / 2} y={HEIGHT - 6} textAnchor="middle">Price at expiry (USD)</text>}
      </svg>
    <div className="distribution-legend">
      {note && <span className="chart-note">{note}</span>}
      {depth && <span className="chart-note">{depth}</span>}
      {reading && <b className="chart-read">{formatPrice(reading.at)}: {reading.sides.below} below, {reading.sides.above} above{reading.mineAbove !== undefined && `. You say ${formatChance(reading.mineAbove)} above`}</b>}
      <span className="distribution-crowd">Market</span>
      {bars.some(bar => bar.tail) && <span className="distribution-tail">Past the last strike</span>}
      {bands.length > 0 && <span className="distribution-band">Bid to ask</span>}
      {trade?.after && <span className="distribution-after">Market with your orders</span>}
      {own && <span className="distribution-mine">You</span>}
      {/* A tail with no curve to shape it has no bar, so its share is stated here instead of dropped. */}
      {ranges.filter(range => (range.lower === null || range.upper === null) && !bars.some(bar => bar.range === range))
        .map(range => <span key={range.tierId}>{describe(range)}</span>)}
    </div>
    </div>
    </div>
    {/* The column stays when a live read leaves the market without a curve: a vanished panel explains nothing. */}
    {onMine && <div className="chart-side">
      <h2>{changing ? 'Change your position' : 'What do you think?'}</h2>
      <p className="hint">{shape ? <><span className="touch-only">Hold and draw</span><span className="mouse-only">Draw</span> your curve on the chart</> : 'These prices are too uneven to draw a shape on.'}
        {own && onMine && <button type="button" className="distribution-reset" onClick={() => onMine(null)}>Reset</button>}</p>
      {/* The trade form waits for a drawn shape, or a position already held. */}
      {shape && open && <Trade probe={probe} onProbe={setProbe} chance={chance} changing={changing} snapshot={changing ? Object.fromEntries(holdings!.map(leg => [leg.option.name, leg.amount])) : undefined} onTraded={onTraded} prepared={shown} live={live} onRequote={() => setAsked(asked + 1)} amount={amount} onAmount={setAmount} mode={mode} onMode={setMode}
      tick={specs?.tick ?? .01} x={x} width={width} left={LEFT} right={RIGHT} low={low} high={high} now={now} />}
    </div>}
    {/* After the side panel in the page's order, so a narrow screen shows the panel before the rest; wide, it sits under the chart. */}
    <div className="chart-more">{children}</div>
  </div>
}
