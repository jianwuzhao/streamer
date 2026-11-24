import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const modelExtensions = new Set(['.json', '.moc3', '.moc', '.png', '.webp', '.jpg', '.jpeg', '.cd3', '.cdi', '.mtn', '.wav', '.mp3'])
const modelLicense = /^(?:licen[cs]e|copying|readme|notice)(?:\.(?:md|txt))?$/i
const roles = /^(?:xiaxia|lubai|guyu|beila)\.(?:wav|txt)$/
const stage = /^(?:01-silver-studio|02-night-sofa|03-headset-studio|04-handheld-lounge)\.(?:mp4|png)$/

async function entry(path) {
  try { return await lstat(path) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function portable(name) {
  if (/[<>:"/\\|?*\u0000-\u001F]/.test(name) || /[ .]$/.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) {
    throw new Error(`文件名不兼容 Windows：${name}`)
  }
  return name.normalize('NFC').toLowerCase()
}

async function enumerate(path) {
  const info = await entry(path)
  if (!info) return []
  if (!info.isDirectory()) throw new Error(`需要实体目录：${path}`)
  return readdir(path, { withFileTypes: true })
}

async function modelFiles(source, parts, files) {
  const names = new Set()
  for (const item of await enumerate(join(source, ...parts))) {
    const name = item.name
    if (name.startsWith('.')) continue
    const modelRoot = parts.length === 1
    if (modelRoot && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) continue
    const allowedFile = !modelRoot && (modelExtensions.has(extname(name).toLowerCase()) || name === 'scene.mp4' || modelLicense.test(name))
    if (!item.isDirectory() && !allowedFile && !item.isSymbolicLink()) continue
    const key = portable(name)
    if (names.has(key)) throw new Error(`文件名在 Windows 上冲突：${join(...parts, name)}`)
    names.add(key)
    if (item.isSymbolicLink()) throw new Error(`素材中包含符号链接：${join(...parts, name)}`)
    if (item.isDirectory()) await modelFiles(source, [...parts, name], files)
    else if (item.isFile() && allowedFile) files.push([...parts, name])
  }
}

async function selectedFiles(source) {
  const files = []
  await modelFiles(source, ['models'], files)
  for (const [base, child, selected] of [
    ['role-voices', 'references', roles], ['stage-landscape', 'original', stage], ['stage-landscape', 'redrawn', stage],
  ]) {
    if (!(await entry(join(source, base)))) continue
    await enumerate(join(source, base))
    for (const item of await enumerate(join(source, base, child))) {
      if (!selected.test(item.name)) continue
      if (!item.isFile()) throw new Error(`需要实体文件：${join(base, child, item.name)}`)
      files.push([base, child, item.name])
    }
  }
  return files
}

async function sha256(path) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  return digest.digest('hex')
}

async function targetFile(root, parts) {
  let path = root
  for (const [index, name] of parts.entries()) {
    const matches = (await enumerate(path)).filter(({ name: found }) => found.normalize('NFC').toLowerCase() === portable(name))
    if (matches.some(({ name: found }) => found !== name)) throw new Error(`目标目录存在大小写或 Unicode 文件名冲突：${join(path, name)}`)
    path = join(path, name)
    if (!matches.length || index < parts.length - 1) continue
    if (!matches[0].isFile()) throw new Error(`目标需要实体文件：${path}`)
    return { path, exists: true }
  }
  return { path, exists: false }
}

function nested(parent, child) {
  const path = relative(parent, child)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
}

async function main() {
  const [from, to, option, ...extra] = process.argv.slice(2)
  if (!from || !to || (option && option !== '--replace') || extra.length) {
    throw new Error('用法：node scripts/sync-role-assets.mjs <源数据目录> <目标数据目录> [--replace]')
  }
  const source = await realpath(from)
  const files = await selectedFiles(source)
  if (!files.length) throw new Error('源数据目录没有可同步的角色资源')
  const target = resolve(to)
  if (nested(source, target) || nested(target, source)) throw new Error('源和目标目录必须相互独立')
  await mkdir(target, { recursive: true })
  const dest = await realpath(target)
  if (nested(source, dest) || nested(dest, source)) throw new Error('源和目标目录必须相互独立')
  const changes = []
  const conflicts = []
  for (const parts of files) {
    const input = join(source, ...parts)
    const { path, exists } = await targetFile(dest, parts)
    if (exists && await sha256(input) === await sha256(path)) continue
    if (exists && option !== '--replace') conflicts.push(parts.join('/'))
    else changes.push({ input, path, exists })
  }
  if (conflicts.length) throw new Error('目标已有不同版本，未写入任何素材：\n' + conflicts.join('\n'))
  for (const { input, path, exists } of changes) {
    const folder = dirname(path)
    await mkdir(folder, { recursive: true })
    if (!exists) {
      await copyFile(input, path, constants.COPYFILE_EXCL)
      continue
    }
    const staging = await mkdtemp(join(folder, '.sync-'))
    try {
      const copy = join(staging, 'asset')
      await copyFile(input, copy)
      await rename(copy, path)
    } finally {
      await rm(staging, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  console.log(`角色资源同步完成：写入 ${changes.length} 项，相同 ${files.length - changes.length} 项`)
}

try {
  await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
