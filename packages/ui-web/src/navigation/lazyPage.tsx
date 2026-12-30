import { useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { CircleAlert, LoaderCircle } from 'lucide-react'
import { Empty } from '../components'

function PageLoading() {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 150)
    return () => window.clearTimeout(timer)
  }, [])
  return (
    <div className="grid min-h-[38vh] place-items-center text-muted" role="status" aria-label="正在加载页面">
      {visible && <LoaderCircle className="motion-safe:animate-spin" aria-hidden />}
    </div>
  )
}

export function lazyPage<Props extends object>(name: string, load: () => Promise<ComponentType<Props>>) {
  return function LazyPage(props: Props & { children?: ReactNode }) {
    const {
      data: Page,
      isError,
      refetch,
    } = useQuery({
      queryKey: ['page', name],
      queryFn: load,
      staleTime: Infinity,
      gcTime: Infinity,
      networkMode: 'always',
    })
    if (Page) return <Page {...props} />
    return (
      <div className="content page">
        {props.children}
        {isError ? (
          <Empty icon={CircleAlert}>
            <span role="alert">页面加载失败</span>
            <button className="secondary" onClick={() => void refetch()}>
              重试
            </button>
          </Empty>
        ) : (
          <PageLoading />
        )}
      </div>
    )
  }
}
