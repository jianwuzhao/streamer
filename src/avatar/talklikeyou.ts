import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { json, type ServerResponse } from '../host-api-shared.ts'

const FPS = 25
const START_FRAMES = 8
const MAX_FRAME_BYTES = 768 * 1024
const MAX_FRAME_INDEX = 7500
const MAX_WAV_BYTES = 12 * 1024 * 1024
const FRAME_HISTORY = 8
const FRAME_LOOKAHEAD = 50
const IDLE_MS = 15_000
const ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const AVATAR_ID = /^[0-9a-f]{24}$/

interface Playback {
  id: string
  index: number
}

interface Turn {
  id: string
  profileId: string
  controller: AbortController
  frames: Map<number, Buffer>
  idle?: ReturnType<typeof setTimeout>
  socket?: WebSocket
  total: number
  playhead: number
}

export function readTalkPlayback(value: unknown): Playback | undefined {
  const input = value as Partial<Playback> | null
  if (typeof input?.id !== 'string' || !ID.test(input.id) || !Number.isSafeInteger(input.index) ||
      input.index! < 0 || input.index! >= MAX_FRAME_INDEX) return undefined
  return { id: input.id, index: input.index! }
}

/** The GPU origin is an operator setting. HTTP is limited to loopback and private network addresses. */
export function talkServerOrigin(value: string): string {
  const url = new URL(value)
  const host = url.hostname
  const privateV4 = isIP(host) === 4 && /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && (privateV4 || host === 'localhost' || host === '[::1]')))) {
    throw new Error('TalkLikeYou 地址须为 HTTPS 源站或内网 HTTP 源站')
  }
  return url.origin
}

export class TalkLikeYou {
  private origin?: string
  private avatars = new Map<string, string>()
  private turn: Turn | undefined
  private retryAfter = 0
  private readonly startTimeoutMs: number

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const timeout = Number(env.DAFEIYU_TALKLIKEYOU_START_TIMEOUT_MS)
    this.startTimeoutMs = Number.isInteger(timeout) && timeout >= 1000 && timeout <= 30000 ? timeout : 5500
    if (!env.DAFEIYU_TALKLIKEYOU_URL) return
    try {
      this.origin = talkServerOrigin(env.DAFEIYU_TALKLIKEYOU_URL)
      const entries: unknown = JSON.parse(env.DAFEIYU_TALKLIKEYOU_AVATARS ?? '{}')
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('Invalid avatar mapping')
      for (const [profile, id] of Object.entries(entries)) {
        if (typeof id === 'string' && AVATAR_ID.test(id)) this.avatars.set(profile, id)
      }
    } catch {
      this.avatars.clear()
    }
  }

  enabled(profileId: string): boolean {
    return this.avatars.has(profileId)
  }

  canStart(profileId: string): boolean {
    return this.enabled(profileId) && !this.turn && Date.now() >= this.retryAfter
  }

  async prepare(profileId: string, wav: Uint8Array, request: AbortSignal) {
    const avatar = this.avatars.get(profileId)
    if (!avatar || !this.origin || !this.canStart(profileId) || wav.byteLength > MAX_WAV_BYTES || request.aborted) return
    const turn: Turn = { id: randomUUID(), profileId, controller: new AbortController(), frames: new Map(), total: 0, playhead: 0 }
    this.turn = turn
    const signal = AbortSignal.any([request, turn.controller.signal, AbortSignal.timeout(this.startTimeoutMs)])
    try {
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'reply.wav')
      const response = await fetch(this.origin + '/api/upload/audio', { method: 'POST', body: form, signal, redirect: 'error' })
      if (!response.ok) { await response.body?.cancel(); throw new Error('WAV upload failed') }
      const { path } = await response.json() as { path?: string }
      if (typeof path !== 'string' || !path.startsWith('/') || path.length > 2048) throw new Error('Invalid upload receipt')
      signal.throwIfAborted()
      await this.receive(turn, avatar, path, signal)
      this.refresh(turn)
      return { id: turn.id, fps: FPS }
    } catch {
      if (this.turn === turn) {
        if (!request.aborted) this.retryAfter = Date.now() + 15_000
        this.stop(turn.id)
      }
      return undefined
    }
  }

  private receive(turn: Turn, avatar: string, path: string, signal: AbortSignal): Promise<void> {
    const origin = new URL('/ws', this.origin)
    origin.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = turn.socket = new WebSocket(origin)
    socket.binaryType = 'arraybuffer'
    return new Promise((resolve, reject) => {
      let index: number | undefined
      let started = false
      let done = false
      const fail = () => {
        if (!started) reject(new Error('TalkLikeYou did not return usable frames'))
        else this.stop(turn.id)
      }
      const abort = () => fail()
      signal.addEventListener('abort', abort, { once: true })
      const ready = () => {
        if (started || !turn.total) return
        const count = Math.min(turn.total, START_FRAMES)
        for (let i = 0; i < count; i++) if (!turn.frames.has(i)) return
        started = true
        signal.removeEventListener('abort', abort)
        resolve()
      }
      socket.onopen = () => socket.send(JSON.stringify({
        avatar_id: avatar, registered_avatar_ids: [avatar], audio: path, cache_key: turn.id,
        stage0: true, neutral: true, ditto_pose: true, paste_back: true, continuous_idle: false,
        render_fps: FPS, stream_frames: 25,
      }))
      socket.onmessage = (event) => {
        if (this.turn !== turn || done) return
        try {
          const data: unknown = event.data
          if (typeof data === 'string') {
            if (data.length > 16_384) throw new Error('Oversized event')
            const message = JSON.parse(data)
            if (message.type === 'error') throw new Error('GPU render failed')
            if (message.type === 'ready') {
              if (message.fps !== FPS || !Number.isInteger(message.total_frames) ||
                  message.total_frames < 1 || message.total_frames > MAX_FRAME_INDEX) throw new Error('Invalid timeline')
              turn.total = message.total_frames
            } else if (message.t === 'f') {
              index = Number.isInteger(message.i) && message.i >= 0 && message.i < MAX_FRAME_INDEX ? message.i : undefined
            } else if (message.type === 'done') {
              done = true
              if (!started) fail()
              socket.close()
            }
            return
          }
          const frameIndex = index
          index = undefined
          if (frameIndex === undefined || !turn.total || frameIndex >= turn.total ||
              frameIndex < turn.playhead - FRAME_HISTORY || frameIndex > turn.playhead + FRAME_LOOKAHEAD) return
          if (!(data instanceof ArrayBuffer) || data.byteLength < 4 || data.byteLength > MAX_FRAME_BYTES) throw new Error('Invalid frame size')
          const frame = Buffer.from(data)
          if (frame[0] !== 0xff || frame[1] !== 0xd8 || frame.at(-2) !== 0xff || frame.at(-1) !== 0xd9) throw new Error('Invalid JPEG')
          turn.frames.set(frameIndex, frame)
          ready()
        } catch { fail() }
      }
      socket.onerror = fail
      socket.onclose = () => { if (!done && this.turn === turn) fail() }
    })
  }

  private refresh(turn: Turn) {
    clearTimeout(turn.idle)
    turn.idle = setTimeout(() => this.stop(turn.id), IDLE_MS)
    turn.idle.unref()
  }

  frame(profileId: string, playback: Playback): Buffer | undefined {
    const turn = this.turn
    if (!turn || turn.id !== playback.id || turn.profileId !== profileId || !turn.total) return
    const index = Math.min(playback.index, turn.total - 1)
    if (index > turn.playhead && index <= turn.playhead + FRAME_LOOKAHEAD) {
      turn.playhead = index
      if (turn.socket?.readyState === WebSocket.OPEN) turn.socket.send(JSON.stringify({ action: 'playhead', frame: index }))
      for (const key of turn.frames.keys()) if (key < index - FRAME_HISTORY) turn.frames.delete(key)
    }
    this.refresh(turn)
    return turn.frames.get(index)
  }

  stop(id = this.turn?.id): void {
    const turn = this.turn
    if (!turn || turn.id !== id) return
    this.turn = undefined
    clearTimeout(turn.idle)
    turn.controller.abort()
    if (turn.socket && turn.socket.readyState < WebSocket.CLOSING) turn.socket.close()
  }

  serveFrame(profileId: string, query: URLSearchParams, res: ServerResponse, allowed?: Playback): void {
    const playback = readTalkPlayback({ id: query.get('id'), index: Number(query.get('index') ?? NaN) })
    const body = playback && (!allowed || (playback.id === allowed.id && Math.abs(playback.index - allowed.index) <= 4))
      ? this.frame(profileId, playback) : undefined
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    if (!body) return json(res, 404, { ok: false })
    res.statusCode = 200
    res.setHeader('content-type', 'image/jpeg')
    res.end(body)
  }
}
