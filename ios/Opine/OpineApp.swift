import SwiftUI

/// Opine: what is the probability distribution of an asset's price on a
/// given date, according to the Derive options book? Pick an asset and an
/// expiry, read the chart.
///
/// iOS v1 is read-only: cover + market chart, live over Derive's
/// websocket. No trading, no wallet, no positions — the web app's trading
/// is testnet-only and not live on mainnet. The probabilities are
/// risk-neutral odds implied by option prices, not forecasts.
@main
struct OpineApp: App {
    var body: some Scene {
        WindowGroup {
            ContentView()
                // The design is a light paper design — the web declares
                // `color-scheme: light` — but the app follows the
                // system, and in Dark Mode every ambient element
                // (nav title, menu text, any text with no explicit
                // colour) renders white on the cream paper. Force the
                // light scheme for the whole app, so the system renders
                // dark-on-light everywhere, as the web does.
                .preferredColorScheme(.light)
        }
    }
}
