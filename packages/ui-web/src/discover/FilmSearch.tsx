import { useLayoutEffect, useMemo, useState, type RefObject } from 'react'
import { useReducedMotion } from 'motion/react'
import * as motion from 'motion/react-m'
import { Heart, History, Play, Search, Trash2, X } from 'lucide-react'
import { groupId, releaseDate, variants, type Film, type Entry } from '@kuritv/core'
import { Icon } from '../components'
import { appleSpring, instantTransition } from '../lib/motion'
import { isMac } from '../runtime'
import { useStored } from '../useStored'

const isLink = (text: string) => /^https?:\/\//i.test(text.trimStart())

type Result = { term: string; film?: Film; origin?: string; group?: Film[] }

export function FilmSearch({
  inputRef,
  value,
  setValue,
  history,
  favorites,
  remember,
  submit,
  clear,
  play,
  openLink,
}: {
  inputRef: RefObject<HTMLInputElement | null>
  value: string
  setValue: (value: string) => void
  history: Entry[]
  favorites: Film[]
  remember: boolean
  submit: (query: string) => void
  clear: () => void
  play: (film: Film) => void
  openLink: (address: string) => void
}) {
  const reducedMotion = useReducedMotion()
  const [recent, setRecent] = useStored<string[]>('searches', [])
  const [focused, setFocused] = useState(false)
  const [selected, setSelected] = useState(-1)
  const [composing, setComposing] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const query = value.trim()
  const suggestions = useMemo<Result[]>(() => {
    if (!focused || composing) return []
    const match = query.toLowerCase()
    const terms = remember
      ? recent.filter((term) => term.toLowerCase().includes(match) && term.toLowerCase() !== match)
      : []
    if (!query) return terms.map((term) => ({ term }))
    const items = new Map<string, Result>()
    function add(film: Film, origin: string) {
      if (film.source.kind === 'studio') return
      if (!film.title.toLowerCase().includes(match) && !film.en?.toLowerCase().includes(match)) return
      const key = groupId(film)
      const item = items.get(key)
      if (!item) items.set(key, { film, term: film.title, origin })
      else if (item.film) {
        item.group ??= variants(item.film)
        item.group.push(...variants(film))
      }
    }
    history.forEach(({ film }) => add(film, '观看历史'))
    favorites.forEach((film) => add(film, '我的收藏'))
    return [...terms.slice(0, 3).map((term) => ({ term })), ...[...items.values()].slice(0, 4)]
  }, [focused, composing, query, history, favorites, recent, remember])
  const expanded = suggestions.length > 0
  useLayoutEffect(() => {
    if (selected >= 0) document.getElementById('quick-' + selected)?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  function close() {
    setFocused(false)
    setSelected(-1)
    setComposing(false)
    setConfirm(false)
  }
  function choose({ term, film }: Result) {
    if (!term) {
      inputRef.current?.focus()
      return
    }
    close()
    inputRef.current?.form?.querySelector<HTMLElement>(':focus')?.blur()
    if (film) {
      play(film)
      return
    }
    if (isLink(term)) {
      openLink(term)
      return
    }
    if (remember)
      setRecent((current) =>
        [term, ...current.filter((item) => item.toLowerCase() !== term.toLowerCase())].slice(0, 12),
      )
    setValue(term)
    submit(term)
  }
  function remove(term?: string) {
    inputRef.current?.focus()
    setSelected(-1)
    setConfirm(false)
    setRecent((current) => (term ? current.filter((item) => item !== term) : []))
  }
  return (
    <form
      className="search"
      role="search"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) close()
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || composing) return
        if (e.key === 'Escape') {
          e.preventDefault()
          if (confirm) {
            setConfirm(false)
            inputRef.current?.focus()
          } else {
            close()
            ;(e.target as HTMLElement).blur()
          }
        }
      }}
      onSubmit={(e) => {
        e.preventDefault()
        if (!composing && !confirm) choose({ term: query })
      }}
    >
      <button
        className="search-submit size-[30px] shrink-0 rounded-choice max-[590px]:hidden"
        type="submit"
        aria-label="搜索"
      >
        <Search size={17} />
      </button>
      <input
        ref={inputRef}
        className="h-full w-0 min-w-0 flex-1 p-0 text-[14px] outline-none caret-accent"
        role="combobox"
        aria-label="搜索影片"
        aria-expanded={expanded}
        aria-controls={expanded ? 'search-results' : undefined}
        aria-haspopup="grid"
        aria-activedescendant={suggestions[selected] ? 'quick-' + selected : undefined}
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        placeholder="搜索影片"
        maxLength={8192}
        value={value}
        onChange={(e) => {
          const text = e.target.value
          setValue(isLink(text) ? text : [...text].slice(0, 100).join(''))
          setSelected(-1)
          setConfirm(false)
        }}
        onFocus={() => setFocused(true)}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || composing || !expanded || confirm) return
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault()
            setConfirm(false)
            const count = suggestions.length
            setSelected((i) =>
              e.key === 'ArrowDown' ? (i === count - 1 ? -1 : i + 1) : i === -1 ? count - 1 : i - 1,
            )
          } else if (e.key === 'Enter' && suggestions[selected]) {
            e.preventDefault()
            choose(suggestions[selected])
          } else if (e.key === 'Delete' && suggestions[selected] && !suggestions[selected].film) {
            e.preventDefault()
            remove(suggestions[selected].term)
          }
        }}
      />
      {value ? (
        <Icon
          label="清空搜索"
          icon={X}
          size={14}
          onClick={() => {
            setSelected(-1)
            clear()
            inputRef.current?.focus()
          }}
        />
      ) : (
        <kbd aria-hidden onClick={() => inputRef.current?.focus()}>
          {isMac ? '⌘' : 'Ctrl'} K
        </kbd>
      )}
      {expanded && (
        <motion.div
          className="suggestions absolute top-[calc(100%+9px)] -right-px w-[max(256px,calc(100%+2px))] origin-top-right rounded-panel border border-white/11 bg-[#1c1d22] p-1.5 shadow-[var(--panel-shadow)] max-[590px]:inset-x-3 max-[590px]:top-[56px] max-[590px]:w-auto"
          initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={reducedMotion ? instantTransition : appleSpring.popover}
          onMouseDown={(e) => {
            if ((e.target as Element).closest('button')) e.preventDefault()
          }}
        >
          {!query && (
            <div className="recent-head flex items-center gap-1.5 rounded-action pt-1 pr-1 pb-1.5 pl-2.5">
              <strong className="flex-1 text-[14px] font-semibold">
                {confirm ? '清空搜索历史？' : '搜索历史'}
              </strong>
              {confirm ? (
                <>
                  <button
                    key="cancel"
                    type="button"
                    autoFocus
                    className="min-h-[30px] gap-1 rounded-choice px-1.5 text-[13px] text-muted hover:bg-light hover:text-white"
                    onClick={() => {
                      inputRef.current?.focus()
                      setConfirm(false)
                    }}
                  >
                    取消
                  </button>
                  <button
                    className="erase min-h-[30px] gap-1 rounded-choice px-1.5 text-[13px] text-danger hover:bg-light hover:text-danger"
                    type="button"
                    onClick={() => remove()}
                  >
                    确认清空
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  aria-label="清空搜索历史"
                  className="min-h-[30px] gap-1 rounded-choice px-1.5 text-[13px] text-muted hover:bg-light hover:text-white"
                  onClick={() => {
                    setSelected(-1)
                    setConfirm(true)
                  }}
                >
                  <Trash2 size={14} />
                  清空
                </button>
              )}
            </div>
          )}
          <div role="grid" id="search-results" aria-label={query ? '搜索建议' : '搜索历史'}>
            {suggestions.map(({ term, film, origin, group }, i) => (
              <div
                key={film ? 'film-' + groupId(film) : 'term-' + term}
                role="row"
                aria-selected={i === selected}
                className="flex items-center rounded-action transition-colors duration-140"
              >
                <div role="gridcell" id={'quick-' + i} className="min-w-0 flex-1">
                  <button
                    type="button"
                    className="suggestion min-h-[39px] w-full gap-2.5 py-2 pr-3 pl-2.5 text-left"
                    tabIndex={-1}
                    aria-label={film ? '播放 ' + term + ' · ' + origin : '搜索 ' + term}
                    onClick={() => choose(suggestions[i])}
                  >
                    {film ? (
                      <>
                        <span className="quick-art grid h-[43px] w-8 flex-none place-items-center overflow-hidden rounded-[6px] text-muted">
                          {origin === '观看历史' ? (
                            <History size={17} />
                          ) : (
                            <Heart size={17} />
                          )}
                        </span>
                        <span className="quick-title grid min-w-0 flex-1 gap-0.5 text-[14px]">
                          <strong className="truncate font-[550] text-foreground">{term}</strong>
                          <small className="text-[12px]">
                            {[origin, releaseDate(film, group) ?? film.year].filter(Boolean).join(' · ')}
                          </small>
                        </span>
                        <Play size={14} fill="currentColor" className="text-accent" />
                      </>
                    ) : (
                      <>
                        <History size={16} className="text-muted" />
                        <span className="recent-term flex-1 truncate text-[14px]">{term}</span>
                      </>
                    )}
                  </button>
                </div>
                {!film && (
                  <div role="gridcell">
                    <button
                      type="button"
                      className="remove-term mr-[5px] min-h-[30px] w-[30px] gap-1 rounded-choice px-1.5 text-[13px] text-muted hover:bg-light hover:text-white"
                      aria-label={'删除搜索记录 ' + term}
                      onClick={() => remove(term)}
                    >
                      <X size={15} />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </motion.div>
      )}
    </form>
  )
}
