import type { Found } from '@/lib/session'

/** The wallets to pick from, when the browser has more than one. */
export function Wallets({ list, onPick }: { list: Found[]; onPick: (wallet: Found) => void }) {
  return <span className="wallets" role="group" aria-label="Choose a wallet">
    {list.map(wallet => <button key={wallet.id} type="button" className="quiet" onClick={() => onPick(wallet)}>
      {/* eslint-disable-next-line @next/next/no-img-element -- a data: icon the wallet hands over */}
      {wallet.icon?.startsWith('data:image/') && <img src={wallet.icon} alt="" width="18" height="18" />}{wallet.name}
    </button>)}
  </span>
}
