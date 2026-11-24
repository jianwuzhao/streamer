import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export async function launchWebView2(
  root: string, url: URL, signal: AbortSignal, onClose: () => void,
): Promise<() => Promise<void>> {
  const executable = join(root, 'lib', 'DafeiyuWebView2', 'DafeiyuBroadcast.exe')
  if (!existsSync(executable)) throw new Error('插件包缺少 WebView2 播出程序，请更新插件或重新构建')
  signal.throwIfAborted()
  const profile = await mkdtemp(join(tmpdir(), 'dafeiyu-webview2-'))
  const child = spawn(executable, [profile], { stdio: 'pipe', windowsHide: true })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let ready = false
  let stderr = ''
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    child.stdin.end()
    killTimer ??= setTimeout(() => child.kill(), 2500).unref()
  }
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-400) })
  child.stdin.on('error', () => {})
  signal.addEventListener('abort', stop, { once: true })
  child.once('close', () => {
    clearTimeout(killTimer)
    signal.removeEventListener('abort', stop)
    if (ready) onClose()
    void rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(() => {})
  })
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('WebView2 播出窗口打开超时')), 15_000)
      const fail = (error: Error) => { clearTimeout(timeout); reject(error) }
      child.once('error', fail)
      child.once('close', () => fail(new Error('WebView2 播出窗口退出' + (stderr ? `（${stderr.trim()}）` : ''))))
      lines.on('line', (line) => {
        if (line !== 'ready' || signal.aborted) return
        clearTimeout(timeout)
        ready = true
        resolve()
      })
      if (signal.aborted) stop()
      else child.stdin.write(url.href + '\n')
    })
    signal.throwIfAborted()
    return () => new Promise<void>((resolve, reject) => child.stdin.write('show\n',
      (error) => error ? reject(error) : resolve()))
  } catch (error) {
    stop()
    signal.throwIfAborted()
    throw error
  }
}
