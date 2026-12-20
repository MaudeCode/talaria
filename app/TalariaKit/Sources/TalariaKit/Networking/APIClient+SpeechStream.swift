import Foundation

extension APIClient {
    /// TAL-2853: `GET /api/sessions/{id}/speech?turn=…&format=pcm`, the specified turn's reply as it is written: raw PCM
    /// from a voice that streams it, else MP3 (TAL-3141). Resolves once the server answers: 200 streams audio in the
    /// format its `Content-Type` names, 204 has nothing to speak, a failure naming its condition (TAL-3085) is
    /// `.failed`, and any other refusal (409 `speech_stream_unsupported`, 503 `tts_unconfigured`, 429, 404) asks for the
    /// finished reply instead.
    public func openSpeechStream(sessionID: String, turnID: String) async throws -> TalkSpeechStream {
        let url = Endpoint.sessionSpeech(sessionID: sessionID, turnID: turnID).url(relativeTo: baseURL)
        let (request, redirectGuard) = downloadRequest(from: url, accept: "audio/pcm, audio/mpeg")
        let (parts, continuation) = AsyncThrowingStream<Data, Error>.makeStream()
        let delegate = SpeechStreamDelegate(parts: continuation, redirects: redirectGuard)
        let task = session.dataTask(with: request)
        task.delegate = delegate
        continuation.onTermination = { _ in task.cancel() }
        task.resume()
        let (response, refusal) = try await withTaskCancellationHandler {
            try await delegate.response()
        } onCancel: {
            task.cancel()
        }
        switch response.statusCode {
        case 200..<204, 205..<300:
            guard let format = Self.speechFormat(response) else {
                task.cancel()
                return .unsupported
            }
            return .audio(parts, format)
        case 401:
            throw APIError.unauthorized
        case 204:
            task.cancel()
            return .empty
        default:
            let body = refusal.map { String(decoding: $0, as: UTF8.self) }
            return APIError.http(statusCode: response.statusCode, body: body).voiceFailure.map(TalkSpeechStream.failed) ?? .unsupported
        }
    }
}

extension APIClient {
    /// `audio/pcm` at the rate and channel count its headers name, nil when they name none; anything else is MP3.
    static func speechFormat(_ response: HTTPURLResponse) -> TalkAudioFormat? {
        guard response.mimeType == "audio/pcm" else { return .mp3 }
        guard let rate = response.value(forHTTPHeaderField: "X-Audio-Sample-Rate").flatMap(Double.init), rate > 0,
              let channels = response.value(forHTTPHeaderField: "X-Audio-Channels").flatMap(Int.init), channels > 0
        else { return nil }
        return .pcm(sampleRate: rate, channels: channels)
    }
}

extension APIError {
    /// TAL-3085: the condition a failed `POST /api/tts` or speech stream names; nil from servers that name none.
    var voiceFailure: TalkVoiceFailure? {
        guard case .http(_, let body) = self, let body else { return nil }
        return (try? APIClient.responseDecoder().decode(VoiceFailureBody.self, from: Data(body.utf8)))?.condition
    }

    private struct VoiceFailureBody: Decodable {
        let condition: TalkVoiceFailure
    }
}

/// Hands the speech stream's response to its caller once, then its body as it arrives. A refusal's body is read whole
/// first and handed over with it, for the condition it names.
private final class SpeechStreamDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    typealias Answer = (response: HTTPURLResponse, refusal: Data?)

    private let parts: AsyncThrowingStream<Data, Error>.Continuation
    private let redirects: CrossOriginHeaderStripper
    private let lock = NSLock()
    private var waiter: CheckedContinuation<Answer, Error>?
    private var outcome: Result<Answer, Error>?
    /// A refusal's response while its body arrives.
    private var refused: HTTPURLResponse?
    private var refusal = Data()

    init(parts: AsyncThrowingStream<Data, Error>.Continuation, redirects: CrossOriginHeaderStripper) {
        self.parts = parts
        self.redirects = redirects
    }

    func response() async throws -> Answer {
        try await withCheckedThrowingContinuation { continuation in
            let ready: Result<Answer, Error>? = lock.withLock {
                if outcome == nil { waiter = continuation }
                return outcome
            }
            if let ready { continuation.resume(with: ready) }
        }
    }

    private func settle(_ result: Result<Answer, Error>) {
        let waiting: CheckedContinuation<Answer, Error>? = lock.withLock {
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
        switch http.statusCode {
        case 204, 401:
            settle(.success((http, nil)))
            completionHandler(.cancel)
        case 200..<300:
            settle(.success((http, nil)))
            completionHandler(.allow)
        default:
            lock.withLock { refused = http }
            completionHandler(.allow)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let isRefusal = lock.withLock {
            guard refused != nil else { return false }
            refusal.append(data)
            return true
        }
        if !isRefusal { parts.yield(data) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let refusal = lock.withLock { refused.map { ($0, self.refusal) } }
        // A refusal whose body was cut off still names its status.
        if let refusal { settle(.success((refusal.0, error == nil ? refusal.1 : nil))) }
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
