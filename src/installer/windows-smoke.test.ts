import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { RoleSpeechError, RoleSpeechService } from '../avatar/role-speech.ts'
import { WINDOWS_POWERSHELL, windowsSpeechCommand } from '../avatar/windows-speech.ts'
import { createPlugin } from '../index.ts'
import { BroadcastWindow } from '../live/broadcast-window.ts'

const options = { skip: process.platform !== 'win32' || process.env.DAFEIYU_WINDOWS_SMOKE !== '1', timeout: 70_000 }

for (const backend of ['default', 'webview2']) test(`Windows 播出窗口（${backend}）加载舞台、接受帧并可关闭重开`, options, async (t) => {
  const previous = process.env.DAFEIYU_BROADCAST_BACKEND
  if (backend === 'webview2') process.env.DAFEIYU_BROADCAST_BACKEND = backend
  else delete process.env.DAFEIYU_BROADCAST_BACKEND
  t.after(() => {
    if (previous === undefined) delete process.env.DAFEIYU_BROADCAST_BACKEND
    else process.env.DAFEIYU_BROADCAST_BACKEND = previous
  })
  const root = mkdtempSync(join(tmpdir(), '大肥鱼 播出-'))
  const handle = createPlugin({ dataDir: root })
  const window = new BroadcastWindow(handle, process.cwd())
  const owner = '4d2c5174-2d4b-41b1-8e88-6d8cb5722d05'
  try {
    await window.open(owner)
    assert.equal(window.publish(owner, {
      profileId: handle.settings.getPersonaProfile().id, sampledAt: Date.now(),
      playbackVersion: window.playbackVersion(owner), speaking: true, subtitle: '你好',
    }), true)
    await window.open(owner)
    handle.settings.saveScene({ broadcastLayout: 'landscape' })
    window.close(owner)
    assert.equal(window.playbackVersion(owner), null)
    await window.open(owner)
    assert.equal(window.playbackVersion(owner), 1)
  } finally {
    window.dispose()
    handle.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('Windows 系统语音生成 PCM WAV，缺中文语音包时返回可回退的错误', options, async (t) => {
  const root = mkdtempSync(join(tmpdir(), '大肥鱼 语音-'))
  try {
    let wav: Buffer
    try {
      const speech = await new RoleSpeechService({ timeoutMs: 30_000 }).synthesize('xiaxia', '大家好，欢迎来到直播间。')
      assert.ok(speech.durationMs > 0)
      assert.ok(speech.voiceName)
      wav = Buffer.from(speech.audioBase64, 'base64')
    } catch (error) {
      assert.ok(error instanceof RoleSpeechError)
      assert.equal(error.code, 'voice_unavailable', error.message)
      assert.equal(error.fallback, true)
      t.diagnostic('No zh-CN voice installed. Testing WinRT WAV output with the runner’s English voice.')
      const input = join(root, '输入 文本.txt')
      const output = join(root, '试播 音频.wav')
      writeFileSync(input, 'Hello from the broadcast studio.', 'utf8')
      const { args, env } = windowsSpeechCommand(input, output, 'en-US', 190, false)
      const { stdout } = await promisify(execFile)(WINDOWS_POWERSHELL, args, { env, timeout: 20_000, windowsHide: true })
      assert.ok(stdout.trim())
      wav = readFileSync(output)
    }
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
    assert.ok(wav.length > 1000)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
