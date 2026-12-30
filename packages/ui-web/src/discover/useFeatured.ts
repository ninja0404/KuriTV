import { useCallback, useMemo } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { FeaturedPick, FeaturedResult, Source } from '@kuritv/core'
import { useRuntime } from '../runtime'
import { getClientId } from '../storage'

type FeaturedCache = FeaturedResult & { complete: boolean }

const EMPTY_PICKS: FeaturedPick[] = []
const FEATURED_REFRESH_MS = 60 * 60_000

export function useFeatured(sources: Source[]) {
  const client = useRuntime()
  const queryClient = useQueryClient()
  const key = useMemo(
    () => JSON.stringify(sources.filter((s) => s.kind === 'cms').map((s) => [s.url, s.name])),
    [sources],
  )
  const queryKey = useMemo(() => ['featured', getClientId(client), key] as const, [client, key])

  const query = useQuery<FeaturedCache>({
    queryKey,
    staleTime: (q) => (q.state.data?.complete && !q.state.data.error ? FEATURED_REFRESH_MS : 0),
    gcTime: 2 * FEATURED_REFRESH_MS,
    refetchIntervalInBackground: true,
    refetchInterval: ({ state }) => {
      if (state.fetchStatus !== 'idle' || !sources.some((source) => source.kind === 'cms')) return false
      const lastAttempt = Math.max(state.dataUpdatedAt, state.errorUpdatedAt)
      return Math.max(1, lastAttempt + FEATURED_REFRESH_MS - Date.now())
    },
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryState<FeaturedCache>(queryKey)
      const previous = cached?.data
      const expired = cached && Date.now() - cached.dataUpdatedAt >= FEATURED_REFRESH_MS
      const refresh = previous?.picks.length && (previous.complete || expired)
      const publish = (picks: FeaturedPick[]) => {
        if (!refresh && !signal.aborted) {
          queryClient.setQueryData<FeaturedCache>(queryKey, { picks, error: '', complete: false })
        }
      }
      const retained = refresh ? undefined : previous?.picks
      const result = await client.loadFeatured(sources, signal, publish, retained)
      if (signal.aborted) throw new DOMException('请求已取消', 'AbortError')
      if (refresh && result.error) return { picks: previous.picks, error: result.error, complete: true }
      return { ...result, complete: !result.error }
    },
  })

  const retry = useCallback(() => {
    void query.refetch()
  }, [query])

  return {
    picks: query.data?.picks ?? EMPTY_PICKS,
    loading: query.isPending || query.isFetching,
    error: query.data?.error ?? '',
    retry,
  }
}
