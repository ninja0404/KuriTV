import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type RefObject,
} from 'react'
import * as Popover from '@radix-ui/react-popover'
import { CirclePlus, Download, FolderOpen, Heart, History, Link2, Settings } from 'lucide-react'
import { channels, variants } from '@kuritv/core'
import { moveButtonFocus, Icon, useSelectionIndicator } from '../components'
import { FilmSearch } from '../discover'
import type { Browse } from '../films'
import { cn } from '../lib/cn'
import type { useLibrary } from '../library/useLibrary'
import { isDesktopBack, isMac, useRuntime } from '../runtime'
import type { useNavigation } from './useNavigation'

export type ShellDialog = 'open' | 'clear' | { address: string } | null

export function AppHeader({
  navigation,
  library,
  actions,
  dialog,
  setDialog,
  playing,
  fullscreen,
  busy,
  hasUpdate,
  choose,
  search,
}: {
  navigation: ReturnType<typeof useNavigation>
  library: ReturnType<typeof useLibrary>
  actions: Browse
  dialog: ShellDialog
  setDialog: Dispatch<SetStateAction<ShellDialog>>
  playing: boolean
  fullscreen: boolean
  busy: number
  hasUpdate?: boolean
  choose: () => Promise<void>
  search: RefObject<HTMLInputElement | null>
}) {
  const { platform } = useRuntime()
  const dragAttr = platform.id === 'desktop' && !fullscreen ? 'deep' : undefined
  const { page, text, setText, query, navigate, back, content, submitSearch } = navigation
  const { history, prefs, favorites } = library
  const { watch } = actions
  const menu = useRef<HTMLDivElement>(null)
  const skipReturnFocus = useRef(false)

  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (playing || e.defaultPrevented || e.isComposing || document.querySelector('dialog[open]')) return
    if (dialog) return
    if (platform.id === 'desktop' && isDesktopBack(e)) {
      e.preventDefault()
      back()
    } else if (e.metaKey || e.ctrlKey) {
      if (e.key.toLowerCase() === 'k') {
        e.preventDefault()
        search.current?.select()
      }
      if (e.key.toLowerCase() === 'o' && platform.chooseLocalFiles) {
        e.preventDefault()
        void choose()
      }
    } else if (e.key === 'Escape' && !e.repeat) {
      if (document.activeElement === search.current) search.current?.blur()
      else back()
    }
  })

  useEffect(() => {
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  const nav = useSelectionIndicator<HTMLElement>(page)
  const [scrolled, setScrolled] = useState(false)
  useLayoutEffect(() => {
    const node = content.current
    if (!node || page !== '精选') return
    const sync = () => setScrolled(node.scrollTop > 45)
    sync()
    node.addEventListener('scroll', sync, { passive: true })
    return () => node.removeEventListener('scroll', sync)
  }, [content, page])
  const hero = page === '精选' && !scrolled

  return (
    <header className={cn('top', hero && 'over')} data-tauri-drag-region={dragAttr}>
      <button className="brand" onClick={() => navigate('精选')} aria-label="KuriTV 首页">
        <img className="brand-mark" src="/mark.svg" alt="" draggable={false} />
        <img className="wordmark" src="/wordmark.svg" alt="KuriTV" draggable={false} />
      </button>
      <nav ref={nav} onKeyDown={moveButtonFocus} aria-label="影视分类">
        {channels.map((c) => (
          <button
            tabIndex={c === navigation.channel ? 0 : -1}
            aria-current={page === c ? 'page' : undefined}
            className={cn(page === c && 'selected')}
            key={c}
            onClick={() => navigate(c)}
          >
            {c}
          </button>
        ))}
      </nav>
      <div className="spacer" />
      <FilmSearch
        inputRef={search}
        value={text}
        setValue={setText}
        remember={prefs.rememberSearch ?? true}
        history={prefs.remember ? history : []}
        favorites={favorites}
        play={(film) => watch(variants(film))}
        openLink={(address) => {
          setText(page === '搜索' ? query : '')
          setDialog({ address })
        }}
        submit={submitSearch}
        clear={() => {
          setText('')
          if (page === '搜索') back()
        }}
      />
      <div className="actions">
        <Popover.Root
          open={dialog === 'open'}
          onOpenChange={(open) => {
            setDialog((current) => {
              if (open) return 'open'
              return current === 'open' ? null : current
            })
          }}
        >
          <div className="open-picker relative flex items-center">
            <Popover.Trigger asChild>
              <Icon label="打开视频" icon={CirclePlus} />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                side="bottom"
                align="center"
                sideOffset={10}
                collisionPadding={12}
                asChild
                onOpenAutoFocus={(event) => {
                  event.preventDefault()
                  menu.current?.querySelector('button')?.focus({ preventScroll: true })
                }}
                onCloseAutoFocus={(event) => {
                  if (skipReturnFocus.current) {
                    event.preventDefault()
                    skipReturnFocus.current = false
                  }
                }}
              >
                <div
                  ref={menu}
                  className="menu z-20"
                  role="group"
                  aria-label="打开视频"
                  onKeyDown={(e) => {
                    const buttons = Array.from(e.currentTarget.querySelectorAll('button'))
                    const i = buttons.indexOf(e.target as HTMLButtonElement)
                    const target: Record<string, number> = {
                      ArrowDown: (i + 1) % buttons.length,
                      ArrowUp: (i + buttons.length - 1) % buttons.length,
                      Home: 0,
                      End: buttons.length - 1,
                    }
                    if (Object.hasOwn(target, e.key)) {
                      e.preventDefault()
                      buttons[target[e.key]].focus()
                    }
                  }}
                >
                  {platform.chooseLocalFiles && (
                    <button
                      type="button"
                      onClick={() => {
                        skipReturnFocus.current = true
                        setDialog(null)
                        void choose()
                      }}
                    >
                      <FolderOpen size={17} />
                      打开本地视频 <kbd aria-hidden>{isMac ? '⌘' : 'Ctrl'} O</kbd>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      skipReturnFocus.current = true
                      setDialog({ address: '' })
                    }}
                  >
                    <Link2 size={17} />
                    打开链接
                  </button>
                </div>
              </Popover.Content>
            </Popover.Portal>
          </div>
        </Popover.Root>
        <Icon
          label="我的收藏"
          icon={Heart}
          active={page === '我的收藏'}
          aria-current={page === '我的收藏' ? 'page' : undefined}
          onClick={() => (page === '我的收藏' ? back() : navigate('我的收藏'))}
        />
        <Icon
          label="观看历史"
          icon={History}
          active={page === '观看历史'}
          aria-current={page === '观看历史' ? 'page' : undefined}
          onClick={() => (page === '观看历史' ? back() : navigate('观看历史'))}
        />
        {platform.downloads && (
          <Icon
            label="下载管理"
            icon={Download}
            active={page === '下载管理'}
            aria-current={page === '下载管理' ? 'page' : undefined}
            onClick={() => (page === '下载管理' ? back() : navigate('下载管理'))}
          >
            {!!busy && <b className="dot absolute top-1.5 right-1 size-[7px] rounded-full bg-accent" />}
          </Icon>
        )}
        <Icon
          label="设置"
          icon={Settings}
          active={['设置', '片源管理'].includes(page)}
          aria-current={page === '设置' ? 'page' : undefined}
          onClick={() => (page === '设置' ? back() : navigate('设置'))}
        >
          {hasUpdate && <b className="dot absolute top-1.5 right-1 size-[7px] rounded-full bg-accent" />}
        </Icon>
      </div>
    </header>
  )
}
