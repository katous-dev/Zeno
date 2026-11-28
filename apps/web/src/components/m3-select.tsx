'use client';

import { Check, ChevronDown, Search } from 'lucide-react';
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

export interface M3SelectOption<V extends string = string> {
  value: V;
  label: string;
  description?: string;
  badge?: string;
  disabled?: boolean;
}

export interface M3SelectProps<V extends string = string> {
  id?: string;
  name?: string;
  value: V;
  options: readonly M3SelectOption<V>[];
  onValueChange: (value: V) => void;
  ariaLabel?: string;
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  disabled?: boolean;
  mono?: boolean;
  size?: 'sm' | 'md';
  className?: string;
}

interface FloatingPosition {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

function findNextEnabledIndex<V extends string>(
  items: readonly M3SelectOption<V>[],
  startIndex: number,
  step: 1 | -1,
): number {
  const len = items.length;
  if (len === 0) {
    return -1;
  }
  for (let offset = 1; offset <= len; offset += 1) {
    const idx = (startIndex + offset * step + len) % len;
    if (!items[idx]?.disabled) {
      return idx;
    }
  }
  return -1;
}

export function M3Select<V extends string = string>({
  id,
  name,
  value,
  options,
  onValueChange,
  ariaLabel,
  placeholder = 'Chọn...',
  searchable,
  searchPlaceholder = 'Tìm nhanh...',
  disabled = false,
  mono = false,
  size = 'md',
  className = '',
}: M3SelectProps<V>) {
  const generatedId = useId();
  const triggerId = id ?? `m3-select-${generatedId}`;
  const listboxId = `${triggerId}-listbox`;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [open, setOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [position, setPosition] = useState<FloatingPosition | null>(null);
  const [usePortal, setUsePortal] = useState(false);

  const isSearchable = searchable ?? options.length > 6;

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value],
  );

  const filterOptionsByQuery = useCallback(
    (query: string) => {
      const q = query.trim().toLowerCase();
      if (!isSearchable || !q) {
        return options;
      }
      return options.filter(
        (opt) =>
          opt.label.toLowerCase().includes(q) ||
          opt.value.toLowerCase().includes(q) ||
          (opt.description ?? '').toLowerCase().includes(q) ||
          (opt.badge ?? '').toLowerCase().includes(q),
      );
    },
    [options, isSearchable],
  );

  const filteredOptions = useMemo(
    () => filterOptionsByQuery(filterQuery),
    [filterOptionsByQuery, filterQuery],
  );

  const computePosition = useCallback((): FloatingPosition | null => {
    const trigger = triggerRef.current;
    if (!trigger) {
      return null;
    }
    const rect = trigger.getBoundingClientRect();
    const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
    const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;

    const spaceBelow = viewportHeight - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const flipUp = spaceBelow < 220 && spaceAbove > spaceBelow;

    const minWidth = Math.max(rect.width, size === 'sm' ? 92 : 168);
    const clampedWidth = Math.min(minWidth, viewportWidth - 24);
    const clampedLeft = Math.max(12, Math.min(rect.left, viewportWidth - clampedWidth - 12));

    if (flipUp) {
      return {
        left: clampedLeft,
        width: clampedWidth,
        bottom: Math.max(8, viewportHeight - rect.top + 6),
        maxHeight: Math.max(140, Math.min(280, spaceAbove - 8)),
      };
    }

    return {
      left: clampedLeft,
      width: clampedWidth,
      top: rect.bottom + 6,
      maxHeight: Math.max(140, Math.min(280, spaceBelow - 8)),
    };
  }, [size]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    setFilterQuery('');
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const openMenu = useCallback(() => {
    if (disabled) {
      return;
    }
    setFilterQuery('');
    const selectedIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
    const fallbackIdx = options.findIndex((opt) => !opt.disabled);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : fallbackIdx);
    setUsePortal(!containerRef.current?.closest('dialog'));
    setPosition(computePosition());
    setOpen(true);
  }, [disabled, options, value, computePosition]);

  useEffect(() => {
    if (!open) {
      return;
    }
    if (isSearchable) {
      searchInputRef.current?.focus();
    }
  }, [open, isSearchable]);

  useEffect(() => {
    if (!open) {
      return;
    }

    function handlePointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (
        target &&
        (containerRef.current?.contains(target) || popoverRef.current?.contains(target))
      ) {
        return;
      }
      closeMenu(false);
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeMenu(true);
      }
    }

    function handleResize() {
      setPosition(computePosition());
    }

    function handleScroll(event: Event) {
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) {
        return;
      }
      setPosition(computePosition());
    }

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleResize);
    window.addEventListener('scroll', handleScroll, true);

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [open, closeMenu, computePosition]);

  function selectOptionAt(index: number) {
    const chosen = filteredOptions[index];
    if (!chosen || chosen.disabled) {
      return;
    }
    onValueChange(chosen.value);
    closeMenu(true);
  }

  function handleMenuKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openMenu();
      }
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = findNextEnabledIndex(filteredOptions, activeIndex, 1);
      if (next >= 0) {
        setActiveIndex(next);
      }
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = findNextEnabledIndex(filteredOptions, activeIndex, -1);
      if (prev >= 0) {
        setActiveIndex(prev);
      }
      return;
    }

    if (event.key === 'Home') {
      event.preventDefault();
      const first = filteredOptions.findIndex((opt) => !opt.disabled);
      if (first >= 0) {
        setActiveIndex(first);
      }
      return;
    }

    if (event.key === 'End') {
      event.preventDefault();
      for (let i = filteredOptions.length - 1; i >= 0; i -= 1) {
        if (!filteredOptions[i]?.disabled) {
          setActiveIndex(i);
          break;
        }
      }
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      selectOptionAt(activeIndex);
    }
  }

  const popoverStyle: CSSProperties | undefined = position
    ? {
        position: 'fixed',
        left: `${position.left}px`,
        width: `${position.width}px`,
        top: position.top !== undefined ? `${position.top}px` : undefined,
        bottom: position.bottom !== undefined ? `${position.bottom}px` : undefined,
        backgroundColor: 'var(--md-card)',
        border: '1px solid var(--md-outline-variant)',
        boxShadow: '0 14px 36px -8px rgba(0, 0, 0, 0.36)',
      }
    : undefined;

  const sizeClasses = size === 'sm' ? 'min-h-8 px-2.5 py-1 text-xs' : 'min-h-11 px-3.5 py-2 text-xs';

  const popoverElement =
    open && position ? (
      <div
        ref={popoverRef}
        data-m3-select-popover="true"
        style={popoverStyle}
        className="z-50 rounded-2xl overflow-hidden flex flex-col"
      >
        {isSearchable && (
          <div
            className="p-2 shrink-0"
            style={{ borderBottom: '1px solid var(--md-outline-variant)' }}
          >
            <div className="relative">
              <Search
                className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                style={{ color: 'var(--md-on-surface-variant)' }}
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="search"
                aria-label="Tìm kiếm lựa chọn"
                value={filterQuery}
                onChange={(e) => {
                  const nextQuery = e.target.value;
                  const nextFiltered = filterOptionsByQuery(nextQuery);
                  setFilterQuery(nextQuery);
                  setActiveIndex(nextFiltered.findIndex((opt) => !opt.disabled));
                }}
                onKeyDown={handleMenuKeyDown}
                placeholder={searchPlaceholder}
                className="md-input w-full min-h-8 pl-8 pr-2.5 py-1 text-xs rounded-xl"
              />
            </div>
          </div>
        )}

        <div
          id={listboxId}
          // biome-ignore lint/a11y/useSemanticElements: custom M3 WAI-ARIA listbox popover
          role="listbox"
          tabIndex={-1}
          style={{
            maxHeight: `${Math.max(100, position.maxHeight - (isSearchable ? 48 : 0))}px`,
          }}
          className="overflow-y-auto p-1.5 space-y-0.5"
        >
          {filteredOptions.length === 0 ? (
            <div
              className="py-5 px-3 text-center text-xs"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              Không tìm thấy lựa chọn phù hợp
            </div>
          ) : (
            filteredOptions.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isHighlighted = idx === activeIndex;

              return (
                <div
                  key={opt.value}
                  // biome-ignore lint/a11y/useSemanticElements: custom M3 WAI-ARIA option item
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  aria-disabled={opt.disabled ? true : undefined}
                  onMouseEnter={() => {
                    if (!opt.disabled) {
                      setActiveIndex(idx);
                    }
                  }}
                  onClick={() => selectOptionAt(idx)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      selectOptionAt(idx);
                    }
                  }}
                  className={`min-h-9 px-3 py-2 rounded-xl text-xs flex items-center justify-between gap-2 select-none transition-colors ${
                    opt.disabled ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'
                  } ${mono ? 'font-mono-tech tabular-nums' : ''}`}
                  style={
                    isSelected
                      ? {
                          backgroundColor: 'var(--md-primary-container)',
                          color: 'var(--md-on-primary-container)',
                        }
                      : isHighlighted
                        ? {
                            backgroundColor: 'var(--md-surface-container)',
                            color: 'var(--md-on-surface)',
                          }
                        : {
                            color: 'var(--md-on-surface)',
                          }
                  }
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className={`truncate ${isSelected ? 'font-semibold' : ''}`}>
                        {opt.label}
                      </span>
                      {opt.badge && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full chip-neutral shrink-0 font-sans">
                          {opt.badge}
                        </span>
                      )}
                    </div>
                    {opt.description && (
                      <div
                        className="text-[11px] truncate mt-0.5 font-sans"
                        style={{ color: 'var(--md-on-surface-variant)' }}
                      >
                        {opt.description}
                      </div>
                    )}
                  </div>

                  {isSelected && (
                    <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    ) : null;

  return (
    <div ref={containerRef} className={`relative inline-block ${className}`}>
      {name ? <input type="hidden" name={name} value={value} /> : null}

      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        onClick={() => {
          if (open) {
            closeMenu(false);
          } else {
            openMenu();
          }
        }}
        onKeyDown={handleMenuKeyDown}
        className={`md-input w-full inline-flex items-center justify-between gap-2 text-left transition-colors disabled:opacity-50 ${sizeClasses} ${
          mono ? 'font-mono-tech tabular-nums' : ''
        }`}
        style={
          open
            ? {
                borderColor: 'var(--md-primary)',
                boxShadow: '0 0 0 3px color-mix(in srgb, var(--md-primary) 18%, transparent)',
              }
            : undefined
        }
      >
        <span
          className="truncate"
          style={{
            color: selectedOption ? 'var(--md-on-surface)' : 'var(--md-on-surface-variant)',
          }}
        >
          {selectedOption ? selectedOption.label : placeholder}
        </span>

        <ChevronDown
          className={`w-4 h-4 shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
          style={{ color: 'var(--md-on-surface-variant)' }}
          aria-hidden="true"
        />
      </button>

      {popoverElement &&
        (usePortal && typeof document !== 'undefined'
          ? createPortal(popoverElement, document.body)
          : popoverElement)}
    </div>
  );
}
