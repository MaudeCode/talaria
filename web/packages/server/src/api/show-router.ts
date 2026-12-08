/** TAL-1968: `show` block reads. */
import { implement } from '@orpc/server'
import { showContract } from '@maudecode/talaria-web-contracts'
import { type ApiContext } from './router.js'

const os = implement(showContract).$context<ApiContext>()

export const showRouter = os.router({ show: {
  get: os.show.get.handler(({ input, context: { ctx } }) => ctx.deps.show.get(input.block_id)),
} })
