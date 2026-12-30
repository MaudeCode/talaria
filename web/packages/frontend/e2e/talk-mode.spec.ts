import { createServer, type ServerResponse } from 'node:http'
import type { Page } from '@playwright/test'
import { DUO_VIEWPORTS, expect, painted, settle, sseFrame, test, type StartLiveStream } from './fixtures'

/**
 * TAL-2855: Talk mode over the real composer, chat stream and styles. Only the devices and the Agent are replaced: a
 * recognizer the test speaks through, a microphone whose loudness the test sets, a server turn from a fixture stream
 * and a speech stream of generated audio.
 */

test.use({ serviceWorkers: 'block', video: 'on' })

const SESSION = 'talk'
const TITLE = 'Weekend plans'

/** A mono 16-bit WAV of `seconds` of a quiet tone, the stand-in for the session's speech stream. */
function wav(seconds: number): Buffer {
  const rate = 8000
  const samples = Math.round(rate * seconds)
  const out = Buffer.alloc(44 + samples * 2)
  out.write('RIFF', 0); out.writeUInt32LE(36 + samples * 2, 4); out.write('WAVE', 8); out.write('fmt ', 12)
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(rate, 24)
  out.writeUInt32LE(rate * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(samples * 2, 40)
  for (let i = 0; i < samples; i++) out.writeInt16LE(Math.round(Math.sin(i / rate * 2 * Math.PI * 220) * 6000), 44 + i * 2)
  return out
}

/** TAL-3141: `seconds` of a quiet tone as 24 kHz mono 16-bit little-endian PCM, a websocket voice's raw speech. */
function pcm(seconds: number): Buffer {
  const rate = 24000
  const out = Buffer.alloc(Math.round(rate * seconds) * 2)
  for (let i = 0; i < out.length / 2; i++) out.writeInt16LE(Math.round(Math.sin(i / rate * 2 * Math.PI * 220) * 6000), i * 2)
  return out
}

/** An independent 44.1 kHz, 128 kbps MP3 silence frame with no bit reservoir. */
function mp3Silence(frames: number): Buffer {
  const frame = Buffer.alloc(417)
  Buffer.from('fffb90c40003c00001a400000020000034800000044c414d45342e30', 'hex').copy(frame)
  return Buffer.concat(Array.from({ length: frames }, () => frame))
}

/** The recognizer and microphone the page gets; `window.talkDevice` lets the test speak and set the loudness. */
async function fakeDevices(page: Page) {
  await page.addInitScript(() => {
    const device = { level: 0, gains: [] as GainNode[], streams: [] as MediaStream[], locks: [] as string[], active: null as null | { say: (text: string) => void }, started: 0 }
    Object.assign(window, { talkDevice: {
      started: () => device.started, locks: () => device.locks, say: (text: string) => device.active?.say(text),
      loud: (level: number) => { device.level = level; for (const g of device.gains) g.gain.value = level },
      unplug: () => { for (const stream of device.streams) for (const track of stream.getTracks()) track.dispatchEvent(new Event('ended')) },
    } })
    // The page's screen wake lock, recorded; a hidden page loses it, as browsers release it then.
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: () => {
      device.locks.push('acquire')
      return Promise.resolve({ release: () => { device.locks.push('release'); return Promise.resolve() } })
    } } })
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
      const context = new AudioContext()
      await context.resume()
      const tone = context.createOscillator()
      const gain = context.createGain()
      gain.gain.value = device.level
      device.gains.push(gain)
      const out = context.createMediaStreamDestination()
      tone.connect(gain).connect(out)
      tone.start()
      device.streams.push(out.stream)
      return out.stream
    } } })
    for (const name of ['SpeechRecognition', 'webkitSpeechRecognition']) Reflect.deleteProperty(window, name)
    class FakeRecognition {
      lang = ''; continuous = false; interimResults = false
      onresult: ((event: { results: { transcript: string }[][] }) => void) | null = null
      onerror: ((event: { error: string }) => void) | null = null
      onend: (() => void) | null = null
      start() {
        device.started += 1
        device.active = { say: (text) => this.onresult?.({ results: [[{ transcript: text }]] }) }
      }
      stop() { device.active = null; setTimeout(() => this.onend?.(), 0) }
      abort() { this.stop() }
    }
    Object.assign(window, { webkitSpeechRecognition: FakeRecognition })
  })
  return {
    say: (text: string) => page.evaluate((text) => { (window as unknown as { talkDevice: { say: (t: string) => void } }).talkDevice.say(text) }, text),
    loud: (level: number) => page.evaluate((level) => { (window as unknown as { talkDevice: { loud: (l: number) => void } }).talkDevice.loud(level) }, level),
    started: () => page.evaluate(() => (window as unknown as { talkDevice: { started: () => number } }).talkDevice.started()),
    locks: () => page.evaluate(() => (window as unknown as { talkDevice: { locks: () => string[] } }).talkDevice.locks()),
    unplug: () => page.evaluate(() => { (window as unknown as { talkDevice: { unplug: () => void } }).talkDevice.unplug() }),
  }
}

/**
 * A chat whose turns come from a fixture stream; `reply` writes the answer's first words, `finish` ends the turn. Each
 * accepted send's turn id differs from its stream id (TAL-3166), so a speech request shows which one it named.
 */
async function talkChat(page: Page, liveStream: StartLiveStream, { endOfSpeechMs = 400, speechSeconds = 0.6, holdSpeech = false, speechFormat = undefined as 'pcm' | undefined, answerPcm = false } = {}) {
  const messages: { role: string; message_id: string; content: string; _turn_id?: string }[] = [
    { role: 'user', message_id: '1', content: 'Plan the weekend' }, { role: 'assistant', message_id: '2', content: 'Saturday is free.' },
  ]
  const starts: Record<string, unknown>[] = []
  const speech: string[] = []
  const cancels: string[] = []
  let stream = ''
  let turnId = ''
  let frame = 1
  let active = false
  const checkinSpeech: unknown[] = []
  const isFeed = (request: URL) => request.pathname === '/api/session/stream'
  const isRun = (request: URL) => !isFeed(request)
  const isTalk = (request: URL) => request.searchParams.get('talk') === '1'
  const live = await liveStream(page, {
    urls: ['**/api/chat/stream?**', '**/api/session/stream?**'],
    open: (request) => isFeed(request)
      ? sseFrame('initial', { session_id: SESSION })
      : sseFrame('server_turn_started', { session_id: SESSION, stream_id: stream, turn_id: turnId, user_message_id: messages.length - 1 }, `${stream}:1`),
  })
  // A held speech response is audio, not SSE: a stand-in of its own answers it until `finishSpeech`.
  let speechResponse: ServerResponse | undefined
  const speechServer = holdSpeech ? createServer((request, response) => {
    speechResponse = response
    response.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Access-Control-Allow-Origin': request.headers.origin ?? '*', 'Access-Control-Allow-Credentials': 'true' })
    response.write(mp3Silence(200))
  }) : undefined
  if (speechServer) await new Promise<void>((resolve) => speechServer.listen(0, '127.0.0.1', resolve))
  const address = speechServer?.address()
  const withTalk = (settings: Record<string, unknown>) => ({ ...settings, hide_composer_voice_mode: false, talk: { end_of_speech_ms: endOfSpeechMs, barge_in: true, barge_in_grace_ms: 500, barge_in_threshold_multiplier: 3, thinking_sound: true, ...(speechFormat ? { speech_format: speechFormat } : {}) } })
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch()
    return route.fulfill({ response, json: withTalk(await response.json() as Record<string, unknown>) })
  })
  await page.route('**/api/bootstrap', async (route) => {
    const response = await route.fetch()
    const json = await response.json() as { settings?: Record<string, unknown> }
    return route.fulfill({ response, json: json.settings ? { ...json, settings: withTalk(json.settings) } : json })
  })
  await page.route('**/api/session?**', (route) => route.fulfill({ json: { session: { session_id: SESSION, title: TITLE, workspace_name: 'home', messages, is_streaming: active, ...(active ? { active_stream_id: stream } : {}) } } }))
  await page.route('**/api/chat/stream/status?**', (route) => route.fulfill({ json: { active, stream_id: stream, replay_available: false, blocking_stream_id: null } }))
  await page.route('**/api/chat/cancel?**', (route) => { cancels.push(new URL(route.request().url()).searchParams.get('stream_id') ?? ''); active = false; return route.fulfill({ json: { ok: true } }) })
  await page.route('**/api/tts', (route) => {
    checkinSpeech.push((route.request().postDataJSON() as { text?: unknown }).text)
    return route.fulfill({ contentType: 'audio/wav', body: wav(speechSeconds) })
  })
  await page.route('**/api/chat/start', (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>
    starts.push(body)
    stream = `talk-run-${String(starts.length)}`
    turnId = `talk-turn-${String(starts.length)}`
    frame = 1
    active = true
    messages.push({ role: 'user', message_id: String(messages.length + 1), content: typeof body.message === 'string' ? body.message : '', _turn_id: stream })
    return route.fulfill({ json: { status: 'streaming', stream_id: stream, turn_id: turnId } })
  })
  await page.route((url) => /^\/api\/sessions\/[^/]+\/speech$/.test(url.pathname), (route) => {
    const url = new URL(route.request().url())
    speech.push(url.pathname + url.search)
    if (address && typeof address !== 'string') return route.continue({ url: `http://127.0.0.1:${String(address.port)}/speech` })
    if (answerPcm && url.searchParams.get('format') === 'pcm') return route.fulfill({ status: 200, headers: { 'Content-Type': 'audio/pcm', 'X-Audio-Sample-Rate': '24000', 'X-Audio-Channels': '1' }, body: pcm(speechSeconds) })
    return route.fulfill({ status: 200, contentType: 'audio/wav', body: wav(speechSeconds) })
  })
  return {
    starts,
    speech,
    cancels,
    talkPresence: () => live.connected(isTalk),
    checkinSpeech,
    finishSpeech() { speechResponse?.end(mp3Silence(90)) },
    checkin(text: string) {
      live.send(sseFrame('talk_checkin', { session_id: SESSION, work_id: stream || 'background-task', text }), isTalk)
    },
    async wakeup(wakeupTurn: string) {
      await expect.poll(() => live.connected(isFeed)).toBeGreaterThan(0)
      stream = turnId = wakeupTurn
      frame = 1
      active = true
      live.send(sseFrame('server_turn_started', { session_id: SESSION, stream_id: stream, turn_id: wakeupTurn, source: 'process_wakeup', voice_turn: true }), isFeed)
    },
    async reply(text: string) {
      await expect.poll(() => live.connected(isRun)).toBeGreaterThan(0)
      frame += 1
      live.send(sseFrame('token', { text }, `${stream}:${String(frame)}`), isRun)
    },
    finish(text: string) {
      active = false
      messages.push({ role: 'assistant', message_id: String(messages.length + 1), content: text, _turn_id: stream })
      frame += 1
      live.send(sseFrame('done', { session: { session_id: SESSION, title: TITLE, workspace_name: 'home', messages } }, `${stream}:${String(frame)}`), isRun)
    },
    close() { speechServer?.closeAllConnections(); speechServer?.close() },
  }
}

/** A screenshot once every finite transition has settled, as composer-send.spec.ts takes them. */
async function settledShot(page: Page, path: string) {
  await page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => undefined))))
  await page.screenshot({ path })
}

const full = (page: Page) => page.locator('.talk-voice')
const strip = (page: Page) => page.locator('.talk-strip')

/** Follow the element that loads the session speech URL, even after it clears its source. */
async function trackReplyAudio(page: Page) {
  await page.addInitScript(() => {
    const playback = { audio: null as HTMLAudioElement | null, events: [] as string[] }
    const NativeAudio = window.Audio
    Object.assign(window, { talkPlayback: playback })
    window.Audio = class extends NativeAudio {
      constructor(src?: string) {
        super(src)
        this.addEventListener('loadstart', () => {
          if (this.getAttribute('src')?.split('?')[0]?.endsWith('/speech')) playback.audio = this
        })
        for (const event of ['playing', 'waiting']) this.addEventListener(event, () => {
          if (playback.audio === this) playback.events.push(event)
        })
      }
    }
  })
  return {
    events: () => page.evaluate(() => (window as unknown as { talkPlayback: { events: string[] } }).talkPlayback.events),
    state: () => page.evaluate(() => {
      const audio = (window as unknown as { talkPlayback: { audio: HTMLMediaElement | null } }).talkPlayback.audio
      return audio ? { playing: !audio.paused, src: audio.getAttribute('src') } : null
    }),
  }
}

test.describe('Talk check-ins', () => {
  test.use({ reducedMotion: 'no-preference' })

  test('speaks during an open speech response and yields when its audio returns', async ({ page, liveStream }, info) => {
    const { events: replyEvents } = await trackReplyAudio(page)
    const devices = await fakeDevices(page)
    const chat = await talkChat(page, liveStream, { holdSpeech: true, speechSeconds: 3 })
    const view = full(page)
    try {
      await page.goto(`/session/${SESSION}`)
      await settle(page)
      await page.locator('#btnTalk').click()
      await expect.poll(chat.talkPresence).toBe(1)
      await expect.poll(devices.started).toBe(1)
      await devices.say('Check the timetable.')
      await expect.poll(() => chat.starts).toHaveLength(1)
      await chat.reply('I’ll look up the timetable.')
      await expect.poll(replyEvents).toContain('playing')
      await expect.poll(async () => (await replyEvents()).at(-1)).toBe('waiting')

      chat.checkin('I’m still checking the timetable.')
      await expect(view.getByText('I’m still checking the timetable.', { exact: true })).toBeVisible()
      await settledShot(page, info.outputPath('live-stream-gap.png'))
      chat.finishSpeech()
      await expect.poll(async () => (await replyEvents()).filter((event) => event === 'playing')).toHaveLength(2)
      await expect(view.getByText('I’ll look up the timetable.', { exact: true })).toBeVisible()
      await chat.reply(' The station opens at nine.')
      chat.finish('The station opens at nine.')
      await expect(view).toHaveAttribute('data-state', 'listening')
      expect(chat.speech).toHaveLength(1)
    } finally { chat.close() }
  })

  test('speaks a waiting check-in and yields to the reply', async ({ page, liveStream }, info) => {
    const devices = await fakeDevices(page)
    const chat = await talkChat(page, liveStream, { speechSeconds: 2 })
    const view = full(page)
    try {
      await page.goto(`/session/${SESSION}`)
      await settle(page)
      expect(chat.talkPresence()).toBe(0)
      await page.locator('#btnTalk').click()
      await expect.poll(chat.talkPresence).toBe(1)
      await expect.poll(devices.started).toBe(1)
      await devices.say('Check the weekend timetable.')
      await expect(view).toHaveAttribute('data-state', 'thinking')
      await expect.poll(() => chat.starts).toHaveLength(1)
      await settledShot(page, info.outputPath('waiting.png'))
      chat.checkin('I’m still checking the timetable.')
      await expect.poll(() => chat.checkinSpeech).toEqual(['I’m still checking the timetable.'])
      await expect(view).toHaveAttribute('data-state', 'speaking')
      await settledShot(page, info.outputPath('check-in.png'))
      await chat.reply('The station opens at nine.')
      await expect(view.getByText('The station opens at nine.', { exact: true })).toBeVisible()
      chat.checkin('This should stay quiet.')
      chat.finish('The station opens at nine.')
      await expect(view).toHaveAttribute('data-state', 'listening')
      expect(chat.checkinSpeech).toHaveLength(1)
      await view.getByRole('button', { name: 'End Talk mode', exact: true }).click()
      await expect.poll(chat.talkPresence).toBe(0)
    } finally { chat.close() }
  })
})

test.describe('spoken background results', () => {
  test.use({ reducedMotion: 'no-preference' })
  test('plays the announced turn and listens again', async ({ page, liveStream }, info) => {
    const devices = await fakeDevices(page)
    const chat = await talkChat(page, liveStream, { speechSeconds: 4 })
    const view = full(page)
    try {
      await page.goto(`/session/${SESSION}`)
      await settle(page)
      await page.locator('#btnTalk').click()
      await expect(view).toHaveAttribute('data-state', 'listening')
      await expect.poll(devices.started).toBe(1)
      await settledShot(page, info.outputPath('before-result.png'))
      await chat.wakeup('talk-result-1')
      await chat.reply('The market opens at nine.')
      await expect(view).toHaveAttribute('data-state', 'speaking')
      await expect(view.getByText('The market opens at nine.', { exact: true })).toBeVisible()
      await expect.poll(() => chat.speech).toEqual([`/api/sessions/${SESSION}/speech?turn=talk-result-1`])
      await settledShot(page, info.outputPath('speaking-result.png'))
      chat.finish('The market opens at nine.')
      await expect(view).toHaveAttribute('data-state', 'listening')
      await expect.poll(devices.started).toBe(2)
      expect(chat.starts).toHaveLength(0)
      await settledShot(page, info.outputPath('after-result.png'))
    } finally {
      chat.close()
    }
  })
})

/** One spoken turn: the words, the silence that sends them, the reply streamed and spoken, then listening again. */
async function turn(page: Page, devices: Awaited<ReturnType<typeof fakeDevices>>, chat: Awaited<ReturnType<typeof talkChat>>, view: ReturnType<typeof full>, question: string, answer: string, shot: (name: string) => Promise<void>, whileThinking?: () => Promise<void>) {
  const listens = await devices.started()
  await devices.loud(0.4)
  await devices.say(question)
  await expect(view).toHaveAttribute('data-state', 'listening')
  await shot('listening')
  await devices.loud(0)
  await expect(view).toHaveAttribute('data-state', 'thinking')
  await expect.poll(() => chat.starts.at(-1)?.voice_turn).toBe(true)
  // The spoken message is in the transcript at once, as a typed send is.
  await expect(page.getByRole('log').getByText(question, { exact: true })).toHaveCount(1)
  await shot('thinking')
  await whileThinking?.()
  await chat.reply(answer.split(' ').slice(0, 3).join(' '))
  await expect(view).toHaveAttribute('data-state', 'speaking')
  await shot('speaking')
  chat.finish(answer)
  await expect(view).toHaveAttribute('data-state', 'listening')
  await expect.poll(devices.started).toBe(listens + 1)
}

test.describe('raw PCM speech (TAL-3141)', () => {
  test.use({ reducedMotion: 'no-preference' })
  for (const [name, answerPcm, speech] of [
    ['a websocket voice\'s reply plays as PCM through the worklet, never through <audio>', true, ['?turn=talk-turn-1&format=pcm']],
    ['an MP3 answer to a PCM request plays through <audio>', false, ['?turn=talk-turn-1&format=pcm', '?turn=talk-turn-1']],
  ] as const) {
    test(name, async ({ page, liveStream }, info) => {
      const { events } = await trackReplyAudio(page)
      const devices = await fakeDevices(page)
      const chat = await talkChat(page, liveStream, { speechFormat: 'pcm', answerPcm, speechSeconds: 1 })
      try {
        await page.goto(`/session/${SESSION}`)
        await settle(page)
        await page.locator('#btnTalk').click()
        await expect.poll(devices.started).toBe(1)
        await turn(page, devices, chat, full(page), 'What is on Saturday?', 'Saturday you have the market at nine.', (shot) => settledShot(page, info.outputPath(`${shot}.png`)))
        expect(chat.speech).toEqual(speech.map((query) => `/api/sessions/${SESSION}/speech${query}`))
        expect((await events()).includes('playing')).toBe(!answerPcm)
      } finally { chat.close() }
    })
  }
})

test('a new chat\'s first spoken send asks for the speech of the turn it started (TAL-3166)', async ({ page, liveStream }) => {
  const devices = await fakeDevices(page)
  const chat = await talkChat(page, liveStream)
  await page.route('**/api/session/new', (route) => route.fulfill({ json: { session: { session_id: SESSION, title: '', workspace_name: 'home', messages: [] } } }))
  try {
    await page.goto('/')
    await settle(page)
    await page.locator('#btnTalk').click()
    await expect.poll(devices.started).toBe(1)
    await turn(page, devices, chat, full(page), 'What is on Saturday?', 'Saturday you have the market at nine.', () => Promise.resolve())
    await expect(page).toHaveURL(new RegExp(`/session/${SESSION}$`))
    expect(chat.speech).toEqual([`/api/sessions/${SESSION}/speech?turn=talk-turn-1`])
  } finally { chat.close() }
})

// With motion, so the recording shows the ring and the meter as people see them.
test.describe('walkthrough', () => {
  test.use({ reducedMotion: 'no-preference' })
  // One theme: no check here reads it, and the foldable test below covers both.
  test('Talk mode holds two spoken turns, in full screen and in the strip, and keeps its size', async ({ page, liveStream }, testInfo) => {
    await page.addInitScript(() => { localStorage.setItem('hermes-theme', 'dark') })
    const devices = await fakeDevices(page)
    const chat = await talkChat(page, liveStream)
    const shot = (name: string) => settledShot(page, testInfo.outputPath(`${name}.png`))
    try {
      await page.goto(`/session/${SESSION}`)
      await settle(page)
      const talkButton = page.getByRole('button', { name: 'Talk mode', exact: true })
      await expect(talkButton).toHaveAttribute('data-tooltip', 'Talk mode')
      await expect(page.locator('#btnSend')).toHaveCount(0)
      await page.locator('#msg').fill('typed')
      await expect(talkButton).toHaveCount(0)
      await expect(page.locator('#btnSend')).toBeVisible()
      await page.locator('#msg').fill('')
      await shot('composer-idle')

      await talkButton.click()
      const dialog = page.getByRole('dialog', { name: 'Talk mode' })
      await expect(dialog).toBeVisible()
      await expect(dialog.getByText(TITLE)).toBeVisible()
      for (const name of ['Show chat', 'Mute', 'End Talk mode']) {
        await expect(dialog.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 })
        await expect(dialog.getByRole('button', { name, exact: true })).toHaveAttribute('data-tooltip', name)
      }
      // The dialog covers the window: the strip behind it takes no focus or presses.
      await expect(strip(page)).toHaveAttribute('inert', '')
      await turn(page, devices, chat, full(page), 'What is on Saturday?', 'Saturday you have the market at nine.', (name) => shot(`full-${name}`))
      await dialog.getByRole('button', { name: 'Mute', exact: true }).click()
      await expect(full(page)).toHaveAttribute('data-state', 'muted')
      await shot('full-muted')
      await dialog.getByRole('button', { name: 'Unmute', exact: true }).click()
      await expect(full(page)).toHaveAttribute('data-state', 'listening')

      await dialog.getByRole('button', { name: 'Show chat', exact: true }).click()
      await expect(full(page)).not.toHaveClass(/is-open/)
      await expect(strip(page)).toBeVisible()
      await expect(strip(page)).not.toHaveAttribute('inert')
      // The composer's settings row stays under the strip in every state, also on a phone's resting composer.
      await expect(page.getByRole('group', { name: 'Composer settings' })).toBeVisible()
      for (const name of ['Full screen', 'Mute', 'End Talk mode']) await expect(strip(page).getByRole('button', { name, exact: true })).toHaveAttribute('data-tooltip', name)
      // Switching sizes mid-turn keeps the turn going.
      await turn(page, devices, chat, strip(page), 'And Sunday?', 'Sunday is open all day.', (name) => shot(`strip-${name}`), async () => {
        await strip(page).getByRole('button', { name: 'Full screen', exact: true }).click()
        await expect(full(page)).toHaveClass(/is-open/)
        await expect(full(page)).toHaveAttribute('data-state', 'thinking')
        const dot = strip(page).locator('.talk-dots i').first()
        await expect(dot).toHaveCSS('animation-play-state', 'paused')
        await full(page).getByRole('button', { name: 'Show chat', exact: true }).click()
        await expect(strip(page)).toHaveAttribute('data-state', 'thinking')
        await expect(dot).toHaveCSS('animation-play-state', 'running')
      })
      expect(chat.starts.map((start) => [start.message, start.voice_turn])).toEqual([['What is on Saturday?', true], ['And Sunday?', true]])
      expect(chat.speech).toEqual([`/api/sessions/${SESSION}/speech?turn=talk-turn-1`, `/api/sessions/${SESSION}/speech?turn=talk-turn-2`])

      await strip(page).getByRole('button', { name: 'Mute', exact: true }).click()
      await expect(strip(page)).toHaveAttribute('data-state', 'muted')
      await expect(strip(page).getByRole('button', { name: 'Unmute', exact: true })).toHaveAttribute('aria-pressed', 'true')
      await expect(strip(page).getByRole('button', { name: 'Unmute', exact: true })).toHaveAttribute('data-tooltip', 'Unmute')
      await shot('strip-muted')

      await strip(page).getByRole('button', { name: 'End Talk mode', exact: true }).click()
      await expect(strip(page)).toHaveCount(0)
      await expect(page.locator('#btnTalk')).toBeVisible()
      // The next start opens in the size used last.
      await page.locator('#btnTalk').click()
      await expect(strip(page)).toBeVisible()
      await expect(full(page)).not.toHaveClass(/is-open/)
      await strip(page).getByRole('button', { name: 'End Talk mode', exact: true }).click()
    } finally {
      chat.close()
    }
  })
})

test.describe('motion', () => {
  test.use({ reducedMotion: 'no-preference' })
  test('the meter and the ring follow the microphone level', async ({ page, liveStream }) => {
    const devices = await fakeDevices(page)
    const chat = await talkChat(page, liveStream, { endOfSpeechMs: 60_000 })
    try {
      await page.goto(`/session/${SESSION}`)
      await settle(page)
    await settle(page)
      await page.locator('#btnTalk').click()
      await expect(full(page)).toHaveClass(/is-open/)
      // With motion the ring redraws every frame; the reduced-motion test below proves the opposite.
      const ring = full(page).locator('canvas')
      const before = await ring.evaluate((el: HTMLCanvasElement) => el.toDataURL())
      await painted(page)
      expect(await ring.evaluate((el: HTMLCanvasElement) => el.toDataURL())).not.toBe(before)
      await page.getByRole('button', { name: 'Show chat', exact: true }).click()
      const bar = strip(page).locator('.talk-meter i').nth(2)
      const scale = () => bar.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).d)
      await expect.poll(scale).toBeLessThan(0.2)
      await devices.loud(0.8)
      await expect.poll(scale).toBeGreaterThan(0.3)
      await devices.loud(0)
      await expect.poll(scale).toBeLessThan(0.2)
      await strip(page).getByRole('button', { name: 'End Talk mode', exact: true }).click()
    } finally {
      chat.close()
    }
  })
})

test('reduced motion holds the ring still', async ({ page, liveStream }) => {
  const devices = await fakeDevices(page)
  const chat = await talkChat(page, liveStream, { endOfSpeechMs: 60_000 })
  try {
    await page.goto(`/session/${SESSION}`)
    await settle(page)
    await page.locator('#btnTalk').click()
    await devices.loud(0.8)
    const ring = full(page).locator('canvas')
    await painted(page)
    const first = await ring.evaluate((el: HTMLCanvasElement) => el.toDataURL())
    await painted(page)
    expect(await ring.evaluate((el: HTMLCanvasElement) => el.toDataURL())).toBe(first)
    // A state change fades the old still frame out and leaves the new state's frame alone.
    await full(page).getByRole('button', { name: 'Mute', exact: true }).click()
    await expect(ring).toHaveCount(1)
    expect(await ring.evaluate((el: HTMLCanvasElement) => el.toDataURL())).not.toBe(first)
    await full(page).getByRole('button', { name: 'End Talk mode', exact: true }).click()
  } finally {
    chat.close()
  }
})

test('speaking over a reply stops its audio and its turn, and the words become the next turn (TAL-2856)', async ({ page, liveStream }) => {
  const { state: audio } = await trackReplyAudio(page)
  const devices = await fakeDevices(page)
  const chat = await talkChat(page, liveStream, { speechSeconds: 30 })
  try {
    await page.goto(`/session/${SESSION}`)
    await settle(page)
    await page.locator('#btnTalk').click()
    await devices.say('Plan my week')
    await expect(full(page)).toHaveAttribute('data-state', 'thinking')
    await chat.reply('Monday you have')
    await expect(full(page)).toHaveAttribute('data-state', 'speaking')
    await expect.poll(audio).toMatchObject({ playing: true })
    const listens = await devices.started()
    await devices.loud(0.4)
    await expect(full(page)).toHaveAttribute('data-state', 'listening')
    await expect.poll(audio).toEqual({ playing: false, src: null })
    await expect.poll(() => chat.cancels).toEqual(['talk-run-1'])
    await expect.poll(devices.started).toBe(listens + 1)
    await devices.say('Actually just Tuesday')
    await devices.loud(0)
    await expect.poll(() => chat.starts.map((start) => [start.message, start.voice_turn])).toEqual([['Plan my week', true], ['Actually just Tuesday', true]])
    await full(page).getByRole('button', { name: 'End Talk mode', exact: true }).click()
  } finally {
    chat.close()
  }
})

test('Talk mode holds the screen awake while it runs, and a lost microphone mutes it until unmuted', async ({ page, liveStream }) => {
  const devices = await fakeDevices(page)
  const chat = await talkChat(page, liveStream, { endOfSpeechMs: 60_000 })
  try {
    await page.goto(`/session/${SESSION}`)
    await settle(page)
    await page.locator('#btnTalk').click()
    await expect.poll(devices.locks).toEqual(['acquire'])
    // Hiding the page drops the lock; showing it again takes a new one.
    for (const state of ['hidden', 'visible']) await page.evaluate((state) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
      document.dispatchEvent(new Event('visibilitychange'))
    }, state)
    await expect.poll(devices.locks).toEqual(['acquire', 'acquire'])
    const listens = await devices.started()
    await devices.unplug()
    const mute = full(page).getByRole('button', { name: 'Unmute', exact: true })
    await expect(mute).toBeVisible()
    await expect(full(page)).toHaveAttribute('data-state', 'muted')
    expect(await devices.started()).toBe(listens)
    await mute.click()
    await expect(full(page)).toHaveAttribute('data-state', 'listening')
    await expect.poll(devices.started).toBe(listens + 1)
    await full(page).getByRole('button', { name: 'End Talk mode', exact: true }).click()
    await expect.poll(devices.locks).toEqual(['acquire', 'acquire', 'release'])
  } finally {
    chat.close()
  }
})

test('Talk mode fits every foldable viewport and both themes', async ({ page, liveStream }, testInfo) => {
  // The System theme, so the colour scheme below switches the app between dark and light.
  await page.addInitScript(() => { localStorage.setItem('hermes-theme', 'system') })
  const devices = await fakeDevices(page)
  const chat = await talkChat(page, liveStream)
  const shot = (name: string) => settledShot(page, testInfo.outputPath(`${name}.png`))
  try {
    await page.goto(`/session/${SESSION}`)
    await settle(page)
    await page.locator('#btnTalk').click()
    await devices.say('What is on my calendar tomorrow?')
    await expect(full(page)).toHaveAttribute('data-state', 'thinking')
    // The turn never finishes here, so Speaking holds through every size.
    await chat.reply('You have three things tomorrow. Standup at nine, lunch with Sam at noon, and the dentist at four thirty.')
    await expect(full(page)).toHaveAttribute('data-state', 'speaking')
    for (const { name, width, height } of DUO_VIEWPORTS) {
      await page.setViewportSize({ width, height })
      await painted(page)
      await expect(full(page)).toHaveAttribute('data-orient', width > height ? 'landscape' : 'portrait')
      for (const button of ['Show chat', 'Mute', 'End Talk mode']) await expect(full(page).getByRole('button', { name: button, exact: true })).toBeInViewport({ ratio: 1 })
      const ring = (await full(page).locator('canvas').boundingBox())!.width
      expect(ring).toBeGreaterThanOrEqual(160)
      expect(ring).toBeLessThanOrEqual(width > height ? 340 : 320)
      expect((await full(page).locator('.talk-cap').boundingBox())!.width).toBeLessThanOrEqual(420)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await shot(`full-${name}`)
    }
    // The ring and the words take the theme's colours, also when it changes while Talk mode runs.
    await page.emulateMedia({ colorScheme: 'light' })
    await expect(page.locator('html')).not.toHaveClass(/dark/)
    await shot('full-light-inner-split')
    await page.getByRole('button', { name: 'Show chat', exact: true }).click()
    for (const scheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme: scheme })
      for (const { name, width, height } of DUO_VIEWPORTS) {
        await page.setViewportSize({ width, height })
        await painted(page)
        const box = (await strip(page).boundingBox())!
        expect(box.height).toBeLessThanOrEqual(60)
        for (const button of ['Full screen', 'End Talk mode']) await expect(strip(page).getByRole('button', { name: button, exact: true })).toBeInViewport({ ratio: 1 })
        // The strip's line is one line: its height is the strip's text line, whatever the words.
        expect((await strip(page).locator('.talk-line').boundingBox())!.height).toBeLessThanOrEqual(24)
        await shot(`strip-${scheme}-${name}`)
      }
    }
    await strip(page).getByRole('button', { name: 'End Talk mode', exact: true }).click()
  } finally {
    chat.close()
  }
})

test('a long question or reply reads from its first word and scrolls, and dictation keeps its newest words in view (TAL-3133)', async ({ page, liveStream }, testInfo) => {
  const devices = await fakeDevices(page)
  const chat = await talkChat(page, liveStream)
  const cap = full(page).locator('.talk-cap')
  const top = () => cap.evaluate((el) => el.scrollTop)
  const hidden = () => cap.evaluate((el) => el.scrollHeight - el.clientHeight)
  const question = 'Move the dentist to Friday morning, push standup to ten, tell Sam lunch is still on at noon, and remind me to buy flowers on the way home tonight.'
  const reply = 'Good catch, you’re right. For anything that takes more than a quick lookup, I should hand it off to a background task so I don’t block the voice. Want me to test a background run now?'
  try {
    await page.setViewportSize({ width: 382, height: 580 })
    await page.goto(`/session/${SESSION}`)
    await settle(page)
    await page.locator('#btnTalk').click()
    await devices.loud(0.4)
    await devices.say(question)
    await expect(full(page)).toHaveAttribute('data-state', 'listening')
    await expect.poll(hidden).toBeGreaterThan(0)
    await expect.poll(async () => await hidden() - await top(), 'dictation shows its newest words').toBeLessThan(1)
    await devices.loud(0)
    await expect(full(page)).toHaveAttribute('data-state', 'thinking')
    await expect.poll(top, 'the question shows from its first word').toBe(0)
    await chat.reply(reply)
    await expect(full(page)).toHaveAttribute('data-state', 'speaking')
    await expect(cap).toHaveText(reply)
    for (const { name, width, height } of DUO_VIEWPORTS) {
      await page.setViewportSize({ width, height })
      await painted(page)
      expect(await top(), `${name}: the reply shows from its first word`).toBe(0)
      // The inner display has the room for the whole reply.
      if (name.startsWith('inner-') && name !== 'inner-split') expect(await hidden(), `${name}: the reply fits`).toBeLessThanOrEqual(0)
      await settledShot(page, testInfo.outputPath(`long-reply-${name}.png`))
    }
    // Where it does not fit, the rest scrolls into view.
    await page.setViewportSize({ width: 382, height: 580 })
    await painted(page)
    expect(await hidden()).toBeGreaterThan(0)
    await cap.hover()
    await page.mouse.wheel(0, 400)
    await expect.poll(async () => await hidden() - await top(), 'the reply scrolls to its last word').toBeLessThan(1)
  } finally {
    chat.close()
  }
})

test('with two viewport segments each group keeps to its own segment, and a desktop window covers the sidebar', async ({ page, liveStream }) => {
  // A dual-screen browser side by side, as the Viewport Segments API reports it.
  await page.addInitScript(() => {
    Object.defineProperty(window, 'viewport', { configurable: true, value: { segments: [{ left: 0, top: 0, width: 560, height: 585 }, { left: 644, top: 0, width: 560, height: 585 }] } })
  })
  await fakeDevices(page)
  const chat = await talkChat(page, liveStream, { endOfSpeechMs: 60_000 })
  try {
    await page.setViewportSize({ width: 1204, height: 585 })
    await page.goto(`/session/${SESSION}`)
    await settle(page)
    await page.locator('#btnTalk').click()
    await expect(full(page)).toHaveClass(/is-open/)
    await painted(page)
    const ringGroup = (await full(page).locator('.talk-pa').boundingBox())!
    const words = (await full(page).locator('.talk-pb').boundingBox())!
    expect(ringGroup.x).toBeGreaterThanOrEqual(0)
    expect(ringGroup.x + ringGroup.width).toBeLessThanOrEqual(560)
    expect(words.x).toBeGreaterThanOrEqual(644)
    expect(words.x + words.width).toBeLessThanOrEqual(1204)
    // The view lies over the whole window, sidebar included.
    expect(await page.evaluate(() => { const hit = document.elementFromPoint(8, innerHeight / 2); return !!hit?.closest('.talk-voice') })).toBe(true)
    await full(page).getByRole('button', { name: 'End Talk mode', exact: true }).click()
  } finally {
    chat.close()
  }
})

test('/voice starts Talk mode, and leaving the chat ends it', async ({ page, liveStream }) => {
  await fakeDevices(page)
  const chat = await talkChat(page, liveStream, { endOfSpeechMs: 60_000 })
  try {
    await page.goto(`/session/${SESSION}`)
    await settle(page)
    await page.locator('#msg').fill('/voice')
    await page.locator('#btnSend').click()
    await expect(full(page)).toHaveClass(/is-open/)
    await full(page).getByRole('button', { name: 'Show chat', exact: true }).click()
    await page.getByRole('button', { name: 'New conversation' }).click()
    await expect(page).not.toHaveURL(new RegExp(`/session/${SESSION}$`))
    await expect(strip(page)).toHaveCount(0)
    await expect(full(page)).toHaveCount(0)
    await expect(page.locator('#btnTalk')).toBeVisible()
  } finally {
    chat.close()
  }
})
