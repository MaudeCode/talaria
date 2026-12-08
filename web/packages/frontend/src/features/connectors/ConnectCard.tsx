import type { ConnectorOperationView } from '@maudecode/talaria-web-contracts'
import { ArrowRight, Link2 } from 'lucide-react'
import { m } from '../../paraglide/messages.js'
import { IconButton } from '../../ui/Button'
import { DockedCard } from '../chat/DockedCard'
import { ConnectTargets, useConnectorOperation } from './ConnectTargets'

/** TAL-818: a chat's `manage_connections` card: the apps the turn waits on, until the operation settles. */
export function ConnectCard({ initial }: { initial: ConnectorOperationView }) {
  const operation = useConnectorOperation(initial)
  const { view, lost, move, running } = operation
  if (view.settled || lost) return null
  return (
    <DockedCard
      name="connect" role="region" aria-labelledby="connectCardHeading" id="connectCard"
      heading={<>
        <Link2 size={14} className="text-info" aria-hidden="true" />
        <span id="connectCardHeading">{m.connect_card_heading()}</span>
      </>}
      actions={view.can_continue && <IconButton variant="ghost" label={m.connect_card_continue()} onClick={() => move({ action: 'continue' })}><ArrowRight aria-hidden="true" /></IconButton>}
    >
      <ConnectTargets view={view} move={move} running={running} />
    </DockedCard>
  )
}
