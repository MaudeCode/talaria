import type { ConnectorOperationView } from '@maudecode/talaria-web-contracts'
import { ArrowRight, Link2 } from 'lucide-react'
import { m } from '../../paraglide/messages.js'
import { IconButton } from '../../ui/Button'
import { DockedCard } from '../chat/DockedCard'
import { ConnectTargets, useConnectorOperation } from './ConnectTargets'

const CARD_HEADING: Record<NonNullable<ConnectorOperationView['card_action']>, () => string> = {
  install: m.connect_card_mcp_install_heading,
  update: m.connect_card_mcp_update_heading,
  enable: m.connect_card_mcp_enable_heading,
  disable: m.connect_card_mcp_disable_heading,
  remove: m.connect_card_mcp_remove_heading,
  authorize: m.connect_card_mcp_authorize_heading,
}

/** TAL-818: a chat's `manage_connections` card: the apps the turn waits on, until the operation settles. */
export function ConnectCard({ initial }: { initial: ConnectorOperationView }) {
  const operation = useConnectorOperation(initial)
  const { view, lost, move, running } = operation
  if (view.settled || lost) return null
  const heading = view.card_action ? CARD_HEADING[view.card_action]() : m.connect_card_heading()
  return (
    <DockedCard
      name="connect" role="region" aria-labelledby="connectCardHeading" id="connectCard"
      heading={<>
        <Link2 size={14} className="text-info" aria-hidden="true" />
        <span id="connectCardHeading">{heading}</span>
      </>}
      actions={view.can_continue && <IconButton variant="ghost" label={m.connect_card_continue()} onClick={() => move({ action: 'continue' })}><ArrowRight aria-hidden="true" /></IconButton>}
    >
      <ConnectTargets view={view} move={move} running={running} />
    </DockedCard>
  )
}
