import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const LSREG = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
const ALL_TARGETS = ['macos-arm64', 'macos-x64', 'windows-x64']
const TARGET_ALIASES = {
  all: ALL_TARGETS,
  macos: ['macos-arm64', 'macos-x64'],
  windows: ['windows-x64'],
}

function fail(message) {
  console.error(`\n[release:local] 错误：${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const opts = {
    targets: [...ALL_TARGETS],
    tag: null,
    notesFile: null,
    outDir: null,
    buildOnly: false,
    publish: false,
    skipChecks: false,
    allowDirty: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--build-only') opts.buildOnly = true
    else if (arg === '--publish') opts.publish = true
    else if (arg === '--draft') opts.publish = false
    else if (arg === '--skip-checks') opts.skipChecks = true
    else if (arg === '--allow-dirty') opts.allowDirty = true
    else if (arg === '--targets' || arg === '-t') {
      const value = argv[++i]
      if (!value) fail('--targets 缺少参数')
      const resolved = []
      for (const part of value.split(',').map((s) => s.trim()).filter(Boolean)) {
        if (TARGET_ALIASES[part]) resolved.push(...TARGET_ALIASES[part])
        else if (ALL_TARGETS.includes(part)) resolved.push(part)
        else fail(`未知目标 "${part}"，可选：all, macos, windows, ${ALL_TARGETS.join(', ')}`)
      }
      opts.targets = [...new Set(resolved)]
      if (!opts.targets.length) fail('--targets 不能为空')
    } else if (arg === '--tag') {
      opts.tag = argv[++i] ?? fail('--tag 缺少参数')
    } else if (arg === '--notes-file') {
      opts.notesFile = argv[++i] ?? fail('--notes-file 缺少参数')
    } else if (arg === '--out') {
      opts.outDir = argv[++i] ?? fail('--out 缺少参数')
    } else {
      fail(`未知参数：${arg}（使用 --help 查看用法）`)
    }
  }
  return opts
}

function printHelp() {
  console.log(`KuriTV 本地签名发布工具（macOS Apple Silicon / Intel + Windows NSIS）

用法：
  npm run release:local -- [选项]

选项：
  --targets <list>     构建目标，逗号分隔，默认 all
                       可选：all | macos | windows |
                       macos-arm64,macos-x64,windows-x64
  --tag <vX.Y.Z>       发布标签（默认读取 package.json 版本为 v<version>）
  --notes-file <path>  自定义更新说明 Markdown 文件
  --out <dir>          产物归档目录（默认 .work/release/<tag>）
  --build-only         仅在本地编译、签名并生成 latest.json，不推 tag / 不上传 GitHub
  --draft              上传为 GitHub Draft Release（默认）
  --publish            上传后直接公开为正式 Latest Release 并验证公网可达性
  --skip-checks        跳过本地架构/类型/单测/Rust/Shell 校验
  --allow-dirty        仅配合 --build-only 使用，允许在未提交工作区试跑构建

环境变量：
  TAURI_SIGNING_PRIVATE_KEY          Tauri 更新签名私钥内容（优先）
  TAURI_SIGNING_PRIVATE_KEY_PATH     私钥文件路径（默认 ~/.tauri/kuritv.key）
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD 私钥密码（若私钥加密）`)
}

function run(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    input: options.input,
  })
  if (res.error) fail(`执行 ${cmd} 失败：${res.error.message}`)
  if (res.status !== 0) {
    if (options.capture) {
      if (res.stdout) process.stderr.write(res.stdout)
      if (res.stderr) process.stderr.write(res.stderr)
    }
    fail(`命令退出码 ${res.status}：${cmd} ${args.join(' ')}`)
  }
  return options.capture ? res.stdout.trim() : ''
}

function commandExists(cmd, env = process.env) {
  const res = spawnSync('which', [cmd], { env, stdio: 'ignore' })
  return res.status === 0
}

function withLlvmPath(baseEnv = process.env) {
  const extra = [
    '/opt/homebrew/opt/llvm/bin',
    '/opt/homebrew/opt/lld/bin',
    '/usr/local/opt/llvm/bin',
    '/usr/local/opt/lld/bin',
  ].filter((p) => existsSync(p))
  if (!extra.length) return { ...baseEnv }
  return { ...baseEnv, PATH: `${extra.join(':')}:${baseEnv.PATH ?? ''}` }
}

function loadSigningKey() {
  let key = process.env.TAURI_SIGNING_PRIVATE_KEY?.trim()
  if (!key) {
    const keyPath = process.env.TAURI_SIGNING_PRIVATE_KEY_PATH || join(homedir(), '.tauri', 'kuritv.key')
    if (!existsSync(keyPath)) {
      fail(`未找到签名私钥：${keyPath}（请设置 TAURI_SIGNING_PRIVATE_KEY 或 TAURI_SIGNING_PRIVATE_KEY_PATH）`)
    }
    key = readFileSync(keyPath, 'utf8').trim()
  }
  if (!key) fail('签名私钥内容为空')

  const tauriConf = JSON.parse(readFileSync(resolve(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'))
  const pubkey = (process.env.KURITV_UPDATER_PUBKEY || tauriConf.plugins?.updater?.pubkey || '').trim()
  if (pubkey.length < 32) fail('tauri.conf.json 缺少有效的 plugins.updater.pubkey')
  return key
}

function resolveRepoSlug() {
  const ghOut = spawnSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (ghOut.status === 0 && ghOut.stdout.trim()) return ghOut.stdout.trim()

  const remote = run('git', ['remote', 'get-url', 'origin'], { capture: true })
  const match = remote.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/)
  if (!match) fail(`无法从 git remote origin 解析 GitHub 仓库名：${remote}`)
  return match[1]
}

function stripInlineMarkdown(markdown) {
  return markdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('|') && !line.startsWith('>'))
    .map((line) =>
      line
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'),
    )
    .join('\n')
}

function defaultNotes(version) {
  const body = `## 更新内容

- 包含功能改进与稳定性修复，推荐升级至 KuriTV v${version}。

## 安装与更新

- **已安装桌面端**：可在 **「设置 → 关于 KuriTV」** 中自动或手动检查并一键升级。
- **首次安装**：请下载下方对应系统的安装包（macOS Apple Silicon / Intel、Windows NSIS）。`

  const updaterNotes = [
    '## 更新内容',
    `- 包含功能改进与稳定性修复，推荐升级至 KuriTV v${version}。`,
  ].join('\n')

  return { body, updaterNotes }
}

function loadNotes(notesFile, version) {
  if (!notesFile) return defaultNotes(version)
  const content = readFileSync(resolve(root, notesFile), 'utf8').trim()
  if (!content) fail(`更新说明文件为空：${notesFile}`)
  return { body: content, updaterNotes: stripInlineMarkdown(content) }
}

async function runParallelShellTests() {
  console.log('\n[release:local] 执行 4 路并行 test:shell...')
  await Promise.all(
    [1, 2, 3, 4].map(
      (shard) =>
        new Promise((resolvePromise, rejectPromise) => {
          const child = spawn('npm', ['run', 'test:shell'], {
            cwd: root,
            env: {
              ...process.env,
              KURITV_BROWSER_CHANNEL: process.env.KURITV_BROWSER_CHANNEL || 'chrome',
              KURITV_TEST_SHARD: `${shard}/4`,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          let stderr = ''
          let stdout = ''
          child.stdout.on('data', (chunk) => {
            stdout += chunk.toString()
          })
          child.stderr.on('data', (chunk) => {
            stderr += chunk.toString()
          })
          child.on('error', rejectPromise)
          child.on('close', (code) => {
            if (code === 0) resolvePromise()
            else rejectPromise(new Error(`Shell 分片 ${shard}/4 失败（退出码 ${code}）\n${stdout.slice(-2000)}\n${stderr.slice(-2000)}`))
          })
        }),
    ),
  )
  console.log('[release:local] 4 路并行 test:shell 全部通过')
}

async function runLocalChecks() {
  console.log('\n[release:local] 执行本地全套发布前校验...')
  run('npm', ['run', 'check:architecture'])
  run('npm', ['run', 'typecheck'])
  run('npm', ['test'])
  run('npm', ['run', 'build'])
  run('npm', ['run', 'check:rust'])
  await runParallelShellTests()
}

function checkPreflightTools(targets, buildOnly) {
  const rustTargets = new Set(
    run('rustup', ['target', 'list', '--installed'], { capture: true })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  )
  const envWithLlvm = withLlvmPath()

  if (targets.includes('macos-arm64') && !rustTargets.has('aarch64-apple-darwin')) {
    fail('缺少 Rust target aarch64-apple-darwin，请运行：rustup target add aarch64-apple-darwin')
  }
  if (targets.includes('macos-x64') && !rustTargets.has('x86_64-apple-darwin')) {
    fail('缺少 Rust target x86_64-apple-darwin，请运行：rustup target add x86_64-apple-darwin')
  }
  if (targets.includes('windows-x64')) {
    if (!rustTargets.has('x86_64-pc-windows-msvc')) {
      fail('缺少 Rust target x86_64-pc-windows-msvc，请运行：rustup target add x86_64-pc-windows-msvc')
    }
    if (!commandExists('cargo-xwin', envWithLlvm)) {
      fail('缺少 cargo-xwin，请运行：cargo install --locked cargo-xwin')
    }
    if (!commandExists('lld-link', envWithLlvm) || !commandExists('llvm-rc', envWithLlvm)) {
      fail('缺少 LLVM / LLD（lld-link / llvm-rc），请运行：brew install llvm lld')
    }
    if (!commandExists('makensis', envWithLlvm)) {
      fail('缺少 NSIS（makensis），请运行：brew install nsis')
    }
  }
  if (!buildOnly) {
    if (!commandExists('gh')) fail('缺少 GitHub CLI（gh），无法上传发布 Release')
    const auth = spawnSync('gh', ['auth', 'status'], { stdio: 'ignore' })
    if (auth.status !== 0) fail('gh 尚未登录，请先运行：gh auth login')
  }
}

function findSingleFile(dir, predicate, label) {
  if (!existsSync(dir)) fail(`未找到构建输出目录：${dir}（${label}）`)
  const matches = readdirSync(dir).filter(predicate)
  if (matches.length !== 1) {
    fail(`${label} 期望匹配 1 个文件，实际在 ${dir} 找到 ${matches.length} 个：${matches.join(', ')}`)
  }
  return join(dir, matches[0])
}

function cleanupMacosAppBundle(triple) {
  const appPath = resolve(root, 'target', triple, 'release/bundle/macos/KuriTV.app')
  if (existsSync(appPath)) {
    rmSync(appPath, { recursive: true, force: true })
  }
  if (existsSync(LSREG)) {
    spawnSync(LSREG, ['-u', appPath], { stdio: 'ignore' })
    const installedApp = join(homedir(), 'Applications', 'KuriTV.app')
    if (existsSync(installedApp)) {
      spawnSync(LSREG, ['-f', installedApp], { stdio: 'ignore' })
    }
  }
}

function buildMacosTarget(triple, archLabel, version, stageDir, signingEnv) {
  console.log(`\n[release:local] 构建 macOS (${triple})...`)
  const bundleRoot = resolve(root, 'target', triple, 'release/bundle')
  rmSync(join(bundleRoot, 'dmg'), { recursive: true, force: true })
  rmSync(join(bundleRoot, 'macos'), { recursive: true, force: true })
  try {
    run(
      'npm',
      [
        '--workspace',
        '@kuritv/desktop',
        'run',
        'tauri',
        '--',
        'build',
        '--ci',
        '--config',
        'src-tauri/tauri.release.conf.json',
        '--config',
        '{"build":{"beforeBuildCommand":""}}',
        '--target',
        triple,
        '--bundles',
        'dmg,app',
        '--',
        '--locked',
      ],
      { env: signingEnv },
    )
    const dmgSrc = findSingleFile(join(bundleRoot, 'dmg'), (f) => f.endsWith('.dmg'), `${triple} dmg`)
    const tarSrc = findSingleFile(join(bundleRoot, 'macos'), (f) => f.endsWith('.app.tar.gz'), `${triple} updater tar.gz`)
    const sigSrc = `${tarSrc}.sig`
    if (!existsSync(sigSrc)) fail(`缺少签名文件：${sigSrc}`)

    const dmgName = `KuriTV_${version}_${archLabel}.dmg`
    const tarName = `KuriTV_${archLabel}.app.tar.gz`
    const sigName = `${tarName}.sig`

    copyFileSync(dmgSrc, join(stageDir, dmgName))
    copyFileSync(tarSrc, join(stageDir, tarName))
    copyFileSync(sigSrc, join(stageDir, sigName))
    return { dmgName, tarName, sigName }
  } finally {
    cleanupMacosAppBundle(triple)
  }
}

function buildWindowsTarget(version, stageDir, signingEnv) {
  console.log('\n[release:local] 交叉构建 Windows NSIS (x86_64-pc-windows-msvc)...')
  const nsisDir = resolve(root, 'target/x86_64-pc-windows-msvc/release/bundle/nsis')
  rmSync(nsisDir, { recursive: true, force: true })
  const env = withLlvmPath(signingEnv)
  run(
    'npm',
    [
      '--workspace',
      '@kuritv/desktop',
      'run',
      'tauri',
      '--',
      'build',
      '--ci',
      '--runner',
      'cargo-xwin',
      '--config',
      'src-tauri/tauri.release.conf.json',
      '--config',
      '{"build":{"beforeBuildCommand":""}}',
      '--target',
      'x86_64-pc-windows-msvc',
      '--bundles',
      'nsis',
      '--',
      '--locked',
    ],
    { env },
  )
  const exeSrc = findSingleFile(nsisDir, (f) => f.endsWith('-setup.exe'), 'windows nsis exe')
  const sigSrc = `${exeSrc}.sig`
  if (!existsSync(sigSrc)) fail(`缺少签名文件：${sigSrc}`)

  const exeName = `KuriTV_${version}_x64-setup.exe`
  const sigName = `${exeName}.sig`
  copyFileSync(exeSrc, join(stageDir, exeName))
  copyFileSync(sigSrc, join(stageDir, sigName))
  return { exeName, sigName }
}

function buildPlatformEntries(built, repoSlug, tag, stageDir) {
  const downloadUrl = (file) => `https://github.com/${repoSlug}/releases/download/${tag}/${file}`
  const readSig = (file) => readFileSync(join(stageDir, file), 'utf8').trim()
  const platforms = {}

  if (built.macosArm64) {
    const entry = {
      signature: readSig(built.macosArm64.sigName),
      url: downloadUrl(built.macosArm64.tarName),
    }
    platforms['darwin-aarch64'] = entry
    platforms['darwin-aarch64-app'] = entry
  }
  if (built.macosX64) {
    const entry = {
      signature: readSig(built.macosX64.sigName),
      url: downloadUrl(built.macosX64.tarName),
    }
    platforms['darwin-x86_64'] = entry
    platforms['darwin-x86_64-app'] = entry
  }
  if (built.windowsX64) {
    const entry = {
      signature: readSig(built.windowsX64.sigName),
      url: downloadUrl(built.windowsX64.exeName),
    }
    platforms['windows-x86_64'] = entry
    platforms['windows-x86_64-nsis'] = entry
  }
  return platforms
}

function ensureTagPushed(tag) {
  const headSha = run('git', ['rev-parse', 'HEAD'], { capture: true })
  const existing = spawnSync('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (existing.status === 0) {
    const tagSha = existing.stdout.trim()
    if (tagSha !== headSha) {
      fail(`本地标签 ${tag} 已指向 ${tagSha}，与当前 HEAD (${headSha}) 不一致；请先核实后再发布`)
    }
  } else {
    run('git', ['tag', '-a', tag, '-m', `Release ${tag}`])
  }
  run('git', ['push', 'origin', tag])
}

function findOrCreateRelease(repoSlug, tag, version, body) {
  const releases = JSON.parse(run('gh', ['api', `repos/${repoSlug}/releases?per_page=30`], { capture: true }))
  const found = releases.find((r) => r.tag_name === tag)
  if (found) return found

  const tmp = mkdtempSync(join(tmpdir(), 'kuritv-rel-'))
  try {
    const payloadPath = join(tmp, 'create.json')
    writeFileSync(
      payloadPath,
      JSON.stringify({
        tag_name: tag,
        name: `KuriTV ${tag}`,
        body,
        draft: true,
        prerelease: false,
      }),
    )
    return JSON.parse(
      run('gh', ['api', '-X', 'POST', `repos/${repoSlug}/releases`, '--input', payloadPath], { capture: true }),
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function fetchExistingLatestJson(repoSlug, release) {
  const asset = release.assets?.find((a) => a.name === 'latest.json')
  if (!asset) return null
  const raw = run('gh', ['api', '-H', 'Accept: application/octet-stream', `repos/${repoSlug}/releases/assets/${asset.id}`], {
    capture: true,
  })
  return JSON.parse(raw)
}

function uploadAsset(repoSlug, release, filePath, fileName) {
  const existing = release.assets?.find((a) => a.name === fileName)
  if (existing) {
    run('gh', ['api', '-X', 'DELETE', `repos/${repoSlug}/releases/assets/${existing.id}`], { capture: true })
  }
  const token = run('gh', ['auth', 'token'], { capture: true })
  const contentType = fileName.endsWith('.json') ? 'application/json' : 'application/octet-stream'
  run(
    'curl',
    [
      '-fsS',
      '-X',
      'POST',
      '-H',
      'Accept: application/vnd.github+json',
      '-H',
      `Authorization: Bearer ${token}`,
      '-H',
      `Content-Type: ${contentType}`,
      '--data-binary',
      `@${filePath}`,
      `https://uploads.github.com/repos/${repoSlug}/releases/${release.id}/assets?name=${encodeURIComponent(fileName)}`,
    ],
    { capture: true },
  )
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const version = String(pkg.version)
  const tag = opts.tag || `v${version}`

  if (!opts.buildOnly && opts.allowDirty) {
    fail('--allow-dirty 仅允许配合 --build-only 使用，发布到 GitHub 前请先提交工作区改动')
  }
  if (!opts.allowDirty) {
    const dirty = run('git', ['status', '--porcelain'], { capture: true })
    if (dirty) fail(`工作区存在未提交改动，请先提交后再发布：\n${dirty}`)
  }

  run('node', ['scripts/version.mjs', 'check', '--tag', tag])
  const signingKey = loadSigningKey()
  checkPreflightTools(opts.targets, opts.buildOnly)

  if (!opts.skipChecks) {
    await runLocalChecks()
  }

  const repoSlug = resolveRepoSlug()
  const { body, updaterNotes } = loadNotes(opts.notesFile, version)
  const stageDir = opts.outDir ? resolve(root, opts.outDir) : resolve(root, '.work', 'release', tag)
  rmSync(stageDir, { recursive: true, force: true })
  mkdirSync(stageDir, { recursive: true })

  console.log('\n[release:local] 构建前端桌面静态资源（一次构建供全部平台复用）...')
  run('npm', ['run', 'build:desktop'])

  const signingEnv = {
    ...process.env,
    TAURI_SIGNING_PRIVATE_KEY: signingKey,
  }

  const built = {}
  const stagedFiles = []

  if (opts.targets.includes('macos-arm64')) {
    built.macosArm64 = buildMacosTarget('aarch64-apple-darwin', 'aarch64', version, stageDir, signingEnv)
    stagedFiles.push(built.macosArm64.dmgName, built.macosArm64.tarName, built.macosArm64.sigName)
  }
  if (opts.targets.includes('macos-x64')) {
    built.macosX64 = buildMacosTarget('x86_64-apple-darwin', 'x64', version, stageDir, signingEnv)
    stagedFiles.push(built.macosX64.dmgName, built.macosX64.tarName, built.macosX64.sigName)
  }
  if (opts.targets.includes('windows-x64')) {
    built.windowsX64 = buildWindowsTarget(version, stageDir, signingEnv)
    stagedFiles.push(built.windowsX64.exeName, built.windowsX64.sigName)
  }

  const newPlatforms = buildPlatformEntries(built, repoSlug, tag, stageDir)
  let mergedPlatforms = { ...newPlatforms }

  if (opts.buildOnly) {
    const manifest = {
      version,
      notes: updaterNotes,
      pub_date: new Date().toISOString(),
      platforms: mergedPlatforms,
    }
    writeFileSync(join(stageDir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    console.log(`\n[release:local] 本地构建与签名完成（--build-only），输出目录：${stageDir}`)
    console.log(`[release:local] 产物列表（${stagedFiles.length + 1} 个）：`)
    for (const file of [...stagedFiles, 'latest.json']) {
      console.log(`  - ${file}`)
    }
    return
  }

  console.log(`\n[release:local] 推送标签 ${tag} 并上传 ${stagedFiles.length} 个产物至 ${repoSlug}...`)
  ensureTagPushed(tag)
  let release = findOrCreateRelease(repoSlug, tag, version, body)
  const existingManifest = fetchExistingLatestJson(repoSlug, release)
  if (existingManifest?.version === version && existingManifest.platforms) {
    mergedPlatforms = { ...existingManifest.platforms, ...newPlatforms }
  }

  const manifest = {
    version,
    notes: updaterNotes,
    pub_date: new Date().toISOString(),
    platforms: mergedPlatforms,
  }
  writeFileSync(join(stageDir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  for (const file of [...stagedFiles, 'latest.json']) {
    console.log(`  上传 ${file}...`)
    uploadAsset(repoSlug, release, join(stageDir, file), file)
  }

  const tmp = mkdtempSync(join(tmpdir(), 'kuritv-rel-patch-'))
  try {
    const patchPath = join(tmp, 'patch.json')
    writeFileSync(
      patchPath,
      JSON.stringify({
        tag_name: tag,
        name: `KuriTV ${tag}`,
        body,
        draft: !opts.publish,
        prerelease: false,
        ...(opts.publish ? { make_latest: 'true' } : {}),
      }),
    )
    release = JSON.parse(
      run('gh', ['api', '-X', 'PATCH', `repos/${repoSlug}/releases/${release.id}`, '--input', patchPath], {
        capture: true,
      }),
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  console.log(`\n[release:local] Release 已${opts.publish ? '正式发布' : '更新为草稿'}：${release.html_url}`)
  console.log(`[release:local] latest.json 包含平台：${Object.keys(mergedPlatforms).join(', ')}`)

  if (opts.publish) {
    const liveUrl = `https://github.com/${repoSlug}/releases/latest/download/latest.json`
    const live = JSON.parse(run('curl', ['-fsSL', liveUrl], { capture: true }))
    if (live.version !== version) {
      fail(`公网 latest.json 版本不匹配：期望 ${version}，实际 ${live.version}`)
    }
    console.log(`[release:local] 公网自动更新清单校验通过：${liveUrl} (v${live.version})`)
  }
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)))
