import Foundation

extension APIClient {
    /// A started WebSocket to `endpoint` on this server, with its login and profile cookies, custom headers and client
    /// identity. A redirect is refused, so none of them reaches another host.
    func openWebSocket(_ endpoint: Endpoint) throws -> URLSessionWebSocketTask {
        guard var url = URLComponents(url: endpoint.url(relativeTo: baseURL), resolvingAgainstBaseURL: false),
              let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http"
        else { throw APIError.invalidServerURL }
        url.scheme = scheme == "https" ? "wss" : "ws"
        guard let socketURL = url.url else { throw APIError.invalidServerURL }
        var request = URLRequest(url: socketURL)
        customHeaderProvider().apply(to: &request)
        AppConfig.applyClientIdentity(to: &request)
        let task = session.webSocketTask(with: request)
        task.delegate = WebSocketRedirectGuard()
        return task
    }
}

/// Never send the login, custom headers or the socket's data to a redirected socket.
private final class WebSocketRedirectGuard: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
