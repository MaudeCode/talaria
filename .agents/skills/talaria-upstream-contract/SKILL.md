---
name: talaria-upstream-contract
description: Verify Talaria API requests, decoding, HTTP/SSE transport, and server compatibility against the local monorepo Web component.
---

# Talaria Web contract

Read root `CONTRACT_TESTS.md`, `web/packages/contracts` (the route, SSE, and sidecar
schemas), and the relevant `web/packages/server/src/api/*` handler before changing
app requests, JSON decoding, or streaming. `web/` is the source of truth.

Clients are display-only (root `AGENTS.md`, server-owned state). Before app logic
uses a value, confirm the server ships it as a contract field; when it does not,
add that field in `web/packages/contracts` and the server first.

Verify method, route, parameters, response shape, and SSE event sequence. Reuse
root `contracts/` versions (`contracts/web-api.openapi.json` is generated from the
contract package) and synthetic fixtures across Swift, Python, and TypeScript.
Keep request building, decoding, persistence, and presentation aligned.

Decoding rule (TAL-2997): every decode of server data, a `JSONValue` field
re-decoded included, goes through `APIClient.responseDecoder()`, which converts
snake case keys to camel case; a `…ID` or `…URL` property names its camel case
key (`sessionId`, `logoUrl`). Device-persisted stores and the offline cache keep
their own plain decoder. A server model ignores unknown fields, reads a missing
or null optional as nil or its declared default (`@Default`), maps an unknown
enum case to a fallback (`DecodingFallback`), and skips one bad list element
(`@LossyArray`). It does not accept a wrong JSON type for a field the contract
gives one type on a response the server validates against its zod schema.
Hand-written coercion stays only for data nothing validates: SSE frames,
WebSocket messages and raw handlers, fields typed `Json` or a `string | number`
union, routes with untyped output and keys a loose object does not declare, and
device-persisted data. Check a field against the newest Stable tag's contract,
not HEAD. `ContractFixtureDecodeTests` decodes every fixture in
`contracts/fixtures/` into its App model and compares the result with its
committed reference; a new fixture is mapped there or named in its skip list.

From `app/`, run `scripts/validate-upstream-contract`. It builds and boots the Node
server with disposable state on the fixture replay sidecar
(`web/sidecar/scripts/replay_sidecar.py`, no Hermes Agent needed) and runs the
HTTP/SSE probe plus focused Swift checks. `--ref <monorepo-ref>` exports an
immutable candidate's Web tree; `--server-only` is the Linux half. Neither option
touches live state. A Web change that alters a probed response also updates
`contracts/fixtures/live-responses.json` with `--server-only --update-fixture`.

Record the monorepo revision, dirty-source status, artifact directory, checks,
and any failed endpoint/decoder boundary. Use `$talaria-ios-testing` for the
required app suite.
