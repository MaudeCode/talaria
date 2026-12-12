/**
 * TAL-2855: Talk mode's views, drawn from the approved mocks: the Talk button in the send button's place, the strip in
 * the composer row and the full-screen view over the whole window. Every colour is a theme token.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { m } from '../../paraglide/messages.js'
import { prefersReducedMotion } from '../../lib/motion'
import type { LiveTurn } from '../../stream/reducer'
import { cn } from '../../ui/cn'
import { getTalkSession, setTalkSize, talkState, VOICED, type TalkSnapshot, type TalkState } from './talk'

const WORD: Record<TalkState, () => string> = { listening: m.talk_listening, thinking: m.talk_thinking, speaking: m.talk_speaking, muted: m.talk_muted }

/** The reply as the transcript receives it: the live turn's text segments. */
export const talkReplyText = (turn: LiveTurn | null): string => (turn?.segments ?? []).flatMap((s) => s.kind === 'text' ? [s.text] : []).join('\n\n')

const svg = { fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round', viewBox: '0 0 24 24', 'aria-hidden': true } as const
const MicIcon = ({ size, slash }: { size: number; slash: boolean }) => (
  <svg {...svg} width={size} height={size} strokeWidth={1.9}><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M9 21h6" />{slash && <path d="M4 3.5l16 17" strokeWidth={2.4} />}</svg>
)
const EndIcon = ({ size, weight }: { size: number; weight: number }) => <svg {...svg} width={size} height={size} strokeWidth={weight}><path d="M6 6l12 12M18 6L6 18" /></svg>

export function TalkButton({ onStart }: { onStart: () => void }) {
  // The phone's collapsed composer expands when focus enters it, which would move the button between press and release.
  return (
    <button type="button" className="send-btn talk-btn has-tooltip has-tooltip--left" id="btnTalk" data-tooltip={m.talk_mode()} aria-label={m.talk_mode()} onMouseDown={(e) => { e.preventDefault() }} onClick={onStart}>
      <svg {...svg} width={18} height={18} strokeWidth={2.5}><path d="M4 10.5v3M8 7v10M12 3.5v17M16 8v8M20 10.5v3" /></svg>
    </button>
  )
}

// ── the ring: one bar meter bent into a circle (the mock's goal() and draw(), same numbers) ──────────────────────

interface Pose { amp: number; glow: number; mix: number; comet: number; dim: number }
function goal(state: TalkState, voiced: boolean): Pose {
  if (state === 'listening') return { amp: voiced ? 1 : .1, glow: voiced ? .1 : .03, mix: 0, comet: 0, dim: 0 }
  if (state === 'thinking') return { amp: .05, glow: .12, mix: 1, comet: 1, dim: .55 }
  if (state === 'speaking') return { amp: 1, glow: .5, mix: 1, comet: 0, dim: 0 }
  return { amp: .02, glow: 0, mix: 0, comet: 0, dim: .72 }
}
/** The mock's own envelope at time `t`: what moves the ring where no audio drives it. */
const idleEnv = (t: number) => .3 + .7 * Math.abs(Math.sin(t * 3.3) * Math.sin(t * 1.7 + 1))
/** The strip meter's held pose: the mock's `loud` keyframes at t = 0 with its per-bar delays. */
const STILL_BARS = [.53, .65, .8, .88, .57]
/** Below this level the microphone is silence: the mock's unvoiced ring. */

/** A theme token as RGB, through the canvas so any CSS colour (a mix, a skin's format) resolves. */
function tokenRgb(el: HTMLElement, token: string): [number, number, number] {
  const probe = document.createElement('canvas')
  probe.width = probe.height = 1
  const ctx = probe.getContext('2d', { willReadFrequently: true })
  if (!ctx) return [255, 255, 255]
  // Without `transition: none` a theme's colour transition reports the previous colour.
  el.style.setProperty('transition', 'none')
  el.style.setProperty('color', `var(${token})`)
  ctx.fillStyle = getComputedStyle(el).color
  el.style.removeProperty('color')
  el.style.removeProperty('transition')
  ctx.fillRect(0, 0, 1, 1)
  const [r = 255, g = 255, b = 255] = ctx.getImageData(0, 0, 1, 1).data
  return [r, g, b]
}

export function draw(cx: CanvasRenderingContext2D, P: Pose, env: number, t: number, ink: readonly number[], acc: readonly number[]): void {
  const tone = (mix: number, k: number) => acc.map((c, i) => Math.round((ink[i] ?? 0) + (c * k - (ink[i] ?? 0)) * mix)).join(',')
  cx.clearRect(0, 0, 600, 600); cx.save(); cx.translate(300, 300)
  const g = cx.createRadialGradient(0, 0, 20, 0, 0, 290), ga = P.glow * (.55 + .45 * env)
  g.addColorStop(0, `rgba(${tone(P.mix, .85)},${String(ga)})`); g.addColorStop(1, 'rgba(0,0,0,0)')
  cx.fillStyle = g; cx.fillRect(-300, -300, 600, 600)
  cx.lineCap = 'round'; cx.lineWidth = 7; const N = 60
  for (let i = 0; i < N; i++) {
    const a = i / N * Math.PI * 2 - Math.PI / 2, n = .5 + .5 * Math.sin(i * .9 + t * 4.2) * Math.sin(i * .37 - t * 2.3)
    const comet = Math.pow(Math.max(0, Math.cos(a - t * 3.2)), 6) * P.comet
    const len = 6 + P.amp * env * n * 78 + comet * 26, r0 = 176 - len * .28
    const alpha = Math.min(1, (1 - P.dim) * (.5 + .5 * n) + comet * .85)
    cx.strokeStyle = `rgba(${tone(P.mix, .72 + .28 * n)},${String(alpha)})`
    cx.beginPath(); cx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0); cx.lineTo(Math.cos(a) * (r0 + len), Math.sin(a) * (r0 + len)); cx.stroke()
  }
  cx.restore()
}

/**
 * A ring canvas sized to `size` in the theme's colours; `paint` draws it and returns its own cleanup. A theme, skin or
 * accent change while Talk mode runs repaints it in the new colours.
 */
function useRingCanvas(size: number, live: boolean, paint: (cx: CanvasRenderingContext2D, ink: () => number[], acc: () => number[]) => (() => void) | undefined) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const painter = useRef(paint)
  useLayoutEffect(() => { painter.current = paint })
  useEffect(() => {
    const paint = painter.current
    const el = canvas.current
    const cx = el?.getContext('2d')
    if (!el || !cx) return
    const dpr = Math.min(window.devicePixelRatio || 1, 3)
    el.width = el.height = Math.round(size * dpr)
    cx.setTransform(el.width / 600, 0, 0, el.width / 600, 0, 0)
    let ink = tokenRgb(el, '--strong'), acc = tokenRgb(el, '--accent')
    let stop = paint(cx, () => ink, () => acc)
    const recolour = new MutationObserver(() => { ink = tokenRgb(el, '--strong'); acc = tokenRgb(el, '--accent'); stop?.(); stop = paint(cx, () => ink, () => acc) })
    recolour.observe(document.documentElement, { attributes: true })
    return () => { recolour.disconnect(); stop?.() }
  }, [size, live])
  return canvas
}

/** Reduced motion: one state's still frame, the mock's t = 1.3 with its own envelope, Listening voiced. */
function StillRing({ state, size, leaving, onLeft }: { state: TalkState; size: number; leaving: boolean; onLeft: () => void }) {
  const canvas = useRingCanvas(size, false, (cx, ink, acc) => { draw(cx, goal(state, state === 'listening'), idleEnv(1.3), 1.3, ink(), acc()); return undefined })
  return <canvas ref={canvas} className={cn('talk-ring', leaving && 'is-leaving')} onAnimationEnd={leaving ? onLeft : undefined} style={{ width: size, height: size }} aria-hidden="true" />
}

/** The moving ring: the reply's or the microphone's level drives Speaking and voiced Listening; elsewhere the mock's own envelope moves it. */
function LiveRing({ state, size, visible }: { state: TalkState; size: number; visible: boolean }) {
  const stateRef = useRef(state)
  useLayoutEffect(() => { stateRef.current = state })
  const canvas = useRingCanvas(size, visible, (cx, ink, acc) => {
    if (!visible) return undefined
    const P = { ...goal(stateRef.current, false) }
    let frame = 0
    const tick = (ms: number) => {
      const t = ms / 1000 + 1.3
      const level = getTalkSession()?.level() ?? 0
      const current = stateRef.current
      const voiced = level > VOICED
      const G = goal(current, voiced)
      for (const k of Object.keys(P) as (keyof Pose)[]) P[k] += (G[k] - P[k]) * .12
      draw(cx, P, current === 'speaking' || (current === 'listening' && voiced) ? level : idleEnv(t), t, ink(), acc())
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => { cancelAnimationFrame(frame) }
  })
  return <canvas ref={canvas} className="talk-ring" style={{ width: size, height: size }} aria-hidden="true" />
}

/** Under reduced motion each state change cross-fades the previous still frame out and the new one in. */
function TalkRing({ state, size, visible }: { state: TalkState; size: number; visible: boolean }) {
  const [still] = useState(prefersReducedMotion)
  const [frames, setFrames] = useState([{ state, id: 0 }])
  const last = frames[frames.length - 1]
  if (still && last && last.state !== state) setFrames([{ ...last }, { state, id: last.id + 1 }])
  if (!still) return <LiveRing state={state} size={size} visible={visible} />
  return <>{frames.map((frame, i) => <StillRing key={frame.id} state={frame.state} size={size} leaving={i < frames.length - 1} onLeft={() => { setFrames((all) => all.filter((f) => f.id !== frame.id)) }} />)}</>
}

/** The strip's five bars, following the same level. */
function TalkMeter({ state, visible }: { state: TalkState; visible: boolean }) {
  const bars = useRef<HTMLDivElement>(null)
  const [still] = useState(prefersReducedMotion)
  useEffect(() => {
    const el = bars.current
    if (!visible || !el || state === 'thinking' || state === 'muted') return
    const items = Array.from(el.children) as HTMLElement[]
    const pose = (ms: number, level: number) => items.forEach((bar, i) => {
      const wave = .5 + .5 * Math.sin(ms / 1000 * (5 + i) + i * 1.7)
      bar.style.transform = `scaleY(${String(Math.min(1, .14 + level * (.4 + .6 * wave)))})`
    })
    // Reduced motion: one held pose.
    if (still) { items.forEach((bar, i) => { bar.style.transform = `scaleY(${String(STILL_BARS[i] ?? .14)})` }); return () => { for (const bar of items) bar.style.transform = '' } }
    let frame = 0
    const tick = (ms: number) => { pose(ms, getTalkSession()?.level() ?? 0); frame = requestAnimationFrame(tick) }
    frame = requestAnimationFrame(tick)
    return () => { cancelAnimationFrame(frame); for (const bar of items) bar.style.transform = '' }
  }, [state, still, visible])
  if (state === 'thinking') return <div className="talk-dots" aria-hidden="true"><i /><i /><i /></div>
  return <div ref={bars} className="talk-meter" aria-hidden="true"><i /><i /><i /><i /><i /></div>
}

/** The state word for assistive technology, as the ring's and the meter's value. */
const StateValue = ({ state }: { state: TalkState }) => <span className="sr-only" role="status" aria-live="polite">{WORD[state]()}</span>

function MuteButton({ talk, className, size }: { talk: TalkSnapshot; className: string; size: number }) {
  const label = talk.muted ? m.talk_unmute() : m.talk_mute()
  return (
    <button type="button" className={cn(className, 'has-tooltip has-tooltip--top', talk.muted && 'is-muted')} data-tooltip={label} aria-label={label} aria-pressed={talk.muted} onClick={() => getTalkSession()?.toggleMute()}>
      <MicIcon size={size} slash={talk.muted} />
    </button>
  )
}

/** The strip: Full screen, the meter, the words, Mute and End, inside the composer row. */
export function TalkStrip({ talk }: { talk: TalkSnapshot }) {
  const state = talkState(talk)
  const visible = talk.size === 'strip'
  const heard = state === 'listening' ? talk.heard : ''
  return (
    // Focus stays where it is on a press, so the phone composer does not expand under the pointer (see TalkButton). Full
    // screen covers it: only the dialog's controls are reachable then.
    <div className="talk-strip" data-state={state} inert={!visible} onMouseDown={(e) => { e.preventDefault() }}>
      <button type="button" className="talk-xbtn has-tooltip has-tooltip--top" data-tooltip={m.talk_full_screen()} aria-label={m.talk_full_screen()} onClick={() => setTalkSize('full')}>
        <svg {...svg} width={19} height={19} strokeWidth={2.2}><path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7" /></svg>
      </button>
      <TalkMeter state={state} visible={visible} />
      <StateValue state={state} />
      <div className={cn('talk-line', heard && 'has')}>{heard ? <span className="talk-heard">{heard}</span> : <span className="talk-word" aria-hidden="true">{WORD[state]()}</span>}</div>
      <MuteButton talk={talk} className="talk-cbtn" size={20} />
      <button type="button" className="talk-cbtn talk-end has-tooltip has-tooltip--top" data-tooltip={m.talk_end()} aria-label={m.talk_end()} onClick={() => getTalkSession()?.end()}>
        <EndIcon size={18} weight={2.8} />
      </button>
    </div>
  )
}

// ── full screen ───────────────────────────────────────────────────────────────────────────────────────────────

interface Layout { orient: 'portrait' | 'landscape'; ring: number; vars: CSSProperties }
type Segments = readonly { left: number; top: number; width: number; height: number }[]
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const unit = (v: number, lo: number, hi: number) => Math.min(1, Math.max(0, (v - lo) / (hi - lo)))
const px = (v: number) => `${String(Math.round(v))}px`

/**
 * The drawn Web viewports (talk-mode-duo-mock.html `web-` modes) and the sizes between them: a window taller than wide
 * stacks the groups (382 x 580 to 669 x 867), a wider one sets them side by side (594 x 368 to 951 x 585, and a desktop
 * window as 951 x 585). The ring never grows past the drawn sizes nor shrinks under 160 px. Two viewport segments
 * give each group its own segment.
 */
export function talkLayout(w: number, h: number, segments: Segments | null): Layout {
  const [first, second] = segments?.length === 2 ? segments : []
  const hinge = first && second ? { first, second } : null
  const side = hinge ? hinge.second.left >= hinge.first.left + hinge.first.width - 1 : w > h
  if (!side) {
    const t = unit(h, 580, 867)
    const ring = Math.max(160, Math.min(lerp(240, 320, t), w - 102, 320))
    const a = hinge ? hinge.first.height : lerp(312, 430, t)
    const gap = hinge ? hinge.second.top - hinge.first.height : 0
    return { orient: 'portrait', ring, vars: { '--a': px(a), '--gap': px(gap), '--pat': px(lerp(72, 0, t)), '--bt': px(lerp(6, 34, t)), '--bp': px(lerp(20, 28, t)), '--vb': px(lerp(24, 40, t)) } as CSSProperties }
  }
  const t = unit(h, 368, 585)
  const a = hinge ? hinge.first.width : w * lerp(260 / 594, .5, t)
  const gap = hinge ? hinge.second.left - hinge.first.width : 0
  const ring = Math.max(160, Math.min(lerp(210, 340, t), a - 32, h - 120, 340))
  return { orient: 'landscape', ring, vars: { '--a': px(a), '--gap': px(gap), '--pat': '0px', '--bt': '0px', '--bp': px(lerp(18, 24, t)), '--vb': px(lerp(20, 32, t)) } as CSSProperties }
}

/** The Viewport Segments API (`window.viewport.segments`), where the browser has it. */
type SegmentedWindow = Window & { viewport?: { segments?: Segments | null } }
function useTalkLayout(): Layout {
  const read = () => talkLayout(window.innerWidth, window.innerHeight, (window as SegmentedWindow).viewport?.segments ?? null)
  const [layout, setLayout] = useState(read)
  useEffect(() => {
    const update = () => setLayout(read())
    window.addEventListener('resize', update)
    window.visualViewport?.addEventListener('resize', update)
    return () => { window.removeEventListener('resize', update); window.visualViewport?.removeEventListener('resize', update) }
  }, [])
  return layout
}

export function TalkFullScreen({ talk, title, workspace }: { talk: TalkSnapshot; title: string; workspace: string | null | undefined }) {
  const state = talkState(talk)
  const open = talk.size === 'full'
  const layout = useTalkLayout()
  const caption = state === 'listening' ? talk.heard : state === 'thinking' ? talk.question : state === 'speaking' ? talk.replyText || talk.question : ''
  // Dictation keeps its newest words in view. A question or reply shows from its first word, and while it grows the
  // caption stays where the reader scrolled it (TAL-3133).
  const cap = useRef<HTMLDivElement>(null)
  const shown = useRef({ state, caption })
  useLayoutEffect(() => {
    const el = cap.current
    const last = shown.current
    shown.current = { state, caption }
    if (!el) return
    if (state === 'listening') el.scrollTop = el.scrollHeight
    else if (state !== last.state || !caption.startsWith(last.caption)) el.scrollTop = 0
  }, [state, caption, layout])
  return createPortal(
    <div className={cn('talk-voice', open && 'is-open')} data-state={state} data-orient={layout.orient} style={layout.vars} inert={!open} aria-hidden={!open} role="dialog" aria-modal={open} aria-label={m.talk_mode()}>
      <div className="talk-pa">
        <div className="talk-vtitle"><b>{title}</b>{workspace && <span>{workspace}</span>}</div>
        <div className="talk-ringbox" style={{ minHeight: layout.ring }}>
          <TalkRing state={state} size={layout.ring} visible={open} />
          <StateValue state={state} />
          <span className="talk-ringicon" aria-hidden="true"><MicIcon size={44} slash /></span>
        </div>
      </div>
      <div className="talk-pb">
        <div className="talk-vtext">
          <div className="talk-vstate" aria-hidden="true">{WORD[state]()}</div>
          <div ref={cap} className="talk-cap"><p className={cn(state === 'thinking' && 'dim')}>{caption}</p></div>
        </div>
        <div className="talk-vctl">
          <button type="button" className="talk-vbtn has-tooltip has-tooltip--top" data-tooltip={m.talk_show_chat()} aria-label={m.talk_show_chat()} onClick={() => setTalkSize('strip')}>
            <svg {...svg} width={27} height={27} strokeWidth={1.9}><path d="M5.5 4.5h13a2.5 2.5 0 0 1 2.5 2.5v8a2.5 2.5 0 0 1-2.5 2.5h-6l-4.5 3.5V17.5h-2.5A2.5 2.5 0 0 1 3 15V7a2.5 2.5 0 0 1 2.5-2.5zM7.5 9.5h9M7.5 13h5.5" /></svg>
          </button>
          <MuteButton talk={talk} className="talk-vbtn" size={28} />
          <button type="button" className="talk-vbtn talk-end has-tooltip has-tooltip--top" data-tooltip={m.talk_end()} aria-label={m.talk_end()} onClick={() => getTalkSession()?.end()}>
            <EndIcon size={26} weight={2.6} />
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
