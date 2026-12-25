import { Check, ChevronDown, Search, type LucideIcon } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'

export interface SelectFieldOption {
  value: string
  label: string
  description?: string
  disabled?: boolean
}

export interface SelectFieldProps {
  id?: string
  value: string
  options: readonly SelectFieldOption[]
  onChange: (value: string) => void
  ariaLabel?: string
  disabled?: boolean
  placeholder?: string
  searchable?: boolean
  className?: string
  invalid?: boolean
  size?: 'md' | 'sm'
  leadingIcon?: LucideIcon
}

/**
 * 统一的下拉选择控件：quiet trigger + 可读菜单。
 * trigger 只显示当前值；菜单里才展示说明、选中态和键盘焦点。
 */
export function SelectField({
  id,
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  placeholder = '请选择',
  searchable = false,
  className,
  invalid = false,
  size = 'md',
  leadingIcon: LeadingIcon,
}: SelectFieldProps) {
  const autoId = useId()
  const buttonId = id ?? `select-${autoId}`
  const listId = `${buttonId}-listbox`
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [placement, setPlacement] = useState<'bottom' | 'top'>('bottom')

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return options
    return options.filter((option) =>
      `${option.label} ${option.description ?? ''}`.toLowerCase().includes(needle),
    )
  }, [options, query])
  const selectedIndex = options.findIndex((option) => option.value === value)
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined
  const activeIndex = filtered.length === 0 ? -1 : Math.min(active, filtered.length - 1)
  const activeOption = activeIndex >= 0 ? filtered[activeIndex] : undefined

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open])

  useEffect(() => {
    if (open) {
      setQuery('')
      setActive(selectedIndex >= 0 ? selectedIndex : 0)
    }
  }, [open, selectedIndex])

  useEffect(() => {
    if (!open) return
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    setPlacement(window.innerHeight - rect.bottom < 270 ? 'top' : 'bottom')
  }, [open])

  useEffect(() => {
    if (open && searchable) {
      const timer = window.setTimeout(() => searchRef.current?.focus(), 0)
      return () => window.clearTimeout(timer)
    }
  }, [open, searchable])

  useEffect(() => {
    if (!open) return
    const item = document.getElementById(`${listId}-option-${activeIndex}`)
    item?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, listId, open])

  const closeMenu = (restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }

  const choose = (option: SelectFieldOption | undefined) => {
    if (!option || option.disabled) return
    onChange(option.value)
    closeMenu(true)
  }

  const moveActive = (direction: 1 | -1) => {
    if (!filtered.length) return
    let next = activeIndex
    for (let step = 0; step < filtered.length; step += 1) {
      next = (next + direction + filtered.length) % filtered.length
      if (!filtered[next].disabled) {
        setActive(next)
        return
      }
    }
  }

  const handleOpenKey = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveActive(event.key === 'ArrowDown' ? 1 : -1)
    } else if (event.key === 'Home' && filtered.length) {
      event.preventDefault()
      setActive(0)
    } else if (event.key === 'End' && filtered.length) {
      event.preventDefault()
      setActive(filtered.length - 1)
    } else if (event.key === 'Enter' && activeOption && !activeOption.disabled) {
      event.preventDefault()
      choose(activeOption)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      closeMenu(true)
    } else if (event.key === 'Tab') {
      closeMenu()
    }
  }

  return (
    <div
      ref={rootRef}
      className={[
        'select-field',
        size === 'sm' ? 'select-field-sm' : '',
        open ? 'is-open' : '',
        invalid ? 'is-invalid' : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <button
        ref={triggerRef}
        id={buttonId}
        type="button"
        className="select-trigger"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && activeOption ? `${listId}-option-${activeIndex}` : undefined}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (disabled) return
          if (!open) {
            if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
              event.preventDefault()
              setOpen(true)
            }
            return
          }
          handleOpenKey(event)
        }}
      >
        {LeadingIcon && <LeadingIcon className="select-leading" size={16} aria-hidden="true" />}
        <span className={selected ? 'select-value' : 'select-value is-placeholder'}>
          {selected?.label ?? placeholder}
        </span>
        <span className="select-chev" aria-hidden="true">
          <ChevronDown size={15} />
        </span>
      </button>
      {open && (
        <div className={`select-menu placement-${placement}`}>
          {searchable && (
            <label className="select-search">
              <Search size={15} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                value={query}
                placeholder="搜索选项…"
                aria-label="搜索选项"
                onChange={(event) => {
                  setQuery(event.target.value)
                  setActive(0)
                }}
                onKeyDown={handleOpenKey}
              />
              <span className="select-count">{filtered.length}</span>
            </label>
          )}
          <ul id={listId} role="listbox" className="select-options" aria-label={ariaLabel}>
            {filtered.map((option, index) => (
              <li
                id={`${listId}-option-${index}`}
                key={option.value}
                role="option"
                aria-selected={option.value === value}
                aria-disabled={option.disabled || undefined}
                className={[
                  'select-option',
                  option.value === value ? 'is-selected' : '',
                  index === activeIndex ? 'is-active' : '',
                  option.disabled ? 'is-disabled' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => choose(option)}
              >
                <span className="select-option-copy">
                  <span className="select-option-label">{option.label}</span>
                  {option.description && (
                    <span className="select-option-description">{option.description}</span>
                  )}
                </span>
                <span className="select-option-check" aria-hidden="true">
                  {option.value === value && <Check size={14} strokeWidth={2.6} />}
                </span>
              </li>
            ))}
            {filtered.length === 0 && <li className="select-empty">没有匹配的选项</li>}
          </ul>
        </div>
      )}
    </div>
  )
}
