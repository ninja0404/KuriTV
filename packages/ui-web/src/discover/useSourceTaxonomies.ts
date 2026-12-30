import { useMemo } from 'react'
import { useQueries } from '@tanstack/react-query'
import type { Client, SourceTaxonomy } from '@kuritv/core'
import { useRuntime } from '../runtime'
import { getClientId } from '../storage'

export function taxonomyQueryKey(clientId: number, url: string) {
  return ['source-taxonomy', clientId, url] as const
}

export function taxonomyQuery(client: Client, url: string) {
  return {
    queryKey: taxonomyQueryKey(getClientId(client), url),
    staleTime: 12 * 60 * 60 * 1000,
    gcTime: 24 * 60 * 60 * 1000,
    queryFn: ({ signal }: { signal: AbortSignal }) => client.probeSource(url, signal),
  }
}

export function useSourceTaxonomies(urls: readonly string[]) {
  const client = useRuntime()
  const { data, probing } = useQueries({
    queries: urls.map((url) => taxonomyQuery(client, url)),
    combine: (results) => ({
      data: results.map((result) => result.data),
      probing: results.some((result) => result.isLoading),
    }),
  })
  const taxonomies = useMemo(() => {
    const entries = new Map<string, SourceTaxonomy>()
    data.forEach((taxonomy, index) => {
      if (taxonomy) entries.set(urls[index], taxonomy)
    })
    return entries
  }, [data, urls])
  return { taxonomies, probing }
}
