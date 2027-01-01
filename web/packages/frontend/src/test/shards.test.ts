import { expect, it } from 'vitest'
import { dealShards } from './shards'

it('deals every file to one shard by recorded time, whatever order the files arrive in', () => {
  // `gone` was deleted since the record, and `new` weighs the median, 3 s.
  const recorded = { slow: 9, a: 5, b: 3, c: 2, d: 1, gone: 40 }
  const shards = [['slow'], ['a', 'c'], ['b', 'new', 'd']]
  expect(dealShards(['a', 'b', 'c', 'd', 'new', 'slow'], recorded, 3)).toEqual(shards)
  expect(dealShards(['slow', 'new', 'd', 'c', 'b', 'a'], recorded, 3)).toEqual(shards)
})
