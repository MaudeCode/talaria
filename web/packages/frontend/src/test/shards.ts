import { writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Reporter, TestModule } from 'vitest/node'

/**
 * Deals files to `count` shards by their recorded seconds (file-times.json), slowest first, each to the shard with the
 * least time so far. An unrecorded file weighs the median. A stale record only skews the balance: every file still goes
 * to exactly one shard, slowest first, and each shard's job deals the same way whatever order its files arrive in.
 */
export function dealShards(files: readonly string[], recorded: Readonly<Record<string, number>>, count: number): string[][] {
  const known = files.flatMap((file) => recorded[file] ?? []).sort((a, b) => a - b)
  const median = known[Math.floor(known.length / 2)] ?? 1
  const seconds = (file: string) => recorded[file] ?? median
  const shards = Array.from({ length: count }, () => ({ total: 0, files: [] as string[] }))
  for (const file of [...files].sort((a, b) => seconds(b) - seconds(a) || (a < b ? -1 : 1))) {
    const shard = shards.reduce((least, next) => next.total < least.total ? next : least)
    shard.total += seconds(file)
    shard.files.push(file)
  }
  return shards.map((shard) => shard.files)
}

/** `npm test -- --reporter=default --reporter=./src/test/shards.ts --maxWorkers=4` records each file's seconds. */
export default class RecordFileTimes implements Reporter {
  onTestRunEnd(modules: readonly TestModule[]): void {
    const times = modules.map((module): [string, number] => {
      const time = module.diagnostic()
      // A shared worker loads its page and most modules once, so their cost belongs to no one file.
      const loading = module.project.config.isolate ? time.environmentSetupDuration + time.prepareDuration + time.collectDuration : 0
      return [relative(module.project.config.root, module.moduleId), Number(((loading + time.setupDuration + time.duration) / 1000).toFixed(2))]
    })
    writeFileSync(join(import.meta.dirname, 'file-times.json'), `${JSON.stringify(Object.fromEntries(times.sort(([a], [b]) => a < b ? -1 : 1)), null, 1)}\n`)
  }
}
