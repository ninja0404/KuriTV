import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  isFixedEndpointKind,
  normalizeSourceUrl,
  readable,
  sourceAccess,
  sourceUrlKey,
  type ManagedSource,
  type NetworkAccess,
  type RemoteKind,
  type Source,
} from '@kuritv/core'
import { Choices, Dialog } from '../components'
import { taxonomyQueryKey } from '../discover/useSourceTaxonomies'
import { useRuntime } from '../runtime'
import { getClientId } from '../storage'
import { SourcePicker } from './SourcePicker'

const ADD_FORMATS = [
  ['cms', 'MacCMS 点播'],
  ['m3u', 'M3U 直播'],
  ['json', 'JSON 列表'],
] as const

const EDIT_FORMATS = [
  ['cms', 'MacCMS 点播'],
  ['m3u', 'M3U 直播'],
] as const

const ACCESS_OPTIONS = [
  ['direct', '正常（大陆直连）'],
  ['proxy', '需代理（无法直连）'],
] as const

type FormKind = 'cms' | 'm3u' | 'json'

export function SourceDialog({
  open,
  editing,
  all,
  onClose,
  onAdd,
  onSave,
}: {
  open: boolean
  editing?: ManagedSource
  all: readonly ManagedSource[]
  onClose: () => void
  onAdd: (sources: ManagedSource[]) => void
  onSave: (previousUrl: string, next: ManagedSource) => void
}) {
  if (!open) return null
  return (
    <SourceDialogBody
      key={editing ? 'edit:' + editing.url : 'add'}
      editing={editing}
      all={all}
      onClose={onClose}
      onAdd={onAdd}
      onSave={onSave}
    />
  )
}

function SourceDialogBody({
  editing,
  all,
  onClose,
  onAdd,
  onSave,
}: {
  editing?: ManagedSource
  all: readonly ManagedSource[]
  onClose: () => void
  onAdd: (sources: ManagedSource[]) => void
  onSave: (previousUrl: string, next: ManagedSource) => void
}) {
  const client = useRuntime()
  const { importSources, checkSource, probeSource } = client
  const clientId = getClientId(client)
  const queryClient = useQueryClient()

  const isEdit = Boolean(editing)
  const isFixedKind = editing ? isFixedEndpointKind(editing.kind) : false

  const [kind, setKind] = useState<FormKind>(() =>
    editing && (editing.kind === 'cms' || editing.kind === 'm3u') ? editing.kind : 'cms',
  )
  const [name, setName] = useState(editing?.name ?? '')
  const [url, setUrl] = useState(editing?.url ?? '')
  const [access, setAccess] = useState<NetworkAccess>(() => (editing ? sourceAccess(editing) : 'direct'))
  const [busy, setBusy] = useState<'save' | 'test' | null>(null)
  const [choices, setChoices] = useState<Source[]>([])
  const [error, setError] = useState('')
  const [canSkipVerify, setCanSkipVerify] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)

  const nameRef = useRef<HTMLInputElement>(null)
  const addressRef = useRef<HTMLInputElement>(null)
  const requestRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (choices.length) return
    if (isEdit) nameRef.current?.focus()
    else addressRef.current?.focus()
  }, [choices.length, isEdit])

  useEffect(() => () => requestRef.current?.abort(), [])

  const resolvedKind: RemoteKind = isFixedKind && editing ? editing.kind : kind === 'm3u' ? 'm3u' : 'cms'
  const normalizedDraft = isFixedKind && editing ? editing.url : sourceUrlKey(url)
  const urlChanged = Boolean(editing && !isFixedKind && normalizedDraft !== sourceUrlKey(editing.url))
  const kindChanged = Boolean(editing && !isFixedKind && resolvedKind !== editing.kind)
  const requiresCheck = !isEdit ? kind !== 'json' : urlChanged || kindChanged
  const verifyBeforeSave = requiresCheck && access === 'direct'

  function close() {
    requestRef.current?.abort()
    requestRef.current = null
    setBusy(null)
    onClose()
  }

  function resetFeedback() {
    setError('')
    setCanSkipVerify(false)
    setTestResult(null)
  }

  function validateTargetUrl(): string {
    if (isFixedKind && editing) return editing.url
    let normalized: string
    try {
      normalized = normalizeSourceUrl(url)
    } catch (e) {
      addressRef.current?.focus()
      throw e
    }
    const editingKey = editing ? sourceUrlKey(editing.url) : undefined
    const duplicate = all.some((item) => {
      const itemKey = sourceUrlKey(item.url)
      return itemKey === normalized && itemKey !== editingKey
    })
    if (duplicate) {
      addressRef.current?.focus()
      throw Error('片源已存在')
    }
    return normalized
  }

  function buildManagedSource(targetUrl: string): ManagedSource {
    const keepCategories = Boolean(
      editing && resolvedKind === 'cms' && !urlChanged && !kindChanged && editing.categories,
    )
    const fallbackName = new URL(targetUrl).hostname
    return {
      name: name.trim() || fallbackName,
      kind: resolvedKind,
      url: targetUrl,
      ...(keepCategories ? { categories: editing!.categories } : {}),
      ...(access === 'proxy' ? { access: 'proxy' as const } : {}),
      enabled: editing ? editing.enabled : true,
    }
  }

  async function refreshTaxonomy(targetUrl: string, signal: AbortSignal) {
    try {
      const taxonomy = await probeSource(targetUrl, signal)
      if (!signal.aborted) {
        queryClient.setQueryData(taxonomyQueryKey(clientId, targetUrl), taxonomy)
      }
      return Object.keys(taxonomy.categories).length
    } catch {
      return undefined
    }
  }

  function commitSource(targetUrl: string) {
    const next = buildManagedSource(targetUrl)
    if (editing) onSave(editing.url, next)
    else onAdd([next])
    close()
  }

  async function runRequest(
    mode: 'save' | 'test',
    task: (signal: AbortSignal) => Promise<void>,
    onError: (error: unknown) => void,
  ) {
    const controller = new AbortController()
    requestRef.current = controller
    const { signal } = controller
    setBusy(mode)
    try {
      await task(signal)
    } catch (e) {
      if (!signal.aborted) onError(e)
    } finally {
      if (requestRef.current === controller) {
        setBusy(null)
        requestRef.current = null
      }
    }
  }

  async function handleSubmit(skipVerify = false) {
    if (busy) return
    let targetUrl: string
    try {
      targetUrl = validateTargetUrl()
    } catch (e) {
      setError(readable(e))
      setCanSkipVerify(false)
      return
    }

    if (!isEdit && kind === 'json') {
      resetFeedback()
      await runRequest(
        'save',
        async (signal) => {
          const known = new Set(all.map((s) => sourceUrlKey(s.url)))
          const found = await importSources(targetUrl, signal)
          if (signal.aborted) return
          const fresh = found.filter((item) => !known.has(sourceUrlKey(item.url)))
          if (!fresh.length) throw Error('未发现新的片源')
          setChoices(fresh)
        },
        (e) => {
          setError(readable(e))
          addressRef.current?.focus()
        },
      )
      return
    }

    const shouldVerify = verifyBeforeSave && !skipVerify
    if (!shouldVerify) {
      if (resolvedKind === 'cms' && (!editing || urlChanged || kindChanged)) {
        queryClient.removeQueries({ queryKey: taxonomyQueryKey(clientId, targetUrl) })
      }
      commitSource(targetUrl)
      return
    }

    resetFeedback()
    await runRequest(
      'save',
      async (signal) => {
        await checkSource(resolvedKind, targetUrl, signal)
        if (signal.aborted) return
        if (resolvedKind === 'cms') {
          await refreshTaxonomy(targetUrl, signal)
          if (signal.aborted) return
        }
        commitSource(targetUrl)
      },
      (e) => {
        setError(readable(e))
        setCanSkipVerify(true)
        addressRef.current?.focus()
      },
    )
  }

  async function handleTest() {
    if (busy || (!isEdit && kind === 'json')) return
    let targetUrl: string
    try {
      targetUrl = validateTargetUrl()
    } catch (e) {
      setError(readable(e))
      return
    }

    setError('')
    setTestResult(null)
    const started = performance.now()
    await runRequest(
      'test',
      async (signal) => {
        await checkSource(resolvedKind, targetUrl, signal)
        if (signal.aborted) return
        const elapsed = Math.max(1, Math.round(performance.now() - started))
        const needsProbe =
          resolvedKind === 'cms' && (!editing || urlChanged || kindChanged || !editing.categories)
        const categoriesCount = needsProbe ? await refreshTaxonomy(targetUrl, signal) : undefined
        if (signal.aborted) return
        const suffix = categoriesCount ? ` · 已识别 ${categoriesCount} 个分类` : ''
        setTestResult({ ok: true, text: `连接正常（${elapsed} ms${suffix}）` })
      },
      (e) => {
        const hint = access === 'proxy' ? '（需代理访问，请检查代理网络或节点）' : ''
        setTestResult({ ok: false, text: `连接失败：${readable(e)}${hint}` })
      },
    )
  }

  const showTestButton = (isEdit || kind !== 'json') && !verifyBeforeSave
  const primaryLabel =
    busy === 'save'
      ? !isEdit && kind === 'json'
        ? '正在读取…'
        : '正在检查…'
      : !isEdit && kind === 'json'
        ? '读取列表'
        : verifyBeforeSave
          ? isEdit
            ? '验证并保存'
            : '验证并添加'
          : isEdit
            ? '保存修改'
            : '添加片源'

  return (
    <Dialog title={isEdit ? '编辑片源' : '添加片源'} onClose={close}>
      {choices.length ? (
        <SourcePicker
          choices={choices}
          onBack={() => setChoices([])}
          onImport={(items) => {
            onAdd(items)
            close()
          }}
        />
      ) : (
        <form
          noValidate
          className="stack source-form grid grid-cols-1 gap-3.5"
          onSubmit={(e) => {
            e.preventDefault()
            void handleSubmit(false)
          }}
        >
          {isFixedKind ? (
            <div className="flex items-center justify-between rounded-action border border-line bg-white/[0.03] px-3 py-2.5 text-[14px]">
              <span className="text-muted">片源类型</span>
              <span className="font-medium text-foreground">公开档案库（固定接口）</span>
            </div>
          ) : (
            <Choices
              variant={isEdit ? 'binary' : 'formats'}
              label="片源类型"
              disabled={busy !== null}
              items={isEdit ? EDIT_FORMATS : ADD_FORMATS}
              value={kind}
              onChoose={(v) => {
                setKind(v)
                resetFeedback()
              }}
            />
          )}

          {(isEdit || kind !== 'json') && (
            <input
              ref={nameRef}
              data-autofocus={isEdit ? '' : undefined}
              readOnly={busy !== null}
              placeholder="片源名称（选填）"
              aria-label="片源名称"
              maxLength={40}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}

          {isFixedKind ? (
            <div className="stack grid gap-1.5">
              <input
                type="url"
                readOnly
                aria-label="片源地址"
                value={url}
                className="cursor-default text-muted"
              />
              <small>公开档案库使用固定官方接口，仅支持修改名称与网络访问标记。</small>
            </div>
          ) : (
            <input
              ref={addressRef}
              required
              type="url"
              spellCheck={false}
              autoCapitalize="off"
              aria-invalid={!!error}
              readOnly={busy !== null}
              aria-label="片源地址"
              placeholder={kind === 'cms' ? 'https://…/api.php/provide/vod/' : 'https://…'}
              value={url}
              onChange={(e) => {
                setUrl(e.target.value)
                resetFeedback()
              }}
            />
          )}

          {!isEdit && kind === 'json' && (
            <small>支持 MoonTV、TVBox 直连接口和 GitHub JSON 列表。仅导入所选地址，不执行脚本。</small>
          )}

          {(isEdit || kind !== 'json') && (
            <div className="grid gap-2">
              <span className="text-[13px] font-medium text-muted">网络访问</span>
              <Choices
                variant="binary"
                label="网络访问"
                disabled={busy !== null}
                items={ACCESS_OPTIONS}
                value={access}
                onChoose={(v) => {
                  setAccess(v)
                  resetFeedback()
                }}
              />
              <small>
                {access === 'proxy'
                  ? '中国大陆无法直连；启用后需通过代理网络（如 TUN / 路由器代理）或海外节点访问。'
                  : '中国大陆网络可直接访问。'}
              </small>
            </div>
          )}

          {error && (
            <span role="alert" className="error">
              {error}
            </span>
          )}

          {testResult && (
            <span
              role="status"
              className={testResult.ok ? 'text-[13px] text-selected-text' : 'error'}
            >
              {testResult.text}
            </span>
          )}

          <div className="row source-submit flex-wrap">
            {showTestButton && (
              <button
                type="button"
                className="secondary min-h-[42px]"
                disabled={busy !== null}
                onClick={() => void handleTest()}
              >
                {busy === 'test' ? '测试中…' : '测试连接'}
              </button>
            )}
            {canSkipVerify && verifyBeforeSave && (
              <button
                type="button"
                className="secondary min-h-[42px]"
                disabled={busy !== null}
                onClick={() => void handleSubmit(true)}
              >
                跳过验证并保存
              </button>
            )}
            <button
              type="submit"
              className="primary min-h-[42px] flex-1 aria-disabled:cursor-wait"
              aria-disabled={busy !== null || undefined}
            >
              {primaryLabel}
            </button>
          </div>
        </form>
      )}
    </Dialog>
  )
}
