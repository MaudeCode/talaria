// Thin wrappers over Menu rows, in the layout bundle: rerendering them costs less than the compiler's memo code.
'use no memo'
import type { ComponentProps, ReactNode } from 'react'
import { ListFilter, Search, X } from 'lucide-react'
import { m } from '../paraglide/messages.js'
import { IconButton } from '../ui/Button'
import { TextInput } from '../ui/Field'
import { cn } from '../ui/cn'
import { Menu, MenuChoiceCheckbox, MenuChoiceItem, RowContextMenu, type MenuProps } from '../ui/Menu'
import { PANEL_HEAD_BTN, PANEL_HEAD_BTN_COARSE } from './PanelHead'

/**
 * A page's one filter control (Chats TAL-1869, Kanban TAL-2087): an icon trigger that takes the accent state while any
 * filter differs from its default, with `label` saying so, over the caller's filter rows.
 */
export function FilterMenu({ label, filtered, className, children, ...menu }: Pick<MenuProps, 'header' | 'search' | 'onOpenChange'> & { label: string; filtered: boolean; className?: string; children: ReactNode }) {
  return (
    <Menu
      align="end"
      {...menu}
      // A phone's heading sits mid-drawer: moving over the trigger shows every row, where a flip would scroll half of them away.
      collisionAvoidance={{ side: 'shift' }}
      trigger={<button type="button" className={cn(PANEL_HEAD_BTN, PANEL_HEAD_BTN_COARSE, 'has-tooltip--bottom-right data-[popup-open]:after:hidden data-[filtered]:bg-accent-bg data-[filtered]:text-accent-text data-[filtered]:hover:bg-accent-bg data-[filtered]:hover:text-accent-text', className)} data-filtered={filtered ? '' : undefined} data-tooltip={label} aria-label={label}><ListFilter size={16} aria-hidden="true" /></button>}
    >
      {children}
    </Menu>
  )
}

/** A `FilterMenu`'s search box, its `header`: `label` is both its placeholder and its accessible name. */
export function FilterSearch({ label, ...input }: Omit<ComponentProps<typeof TextInput>, 'type' | 'placeholder' | 'aria-label' | 'autoComplete' | 'className'> & { label: string }) {
  return (
    <div className="relative w-56 max-w-full px-1 pt-1 pb-2">
      <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-4 top-4 text-muted" />
      <TextInput {...input} type="search" placeholder={label} aria-label={label} autoComplete="off" className="ps-8" />
    </div>
  )
}

/** One choice of a filter's radio group, checked when chosen. */
export function FilterRadioItem({ value, disabled, title, children }: { value: string; disabled?: boolean; title?: string; children: ReactNode }) {
  return <MenuChoiceItem value={value} disabled={!!disabled} closeOnClick title={title}>{children}</MenuChoiceItem>
}

/** An on/off filter row, checked while on; toggling keeps the menu open (design system §13). */
export function FilterCheckboxItem(props: Omit<ComponentProps<typeof MenuChoiceCheckbox>, 'className' | 'closeOnClick'>) {
  return <MenuChoiceCheckbox {...props} />
}

/** One active filter: its chip's words and what clearing it does. */
export interface FilterChip { key: string; label: string; clear: () => void }

/** A list's active filters as removable chips under its `FilterMenu`; each chip's button and context menu clear it. */
export function FilterChips({ label, chips }: { label: string; chips: readonly FilterChip[] }) {
  if (chips.length === 0) return null
  return (
    <ul aria-label={label} className="flex flex-wrap gap-2">
      {chips.map((chip) => {
        const clear = { label: m.logs_clear_filter({ value: chip.label }), run: chip.clear, icon: X }
        return <RowContextMenu key={chip.key} label={chip.label} actions={[clear]} trigger={<li className="flex min-w-0 max-w-full items-center rounded-md border border-border ps-2.5 text-xs text-text">
          <span className="max-w-48 truncate" title={chip.label}>{chip.label}</span>
          <IconButton variant="ghost" label={clear.label} className="size-6 [&_svg]:size-3" onClick={clear.run}><X aria-hidden="true" /></IconButton>
        </li>} />
      })}
    </ul>
  )
}
