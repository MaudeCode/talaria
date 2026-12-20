import Foundation

public enum APIError: LocalizedError, Sendable {
    case invalidServerURL
    case network(underlying: Error)
    case http(statusCode: Int, body: String?)
    case decoding(underlying: Error)
    case unauthorized
    /// Something in front of Talaria Web answered: a redirect to another host, or a 401 on the public connection probe.
    case blocked

    public var errorDescription: String? {
        switch self {
        case .invalidServerURL:
            return String(localized: "Enter a valid server URL, for example https://hermes.yourdomain.com or http://<server-tailscale-ip>:8787.")
        case .network(let underlying):
            return Self.networkMessage(for: underlying)
        case .http(let statusCode, let body):
            if Self.isVanishedSession(statusCode: statusCode, body: body) {
                return String(localized: "That session no longer exists on the server. Reopen another session or create a new one.")
            }

            if let feedbackServiceMessage { return feedbackServiceMessage }

            switch statusCode {
            case -1:
                return String(localized: "The server response could not be read. Check that the URL points to a Talaria Web server.")
            case 400:
                if let message = Self.boundedServerMessage(from: body) {
                    return String(localized: "The server rejected the request: \(message)")
                }
                return String(localized: "The server rejected the request.")
            case 403:
                if let message = Self.boundedServerMessage(from: body) {
                    return String(localized: "The server refused the request: \(message)")
                }
                return String(localized: "The server refused the request. Check your access to this server.")
            case 404:
                return String(localized: "The server endpoint was not found. Check that the URL points to a Talaria Web server.")
            case 408:
                return String(localized: "The server took too long to respond. Check that the Mac is awake and the server is running.")
            case 429:
                return String(localized: "The server is receiving too many requests. Wait a moment, then try again.")
            case 500:
                return String(localized: "The Hermes server hit an internal error. Check the server logs, then try again.")
            case 502, 503, 504:
                return String(localized: "The Talaria server is unavailable. Check that it is running and that your network connection is working.")
            default:
                if let message = Self.boundedServerMessage(from: body) {
                    return String(localized: "Server returned HTTP \(statusCode): \(message)")
                }
                return String(localized: "Server returned HTTP \(statusCode).")
            }
        case .decoding:
            return String(localized: "The server response could not be read.")
        case .unauthorized:
            return String(localized: "The password was rejected. Check the server password and try again.")
        case .blocked:
            return String(localized: "This address answered from another host or an access proxy. Enter the server's final address, or add the proxy's headers under Connection headers.")
        }
    }

    public var privacySafeLogCategory: String {
        switch self {
        case .invalidServerURL:
            return "invalidServerURL"
        case .network(let underlying):
            if let urlError = underlying as? URLError {
                return "network.url.\(urlError.code.rawValue)"
            }
            return "network.other"
        case .http(let statusCode, _):
            return "http.\(statusCode)"
        case .decoding:
            return "decoding"
        case .unauthorized:
            return "unauthorized"
        case .blocked:
            return "blocked"
        }
    }

    public var serverCode: String? {
        guard case .http(_, let body) = self else { return nil }
        return Self.serverErrorPayload(from: body)?.code
    }

    static func isVanishedSession(statusCode: Int, body: String?) -> Bool {
        guard statusCode == 404 else { return false }
        return serverErrorMessage(from: body)?.localizedCaseInsensitiveContains("Session not found") == true
    }

    public var serverMessage: String? {
        guard case .http(_, let body) = self else { return nil }
        return Self.serverErrorMessage(from: body)
    }

    var feedbackServiceMessage: String? {
        switch serverMessage {
        case "feedback_unavailable":
            return String(localized: "The feedback service is unavailable. Try again later.")
        case "relay_unreachable":
            return String(localized: "The Relay feedback service could not complete the request. Try again later.")
        default:
            return nil
        }
    }

    /// TAL-1045: the classification a typed refusal carries beside its `code`, such as why an execution mode is unavailable.
    public var serverReason: String? {
        guard case .http(_, let body) = self, let body else { return nil }
        return (try? APIClient.responseDecoder().decode(ReasonRefusal.self, from: Data(body.utf8)))?.reason
    }

    /// TAL-1043: the owner's current state an owner chat's refusal carries.
    public var ownerAttachment: OwnerAttachment? {
        guard case .http(_, let body) = self, let body else { return nil }
        return (try? APIClient.responseDecoder().decode(OwnerRefusal.self, from: Data(body.utf8)))?.ownerAttachment
    }

    public var modelConfirmationRequired: ModelConfirmationRequired? {
        guard case .http(409, let body) = self, let body,
              let refusal = try? APIClient.responseDecoder().decode(ModelConfirmationRequired.self, from: Data(body.utf8)),
              refusal.type == "model_confirmation_required", !refusal.confirmToken.isEmpty, !refusal.warnings.isEmpty else { return nil }
        return refusal
    }

    public var activeStreamID: String? {
        guard case .http(let statusCode, let body) = self, statusCode == 409 else { return nil }
        return Self.serverErrorPayload(from: body)?.activeStreamId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
    }

    var indicatesMissingStream: Bool {
        guard case .http(let statusCode, let body) = self, statusCode == 404 else { return false }
        return Self.serverErrorMessage(from: body)?.localizedCaseInsensitiveContains("stream not found") == true
    }

    /// True for the documented "prompt already expired" respond rejection:
    /// HTTP 409 with `{"stale": true, …}` in the body (issue #25). Used to show
    /// a friendly expired state instead of a generic failure.
    public var indicatesExpiredPendingPrompt: Bool {
        guard case .http(let statusCode, let body) = self, statusCode == 409 else { return false }
        return Self.serverErrorPayload(from: body)?.stale == true
    }

    public static func privacySafeLogCategory(for error: Error) -> String {
        if let apiError = error as? APIError {
            return apiError.privacySafeLogCategory
        }

        if let urlError = error as? URLError {
            return "network.url.\(urlError.code.rawValue)"
        }

        if error is CancellationError {
            return "cancelled"
        }

        return "other"
    }

    public static func isCancellation(_ error: Error) -> Bool {
        if error is CancellationError {
            return true
        }

        let underlying: Error
        if case APIError.network(let wrapped) = error {
            underlying = wrapped
        } else {
            underlying = error
        }

        guard let urlError = underlying as? URLError else { return false }
        return urlError.code == .cancelled
    }

    public static func isDefinitiveWriteFailure(_ error: Error) -> Bool {
        let local = error as NSError
        if local.domain == APIClient.reasoningScopeUnsupportedErrorDomain, local.code == 1 { return true }
        guard let apiError = error as? APIError else { return false }
        switch apiError {
        case .unauthorized, .invalidServerURL:
            return true
        case let .http(statusCode, _):
            return (400..<500).contains(statusCode) && statusCode != 408
        // Another host answered: the server may have committed the write before redirecting.
        case .network, .decoding, .blocked:
            return false
        }
    }
}

private extension APIError {
    struct ErrorPayload: Decodable {
        let error: String?
        let message: String?
        let detail: String?
        let code: String?
        let stale: Bool?
        let activeStreamId: String?

        enum CodingKeys: String, CodingKey {
            case error, message, detail, code, stale
            case activeStreamId
        }
    }

    static func networkMessage(for error: Error) -> String {
        let underlying: Error
        if case APIError.network(let wrapped) = error {
            underlying = wrapped
        } else {
            underlying = error
        }

        guard let urlError = underlying as? URLError else {
            return String(localized: "Could not reach the server. Check the URL and network connection.")
        }

        switch urlError.code {
        case .timedOut:
            return String(localized: "The server took too long to respond. Check that the Mac is awake and the server is running.")
        case .cannotFindHost, .dnsLookupFailed:
            return String(localized: "Could not find that server. Check the server URL.")
        case .cannotConnectToHost, .networkConnectionLost:
            return String(localized: "Could not connect to the server. Check that Talaria Web is running.")
        case .notConnectedToInternet, .dataNotAllowed:
            return String(localized: "This device is offline. Connect to the internet, then try again.")
        case .secureConnectionFailed,
             .serverCertificateHasBadDate,
             .serverCertificateUntrusted,
             .serverCertificateHasUnknownRoot,
             .serverCertificateNotYetValid:
            return String(localized: "The HTTPS connection failed. Check the server URL and certificate.")
        case .appTransportSecurityRequiresSecureConnection:
            return String(localized: "iOS blocked this insecure HTTP connection. Use HTTPS, or use a Tailscale IP in the 100.64.0.0/10 range.")
        case .cancelled:
            return String(localized: "The request was cancelled.")
        default:
            return String(localized: "Could not reach the server. Check the URL and network connection.")
        }
    }

    static func serverErrorMessage(from body: String?) -> String? {
        guard let payload = serverErrorPayload(from: body) else { return nil }
        let message = payload.error ?? payload.message ?? payload.detail
        return message?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
    }

    /// Server text that reaches an alert, capped so a long or hostile body cannot
    /// crowd out the guidance around it. The cap counts Unicode scalars, so a
    /// single grapheme cluster carrying thousands of combining marks is bounded
    /// too. Classification helpers keep reading the untruncated message.
    static func boundedServerMessage(from body: String?) -> String? {
        guard let message = serverErrorMessage(from: body) else { return nil }
        guard message.unicodeScalars.count > 200 else { return message }
        return String(String.UnicodeScalarView(message.unicodeScalars.prefix(199))) + "…"
    }

    static func serverErrorPayload(from body: String?) -> ErrorPayload? {
        guard let body, let data = body.data(using: .utf8) else { return nil }
        return try? APIClient.responseDecoder().decode(ErrorPayload.self, from: data)
    }
}

private struct ReasonRefusal: Decodable {
    let reason: String?
}

private struct OwnerRefusal: Decodable {
    let ownerAttachment: OwnerAttachment?
}

private extension String {
    var nilIfEmpty: String? {
        isEmpty ? nil : self
    }
}

/// The server's typed model-switch refusal. Unknown warning kinds keep their server wording.
public struct ModelConfirmationRequired: Decodable, Equatable, Sendable {
    public struct Warning: Decodable, Equatable, Sendable {
        public let kind: String
        public let title: String
        public let model: String
        public let provider: String
        public let message: String
    }
    public let error: String
    public let type: String
    public let warnings: [Warning]
    let confirmToken: String
}
