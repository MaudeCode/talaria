/** TAL-1963: decision review routes; the store owns visibility, validation and every derived field. */
import { implement } from '@orpc/server'
import { decisionsContract } from '@maudecode/talaria-web-contracts'
import { type ApiContext } from './router.js'

const os = implement(decisionsContract).$context<ApiContext>()

export const decisionsRouter = os.router({ decisions: {
  list: os.decisions.list.handler(({ context: { ctx } }) => ctx.deps.decisions.list()),
  get: os.decisions.get.handler(({ input, context: { ctx } }) => ctx.deps.decisions.get(input.review_id)),
  answer: os.decisions.answer.handler(({ input, context: { ctx } }) => ctx.deps.decisions.answer(input)),
  submit: os.decisions.submit.handler(({ input, context: { ctx } }) => ctx.deps.decisions.submit(input.review_id)),
  cancel: os.decisions.cancel.handler(({ input, context: { ctx } }) => ctx.deps.decisions.cancel(input.review_id)),
} })
