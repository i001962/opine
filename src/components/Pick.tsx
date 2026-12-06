'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'

/**
 * A choice set in the headline's type: the word is a button, and its menu is a list of links in the site's own style.
 * A native select cannot be used here, because the browser draws its menu and gives no say over its size.
 */
export function Pick({ label, value, options, onPick }: { label: string; value: string; options: { value: string; text: string; /** A quiet second line under the text, in the menu only. */ note?: string; href?: string }[]; onPick?: (value: string) => void }) {
  const root = useRef<HTMLSpanElement>(null)
  const [open, setOpen] = useState(false)
  const [picked, setPicked] = useState(value)
  const choose = (next: string) => { setPicked(next); setOpen(false); onPick?.(next); root.current?.querySelector('button')?.focus() }
  const links = () => [...root.current?.querySelectorAll<HTMLElement>('[data-option]') ?? []]
  useEffect(() => {
    if (!open) return
    // The menu opens under the word, pulled left as far as it needs to stay on the screen.
    const menu = root.current?.querySelector<HTMLElement>('ul')
    if (menu) menu.style.left = `${Math.min(0, Math.max(16 - menu.getBoundingClientRect().left, window.innerWidth - 16 - menu.getBoundingClientRect().right))}px`
    root.current?.querySelector<HTMLElement>('[data-option][aria-current]')?.focus()
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  return <span className="pick" ref={root}
    // Safari gives a tapped link no focus, so a blur with nowhere to go may be a tap on an option: the press listener above covers outside presses.
    onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
    onKeyDown={event => {
      if (!open) return
      const all = links(), at = all.indexOf(document.activeElement as HTMLElement)
      const to = { ArrowDown: Math.min(all.length - 1, at + 1), ArrowUp: Math.max(0, at - 1), Home: 0, End: all.length - 1 }[event.key]
      if (event.key === 'Escape') { setOpen(false); root.current?.querySelector('button')?.focus() }
      else if (to !== undefined) all[to]?.focus()
      else return
      event.preventDefault()
    }}>
    <button type="button" aria-label={`${label}: ${options.find(option => option.value === picked)?.text ?? picked}`} aria-expanded={open}
      onClick={() => setOpen(!open)}>
      {options.find(option => option.value === picked)?.text ?? picked}
    </button>
    {open && <ul className="pick-menu" aria-label={label} data-columns={options.length > 12 ? 'many' : undefined}>
      {options.map(option => <li key={option.value}>
        {option.href
          ? <Link data-option href={option.href} aria-current={option.value === picked ? 'true' : undefined} onClick={() => choose(option.value)}>{option.text}{option.note && <small>{option.note}</small>}</Link>
          : <button data-option type="button" aria-current={option.value === picked ? 'true' : undefined} onClick={() => choose(option.value)}>{option.text}{option.note && <small>{option.note}</small>}</button>}
      </li>)}
    </ul>}
  </span>
}
