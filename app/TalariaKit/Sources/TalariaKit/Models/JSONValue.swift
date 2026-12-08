import Foundation

public enum JSONValue: Codable, Equatable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()

        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else {
            self = .object(try container.decode([String: JSONValue].self))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()

        switch self {
        case .string(let value):
            try container.encode(value)
        case .number(let value):
            try container.encode(value)
        case .bool(let value):
            try container.encode(value)
        case .object(let value):
            try container.encode(value)
        case .array(let value):
            try container.encode(value)
        case .null:
            try container.encodeNil()
        }
    }
}

extension JSONValue {
    /// The server model this already-decoded JSON field holds, read with `APIClient.responseDecoder()` like the response
    /// it came in; nil when it does not decode.
    func decoded<Model: Decodable>(as type: Model.Type) -> Model? {
        guard let data = try? JSONEncoder().encode(self) else { return nil }
        return try? APIClient.responseDecoder().decode(type, from: data)
    }
}

/// Per-decoded-instance identity for malformed or older rows that omit their
/// authoritative ID. Equality and hashing intentionally ignore the token so it
/// does not change the model's payload-value semantics.
struct DecodedIdentityToken: Hashable, Sendable {
    let value = UUID().uuidString

    static func == (_ lhs: DecodedIdentityToken, _ rhs: DecodedIdentityToken) -> Bool {
        true
    }

    func hash(into hasher: inout Hasher) {}
}
