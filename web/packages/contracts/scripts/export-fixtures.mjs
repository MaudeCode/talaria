// Exports one JSON Schema per sidecar method result to sidecar/tests/fixtures/schemas.json
// so the Python suite validates the real sidecar against the same contract the
// TypeScript server and fake sidecar are typed by. The `server.*` methods the sidecar
// calls go to server_schemas.json with both directions: what the sidecar sends, and
// what the server answers. TAL-2322: the Agent tool presentation table goes to the shared
// contracts/fixtures/tool-presentations.json, which the sidecar checks against the Agent's tool registry.
// TAL-3021: each file holds one sorted key per line with its value compact on that line, so a change to one method or
// tool is a one-line diff.
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { SIDECAR_METHODS, SIDECAR_SERVER_METHODS, TOOL_PRESENTATIONS } from '../dist/index.js'

function writeFixture(path, entries) {
  const lines = Object.keys(entries).sort().map((key) => `  ${JSON.stringify(key)}: ${JSON.stringify(entries[key])}`)
  writeFileSync(path, `{\n${lines.join(',\n')}\n}\n`)
}

const target = resolve(import.meta.dirname, '../../../sidecar/tests/fixtures/schemas.json')
const schemas = {}
for (const [name, method] of Object.entries(SIDECAR_METHODS)) {
  schemas[name] = z.toJSONSchema(method.result, { target: 'draft-2020-12', io: 'output' })
}
writeFixture(target, schemas)
console.log(`export-fixtures: wrote ${Object.keys(schemas).length} result schemas to ${target}`)

const serverTarget = resolve(import.meta.dirname, '../../../sidecar/tests/fixtures/server_schemas.json')
const serverSchemas = {}
for (const [name, method] of Object.entries(SIDECAR_SERVER_METHODS)) {
  serverSchemas[name] = {
    params: z.toJSONSchema(method.params, { target: 'draft-2020-12', io: 'input' }),
    result: z.toJSONSchema(method.result, { target: 'draft-2020-12', io: 'output' }),
  }
}
writeFixture(serverTarget, serverSchemas)
console.log(`export-fixtures: wrote ${Object.keys(serverSchemas).length} server method schemas to ${serverTarget}`)

const presentationsTarget = resolve(import.meta.dirname, '../../../../contracts/fixtures/tool-presentations.json')
writeFixture(presentationsTarget, TOOL_PRESENTATIONS)
console.log(`export-fixtures: wrote ${Object.keys(TOOL_PRESENTATIONS).length} Agent tool presentations to ${presentationsTarget}`)
