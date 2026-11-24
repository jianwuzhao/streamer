import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function main() {
  const args = process.argv.slice(2)
  if (process.platform !== 'win32' || args.some((arg) => arg !== '--cuda')) {
    throw new Error('在 Windows 运行 node scripts/setup-role-voices-windows.mjs [--cuda]')
  }
  const root = resolve(process.env.DAFEIYU_DATA_DIR || fileURLToPath(new URL('../data', import.meta.url)), 'role-voices')
  const model = join(root, 'model-torch')
  const venv = join(root, '.venv')
  const python = join(venv, 'Scripts', 'python.exe')
  const specified = process.env.DAFEIYU_VOICE_PYTHON
  const gpu = args.includes('--cuda')
  const env = { ...process.env, HF_HUB_DISABLE_TELEMETRY: '1', PYTHONIOENCODING: 'utf-8' }
  const run = (bin, params) => execFileSync(bin, params, { env, stdio: 'inherit', windowsHide: true })
  mkdirSync(join(root, 'references'), { recursive: true })
  run(specified || 'py.exe', [...(specified ? [] : ['-3.12']), '-m', 'venv', venv])
  const backend = gpu ? 'cu128' : 'cpu'
  run(python, ['-m', 'pip', 'install', 'torch==2.9.1+' + backend, 'torchaudio==2.9.1+' + backend,
    '--index-url', 'https://download.pytorch.org/whl/' + backend])
  run(python, ['-m', 'pip', 'install', 'qwen-tts==0.1.1'])
  run(python, ['-c', 'import torch; from qwen_tts import Qwen3TTSModel' +
    (gpu ? '; assert torch.cuda.is_available(), "CUDA unavailable"' : '')])
  run(join(venv, 'Scripts', 'hf.exe'), ['download', 'Qwen/Qwen3-TTS-12Hz-0.6B-Base', '--local-dir', model])
  console.log('参考音色运行时已安装。将已获使用授权的 WAV 和同名逐字稿同步到 ' + join(root, 'references'))
}

try {
  main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
