import { useEffect, useState } from 'react'
import { Section } from './ui.jsx'
import { useLang } from '../i18n/index.jsx'

// The filter panel shared by the maps (Live Map, Routes). It only renders the
// controls; each page owns its filter state and decides what a filter means.

// A value that follows `value` once it has stopped changing for `ms` — so a
// search box filters when typing pauses, not on every keystroke.
export function useDebounced(value, ms = 250) {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const id = setTimeout(() => setSettled(value), ms)
    return () => clearTimeout(id)
  }, [value, ms])
  return settled
}

// The dues choice both maps offer, and the test that goes with it.
export const duesOptions = (t) => [
  { value: 'all', label: t('mapFilters.duesAll') },
  { value: 'due', label: t('mapFilters.duesDue') },
  { value: 'clear', label: t('mapFilters.duesClear') },
]
export const matchesDues = (choice, dues) =>
  choice === 'due' ? dues > 0 : choice === 'clear' ? !(dues > 0) : true

/**
 * selects: [{ key, label, value, options: [{ value, label }], disabled? }]
 * toggles: [{ key, label, checked }]
 * `bare` drops the card, for a panel that already sits inside one.
 */
export default function MapFilters({
  search, onSearch, searchPlaceholder,
  selects = [], toggles = [], onChange, onReset, filtered, summary, bare = false,
}) {
  const { t } = useLang()

  const controls = (
    <div className="grid" style={{ gap: 10 }}>
      <input className="input" type="search" value={search}
        placeholder={searchPlaceholder} aria-label={searchPlaceholder}
        onChange={(e) => onSearch(e.target.value)} />
      {selects.map((s) => (
        <select key={s.key} className="select" value={s.value} aria-label={s.label}
          disabled={s.disabled} onChange={(e) => onChange(s.key, e.target.value)}>
          {s.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      ))}
      {toggles.map((tg) => (
        <label key={tg.key} className="row gap-8 small" style={{ cursor: 'pointer' }}>
          <input type="checkbox" checked={tg.checked} onChange={(e) => onChange(tg.key, e.target.checked)} />
          {tg.label}
        </label>
      ))}
      {summary && <div className="tiny muted">{summary}</div>}
    </div>
  )

  const reset = filtered && (
    <button className="btn btn-ghost btn-sm" onClick={onReset}>{t('mapFilters.reset')}</button>
  )

  if (bare) {
    return (
      <div className="map-filters">
        <div className="row between" style={{ marginBottom: 10, minHeight: 30 }}>
          <h4 style={{ fontSize: 14 }}>{t('mapFilters.title')}</h4>
          {reset}
        </div>
        {controls}
      </div>
    )
  }
  return <Section title={t('mapFilters.title')} actions={reset}>{controls}</Section>
}
