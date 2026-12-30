import { multiQualityFilm } from './fixtures/films'
import { createElement, useEffect, useState } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { createClient, downloadTarget, episodeQueue } from '@kuritv/core'
import { RuntimeContext } from '../packages/ui-web/src/runtime'
import { useDownloads } from '../packages/ui-web/src/library/useDownloads'
import { createAppQueryClient } from '../packages/ui-web/src/storage'

vi.mock('react', async (actual) => ({ ...(await actual<typeof import('react')>()), useEffect: vi.fn() }))

const film = multiQualityFilm
const target = downloadTarget(film)
const episodes = episodeQueue([film])

function setup(pauseAndResume = false) {
  const query = createAppQueryClient()
  const client = createClient(
    { id: 'desktop', connect: vi.fn(), saveScreenshot: vi.fn(), downloads: { openFolder: vi.fn() } },
    '/api',
    vi.fn(),
  )
  const post = vi.spyOn(client, 'downloadJobs').mockResolvedValue([])
  const probe = vi.spyOn(client, 'selectDownload').mockImplementation(async ([url]) => ({ url }))
  let queue!: ReturnType<typeof useDownloads>
  const notify = vi.fn()
  function View() {
    const [step, advance] = useState(0)
    vi.mocked(useEffect).mockClear()
    queue = useDownloads('下载管理', notify)
    if (!step) {
      queue.prepare(target, episodes)
      advance(1)
    } else {
      for (const [start] of vi.mocked(useEffect).mock.calls) start()
      if (pauseAndResume && step === 1) {
        queue.pauseGroup(target.groupKey)
        advance(2)
      } else if (pauseAndResume && step === 2) {
        expect(queue.busy).toBe(0)
        expect(queue.pending[0].paused).toBe(true)
        queue.resumeGroup(target.groupKey)
        advance(3)
      }
    }
    return null
  }
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: query },
      createElement(RuntimeContext.Provider, { value: client }, createElement(View)),
    ),
  )
  return { query, post, probe, queue }
}

describe('下载准备阶段的整组暂停', () => {
  it('暂停中不再准备，恢复后只接收新一轮的地址，不重复提交迟到的结果', async () => {
    const { probe, queue, post } = setup(true)
    expect(probe).toHaveBeenCalledTimes(2)
    expect(probe.mock.calls.map(([, signal]) => signal.aborted)).toEqual([true, false])
    expect(queue.busy).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ action: 'add', url: episodes[0].url }))
  })

  it('等待清除旧列表查询时暂停，不再发送已排队的 add', async () => {
    const { post, query, queue } = setup()
    vi.spyOn(query, 'cancelQueries').mockImplementationOnce(async () => queue.pauseGroup(target.groupKey))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(query.cancelQueries).toHaveBeenCalledTimes(1)
    expect(post).not.toHaveBeenCalled()
  })

  it('已提交的 add 结束后再暂停该组，避免任务在暂停后启动', async () => {
    const { post, queue } = setup()
    post.mockImplementationOnce(async () => {
      queue.pauseGroup(target.groupKey)
      return []
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(post.mock.calls.map(([a]) => a?.action)).toEqual(['add', 'pause_group'])
  })
})
