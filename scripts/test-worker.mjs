import { spawnSync } from 'node:child_process'

const python = process.platform === 'win32' ? 'python.exe' : 'python3'
const { error, status } = spawnSync(python,
  ['-m', 'unittest', 'discover', '-s', 'training-worker', '-p', 'test_*.py', '-v'],
  { stdio: 'inherit', windowsHide: true })
if (error) console.error(error.message)
process.exitCode = status ?? 1
