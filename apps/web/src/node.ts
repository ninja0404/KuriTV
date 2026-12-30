import type { NodeInfo, NodeStatus, PlatformAdapter } from '@kuritv/core'

const NODE_KEY = 'kuritv.web.node'
const tokenKey = (endpoint: string) => 'kuritv.web.token@' + endpoint

export function normalizeNodeAddress(input: string, fallback = '/api'): string {
  const trimmed = input.trim()
  if (!trimmed) return fallback
  const url = new URL(trimmed)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw Error('请输入有效的 HTTP(S) 节点地址')
  }
  const path = url.pathname.replace(/\/+$/, '')
  return url.origin + (path.endsWith('/api') ? path : path + '/api')
}

function headers(token: string): Record<string, string> {
  return token ? { Authorization: 'Bearer ' + token } : {}
}

async function probe(endpoint: string, token: string): Promise<NodeStatus> {
  const options: RequestInit = {
    headers: headers(token),
    credentials: 'include',
    referrerPolicy: 'no-referrer',
  }
  const response = await fetch(endpoint + '/node', options)
  if (!response.ok) throw Error('无法连接到节点（HTTP ' + response.status + '）')
  const info: NodeInfo = await response.json()
  if (typeof info?.auth_required !== 'boolean' || typeof info.name !== 'string') throw Error('节点信息无效')
  if (!info.auth_required) return { endpoint, info, authRequired: false, authenticated: true }
  const auth = await fetch(endpoint + '/auth/status', options)
  if (!auth.ok) throw Error('无法确认节点登录状态（HTTP ' + auth.status + '）')
  const status = await auth.json()
  if (typeof status?.authenticated !== 'boolean') throw Error('节点登录状态无效')
  return { endpoint, info, authRequired: true, authenticated: status.authenticated }
}

export function createNodeConnection(base: string) {
  let saved = localStorage.getItem(NODE_KEY) ?? ''
  let endpoint = normalizeNodeAddress(saved, base)
  let token = localStorage.getItem(tokenKey(endpoint)) ?? ''
  let revision = 0

  function check(current: number) {
    if (revision !== current) throw Error('节点连接已变更')
    if (localStorage.getItem(NODE_KEY) !== (saved || null)) throw Error('其他标签页已切换节点，请刷新页面')
  }

  const node: NonNullable<PlatformAdapter['node']> = {
    getAddress: () => saved,
    status: () => probe(endpoint, token),
    async setAddress(address) {
      const target = normalizeNodeAddress(address, base)
      const current = ++revision
      check(current)
      const nextToken = target === endpoint ? token : ''
      const status = await probe(target, nextToken)
      check(current)
      if (target !== endpoint) localStorage.removeItem(tokenKey(endpoint))
      const next = address.trim()
      if (next) localStorage.setItem(NODE_KEY, next)
      else localStorage.removeItem(NODE_KEY)
      saved = next
      endpoint = target
      token = nextToken
      return status
    },
    async login(password) {
      const current = ++revision
      check(current)
      const target = endpoint
      const response = await fetch(target + '/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
        credentials: 'include',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
      })
      if (response.status === 429) throw Error('尝试过于频繁，请稍后再试')
      if (!response.ok) throw Error((await response.text()).slice(0, 125) || '密码验证失败')
      const data = await response.json()
      check(current)
      const nextToken = typeof data?.token === 'string' ? data.token : ''
      const status = await probe(target, nextToken)
      check(current)
      if (!status.authenticated) throw Error('节点尚未授权')
      if (nextToken) localStorage.setItem(tokenKey(endpoint), nextToken)
      else localStorage.removeItem(tokenKey(endpoint))
      token = nextToken
      return status
    },
    async logout() {
      const current = ++revision
      check(current)
      const response = await fetch(endpoint + '/auth/logout', {
        method: 'POST',
        credentials: 'include',
        referrerPolicy: 'no-referrer',
      })
      check(current)
      if (!response.ok) throw Error('无法锁定节点（HTTP ' + response.status + '）')
      token = ''
      localStorage.removeItem(tokenKey(endpoint))
    },
  }
  return {
    node,
    connect: async () => endpoint,
    authHeaders: () => headers(token),
    mediaToken: () => (/^https?:\/\//i.test(endpoint) ? token : ''),
  }
}
