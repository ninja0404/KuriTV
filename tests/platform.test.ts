import { createAppQueryClient, posterQuery } from '../packages/ui-web/src/storage/query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClient, localMediaUrl, parseLocalMedia, type PlatformAdapter } from '../packages/core/src'
import { normalizeNodeAddress } from '../apps/web/src/node'
import { createWebPlatform } from '../apps/web/src/platform'

const baseAdapter: PlatformAdapter = {
  id: 'web',
  appVersion: '0.2.0',
  connect: async () => '/api',
  saveScreenshot: async () => true,
}

function nodeStorage() {
  const data = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, v: string) => data.set(key, v),
    removeItem: (key: string) => data.delete(key),
  })
  const request = vi.fn(async (url: string, _opts?: RequestInit) => {
    if (url.endsWith('/login')) return Response.json({ token: 'prior' })
    return Response.json({ name: '测试', auth_required: false })
  })
  vi.stubGlobal('fetch', request)
  return request
}

describe('平台与节点地址适配', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('切换节点不会向新节点发送旧令牌，探测失败仍保留当前会话', async () => {
    const request = nodeStorage()
    const platform = createWebPlatform()
    const node = platform.node!
    await node.login('test')
    request.mockClear()
    request.mockResolvedValueOnce(new Response('', { status: 503 }))
    await expect(node.setAddress('https://other.example')).rejects.toThrow('503')
    expect(request.mock.calls[0][1]?.headers).not.toHaveProperty('Authorization')
    expect(await platform.connect()).toBe('/api')
    expect(platform.authHeaders?.()).toEqual({ Authorization: 'Bearer prior' })
    await node.setAddress('https://other.example')
    expect(platform.authHeaders?.()).toEqual({})
    expect(await platform.connect()).toBe('https://other.example/api')
  })

  it('登录触发 429 限流时返回中文提示', async () => {
    const request = nodeStorage()
    const node = createWebPlatform().node!
    request.mockResolvedValueOnce(new Response('Too Many Requests', { status: 429 }))
    await expect(node.login('secret')).rejects.toThrow('尝试过于频繁，请稍后再试')
  })

  it('其他标签页已切换并登录时，旧标签不能覆盖节点或错配登录令牌', async () => {
    nodeStorage()
    const first = createWebPlatform().node!
    await first.setAddress('https://a.example')
    const other = createWebPlatform().node!
    await other.setAddress('https://b.example')
    await other.login('test')
    await expect(first.setAddress('https://a.example')).rejects.toThrow('其他标签页')
    const restored = createWebPlatform()
    expect(await restored.connect()).toBe('https://b.example/api')
    expect(restored.authHeaders?.()).toEqual({ Authorization: 'Bearer prior' })
  })

  it('不同客户端不共享搜索缓存，关闭会话取消请求，忽略延迟的 401', async () => {
    const unauthorized = vi.fn()
    const first = createClient(baseAdapter, '/one', unauthorized)
    const second = createClient(baseAdapter, '/two', unauthorized)
    const request = vi.fn(async (path: string) => Response.json([{ key: path }]))
    vi.stubGlobal('fetch', request)
    const source = { kind: 'cms' as const, name: '测试', url: 'https://example.org' }
    const cache = createAppQueryClient()
    const search = (client: typeof first) => cache.fetchQuery(posterQuery(client, source, '影片'))
    expect((await search(first))[0].key).toBe('/one/search')
    await search(first)
    expect((await search(second))[0].key).toBe('/two/search')
    expect(request).toHaveBeenCalledTimes(2)
    request.mockResolvedValueOnce(new Response('', { status: 401 }))
    const stale = first.checkSource('cms', source.url, new AbortController().signal)
    first.dispose()
    await expect(stale).rejects.toMatchObject({ name: 'AbortError' })
    expect(unauthorized).not.toHaveBeenCalled()
    request.mockResolvedValueOnce(new Response('expired', { status: 401 }))
    await expect(second.checkSource('cms', source.url, new AbortController().signal)).rejects.toThrow(
      'expired',
    )
    expect(unauthorized).toHaveBeenCalledTimes(1)
  })

  it('正确生成本地 Blob、桌面 local、与远程带令牌代理地址', () => {
    const { media } = createClient(
      { ...baseAdapter, mediaToken: () => 'tok123' },
      'https://node.example.com/api',
      vi.fn(),
    )
    expect(media('blob:http://localhost/demo')).toBe('blob:http://localhost/demo')
    expect(media('local:abc/media')).toBe('https://node.example.com/api/local/abc/media')
    expect(media('https://cdn.example.org/v.m3u8')).toBe(
      'https://node.example.com/api/media/index.m3u8?url=https%3A%2F%2Fcdn.example.org%2Fv.m3u8&token=tok123',
    )
    expect(media('https://cdn.example.org/poster.jpg', true)).toBe(
      'https://node.example.com/api/media?url=https%3A%2F%2Fcdn.example.org%2Fposter.jpg&image=1&token=tok123',
    )
  })

  it('退出节点时中止片源检测，避免使用先前连接继续请求分片', async () => {
    const client = createClient(baseAdapter, '/api', vi.fn())
    const request = vi.fn(
      (_url: string, { signal }: RequestInit) =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
        }),
    )
    vi.stubGlobal('fetch', request)
    const check = () =>
      client.selectStream(['https://cdn.example.org/video.m3u8'], new AbortController().signal)
    const probing = check()
    client.dispose()
    expect(await probing).toBeUndefined()
    expect(request.mock.calls[0][1].signal?.aborted).toBe(true)
    expect(await check()).toBeUndefined()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('规范化并校验自定义节点地址，拒绝带凭据或非 HTTP(S) 协议', () => {
    expect(normalizeNodeAddress('')).toBe('/api')
    expect(normalizeNodeAddress('https://my-node.example.com')).toBe('https://my-node.example.com/api')
    expect(normalizeNodeAddress('https://my-node.example.com/api/')).toBe('https://my-node.example.com/api')
    expect(normalizeNodeAddress('http://192.168.1.5:8787/kuritv/')).toBe('http://192.168.1.5:8787/kuritv/api')
    for (const invalid of [
      'ftp://node.example.com',
      'javascript:alert(1)',
      'https://user:pass@node.example.com',
      'not-a-url',
    ]) {
      expect(() => normalizeNodeAddress(invalid)).toThrow()
    }
  })
})

describe('本地媒体地址', () => {
  it('按文件格式选择播放方式，集名与离线文案不参与判断', () => {
    const id = 'a'.repeat(32)
    const client = createClient(baseAdapter, '/api', vi.fn())
    for (const [filename, mp4, needsCompatibility] of [
      ['第01集.MP4', true, false],
      ['离线.mkv', false, true],
      ['电影.mov', false, false],
      ['视频.webm', false, false],
      ['无后缀', false, true],
      ['x.m4v', true, false],
    ] as const) {
      const url = localMediaUrl(id, filename)
      expect(parseLocalMedia(url)).toMatchObject({ id, mp4, needsCompatibility, hls: false })
      expect(client.media(url)).toBe('/api/local/' + id + '/media')
    }
    const playlist = localMediaUrl(id, 'movie.hls')
    expect(parseLocalMedia(playlist)).toMatchObject({ hls: true, mp4: false, needsCompatibility: false })
    expect(client.media(playlist)).toBe('/api/local/' + id + '/index.m3u8')
    expect(() => client.media('local:abc/../media')).toThrow()
    client.dispose()
  })
})
