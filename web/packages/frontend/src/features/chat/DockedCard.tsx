import { createElement, useState, type HTMLAttributes, type ReactNode } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { m } from '../../paraglide/messages.js'
import { IconButton } from '../../ui/Button'
import { cn } from '../../ui/cn'

/**
 * TAL-2982: the shell of a card docked above the composer (approval, clarification, password-manager prompt, connect):
 * the card, its inner panel and its heading row, styled by `<name>-card`, `-inner` and `-header` in `approvals.css`.
 * `heading` leads the row and `actions` end it; a `collapsible` card folds to that row.
 */
export function DockedCard({ name, as = 'div', heading, actions, collapsible, inner, className, children, ...rest }: HTMLAttributes<HTMLElement> & {
  name: 'approval' | 'clarify' | 'vault' | 'connect'
  as?: 'div' | 'form'
  autoComplete?: string
  heading: ReactNode
  actions?: ReactNode
  collapsible?: boolean
  inner?: HTMLAttributes<HTMLDivElement>
}) {
  const [collapsed, setCollapsed] = useState(false)
  return createElement(as, { ...rest, className: cn(`${name}-card`, collapsed && 'collapsed', className) },
    <div {...inner} className={cn(`${name}-inner`, inner?.className)}>
      <div className={`${name}-header flex items-center gap-2 text-sm font-semibold text-text`}>
        {heading}
        <span className="flex-1" />
        {collapsible && <IconButton label={collapsed ? m.approval_expand() : m.approval_collapse()} className="h-7 w-7" aria-expanded={!collapsed} onClick={() => setCollapsed((c) => !c)}>{collapsed ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}</IconButton>}
        {actions}
      </div>
      {collapsible ? <div className={cn(collapsed && 'hidden')}>{children}</div> : children}
    </div>,
  )
}
