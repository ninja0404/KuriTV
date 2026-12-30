import type { CatalogSortOption, Source } from '@kuritv/core'
import type { Browse } from '../films'

export type DiscoveryProps = { sources: Source[]; actions: Browse; navigate: (page: string) => void }

export type ChannelFilters = {
  selected: string
  criteria: Record<string, string>
  sort: CatalogSortOption
  collapsed: boolean
}
