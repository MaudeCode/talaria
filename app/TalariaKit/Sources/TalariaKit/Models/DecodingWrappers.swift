import Foundation

// TAL-2997: what generated decoding lacks for a server model. A missing or null key reads a declared default, one bad
// list element is skipped, and an unknown enum case maps to a fallback case. A wrong JSON type still throws: the server
// validates each response against its contract, so a field arrives with the type the contract declares.

/// The value `@Default` reads for a missing or null key.
public protocol DecodingDefault {
    associatedtype Value: Decodable
    static var value: Value { get }
}

public enum DefaultFalse: DecodingDefault { public static var value: Bool { false } }
public enum DefaultTrue: DecodingDefault { public static var value: Bool { true } }
public enum DefaultEmpty<Value: Decodable & RangeReplaceableCollection>: DecodingDefault { public static var value: Value { Value() } }

@propertyWrapper
public struct Default<Source: DecodingDefault>: Decodable {
    public var wrappedValue: Source.Value

    public init(wrappedValue: Source.Value) { self.wrappedValue = wrappedValue }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        wrappedValue = container.decodeNil() ? Source.value : try container.decode(Source.Value.self)
    }
}

@propertyWrapper
public struct LossyArray<Element: Decodable>: Decodable {
    public var wrappedValue: [Element]

    public init(wrappedValue: [Element]) { self.wrappedValue = wrappedValue }

    public init(from decoder: Decoder) throws {
        var elements = try decoder.unkeyedContainer()
        wrappedValue = elements.decodeLossyElements(Element.self)
    }
}

/// A server enum whose unknown raw value reads as `fallback` instead of failing its model.
public protocol DecodingFallback: RawRepresentable, Decodable where RawValue: Decodable {
    static var fallback: Self { get }
}

extension DecodingFallback {
    public init(from decoder: Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(RawValue.self)) ?? .fallback
    }
}

extension KeyedDecodingContainer {
    public func decode<Source>(_ type: Default<Source>.Type, forKey key: Key) throws -> Default<Source> {
        Default(wrappedValue: try decodeIfPresent(Source.Value.self, forKey: key) ?? Source.value)
    }

    public func decode<Element>(_ type: LossyArray<Element>.Type, forKey key: Key) throws -> LossyArray<Element> {
        try decodeIfPresent(LossyArray<Element>.self, forKey: key) ?? LossyArray(wrappedValue: [])
    }
}

extension Default: Equatable where Source.Value: Equatable {}
extension Default: Hashable where Source.Value: Hashable {}
extension Default: Sendable where Source.Value: Sendable {}
extension Default: Encodable where Source.Value: Encodable {
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(wrappedValue)
    }
}

extension LossyArray: Equatable where Element: Equatable {}
extension LossyArray: Hashable where Element: Hashable {}
extension LossyArray: Sendable where Element: Sendable {}
extension LossyArray: Encodable where Element: Encodable {
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(wrappedValue)
    }
}
