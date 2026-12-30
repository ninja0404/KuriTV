import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

const JSON_FILES = [
  'package.json',
  'apps/web/package.json',
  'apps/desktop/package.json',
  'packages/core/package.json',
  'packages/player-web/package.json',
  'packages/tokens/package.json',
  'packages/ui-web/package.json',
  'apps/desktop/src-tauri/tauri.conf.json',
]

function readCargoVersion() {
  const file = resolve(root, 'Cargo.toml')
  const content = readFileSync(file, 'utf8')
  const section = content.match(/\[workspace\.package\][\s\S]*?(?=\n\[|$)/)
  const match = section?.[0].match(/^version\s*=\s*"([^"]+)"/m)
  if (!match) throw new Error('Cargo.toml 缺少 [workspace.package] version')
  return match[1]
}

function writeCargoVersion(next) {
  const file = resolve(root, 'Cargo.toml')
  const content = readFileSync(file, 'utf8')
  let updated = false
  const nextContent = content.replace(/(\[workspace\.package\][\s\S]*?^version\s*=\s*")([^"]+)(")/m, (_, a, _old, c) => {
    updated = true
    return `${a}${next}${c}`
  })
  if (!updated) throw new Error('无法更新 Cargo.toml 中的 workspace.package version')
  writeFileSync(file, nextContent)
}

function collectVersions() {
  const entries = JSON_FILES.map((rel) => {
    const data = JSON.parse(readFileSync(resolve(root, rel), 'utf8'))
    return [rel, String(data.version ?? '')]
  })
  entries.push(['Cargo.toml', readCargoVersion()])
  return entries
}

function checkVersions(expectedTag) {
  const entries = collectVersions()
  const expected = expectedTag ? expectedTag.replace(/^v/, '') : entries[0][1]
  if (!SEMVER_RE.test(expected)) {
    console.error(`无效的版本号：${expected}`)
    process.exit(1)
  }
  const mismatches = entries.filter(([, version]) => version !== expected)
  if (mismatches.length) {
    console.error(`版本号不一致（期望 ${expected}）：`)
    for (const [file, version] of mismatches) {
      console.error(`  ${file}: ${version}`)
    }
    process.exit(1)
  }
  console.log(`版本校验通过：${expected}（共 ${entries.length} 个清单文件）`)
}

function bumpVersions(next) {
  const normalized = next?.replace(/^v/, '')
  if (!normalized || !SEMVER_RE.test(normalized)) {
    console.error('用法：node scripts/version.mjs bump <x.y.z>')
    process.exit(1)
  }
  for (const rel of JSON_FILES) {
    const file = resolve(root, rel)
    const content = readFileSync(file, 'utf8')
    let replaced = false
    const updated = content.replace(/^(\s*"version"\s*:\s*")([^"]+)(")/m, (_, a, _old, c) => {
      replaced = true
      return `${a}${normalized}${c}`
    })
    if (!replaced) throw new Error(`无法更新 ${rel} 中的 version 字段`)
    writeFileSync(file, updated)
  }
  writeCargoVersion(normalized)
  console.log(`已将全部 ${JSON_FILES.length + 1} 个清单文件版本号同步为 ${normalized}`)
}

const [command, ...rest] = process.argv.slice(2)
if (command === 'check') {
  const tagIdx = rest.indexOf('--tag')
  const tag = tagIdx >= 0 ? rest[tagIdx + 1] : undefined
  checkVersions(tag)
} else if (command === 'bump') {
  bumpVersions(rest[0])
} else {
  console.error('用法：node scripts/version.mjs <check [--tag vX.Y.Z] | bump X.Y.Z>')
  process.exit(1)
}
