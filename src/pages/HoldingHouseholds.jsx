import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { PageHeader, StatCard, EmptyState } from '../components/ui.jsx'
import { ExportMenu } from '../components/ExportMenu.jsx'
import DataTable from '../components/DataTable.jsx'
import { SuggestInput } from '../components/SuggestInput.jsx'
import {
  HouseholdForm, TYPE_META,
  underPayload, potentialPayload,
} from '../components/HouseholdForm.jsx'
import { holdings as holdingsApi } from '../api/endpoints.js'
import { useAuth } from '../context/AuthContext.jsx'
import { useData } from '../context/DataContext.jsx'
import { useLang } from '../i18n/index.jsx'
import { FLAT_USAGE_OPTIONS, asksFlatUsage } from '../data/reference.js'
import { wardNo } from './Holdings.jsx'
import { IconHome, IconPlus, IconEdit, IconTrash, IconArrow, IconCheck } from '../components/Icons.jsx'

// The families inside one building.
//
// This replaces the old city-wide Households list. A household only means
// anything in relation to its building — the address, the pin and the round all
// belong to the holding — so the register is entered through the building
// rather than as one flat list of every family in Khulna.
//
// Both kinds of record live here, because both belong to a building:
//
//   under service  — a family giving waste to a collector, and being billed
//   potential      — a surveyed family not yet paying, with the survey answers
//                    kept until somebody brings them under service
//
// Bringing a potential customer under service is the one action that turns the
// second into the first, and it stays on this page because that decision is
// made while looking at the building.

// The building's address, read the way one is said aloud: the owner, then out
// from the road to the district. Missing parts are dropped rather than left as
// gaps — every holding registered before district and thana existed has neither,
// and "Owner · KDA Avenue · W-14 ·  · " reads as a bug.
function addressLine(holding, wards) {
  const ward = (wards || []).find((w) => w.id === holding.ward)
  return [
    holding.ownerName, holding.road, wardNo(ward) || holding.ward, holding.thana, holding.district,
  ].filter(Boolean).join(' · ')
}

export default function HoldingHouseholds() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { t, n, taka, optLabel } = useLang()
  const { canWrite: roleWrites, isBillCollector } = useAuth()
  // A Bill Collector reads the families and their dues; they do not edit them.
  const canWrite = roleWrites && !isBillCollector
  const data = useData()
  const {
    collectors, create, update, remove, act, api, ready,
    tiers, customerTypes, holdingTypes, storageTypes, suitableTimes,
    paymentModes, bloodGroups, potentialReasons, timeGaps, currentPractices,
    wards, roadsByWard, tierCharge, effectiveCharge, collectorName,
  } = data

  const [holding, setHolding] = useState(null)
  const [families, setFamilies] = useState([])
  const [potentials, setPotentials] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [note, setNote] = useState(null)
  const [editing, setEditing] = useState(null)   // a family being added or changed
  const [busy, setBusy] = useState(false)

  const lists = useMemo(() => ({
    wards, roadsByWard, tiers, customerTypes, holdingTypes, storageTypes,
    suitableTimes, paymentModes, bloodGroups, potentialReasons, timeGaps, currentPractices,
  }), [wards, roadsByWard, tiers, customerTypes, holdingTypes, storageTypes,
    suitableTimes, paymentModes, bloodGroups, potentialReasons, timeGaps, currentPractices])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [building, members, surveyed] = await Promise.all([
        holdingsApi.get(id),
        holdingsApi.households(id),
        api.potentialCustomers.list({ holding: id }),
      ])
      setHolding(building)
      setFamilies(Array.isArray(members) ? members : members.results || [])
      const rows = Array.isArray(surveyed) ? surveyed : surveyed.results || []
      setPotentials(rows.filter((row) => row.holding === id))
      setError('')
    } catch {
      setError(t('common.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [id, api, t])

  useEffect(() => { if (ready) load() }, [ready, load])

  // One list, two kinds of row — the same shape the old page used, so the form
  // and the drawer read them unchanged.
  const rows = useMemo(() => [
    ...families.map((h) => ({ ...h, _type: 'under_service', _coll: 'households' })),
    ...potentials.map((p) => ({
      ...p, _type: 'potential', _coll: 'potentialCustomers',
      tier: p.estTier, dues: 0, status: 'potential', qr: null,
    })),
  ], [families, potentials])

  // All, or only the active / inactive families (potential rows have neither).
  const [statusFilter, setStatusFilter] = useState('')
  const shown = useMemo(
    () => (statusFilter ? rows.filter((r) => r.status === statusFilter) : rows),
    [rows, statusFilter],
  )

  const stats = useMemo(() => ({
    total: rows.length,
    active: families.filter((h) => h.status === 'active').length,
    inactive: families.filter((h) => h.status === 'inactive').length,
    potential: potentials.length,
    // Dues are the building's: one bill per holding.
    dues: holding?.dues || 0,
  }), [rows, families, potentials, holding])

  async function save(form) {
    setBusy(true)
    const isPotential = form._type === 'potential'
    const collection = isPotential ? 'potentialCustomers' : 'households'
    const payload = isPotential ? potentialPayload(form) : underPayload(form)
    // The building is this page's, never the form's — a family added here
    // belongs to the building whose page it was added from.
    payload.holding = id
    const result = form.id
      ? await update(collection, form.id, payload)
      : await create(collection, payload)
    setBusy(false)
    if (result.ok) {
      setEditing(null)
      load()
      setNote({ tone: 'ok', text: t(form.id ? 'households.saved' : 'households.created') })
    }
    return result
  }

  async function removeRow(row) {
    setBusy(true)
    const result = await remove(row._coll, row.id)
    setBusy(false)
    if (result.ok) { load(); setNote({ tone: 'ok', text: t('households.removed') }) }
    else setNote({ tone: 'bad', text: result.error?.detail || t('common.requestFailed') })
  }

  async function toggleStatus(row) {
    const next = row.status === 'active' ? 'inactive' : 'active'
    if (!window.confirm(t(next === 'active' ? 'common.confirmMakeActive' : 'common.confirmMakeInactive', { name: row.head || row.id }))) return
    setBusy(true)
    const result = await update('households', row.id, { status: next })
    setBusy(false)
    if (!result.ok) {
      setNote({ tone: 'bad', text: result.error?.fieldError?.('status') || result.error?.detail || t('common.requestFailed') })
      return
    }
    load()
    setNote({ tone: 'ok', text: t(next === 'active' ? 'households.activated' : 'households.deactivated') })
  }

  // Conversion keeps the survey row (stamped converted) so the funnel report
  // still has its history.
  async function convert(row) {
    setBusy(true)
    const result = await act(api.potentialCustomers.convert(row.id, {}))
    setBusy(false)
    if (!result.ok) {
      setNote({ tone: 'bad', text: result.error?.detail || t('households.convertFailed') })
      return
    }
    load()
    setNote({
      tone: 'ok',
      text: t('households.convertDone', { name: row.head, id: result.data.household.id }),
    })
  }

  // One customer is edited in its own row: the cells turn into inputs, and ✓
  // saves just that customer. A surveyed potential customer keeps its survey form.
  const [inline, setInline] = useState(null)
  const [inlineErrors, setInlineErrors] = useState({})
  const startInline = (row) => {
    setInline({
      id: row.id, head: row.head || '', phone: row.phone || '', floor: row.floor || '',
      unit: row.unit || '', usage: row.usage || '', members: row.members ?? '', occupancy: row.occupancy || 'rented',
      charge: row.charge ? String(row.charge) : '',
    })
    setInlineErrors({})
    setNote(null)
  }
  const setCell = (key) => (e) => {
    const value = e.target.value
    setInline((r) => ({ ...r, [key]: value }))
    setInlineErrors((errs) => ({ ...errs, [key]: undefined }))
  }

  async function saveInline() {
    const errs = {}
    if (!inline.head.trim()) errs.head = t('holdings.family.headRequired')
    if (!inline.phone.trim()) errs.phone = t('holdings.flatTable.phoneRequired')
    else if (!/^01\d{9}$/.test(inline.phone.trim())) errs.phone = t('holdings.phoneHint')
    if (Object.keys(errs).length) { setInlineErrors(errs); return }
    setBusy(true)
    const result = await update('households', inline.id, {
      head: inline.head.trim(), phone: inline.phone.trim(), floor: inline.floor.trim(),
      unit: inline.unit.trim(), usage: inline.usage.trim(),
      members: inline.members === '' ? 0 : Number(inline.members),
      occupancy: inline.occupancy, charge: inline.charge === '' ? 0 : Number(inline.charge),
    })
    setBusy(false)
    if (!result.ok) {
      const fieldOf = (key) => result.error?.fieldError?.(key)
      const server = {
        head: fieldOf('head'), phone: fieldOf('phone'), floor: fieldOf('floor'),
        unit: fieldOf('unit') || fieldOf('holding'), usage: fieldOf('usage'),
        members: fieldOf('members'), charge: fieldOf('charge'),
      }
      if (Object.values(server).some(Boolean)) setInlineErrors(server)
      else setNote({ tone: 'bad', text: result.error?.detail || t('common.requestFailed') })
      return
    }
    setInline(null)
    load()
    setNote({ tone: 'ok', text: t('households.saved') })
  }

  const editingRow = (row) => inline && row._type !== 'potential' && row.id === inline.id
  const cellInput = (key, props = {}) => (
    <>
      <input className="input" value={inline[key]} onChange={setCell(key)} disabled={busy}
        aria-label={props['aria-label']} style={{ minWidth: props.width || 90 }} {...props} />
      {inlineErrors[key] && <div className="tiny" style={{ color: 'var(--danger)' }}>{inlineErrors[key]}</div>}
    </>
  )

  // The same columns, in the same order, as the add-customer grid in the
  // Holding Master editor: name, mobile, floor, flat, use, members, charge,
  // own or rented. Use and charge show under the same conditions as there.
  const askUsage = asksFlatUsage(holding || {})
  const askCharge = Boolean(holding) && holding.collectionPoint !== 'single'

  const columns = useMemo(() => [
    {
      accessorKey: 'head',
      header: <>{t('holdings.flatTable.name')}<span className="req-mark"> *</span></>,
      meta: { label: t('holdings.flatTable.name') },
      cell: ({ row }) => (editingRow(row.original)
        ? cellInput('head', { 'aria-label': t('holdings.flatTable.name'), width: 160 })
        : row.original.head),
    },
    {
      accessorKey: 'phone',
      header: <>{t('holdings.flatTable.phone')}<span className="req-mark"> *</span></>,
      meta: { label: t('holdings.flatTable.phone') },
      cell: ({ row }) => (editingRow(row.original)
        ? cellInput('phone', { placeholder: '01XXXXXXXXX', inputMode: 'numeric', maxLength: 11, 'aria-label': t('holdings.flatTable.phone'), width: 130 })
        : <span className="mono">{row.original.phone || '—'}</span>),
    },
    {
      accessorKey: 'floor',
      header: t('holdings.flatTable.floor'),
      cell: ({ row }) => (editingRow(row.original)
        ? cellInput('floor', { placeholder: t('holdings.flatTable.floorPh'), maxLength: 32, 'aria-label': t('holdings.flatTable.floor'), width: 70 })
        : (row.original.floor || '—')),
    },
    {
      accessorKey: 'unit',
      header: t('holdings.flatTable.unit'),
      cell: ({ row }) => (editingRow(row.original)
        ? cellInput('unit', { placeholder: t('holdings.flatTable.unitPh'), 'aria-label': t('holdings.flatTable.unit'), width: 80 })
        : <span style={{ fontWeight: 600 }}>{row.original.unit || '—'}</span>),
    },
    ...(askUsage ? [{
      accessorKey: 'usage',
      header: t('holdings.flatTable.usage'),
      cell: ({ row }) => (editingRow(row.original)
        ? (
          <>
            <SuggestInput value={inline.usage} disabled={busy} maxLength={60}
              options={FLAT_USAGE_OPTIONS.map((k) => t(`holdings.usage.${k}`))}
              placeholder={t('holdings.flatTable.usagePh')} aria-label={t('holdings.flatTable.usage')}
              style={{ minWidth: 120 }}
              onChange={(v) => setCell('usage')({ target: { value: v } })} />
            {inlineErrors.usage && <div className="tiny" style={{ color: 'var(--danger)' }}>{inlineErrors.usage}</div>}
          </>
        )
        : (row.original.usage || '—')),
    }] : []),
    {
      accessorKey: 'members',
      header: t('holdings.flatTable.members'),
      cell: ({ row }) => (editingRow(row.original)
        ? cellInput('members', { type: 'number', min: 0, 'aria-label': t('holdings.flatTable.members'), width: 70 })
        : (row.original.members ? n(row.original.members) : '—')),
    },
    ...(askCharge ? [{
      accessorKey: 'charge',
      header: t('holdings.flatTable.charge'),
      cell: ({ row }) => (editingRow(row.original)
        ? cellInput('charge', { type: 'number', min: 0, placeholder: '0', 'aria-label': t('holdings.flatTable.charge'), width: 80 })
        : (row.original.charge ? taka(row.original.charge) : '—')),
    }] : []),
    // Each flat pays its own share: what this flat still owes.
    ...(holding?.payer === 'flats' && holding?.collectionPoint !== 'single' ? [{
      accessorKey: 'dues',
      header: t('holdings.flatTable.dues'),
      cell: ({ row }) => (row.original.dues > 0
        ? <span className="badge badge-warn">{taka(row.original.dues)}</span>
        : <span className="muted-3">—</span>),
    }] : []),
    {
      accessorKey: 'occupancy',
      header: t('holdings.flatTable.occupancy'),
      cell: ({ row }) => (editingRow(row.original)
        ? (
          <select className="select" value={inline.occupancy} onChange={setCell('occupancy')} disabled={busy}
            aria-label={t('holdings.flatTable.occupancy')}>
            <option value="own">{t('holdings.occupancy.own')}</option>
            <option value="rented">{t('holdings.occupancy.rented')}</option>
          </select>
        )
        : (row.original.occupancy ? t(`holdings.occupancy.${row.original.occupancy}`) : '—')),
    },
    {
      accessorKey: '_type',
      header: t('households.col.type'),
      cell: ({ row }) => (
        <span className={`badge ${TYPE_META[row.original._type].badge}`}>
          <span className="dot" />{t(TYPE_META[row.original._type].key)}
        </span>
      ),
    },
    {
      accessorKey: 'status',
      header: t('households.field.status'),
      cell: ({ row }) => {
        const r = row.original
        if (r._type === 'potential') return t(`status.${r.status}`)
        const on = r.status === 'active'
        const badge = (
          <span className={`badge ${on ? 'badge-ok' : 'badge-muted'}`}>
            <span className="dot" />{t(`status.${r.status}`)}
          </span>
        )
        // One click flips the family between active and inactive.
        return canWrite ? (
          <button type="button" className="badge-btn" disabled={busy || Boolean(inline)}
            title={t(on ? 'households.makeInactive' : 'households.makeActive')}
            aria-pressed={on} onClick={() => toggleStatus(r)}
            style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer' }}>
            {badge}
          </button>
        ) : badge
      },
    },
    {
      id: 'actions',
      header: '',
      enableSorting: false,
      meta: { stopClick: true, stickyEnd: true },
      cell: ({ row }) => (editingRow(row.original) ? (
        <div className="row gap-8" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="act-btn" title={t('common.save')} disabled={busy}
            style={{ color: 'var(--brand)' }} onClick={saveInline}>
            <IconCheck size={16} />
          </button>
          <button type="button" className="act-btn" title={t('common.cancel')} disabled={busy}
            onClick={() => { setInline(null); setInlineErrors({}) }}>
            ✕
          </button>
        </div>
      ) : (
        <div className="row gap-8" style={{ justifyContent: 'flex-end' }}>
          {canWrite && row.original._type === 'potential' && (
            <button type="button" className="act-btn" title={t('households.bringUnderService')}
              style={{ color: 'var(--brand)' }} disabled={busy}
              onClick={() => convert(row.original)}>
              <IconArrow size={16} />
            </button>
          )}
          {canWrite && (
            <button type="button" className="act-btn" title={t('common.edit')} disabled={busy || Boolean(inline)}
              onClick={() => (row.original._type === 'potential'
                ? setEditing(row.original)
                : startInline(row.original))}>
              <IconEdit size={16} />
            </button>
          )}
          {canWrite && (
            <button type="button" className="act-btn" title={t('common.delete')} disabled={busy || Boolean(inline)}
              onClick={() => removeRow(row.original)}>
              <IconTrash size={16} />
            </button>
          )}
        </div>
      )),
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [t, n, taka, canWrite, busy, id, inline, inlineErrors, askUsage, askCharge, holding])

  const exportColumns = [
    { key: 'id', label: t('households.col.id') },
    { key: 'head', label: t('holdings.flatTable.name') },
    { key: 'phone', label: t('holdings.flatTable.phone') },
    { key: 'floor', label: t('holdings.flatTable.floor') },
    { key: 'unit', label: t('holdings.flatTable.unit') },
    ...(askUsage ? [{ key: 'usage', label: t('holdings.flatTable.usage') }] : []),
    { key: 'members', label: t('holdings.flatTable.members') },
    ...(askCharge ? [{ key: 'charge', label: t('holdings.flatTable.charge') }] : []),
    { key: 'occupancy', label: t('holdings.flatTable.occupancy'), get: (r) => (r.occupancy ? t(`holdings.occupancy.${r.occupancy}`) : '') },
    { key: '_type', label: t('households.col.type') },
    { key: 'status', label: t('households.field.status') },
  ]

  if (loading && !holding) {
    return <div className="fade-in"><PageHeader title={t('households.title')} /></div>
  }

  return (
    <div className="fade-in">
      <PageHeader
        title={holding ? t('holdings.householdsTitle', { holding: holding.holdingNo }) : t('households.title')}
        subtitle={holding ? addressLine(holding, data.catalog?.wards) : undefined}
        actions={<>
          <button type="button" className="btn" onClick={() => navigate('/app/holdings')}>
            {t('holdings.editor.backToList')}
          </button>
          <ExportMenu
            title={t('holdings.householdsTitle', { holding: holding?.holdingNo || id })}
            subtitle={t('common.records', { count: n(shown.length) })}
            columns={exportColumns}
            rows={shown}
            filename={`holding-${id}-households`}
          />
          {/* The building and its customers are edited together, in the
              Holding Master editor; a single collection point registers no flats. */}
          {canWrite && (
            <button type="button" className="btn" onClick={() => navigate(`/app/holdings/${id}/edit`, { state: { from: `/app/holdings/${id}/households` } })}>
              <IconEdit size={16} /> {t('holdings.editHolding')}
            </button>
          )}
          {canWrite && holding && holding.collectionPoint !== 'single' && (
            <button className="btn btn-primary" onClick={() => navigate(`/app/holdings/${id}/edit`, { state: { from: `/app/holdings/${id}/households` } })}>
              <IconPlus size={16} /> {t('holdings.addFamily')}
            </button>
          )}
        </>}
      />

      <div className="stat-grid stat-compact">
        <StatCard icon={<IconHome size={18} />} label={t('holdings.stat.families')}
          value={n(stats.total)} sub={t('holdings.householdsInThisBuilding')} />
        <StatCard icon={<IconHome size={18} />} tone="ok" label={t('holdings.underServiceLabel')}
          value={n(stats.active)} sub={t('holdings.stat.servedSub')} />
        <StatCard icon={<IconHome size={18} />} tone="info" label={t('holdings.potentialLabel')}
          value={n(stats.potential)} sub={t('holdings.potentialSub')} />
        <StatCard icon={<IconHome size={18} />} tone={stats.dues ? 'warn' : 'ok'}
          label={t('households.field.duesOutstanding')} value={taka(stats.dues)}
          sub={t('holdings.duesSub')} />
      </div>

      {error && <div className="app-banner error" role="alert">{error}</div>}
      {note && (
        <div className={`app-banner${note.tone === 'bad' ? ' error' : ' info'}`} role="status">
          <span className="grow">{note.text}</span>
          <button className="icon-btn" onClick={() => setNote(null)} aria-label={t('common.close')}>✕</button>
        </div>
      )}

      <div className="row gap-8 wrap" style={{ margin: '18px 0 12px' }}>
        <div className="seg">
          {[
            ['', t('holdings.filter.all', { count: n(stats.total) })],
            ['active', `${t('households.filter.active')} (${n(stats.active)})`],
            ['inactive', `${t('households.filter.inactive')} (${n(stats.inactive)})`],
          ].map(([k, l]) => (
            <button key={k || 'all'} type="button" className={statusFilter === k ? 'on' : ''}
              onClick={() => setStatusFilter(k)}>{l}</button>
          ))}
        </div>
      </div>

      <div>
        <DataTable
          columns={columns}
          data={shown}
          loading={loading}
          searchPlaceholder={t('holdings.searchFamilies')}
          empty={<EmptyState>{t('holdings.noFamilies')}</EmptyState>}
          rowKey={(row) => `${row._coll}-${row.id}`}
        />
      </div>

      {editing && (
        <HouseholdForm
          initial={editing}
          holding={holding}
          collectors={collectors}
          lists={lists}
          tierCharge={tierCharge}
          onClose={() => setEditing(null)}
          onSave={save}
        />
      )}
    </div>
  )
}
