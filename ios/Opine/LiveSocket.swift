import Foundation
import SwiftUI

/// The first read of some tickers, then kept current by Derive's socket.
/// `isLive` is true while a ticker has been heard in the last 5 s on a
/// socket that is still open. Ported from `src/lib/live.ts`.
///
/// Tickers arrive about a hundred a second; the view redraws once a
/// second. If the socket drops it reconnects every 3 s.
@MainActor
public final class LiveSocket: ObservableObject {
    @Published public private(set) var tickers: Tickers
    @Published public private(set) var isLive = false

    /// Called once a second with the merged tickers when anything changed.
    public var onTickers: (@MainActor (Tickers) -> Void)?
    /// Called when live state changes.
    public var onLiveChange: (@MainActor (Bool) -> Void)?

    private var task: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?
    private var latest: Tickers
    private var changed = false
    private var heardAt: Date?
    private var socketOpen = false
    private var stopped = false
    private var lastPublishedLive = false

    public init(first: Tickers) {
        tickers = first
        latest = first
    }

    public func start() {
        stopped = false
        task = Task { [weak self] in
            guard let self else { return }
            await self.run()
        }
    }

    public func stop() {
        stopped = true
        task?.cancel()
        task = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        isLive = false
    }

    private func run() async {
        // 1 s redraw timer, like the web's setInterval.
        let timer = Task { [weak self] in
            guard let self else { return }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard !Task.isCancelled else { return }
                let heardRecently = self.heardAt.map { Date().timeIntervalSince($0) < 5 } ?? false
                self.isLive = self.socketOpen && heardRecently
                if self.isLive != self.lastPublishedLive {
                    self.lastPublishedLive = self.isLive
                    self.onLiveChange?(self.isLive)
                }
                if self.changed {
                    self.changed = false
                    self.tickers = self.latest
                    self.onTickers?(self.latest)
                }
            }
        }
        while !stopped && !Task.isCancelled {
            await connectOnce()
            guard !stopped, !Task.isCancelled else { break }
            try? await Task.sleep(nanoseconds: 3_000_000_000)
        }
        timer.cancel()
    }

    private func connectOnce() async {
        guard let url = URL(string: deriveWS) else { return }
        let socket = URLSession.shared.webSocketTask(with: url)
        self.socket = socket
        socket.resume()
        // Subscribe to every instrument's slim ticker channel.
        let channels = latest.keys.map(tickerChannel)
        let subscribe: [String: Any] = [
            "method": "subscribe",
            "params": ["channels": channels],
            "id": 1,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: subscribe) {
            try? await socket.send(.data(data))
        }
        socketOpen = true
        while !stopped && !Task.isCancelled {
            do {
                let message = try await socket.receive()
                switch message {
                case .data(let data):
                    handle(data)
                case .string(let text):
                    if let data = text.data(using: .utf8) { handle(data) }
                @unknown default:
                    break
                }
            } catch {
                break
            }
        }
        socketOpen = false
        isLive = false
        heardAt = nil
        socket.cancel()
        if let current = self.socket, current === socket { self.socket = nil }
    }

    private func handle(_ data: Data) {
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let params = json["params"] as? [String: Any],
              let channel = params["channel"] as? String,
              let data = params["data"] as? [String: Any],
              let rawTicker = data["instrument_ticker"] as? [String: Any] else { return }
        let name = channel.split(separator: ".").dropFirst().first.map(String.init) ?? ""
        guard !name.isEmpty, latest[name] != nil,
              let tickerData = try? JSONSerialization.data(withJSONObject: rawTicker),
              let ticker = try? JSONDecoder().decode(Ticker.self, from: tickerData) else { return }
        latest[name] = ticker
        changed = true
        heardAt = Date()
    }
}
