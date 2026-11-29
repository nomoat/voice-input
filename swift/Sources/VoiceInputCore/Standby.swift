import Foundation

/// Keeps one socket signed in before the person presses the button, so a press
/// sends `start` and audio at once: no token, no TCP/TLS handshake, no sign-in.
/// A session takes the socket with `acquire` and gives it back with `release`.
@MainActor
public final class VoiceStandby {
    public var isReady: Bool { idle != nil }

    private var endpoint: VoiceEndpointProvider
    private let socketFactory: VoiceSocketFactory
    private let clock: any VoiceClock
    private let lingerMs: Int

    private var holds: Set<Int> = []
    private var nextHold = 0
    private var lingering = false
    private var idle: (any VoiceSocket)?
    private var opening: (any VoiceSocket)?
    private var pending = false
    private var busy = false
    private var refused = false
    private var suspended = false
    private var closed = false
    private var attempt = 0
    private var generation = 0
    private var waiters: [Int: CheckedContinuation<SocketBox, Never>] = [:]
    private var waiterTimers: [Int: any VoiceCancellable] = [:]
    private var nextWaiter = 0
    private var retryTimer: (any VoiceCancellable)?
    private var lingerTimer: (any VoiceCancellable)?
    private var authTimer: (any VoiceCancellable)?

    private static let backoffMs = [1000, 2000, 5000, 10_000, 30_000, 60_000]
    private static let authTimeoutMs = 10_000

    public init(endpoint: @escaping VoiceEndpointProvider, socket: @escaping VoiceSocketFactory = URLSessionVoiceSocket.factory, clock: (any VoiceClock)? = nil, lingerMs: Int = 30_000) {
        self.endpoint = endpoint
        socketFactory = socket
        self.clock = clock ?? SystemVoiceClock()
        self.lingerMs = lingerMs
    }

    public func update(endpoint: @escaping VoiceEndpointProvider) {
        self.endpoint = endpoint
    }

    /// Keep a socket ready while the returned hold lives (or until `release()`).
    public func hold() -> VoiceStandbyHold {
        let key = nextHold
        nextHold += 1
        guard !closed else { return VoiceStandbyHold(standby: self, key: key) }
        holds.insert(key)
        lingering = false
        lingerTimer?.cancel()
        lingerTimer = nil
        ensure()
        return VoiceStandbyHold(standby: self, key: key)
    }

    func unhold(_ key: Int) {
        guard holds.remove(key) != nil, holds.isEmpty, !closed else { return }
        lingering = true
        lingerTimer?.cancel()
        lingerTimer = clock.schedule(after: lingerMs) { [weak self] in
            guard let self else { return }
            self.lingering = false
            if self.holds.isEmpty { self.drop() }
        }
    }

    /// A signed-in socket for one session, or nil. Waits up to `waitMs` for a socket that is still signing in.
    public func acquire(waitMs: Int = 2000) async -> (any VoiceSocket)? {
        guard !busy, !closed else { return nil }
        if let socket = idle {
            idle = nil
            busy = true
            Self.detach(socket)
            return socket
        }
        guard pending else { return nil }
        let key = nextWaiter
        nextWaiter += 1
        let box = await withCheckedContinuation { (continuation: CheckedContinuation<SocketBox, Never>) in
            waiters[key] = continuation
            waiterTimers[key] = clock.schedule(after: waitMs) { [weak self] in
                guard let self, let waiter = self.waiters.removeValue(forKey: key) else { return }
                self.waiterTimers[key] = nil
                waiter.resume(returning: SocketBox(nil))
            }
        }
        return box.socket
    }

    /// A session gives back the socket it acquired: still open after `done` or `cancel`, or nil when it closed.
    public func release(_ socket: (any VoiceSocket)? = nil) {
        busy = false
        if let socket {
            if wanted, idle == nil, opening == nil { adopt(socket) } else { Self.close(socket) }
        }
        ensure()
    }

    /// Sign-in works again (a cold session was accepted, or the app came back): forget a refusal and reconnect now.
    public func poke() {
        refused = false
        attempt = 0
        retryTimer?.cancel()
        retryTimer = nil
        ensure()
    }

    /// The app went to the background: close the waiting socket. A running session keeps its own.
    public func suspend() {
        guard !suspended else { return }
        suspended = true
        drop()
    }

    public func resume() {
        guard suspended else { return }
        suspended = false
        poke()
    }

    /// Close for good, for example on sign-out.
    public func close() {
        closed = true
        holds.removeAll()
        lingering = false
        lingerTimer?.cancel()
        lingerTimer = nil
        drop()
    }

    private var wanted: Bool { (!holds.isEmpty || lingering) && !suspended && !closed }

    private func ensure() {
        guard wanted, !refused, !busy, idle == nil, !pending, retryTimer == nil else { return }
        open()
    }

    private func open() {
        generation += 1
        let generation = generation
        pending = true
        let endpoint = endpoint
        Task { [weak self] in
            let resolved: VoiceEndpoint
            do {
                resolved = try await endpoint()
            } catch {
                guard let self, generation == self.generation else { return }
                if error is VoiceEndpointError { self.refused = true }
                self.failed()
                return
            }
            guard let self, generation == self.generation else { return }
            guard self.wanted else {
                self.settle(nil)
                return
            }
            self.connect(resolved)
        }
    }

    private func connect(_ endpoint: VoiceEndpoint) {
        let socket = socketFactory(endpoint.url)
        opening = socket
        let token = endpoint.token.flatMap { $0.isEmpty ? nil : $0 }
        authTimer = clock.schedule(after: Self.authTimeoutMs) { [weak self, weak socket] in
            guard let self, let socket, self.opening === socket else { return }
            Self.close(socket)
            self.failed()
        }
        socket.onOpen = { [weak self, weak socket] in
            guard let self, let socket, self.opening === socket else { return }
            do {
                try socket.send(text: ClientMessage.auth(token: token).json())
            } catch {
                Self.close(socket)
                self.failed()
            }
        }
        socket.onText = { [weak self, weak socket] text in
            guard let self, let socket, self.opening === socket, let event = ServerEvent.parse(text) else { return }
            switch event {
            case .authed:
                self.authTimer?.cancel()
                self.authTimer = nil
                self.opening = nil
                self.attempt = 0
                self.settle(socket)
            case .error(_, let retryable):
                if !retryable { self.refused = true }
                Self.close(socket)
                self.failed()
            default:
                break
            }
        }
        socket.onClose = { [weak self, weak socket] in
            guard let self, let socket, self.opening === socket else { return }
            self.failed()
        }
    }

    // The socket signed in (or nil: it did not): hand it to a waiting session, or keep it.
    private func settle(_ socket: (any VoiceSocket)?) {
        pending = false
        var waiting = waiters.sorted { $0.key < $1.key }
        waiters.removeAll()
        for timer in waiterTimers.values { timer.cancel() }
        waiterTimers.removeAll()
        if let socket {
            if !waiting.isEmpty {
                busy = true
                Self.detach(socket)
                waiting.removeFirst().value.resume(returning: SocketBox(socket))
            } else if wanted {
                adopt(socket)
            } else {
                Self.close(socket)
            }
        }
        for waiter in waiting { waiter.value.resume(returning: SocketBox(nil)) }
    }

    private func failed() {
        authTimer?.cancel()
        authTimer = nil
        opening = nil
        settle(nil)
        retry()
    }

    private func retry() {
        guard wanted, !refused, retryTimer == nil else { return }
        let delay = Self.backoffMs[min(attempt, Self.backoffMs.count - 1)]
        attempt += 1
        retryTimer = clock.schedule(after: delay) { [weak self] in
            guard let self else { return }
            self.retryTimer = nil
            self.ensure()
        }
    }

    // An idle signed-in socket. Events from an earlier session that still arrive are ignored.
    private func adopt(_ socket: any VoiceSocket) {
        idle = socket
        socket.onOpen = nil
        socket.onText = { [weak self, weak socket] text in
            guard let self, let socket, self.idle === socket else { return }
            if case .error = ServerEvent.parse(text) { self.lost(socket) }
        }
        socket.onClose = { [weak self, weak socket] in
            guard let self, let socket else { return }
            self.lost(socket)
        }
    }

    private func lost(_ socket: any VoiceSocket) {
        guard idle === socket else { return }
        idle = nil
        Self.close(socket)
        retry()
    }

    private func drop() {
        generation += 1
        retryTimer?.cancel()
        retryTimer = nil
        authTimer?.cancel()
        authTimer = nil
        let idle = idle
        let opening = opening
        self.idle = nil
        self.opening = nil
        if let idle { Self.close(idle) }
        if let opening { Self.close(opening) }
        if pending { settle(nil) }
    }

    private static func detach(_ socket: any VoiceSocket) {
        socket.onOpen = nil
        socket.onText = nil
        socket.onClose = nil
    }

    private static func close(_ socket: any VoiceSocket) {
        detach(socket)
        socket.close(code: 1000)
    }

    // MARK: Shared by account

    private static var shared: (account: String, standby: VoiceStandby)?

    /// One standby for the app, signed in as `account`. A different account closes the old socket first,
    /// so a dictation never runs as someone else.
    public static func shared(account: String, endpoint: @escaping VoiceEndpointProvider, socket: @escaping VoiceSocketFactory = URLSessionVoiceSocket.factory) -> VoiceStandby {
        if let shared, shared.account == account {
            shared.standby.update(endpoint: endpoint)
            return shared.standby
        }
        shared?.standby.close()
        let standby = VoiceStandby(endpoint: endpoint, socket: socket)
        shared = (account, standby)
        return standby
    }

    /// Close the shared standby socket, for example on sign-out.
    public static func closeShared() {
        shared?.standby.close()
        shared = nil
    }
}

/// Keeps a `VoiceStandby` socket ready while it lives.
@MainActor
public final class VoiceStandbyHold {
    private let standby: VoiceStandby
    private let key: Int

    init(standby: VoiceStandby, key: Int) {
        self.standby = standby
        self.key = key
    }

    public func release() { standby.unhold(key) }

    deinit {
        let standby = standby
        let key = key
        Task { @MainActor in standby.unhold(key) }
    }
}

struct SocketBox: @unchecked Sendable {
    let socket: (any VoiceSocket)?
    init(_ socket: (any VoiceSocket)?) { self.socket = socket }
}
