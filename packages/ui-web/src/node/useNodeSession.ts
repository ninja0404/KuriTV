import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient, type QueryFilters } from '@tanstack/react-query'
import { createClient, readable, type NodeStatus, type PlatformAdapter } from '@kuritv/core'

const sessionQueries: QueryFilters = {
  predicate: ({ queryKey }) => queryKey[0] !== 'node' && queryKey[0] !== 'page',
}

export function useNodeSession(platform: PlatformAdapter, endpoint: string, notify: (text: string) => void) {
  const node = platform.node
  const queryClient = useQueryClient()
  const [address, setAddress] = useState(endpoint)
  const [lockedOverride, setLockedOverride] = useState(false)
  const revision = useRef(0)
  const lastError = useRef<unknown>(null)

  function create(target: string) {
    return createClient(platform, target, () => {
      if (node) {
        revision.current++
        void queryClient.cancelQueries({ queryKey: ['node', 'status'] })
        setLockedOverride(true)
      }
    })
  }

  const [client, setClient] = useState(() => create(endpoint))

  const statusQuery = useQuery<NodeStatus>({
    queryKey: ['node', 'status', address],
    enabled: !!node,
    staleTime: Infinity,
    queryFn: async () => {
      const currentRevision = revision.current
      const info = await node!.status()
      if (revision.current !== currentRevision) {
        return { ...info, authRequired: true, authenticated: false }
      }
      return info
    },
  })

  useEffect(() => {
    if (statusQuery.error && statusQuery.error !== lastError.current) {
      lastError.current = statusQuery.error
      notify(readable(statusQuery.error))
    }
  }, [statusQuery.error, notify])

  const status = statusQuery.data
  const locked = lockedOverride || !!(status && status.authRequired && !status.authenticated)

  function apply(info: NodeStatus) {
    revision.current++
    client.dispose()
    void queryClient.cancelQueries(sessionQueries)
    queryClient.removeQueries(sessionQueries)
    queryClient.setQueryData<NodeStatus>(['node', 'status', info.endpoint], info)
    setAddress(info.endpoint)
    setClient(create(info.endpoint))
    setLockedOverride(info.authRequired && !info.authenticated)
  }

  const switchMutation = useMutation<NodeStatus, Error, string>({
    mutationFn: (input) => node!.setAddress(input),
  })

  const loginMutation = useMutation<NodeStatus, Error, string>({
    mutationFn: (password) => node!.login(password),
  })

  const logoutMutation = useMutation<void, Error, void>({
    mutationFn: () => node!.logout(),
  })

  async function switchNode(input: string) {
    if (!node) return
    const info = await switchMutation.mutateAsync(input)
    if (info.endpoint !== address && platform.navigation) {
      const { channel, panels } = platform.navigation.read()
      platform.navigation.write({ channel, panels }, true)
    }
    apply(info)
    notify('已切换到节点 ' + (info.info?.name || info.endpoint))
  }

  async function login(password: string) {
    if (!node) return
    const info = await loginMutation.mutateAsync(password)
    apply(info)
    notify('已解锁节点访问')
  }

  async function logout() {
    if (!node) return
    try {
      await logoutMutation.mutateAsync()
      apply({ ...status, endpoint: address, authRequired: true, authenticated: false })
      notify('已锁定当前节点会话')
    } catch (error) {
      notify(readable(error))
    }
  }

  return { client, address, status, locked, switchNode, login, logout }
}
