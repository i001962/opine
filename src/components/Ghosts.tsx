import { serverNow, until } from '@/lib/derive-wire'

/** Stand-ins shown while Derive is read: the page's own layout in outline, so what arrives lands where its ghost was. */

const Bell = ({ className }: { className: string }) => <svg className={className} viewBox="0 0 320 150" preserveAspectRatio="none" aria-hidden="true">
  <path d="M0,126 C90,126 112,18 160,18 C208,18 230,126 320,126 Z" />
  <line x1="0" x2="320" y1="126" y2="126" />
</svg>

/** With an asset, the outline of that asset's gallery of dates. */
export function CoverGhost({ asset }: { asset?: string }) {
  return <div role="status" aria-label="Reading the odds">
    {asset !== undefined ? <h1 aria-hidden="true">Where will <span className="ghost-pick">{/^[A-Z0-9]{1,12}$/.test(asset) ? asset : 'it'}</span> be?</h1>
      : <h2 className="cover-date" aria-hidden="true">Where will prices be in <span className="ghost ghost-word" />?</h2>}
    <ul className="cover-grid" aria-hidden="true">
      {Array.from({ length: 9 }, (_, index) => <li key={index}>
        <span className="cover-card ghost">
          <span className="cover-card-head"><span className="ghost-bar" style={{ width: 64, height: 26 }} /><span className="ghost-bar" style={{ width: 78, height: 14 }} /></span>
          <Bell className="mini ghost-bell" />
        </span>
      </li>)}
    </ul>
  </div>
}

/** The asset page in outline, under the headline the address already spells out. */
export function MarketGhost({ asset, expiry }: { asset: string; expiry?: string }) {
  const date = /^(\d{4})(\d\d)(\d\d)$/.exec(expiry ?? '')
  return <>
    <h1>Where will <span className="ghost-pick">{/^[A-Z0-9]{1,12}$/.test(asset) ? asset : 'it'}</span>{date ? <> be in <span className="ghost-pick">{until(Date.UTC(+date[1], +date[2] - 1, +date[3], 8) / 1000, serverNow())}</span>?</> : ' be?'}</h1>
    <div className="market" role="status" aria-label="Reading the odds">
    <p className="facts" aria-hidden="true"><span className="ghost ghost-bar" style={{ width: 240, height: 14 }} /></p>
    <div className="chart-layout" data-side="true" aria-hidden="true">
      <div className="chart-main"><div className="ghost ghost-chart"><Bell className="ghost-bell" /></div></div>
      <div className="chart-side">
        <h2>What do you think?</h2>
        <span className="ghost ghost-bar" style={{ width: 150, height: 14 }} />
        <span className="ghost ghost-bar" style={{ display: 'block', width: 190, height: 26, marginTop: 22 }} />
        <span className="ghost ghost-bar" style={{ display: 'block', width: '100%', height: 176, marginTop: 34 }} />
        <span className="ghost ghost-bar" style={{ display: 'block', width: 116, height: 46, marginTop: 16 }} />
      </div>
    </div>
    </div>
  </>
}
