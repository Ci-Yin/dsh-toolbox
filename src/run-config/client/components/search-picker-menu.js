import { classes } from '../styles.js'

// Source port: @xiaoso/dsh-run-config 0.2.4, 13ea0048 (MIT).
export function createSearchPickerMenu(runtime) {
  const { React } = runtime
  const { useEffect, useMemo, useRef, useState } = React
  const { IconCheckOutlineRegular, IconSearchOutlineRegular } = runtime.primitives
  const css = classes.SearchPickerMenu
  /**
  * Searchable picker dropdown, shared by the session-header task picker and
  * the hero workspace picker.
  *
  * Visual contract mirrors the official dsh Menu (see Menu.module.css): the
  * floating card (menu surface, radius 12, inverted hairline, shadow-lv3,
  * 4px inset padding), 10px rows with an 8px icon slot and a trailing
  * selection check, small-caps group labels, a pinned footer, portal
  * positioning clamped 12px inside the viewport, and dense row sizing.
  * On top of that it adds a search input (with icon) that filters the
  * selectable rows; group labels vanish when their rows are filtered out.
  * @module @xiaoso/dsh-run-config/client/SearchPickerMenu
  */
  const MARGIN = 12
  function flatten(items) {
    const out = []
    let groupLabel
    for (const entry of items) {
      if ('type' in entry && entry.type === 'label') {
        groupLabel = entry.text
        continue
      }
      if ('type' in entry && entry.type === 'separator')
        continue
      out.push({
        id: entry.id,
        text: typeof entry.label === 'string' ? entry.label : String(entry.label ?? ''),
        icon: entry.icon,
        disabled: entry.disabled === true,
        ...(groupLabel === undefined ? {} : { label: groupLabel }),
      })
    }
    return out
  }
  /** Narrow a MenuEntry to a selectable row (labels/separators are not rows). */
  function isRow(entry) {
    return !('type' in entry)
  }
  /**
  * The searchable picker dropdown. Renders nothing while closed.
  * @param props - see {@link SearchPickerMenuProps}.
  */
  function SearchPickerMenu({ open, getAnchorRect, items, footer, selectedId, onSelect, onClose, searchPlaceholder, emptyText, noMatchText, dense = true, matchWidth = false, footerExtra, searchAction, triggerRef, }) {
    const listRef = useRef(null)
    const [query, setQuery] = useState('')
    const [fixedPos, setFixedPos] = useState(null)
    const [maxHeight, setMaxHeight] = useState(400)
    const [width, setWidth] = useState(undefined)
    const [maxWidth, setMaxWidth] = useState(undefined)
    // Position the portal card just below the anchor (never covering it) and
    // clamp its height to the space between the anchor and the viewport
    // bottom, so the list scrolls internally instead of rising over the
    // trigger. Re-fit on scroll/resize while open (mirrors Menu.tsx).
    useEffect(() => {
      if (!open) {
        setFixedPos(null)
        return
      }
      const place = () => {
        const r = getAnchorRect()
        const listEl = listRef.current
        if (r === null || listEl === null)
          return
        const vw = window.innerWidth
        const vh = window.innerHeight
        // Preferred: open below the anchor, bounded by the space beneath it.
        const yBelow = r.bottom + 4
        const spaceBelow = vh - yBelow - MARGIN
        let y
        let maxH
        if (spaceBelow >= 120) {
          y = Math.max(yBelow, MARGIN)
          maxH = Math.min(spaceBelow, 520)
        } else {
          // Not enough room below: open ABOVE the anchor instead (the menu
          // never covers the trigger and never spills past the viewport).
          const spaceAbove = r.top - MARGIN - 4
          maxH = Math.max(120, spaceAbove)
          y = r.top - maxH - 4
          if (y < MARGIN) {
            y = MARGIN
            maxH = Math.max(80, r.top - MARGIN - 4)
          }
        }
        setMaxHeight(Math.max(120, maxH))
        if (matchWidth) {
          const w = Math.min(r.width, vw - 2 * MARGIN)
          setWidth(w)
          setMaxWidth(w)
        }
        const lw = matchWidth ? Math.min(r.width, vw - 2 * MARGIN) : listEl.offsetWidth
        const x = Math.min(Math.max(r.left, MARGIN), vw - lw - MARGIN)
        setFixedPos({ left: x, top: y })
      }
      place()
      window.addEventListener('scroll', place, true)
      window.addEventListener('resize', place)
      return () => {
        window.removeEventListener('scroll', place, true)
        window.removeEventListener('resize', place)
      }
    }, [open, getAnchorRect, matchWidth])
    // Outside pointerdown / Escape close (mirrors Menu.tsx). Clicks on the
    // trigger are excluded: the trigger's own click handler toggles the menu,
    // and a pointerdown-dismiss here would race it (dismiss then toggle back
    // open), making the menu flicker.
    useEffect(() => {
      if (!open)
        return
      const onPointerDown = (event) => {
        if (!(event.target instanceof Node))
          return
        if (listRef.current?.contains(event.target) === true)
          return
        if (triggerRef?.current?.contains(event.target) === true)
          return
        onClose()
      }
      // Escape is handled in the CAPTURE phase and prevented, exactly like the
      // official Menu (dsh-client-ui-primitives/lib/index.js:4082-4089): an open
      // dropdown owns Escape first. The official Modal only closes on an
      // unprevented Escape (:3690 reads `event.defaultPrevented`), so a bubble
      // listener that does not prevent also dismissed the whole dialog behind
      // the dropdown — unsaved form included.
      const onKeyDown = (event) => {
        if (event.key !== 'Escape' || event.defaultPrevented)
          return
        event.preventDefault()
        onClose()
      }
      document.addEventListener('pointerdown', onPointerDown)
      document.addEventListener('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener('pointerdown', onPointerDown)
        document.removeEventListener('keydown', onKeyDown, true)
      }
    }, [open, onClose, triggerRef])
    // Reset the query when the menu opens.
    useEffect(() => {
      if (open)
        setQuery('')
    }, [open])
    const needle = query.trim().toLowerCase()
    const allRows = useMemo(() => flatten(items), [items])
    const rows = useMemo(() => {
      if (needle.length === 0)
        return allRows
      return allRows.filter((row) => row.text.toLowerCase().includes(needle))
    }, [allRows, needle])
    // "Filtered everything out" needs rows to have existed in the first place:
    // an empty library plus a stray character is still an empty library.
    const noMatch = needle.length > 0 && allRows.length > 0
    if (!open)
      return null
    // Render rows grouped: a group label appears only before its first row.
    let lastLabel
    return (React.createElement("div", {
      ref: listRef, className: dense ? `${css.card} ${css.dense}` : css.card, style: fixedPos === null
        ? { visibility: 'hidden', left: 0, top: 0 }
        : {
          left: fixedPos.left,
          top: fixedPos.top,
          maxHeight,
          ...(width === undefined ? {} : { width }),
          ...(maxWidth === undefined ? {} : { maxWidth }),
        }, role: "menu"
    },
      React.createElement("div", { className: "dsh-toolbox-run-config-search-header" },
        React.createElement("div", { className: css.searchWrap },
        React.createElement(IconSearchOutlineRegular, { className: css.searchIcon, size: 13 }),
        React.createElement("input", {
          className: css.search, placeholder: searchPlaceholder, value: query,
          // Intentional: the search box must be ready for typing the moment
          // the picker opens (keyboard-first dropdown UX).
          // biome-ignore lint/a11y/noAutofocus: required for instant typing.
          autoFocus: true, onChange: (event) => {
            setQuery(event.target.value)
          }
        })),
        searchAction ? React.createElement("div", { className: "dsh-toolbox-run-config-search-action" }, searchAction) : null),
      React.createElement("div", { className: css.body },
        rows.length === 0 ? (React.createElement("div", { className: css.empty }, noMatch && noMatchText !== undefined ? noMatchText : emptyText)) : null,
        rows.map((row) => {
          const showLabel = row.label !== undefined && row.label !== lastLabel
          if (row.label !== undefined)
            lastLabel = row.label
          const selected = row.id === selectedId
          return (React.createElement("span", { key: row.id, className: css.itemWrap },
            showLabel ? (React.createElement("div", { className: css.groupLabel, role: "presentation" }, row.label)) : null,
            React.createElement("button", {
              type: "button", role: "menuitem", disabled: row.disabled, className: selected ? `${css.row} ${css.rowSelected}` : css.row, onClick: () => {
                if (!row.disabled) onSelect(row.id)
              }
            },
              row.icon !== undefined ? React.createElement("span", { className: css.rowIcon }, row.icon) : null,
              React.createElement("span", { className: css.rowName, title: row.text }, row.text),
              selected ? (React.createElement("span", { className: css.check },
                React.createElement(IconCheckOutlineRegular, { size: 12 }))) : null)))
        })),
      footer !== undefined && footer.length > 0 ? (React.createElement("div", { className: css.footer }, footer.filter(isRow).map((entry) => (React.createElement("button", {
        key: entry.id, type: "button", role: "menuitem", className: css.row, onClick: () => {
          onSelect(entry.id)
        }
      },
        entry.icon !== undefined ? React.createElement("span", { className: css.rowIcon }, entry.icon) : null,
        React.createElement("span", { className: css.rowName }, String(entry.label))))))) : null,
      footerExtra !== undefined && footerExtra !== null ? (React.createElement("div", { className: css.footerExtra }, footerExtra)) : null))
  }

  return SearchPickerMenu
}
