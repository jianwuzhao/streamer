import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveReferenceVoiceRuntime } from './reference-voice.ts'

const script = fileURLToPath(new URL('../../scripts/sync-role-assets.mjs', import.meta.url))

function write(root: string, path: string, content: string) {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

test('角色资源在含中文和空格的目录间同步，保留冲突并排除运行数据', (t) => {
  const root = mkdtempSync(join(tmpdir(), '大肥鱼 角色资源-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const from = join(root, '源数据')
  const to = join(root, '目标数据')
  const model = 'models/eciyuan-xiaxia/纹理 图.png'
  const stage = 'stage-landscape/original/01-silver-studio.mp4'
  const reference = 'role-voices/references/xiaxia.wav'
  write(from, model, 'model')
  write(from, stage, 'clip')
  write(from, reference, 'voice')
  write(from, 'models/eciyuan-xiaxia/LICENSE.txt', 'license')
  write(from, 'models/eciyuan-xiaxia/run.exe', 'excluded')
  write(from, 'role-voices/model-torch/config.json', 'excluded')
  write(from, 'role-voices/.venv/Scripts/python.exe', 'excluded')
  write(from, 'dafeiyu.db', 'excluded')
  write(to, model, 'old model')
  const run = (...args: string[]) => spawnSync(process.execPath, [script, from, to, ...args], { encoding: 'utf8' })
  const conflict = run()
  assert.equal(conflict.status, 1)
  assert.match(conflict.stderr, /目标已有不同版本/)
  assert.equal(readFileSync(join(to, model), 'utf8'), 'old model')
  assert.equal(existsSync(join(to, stage)), false)
  const success = run('--replace')
  assert.equal(success.status, 0, success.stderr)
  for (const [path, content] of [[model, 'model'], [stage, 'clip'], [reference, 'voice'],
    ['models/eciyuan-xiaxia/LICENSE.txt', 'license']] as const) {
    assert.equal(readFileSync(join(to, path), 'utf8'), content)
  }
  for (const path of ['dafeiyu.db', 'role-voices/model-torch', 'role-voices/.venv', 'models/eciyuan-xiaxia/run.exe']) {
    assert.equal(existsSync(join(to, path)), false)
  }
  assert.match(run().stdout, /写入 0 项，相同 4 项/)
})

test('参考音色要求本机解释器、模型与同步的参考录音', (t) => {
  const data = mkdtempSync(join(tmpdir(), 'dafeiyu-reference-test-'))
  t.after(() => rmSync(data, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(data, 'role-voices')
  const windows = process.platform === 'win32'
  const model = windows ? 'model-torch' : 'model'
  const bin = windows ? '.venv/Scripts/python.exe' : '.venv/bin/python'
  write(root, bin, '')
  write(root, model + '/config.json', '')
  write(root, model + '/model.safetensors', '')
  write(root, model + '/speech_tokenizer/model.safetensors', '')
  assert.equal(resolveReferenceVoiceRuntime(data, 'xiaxia'), null)
  write(root, 'references/xiaxia.wav', '')
  assert.equal(resolveReferenceVoiceRuntime(data, 'xiaxia')?.modelDir, join(root, model))
  assert.equal(resolveReferenceVoiceRuntime(data, 'dsh-pet'), null)
})
