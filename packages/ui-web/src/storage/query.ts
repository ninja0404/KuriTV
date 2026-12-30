import { QueryClient } from '@tanstack/react-query'
import type { Client, Source } from '@kuritv/core'

const clientIds = new WeakMap<Client, number>()
let nextClientId = 1

export function getClientId(client: Client): number {
  let id = clientIds.get(client)
  if (id === undefined) {
    id = nextClientId++
    clientIds.set(client, id)
  }
  return id
}

export function createAppQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: false,
      },
    },
  })
}

export function posterQuery(client: Client, source: Source, title: string) {
  return {
    queryKey: ['poster', getClientId(client), source.kind, source.url, title] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => client.searchSource(source, title, 1, undefined, signal),
    staleTime: 5 * 60_000,
  }
}
