// What Derive's refusals mean, in a module light enough to load with the page.
/** Derive's error for a wallet that has never deposited. */
export const NO_ACCOUNT = 14000
export const errorCode = (error: unknown) => (error as { code?: number } | null)?.code
/** Derive allows a wallet only a few trading keys at once. */
export const TOO_MANY_KEYS = 10006
const PLAIN: Record<number, string> = {
  [TOO_MANY_KEYS]: 'This wallet already has as many trading keys as Derive allows, so Opine cannot add its own.',
  11008: 'The market moved onto your price.',
}
/** A refusal as one plain line: ours for the ones people meet, otherwise Derive's own words without its codes. */
export const errorText = (error: unknown) => PLAIN[errorCode(error) ?? -1]
  ?? (error instanceof Error ? error.message.replace(/^(private|public)\/\w+: /, '').replace(/^\[-?\d+\] /, '').replace(/ \u2014 ".*"$/, '').split(' (')[0] : 'That did not go through.')

const REASONS: Record<string, string> = {
  InsufficientInitialMargin: 'Your account does not hold enough to back what this would leave you with.',
}
/** Why Derive calls a quote invalid, as one plain sentence. Its own word is kept for the reasons not met yet. */
export const reasonText = (reason?: string | null) => (reason && REASONS[reason]) ?? (reason ? `Derive would not accept this trade (${reason}).` : 'Derive would not accept this trade.')
