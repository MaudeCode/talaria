import { Check } from 'lucide-react'
import { cn } from '../../ui/cn'

/** One choice in a Settings picker dialog (voices, generation models): its name, a check while chosen, and one detail line. */
export function PickerOption({ name, detail, chosen, onChoose }: { name: string; detail?: string | null | undefined; chosen: boolean; onChoose: () => void }) {
  return (
    <button type="button" aria-pressed={chosen} className={cn('flex min-w-0 flex-1 flex-col items-start rounded-md px-2 py-1 text-start hover:bg-hover', chosen && 'text-accent-text')} onClick={onChoose}>
      <span className="flex max-w-full items-center gap-1.5 text-sm font-medium"><span className="truncate">{name}</span>{chosen && <Check size={14} aria-hidden="true" />}</span>
      {detail && <span className="line-clamp-2 text-xs text-muted">{detail}</span>}
    </button>
  )
}
