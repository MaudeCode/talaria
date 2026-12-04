import Foundation

extension APIClient {
    /// TAL-2853: `GET /api/sessions/{id}/speech?turn=…`, the specified turn's reply as MP3 parts. Resolves once
    /// the server answers: 200 streams audio, 204 has nothing to speak, and any refusal (409
    /// `speech_stream_unsupported`, 503 `tts_unconfigured`, 429, 404) asks for the finished reply instead.
    public func openSpeechStream(sessionID: String, turnID: String) async throws -> TalkSpeechStream {
        let url = Endpoint.sessionSpeech(sessionID: sessionID, turnID: turnID).url(relativeTo: baseURL)
        let request = downloadRequest(from: url, accept: "audio/mpeg")
        let (parts, continuation) = AsyncThrowingStream<Data, Error>.makeStream()
        let delegate = SpeechStreamDelegate(parts: continuation, redirects: redirectHeaderStripper)
        let task = session.dataTask(with: request)
        task.delegate = delegate
        continuation.onTermination = { _ in task.cancel() }
        task.resume()
        let response = try await withTaskCancellationHandler {
            try await delegate.response()
        } onCancel: {
            task.cancel()
        }
        switch response.statusCode {
        case 200..<204, 205..<300:
            return .audio(parts)
        case 401:
            task.cancel()
            throw APIError.unauthorized
        case 204:
            task.cancel()
            return .empty
        default:
            task.cancel()
            return .unsupported
        }
    }
}

/// Hands the speech stream's response to its caller once, then its body as it arrives.
private final class SpeechStreamDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let parts: AsyncThrowingStream<Data, Error>.Continuation
    private let redirects: CrossOriginHeaderStripper
    private let lock = NSLock()
    private var waiter: CheckedContinuation<HTTPURLResponse, Error>?
    private var outcome: Result<HTTPURLResponse, Error>?

    init(parts: AsyncThrowingStream<Data, Error>.Continuation, redirects: CrossOriginHeaderStripper) {
        self.parts = parts
        self.redirects = redirects
    }

    func response() async throws -> HTTPURLResponse {
        try await withCheckedThrowingContinuation { continuation in
            let ready: Result<HTTPURLResponse, Error>? = lock.withLock {
                if outcome == nil { waiter = continuation }
                return outcome
            }
            if let ready { continuation.resume(with: ready) }
        }
    }

    private func settle(_ result: Result<HTTPURLResponse, Error>) {
        let waiting: CheckedContinuation<HTTPURLResponse, Error>? = lock.withLock {
            guard outcome == nil else { return nil }
            outcome = result
            defer { waiter = nil }
            return waiter
        }
        waiting?.resume(with: result)
    }

    func urlSession(
        _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        guard let http = response as? HTTPURLResponse else {
            settle(.failure(APIError.http(statusCode: -1, body: nil)))
            return completionHandler(.cancel)
        }
        settle(.success(http))
        completionHandler((200..<300).contains(http.statusCode) && http.statusCode != 204 ? .allow : .cancel)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        parts.yield(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        settle(.failure(APIError.network(underlying: error ?? URLError(.badServerResponse))))
        if let error, (error as? URLError)?.code != .cancelled {
            parts.finish(throwing: error)
        } else {
            parts.finish()
        }
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
        redirects.urlSession(session, task: task, willPerformHTTPRedirection: response, newRequest: request,
                             completionHandler: completionHandler)
    }
}
