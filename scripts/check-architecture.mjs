import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('../', import.meta.url))
const localPath = (file) => relative(root, file).split(sep).join('/')
const errors = new Set()
const shell = ['@kuritv/core', '@kuritv/ui-web']
const views = new Set(['apps/web', 'apps/desktop', 'packages/ui-web'])
const layers = {
  'apps/web': shell,
  'apps/desktop': shell,
  'packages/ui-web': ['@kuritv/core', '@kuritv/player-web', '@kuritv/tokens'],
  'packages/player-web': ['@kuritv/core'],
  'packages/core': [],
  'packages/tokens': [],
}
const shared = ['kuritv-domain', 'kuritv-net']
const crates = {
  'kuritv-domain': [],
  'kuritv-catalog': ['kuritv-domain'],
  'kuritv-net': [],
  'kuritv-media': ['kuritv-net'],
  'kuritv-providers': [...shared, 'kuritv-catalog'],
  'kuritv-router': [...shared, 'kuritv-catalog', 'kuritv-media', 'kuritv-providers'],
  'kuritv-node': [...shared, 'kuritv-router'],
  kuritv: [...shared, 'kuritv-router', 'kuritv-media'],
}

const manifests = new Map()
const publicImports = new Set()
for (const dir of Object.keys(layers)) {
  const pkg = JSON.parse(readFileSync(resolve(root, dir, 'package.json'), 'utf8'))
  manifests.set(dir, pkg)
  for (const key of Object.keys(pkg.exports ?? {})) publicImports.add(pkg.name + key.slice(1))
}

function checkPackage(dir, name, at) {
  if (name.startsWith('@kuritv/') && !layers[dir].includes(name))
    errors.add(`${at}  ${dir} 不允许依赖 ${name}`)
  if (dir !== 'apps/desktop' && name.startsWith('@tauri-apps/'))
    errors.add(`${at}  ${name} 仅限桌面端，请通过 PlatformAdapter 调用`)
  if (dir !== 'packages/player-web' && ['hls.js', 'mp4box', 'mpegts.js', 'jassub'].includes(name))
    errors.add(`${at}  ${name} 仅限 player-web`)
  if (!views.has(dir) && ['react', 'react-dom', 'lucide-react'].includes(name))
    errors.add(`${at}  ${dir} 不允许依赖 UI 框架 ${name}`)
}
for (const [dir, pkg] of manifests) {
  for (const name of Object.keys({
    ...pkg.dependencies,
    ...pkg.peerDependencies,
    ...pkg.optionalDependencies,
  }))
    checkPackage(dir, name, dir + '/package.json')
}

const config = ts.readConfigFile(resolve(root, 'tsconfig.json'), ts.sys.readFile)
if (config.error) throw Error(config.error.messageText)
const { fileNames, options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root, { allowJs: true })
const program = ts.createProgram(fileNames, options)
const checker = program.getTypeChecker()
const graph = new Map()
const browserGlobals = new Set([
  'document',
  'window',
  'navigator',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'history',
  'location',
])

function checkImport(dir, file, spec, at, typeOnly) {
  const id = spec.split('?')[0]
  const name = id
    .split('/')
    .slice(0, id.startsWith('@') ? 2 : 1)
    .join('/')
  checkPackage(dir, name, at)
  if (isBuiltin(id)) errors.add(`${at}  前端不应直接使用 Node.js 模块 ${id}`)
  if (!views.has(dir) && id.endsWith('.css')) errors.add(`${at}  ${dir} 不能直接加载样式`)
  if (id.startsWith('@kuritv/') && layers[dir].includes(name)) {
    if (!publicImports.has(id)) errors.add(`${at}  ${id} 不在包的 exports 中`)
    if (!manifests.get(dir).dependencies?.[name]) errors.add(`${at}  请在 ${dir}/package.json 中声明 ${name}`)
  }
  const resolved = ts.resolveModuleName(id, file, options, ts.sys).resolvedModule?.resolvedFileName
  const byPath = id.startsWith('.') || isAbsolute(id)
  const target = resolved ?? (byPath && resolve(dirname(file), id))
  if (!target) return
  const path = localPath(target)
  if (
    !path.startsWith(dir + '/') &&
    (byPath || (!id.startsWith('@kuritv/') && /^(apps|packages)\//.test(path)))
  )
    errors.add(`${at}  不可跨目录引用 ${id}，请使用工作区包的公开入口`)
  if (!typeOnly) graph.get(localPath(file)).add(path)
}

const allTypes = (list) => list?.elements?.length && list.elements.every((item) => item.isTypeOnly)
for (const source of program.getSourceFiles()) {
  const path = localPath(source.fileName)
  const dir = path.split('/src/')[0]
  if (!manifests.has(dir) || source.isDeclarationFile || source.scriptKind === ts.ScriptKind.JSON) continue
  graph.set(path, new Set())
  const at = (node) => path + ':' + (source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)
  function inspect(value, typeOnly = false) {
    if (value && ts.isStringLiteralLike(value))
      checkImport(dir, source.fileName, value.text, at(value), typeOnly)
  }
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      inspect(node.moduleSpecifier, clause?.isTypeOnly || (!clause?.name && allTypes(clause?.namedBindings)))
    } else if (ts.isExportDeclaration(node)) {
      inspect(node.moduleSpecifier, node.isTypeOnly || allTypes(node.exportClause))
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      inspect(node.argument.literal, true)
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      inspect(node.moduleReference.expression, node.isTypeOnly)
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      inspect(node.arguments[0])
    } else if (
      !views.has(dir) &&
      (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node))
    ) {
      errors.add(`${at(node)}  ${dir} 不能包含 JSX`)
    } else if (
      ts.isIdentifier(node) ||
      (ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent))
    ) {
      if (dir !== 'apps/desktop' && /^__TAURI(?:_INTERNALS)?__$/.test(node.text))
        errors.add(`${at(node)}  桌面桥接只能在 apps/desktop 中使用`)
      if (
        dir === 'packages/core' &&
        browserGlobals.has(node.text) &&
        checker
          .getSymbolAtLocation(node)
          ?.declarations?.some((d) => d.getSourceFile().fileName.endsWith('lib.dom.d.ts'))
      )
        errors.add(`${at(node)}  core 不可直接使用浏览器全局对象 ${node.text}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

const visited = new Set()
function checkCycles(file, path = []) {
  const start = path.indexOf(file)
  if (start >= 0) errors.add('循环依赖  ' + [...path.slice(start), file].join(' → '))
  if (visited.has(file)) return
  visited.add(file)
  for (const next of graph.get(file) ?? []) checkCycles(next, [...path, file])
}
for (const file of graph.keys()) checkCycles(file)

const { packages } = JSON.parse(
  execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], { cwd: root, encoding: 'utf8' }),
)
const members = new Set(packages.map((pkg) => pkg.name))
for (const { name, dependencies, manifest_path } of packages) {
  const at = localPath(manifest_path)
  if (!Object.hasOwn(crates, name)) errors.add(`${at}  请声明 ${name} 的架构依赖方向`)
  for (const { name: dep } of dependencies) {
    if (
      (members.has(dep) && !crates[name]?.includes(dep)) ||
      (name === 'kuritv-domain' && !['serde', 'serde_json'].includes(dep)) ||
      (['kuritv-net', 'kuritv-providers'].includes(name) && /^(axum|tower)(-|$)/.test(dep)) ||
      (name !== 'kuritv' && /^tauri(-|$)/.test(dep))
    )
      errors.add(`${at}  ${name} 不允许依赖 ${dep}`)
  }
}
if (errors.size) {
  console.error([...errors].sort().join('\n'))
  process.exitCode = 1
} else {
  console.log(`架构检查通过，已检查 ${graph.size} 个前端模块、${members.size} 个 Rust crate`)
}
