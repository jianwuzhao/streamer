import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TalkLikeYou, readTalkPlayback, talkServerOrigin } from './talklikeyou.ts'

const avatar = 'abc123'.repeat(4)
const origin = 'http://127.0.0.1:5070'
const env = { DAFEIYU_TALKLIKEYOU_URL: origin, DAFEIYU_TALKLIKEYOU_AVATARS: JSON.stringify({ xiaxia: avatar }) }
const wav = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000', 'hex')
const jpeg = (index: number) => Uint8Array.of(0xff, 0xd8, index, 0xff, 0xd9)

class DemoSocket {
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static last: DemoSocket
  readyState = DemoSocket.OPEN
  binaryType = ''
  onopen?: () => void
  onmessage?: (event: { data: string | ArrayBuffer }) => void
  onclose?: () => void
  onerror?: () => void
  readonly sent: Record<string, unknown>[] = []
  readonly url: URL

  constructor(url: URL) {
    this.url = url
    DemoSocket.last = this
    queueMicrotask(() => this.onopen?.())
  }

  send(json: string) {
    const command = JSON.parse(json)
    this.sent.push(command)
    if (command.avatar_id) {
      this.event({ type: 'ready', fps: 25, total_frames: 50 })
      for (let i = 0; i < 8; i++) this.frame(i)
    } else if (command.action === 'playhead') {
      this.frame(command.frame + 6)
    }
  }

  event(value: object) {
    this.onmessage?.({ data: JSON.stringify(value) })
  }

  frame(index: number) {
    this.event({ t: 'f', i: index })
    this.onmessage?.({ data: jpeg(index).buffer })
  }

  close() {
    this.readyState = 3
    this.onclose?.()
  }
}

test('TalkLikeYou 上传原始 WAV，等待起播帧并按上游编号返回 JPEG', async (t) => {
  const original = globalThis.WebSocket
  globalThis.WebSocket = DemoSocket as unknown as typeof WebSocket
  t.after(() => { globalThis.WebSocket = original })
  const uploaded = t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
    assert.equal(url, origin + '/api/upload/audio')
    assert.equal(request.redirect, 'error')
    const file = (request.body as FormData).get('file')
    assert.ok(file instanceof Blob)
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), wav)
    return Response.json({ path: '/tmp/talklikeyou/uploads/reply.wav' })
  })
  const engine = new TalkLikeYou(env)
  t.after(() => engine.stop())
  assert.equal(engine.enabled('guyu'), false)
  const portrait = await engine.prepare('xiaxia', wav, new AbortController().signal)
  assert.ok(portrait)
  assert.equal(uploaded.mock.callCount(), 1)
  assert.equal(portrait.fps, 25)
  const socket = DemoSocket.last
  assert.equal(socket.url.href, 'ws://127.0.0.1:5070/ws')
  assert.equal(socket.sent[0]?.avatar_id, avatar)
  assert.equal(socket.sent[0]?.audio, '/tmp/talklikeyou/uploads/reply.wav')
  assert.equal(socket.sent[0]?.ditto_pose, true)
  assert.deepEqual(engine.frame('xiaxia', { ...portrait, index: 0 }), Buffer.from(jpeg(0)))
  assert.equal(engine.frame('guyu', { ...portrait, index: 0 }), undefined)
  assert.equal(engine.frame('xiaxia', { ...portrait, index: 14 }), undefined)
  assert.deepEqual(socket.sent.at(-1), { action: 'playhead', frame: 14 })
  assert.deepEqual(engine.frame('xiaxia', { ...portrait, index: 20 }), Buffer.from(jpeg(20)))
  assert.equal(engine.frame('xiaxia', { ...portrait, index: 0 }), undefined)
  engine.stop(portrait.id)
  assert.equal(socket.readyState, 3)
  assert.equal(engine.frame('xiaxia', { ...portrait, index: 20 }), undefined)
})

test('未配置或上传失败直接回退，本地播放指针拒收错误索引', async (t) => {
  const uploaded = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 502 }))
  const engine = new TalkLikeYou(env)
  const signal = new AbortController().signal
  assert.equal(await new TalkLikeYou({}).prepare('xiaxia', wav, signal), undefined)
  assert.equal(await engine.prepare('xiaxia', wav, signal), undefined)
  assert.equal(await engine.prepare('xiaxia', wav, signal), undefined)
  assert.equal(uploaded.mock.callCount(), 1)
  assert.throws(() => talkServerOrigin('http://example.com:5070'))
  assert.throws(() => talkServerOrigin('https://example.com/redirect'))
  assert.equal(talkServerOrigin('http://192.168.0.4:5070/'), 'http://192.168.0.4:5070')
  assert.equal(readTalkPlayback({ id: 'dafeiyu', index: 0 }), undefined)
  assert.equal(readTalkPlayback({ id: '741e2537-4bde-4c6b-9303-42abf2839518', index: -1 }), undefined)
})
