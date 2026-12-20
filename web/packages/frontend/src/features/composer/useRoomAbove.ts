import { useLayoutEffect, useState, type RefObject } from 'react'

/**
 * The room in px between the top of an upward-opening popup's card (its parent) and the top of the chat stage (the area
 * under the header; `main` outside a chat), less `inset` for the popup's gap and margin. Measured after every render
 * while `open`, and on window and visual-viewport resizes (TAL-2627, TAL-3275).
 */
export function useRoomAbove(ref: RefObject<HTMLElement | null>, inset: number, open = true) {
  const [room, setRoom] = useState<number>()
  useLayoutEffect(() => {
    const el = ref.current
    const card = el?.parentElement
    if (!open || !el || !card) return
    const fit = () => setRoom(Math.max(0, Math.floor(card.getBoundingClientRect().top - (el.closest('.chat-stage, main')?.getBoundingClientRect().top ?? 0) - inset)))
    fit()
    window.addEventListener('resize', fit)
    window.visualViewport?.addEventListener('resize', fit)
    return () => { window.removeEventListener('resize', fit); window.visualViewport?.removeEventListener('resize', fit) }
  })
  return room
}
