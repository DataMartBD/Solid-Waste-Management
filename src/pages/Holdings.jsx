import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { PageHeader, StatCard, EmptyState } from '../components/ui.jsx'
import DataTable from '../components/DataTable.jsx'
import { Modal, Field, FormRow, FormSection, ModalActions } from '../components/Modal.jsx'
import { ExportMenu } from '../components/ExportMenu.jsx'
import { SearchSelect } from '../components/SearchSelect.jsx'
import { holdings as api } from '../api/endpoints.js'
import { useAuth } from '../context/AuthContext.jsx'
import { useData } from '../context/DataContext.jsx'
import { useLang } from '../i18n/index.jsx'
import { QrPrintModal } from '../components/QrLabels.jsx'
import {
  IconHome, IconPlus, IconCheck, IconAlert, IconMap, IconClipboard, IconDownload, IconQr, IconRoute,
} from '../components/Icons.jsx'
import { AddToRouteModal } from '../components/RouteAssign.jsx'
import { canAccess } from '../access.js'
import { myWardIds } from '../utils/agencies.js'

// Carries Leaflet: downloaded the first time someone clicks Verify, not with the page.
const VerifyLocationModal = lazy(() => import('../components/VerifyLocationModal.jsx'))


// A building is only routable once someone has confirmed where it actually is.
// Until then it has no coordinates at all — never a placeholder, because a
// made-up point is worse than a blank one: it looks planned and sends a
// collector to the wrong lane.
//
// Confirming a pin is a dedicated server action (POST …/holdings/{id}/verify/),
// not a field write: the server stamps who verified it and when, and refuses a
// coordinate outside Bangladesh.
const GEO_TIMEOUT = 8000 // ms — a collector in a poor-signal lane must not wait

// A ward reads as its bare number ("Ward No-01" → "1"), in English digits in
// both languages; null when its name carries no number.
export function wardNo(w) {
  const digits = (w?.name || w?.nameBn || '')
    .replace(/[০-৯]/g, (d) => '০১২৩৪৫৬৭৮৯'.indexOf(d)).match(/\d+/g)
  return digits ? String(Number(digits[digits.length - 1])) : null
}

// Wards listed by city, then by number ascending — 1, 2 … 30 of one city
// before the next city's 1. A ward without a number goes after its city's
// numbered wards. `cityName` is the city's display name for a ward.
export function sortWards(wards, cityName) {
  const num = (w) => Number(wardNo(w) ?? Infinity)
  return [...(wards || [])].sort((a, b) => (
    String(cityName(a)).localeCompare(String(cityName(b)))
    || num(a) - num(b)
    || String(a.name).localeCompare(String(b.name))
  ))
}

// One GPS read, always settled: resolves with a fix or a reason, never hangs.
export function captureFix() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) { resolve({ ok: false, reason: 'unsupported' }); return }
    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(v) } }
    // A belt-and-braces timer: some browsers never fire the error callback.
    const timer = setTimeout(() => done({ ok: false, reason: 'timeout' }), GEO_TIMEOUT + 500)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        clearTimeout(timer)
        done({
          ok: true,
          lat: Number(pos.coords.latitude.toFixed(6)),
          lng: Number(pos.coords.longitude.toFixed(6)),
          accuracy: pos.coords.accuracy == null ? null : Math.round(pos.coords.accuracy),
        })
      },
      (err) => {
        clearTimeout(timer)
        const reason = err?.code === 1 ? 'denied' : err?.code === 3 ? 'timeout' : 'unavailable'
        done({ ok: false, reason })
      },
      { enableHighAccuracy: true, timeout: GEO_TIMEOUT, maximumAge: 0 },
    )
  })
}

export default function Holdings() {
  const { t, n, taka, localName, lang } = useLang()
  const { canWrite: roleWrites, user, isAdmin, isBillCollector } = useAuth()
  // A Bill Collector reads the register to find who owes; they do not edit it.
  const canWrite = roleWrites && !isBillCollector
  const [importing, setImporting] = useState(false)
  // QR stickers to print: one holding, or every holding in the list.
  const [printing, setPrinting] = useState(null)
  const { catalog, agencies = [], routes: allRoutes = [] } = useData()
  const navigate = useNavigate()
  // Putting holdings on a route from here: office roles only, as on Route Plan.
  const canRoute = canAccess('/app/route-plan', user)
  const [searchParams] = useSearchParams()
  // '' every holding · 'on' on a route · 'none' on no route (Route Plan links here).
  const [onRoute, setOnRoute] = useState(searchParams.get('route') === 'none' ? 'none' : '')
  const [picked, setPicked] = useState(() => new Set())
  const [routing, setRouting] = useState(false)
  const routeName = useMemo(() => new Map(allRoutes.map((r) => [r.id, r.name])), [allRoutes])

  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [cityFilter, setCityFilter] = useState('')
  const [ward, setWard] = useState('')
  const [service, setService] = useState('')
  const [holdStatus, setHoldStatus] = useState('')  // '', 'active' or 'inactive'

  // --- pin verification, which belongs to the building ------------------- //
  // A GPS reading in a narrow lane is a claim, not a fact — so it is shown to
  // whoever is standing there and only written once they confirm it. Pinning
  // once here makes every household in the building routable at a stroke.
  const [verifying, setVerifying] = useState(null) // holding under review
  const [locating, setLocating] = useState(false)  // a GPS read is in flight
  const [saving, setSaving] = useState(false)
  const [geoError, setGeoError] = useState(null)
  const [fix, setFix] = useState(null)
  const captureToken = useRef(0)                   // drops readings from an abandoned capture

  const readPosition = useCallback(async () => {
    const token = ++captureToken.current
    setLocating(true)
    setGeoError(null)
    const reading = await captureFix()
    if (token !== captureToken.current) return
    setLocating(false)
    if (!reading.ok) {
      setGeoError(t(`households.geo.${reading.reason}`, { seconds: n(GEO_TIMEOUT / 1000) }))
      return
    }
    setFix(reading)
  }, [t, n])

  function openVerify(row) {
    setVerifying(row); setFix(null); setGeoError(null)
    readPosition()
  }

  function closeVerify() {
    captureToken.current += 1 // orphan any reading still in flight
    setVerifying(null); setFix(null); setGeoError(null); setLocating(false)
  }

  async function commitVerification({ lat, lng, accuracy, placedByHand }) {
    if (!verifying || saving) return
    setSaving(true)
    setGeoError(null)
    try {
      await api.verify(verifying.id, { lat, lng, accuracy, placedByHand })
      closeVerify()
      load()
    } catch (err) {
      // A pin outside Bangladesh comes back as a field error on lat or lng.
      setGeoError(err?.fieldError?.('lat') || err?.fieldError?.('lng') || err?.detail || t('holdings.verifyFailed'))
    } finally {
      setSaving(false)
    }
  }

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const data = await api.list({
        city: cityFilter || undefined, ward: ward || undefined, serviceStatus: service || undefined,
      })
      setRows(Array.isArray(data) ? data : data.results || [])
      setError('')
    } catch {
      setError(t('common.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [cityFilter, ward, service, t])

  useEffect(() => { load() }, [load])

  // One click flips a holding between active and inactive.
  const [toggling, setToggling] = useState(null)  // id of the holding being saved
  async function toggleStatus(row) {
    const next = row.status === 'active' ? 'inactive' : 'active'
    if (!window.confirm(t(next === 'active' ? 'common.confirmMakeActive' : 'common.confirmMakeInactive', { name: row.holdingNo || row.id }))) return
    setToggling(row.id)
    try {
      await api.update(row.id, { status: next })
      setRows((list) => list.map((r) => (r.id === row.id ? { ...r, status: next } : r)))
      setError('')
    } catch (err) {
      setError(err?.fieldError?.('status') || err?.detail || t('common.requestFailed'))
    } finally {
      setToggling(null)
    }
  }

  // The route and active/inactive filters are applied to what was loaded (the
  // server filters city, ward and service); everything below reads `shown`.
  const shown = useMemo(() => rows
    .filter((r) => (onRoute === 'none' ? !r.routeId : onRoute === 'on' ? r.routeId : true))
    .filter((r) => !holdStatus || r.status === holdStatus), [rows, onRoute, holdStatus])
  const stats = useMemo(() => {
    const total = rows.length
    const served = rows.filter((r) => r.serviceStatus !== 'none').length
    const unverified = rows.filter((r) => !r.verified).length
    const families = rows.reduce((sum, r) => sum + (r.householdCount || 0), 0)
    const active = rows.filter((r) => r.status === 'active').length
    const inactive = rows.filter((r) => r.status === 'inactive').length
    return { total, served, unverified, families, active, inactive }
  }, [rows])

  // The register is a DataTable now: sorting, paging and the whole-list search
  // come from TanStack, so this page only says what a column *is*.
  const wardsById = useMemo(() => new Map((catalog?.wards || []).map((w) => [w.id, w])), [catalog])
  const citiesById = useMemo(() => new Map((catalog?.cities || []).map((c) => [c.id, c])), [catalog])
  // The filter picks a city first, then one of its wards as a plain number —
  // the country's ~3,500 wards in one list could not be told apart. Only
  // cities with wards in the catalog (the user's scope) are offered.
  // The ward filter offers only the wards this account works in (its own
  // wards, its zone's, its city's or its agency's) — the same rule as the
  // holding editor and Route Plan.
  const myWards = useMemo(() => {
    const all = catalog?.wards || []
    const mine = myWardIds(user, all, agencies)
    return mine ? all.filter((w) => mine.includes(w.id)) : all
  }, [catalog, user, agencies])
  const filterCities = useMemo(() => {
    const ids = new Set(myWards.map((w) => w.city))
    return [...ids].map((id) => citiesById.get(id)).filter(Boolean)
      .sort((a, b) => String(localName(a)).localeCompare(String(localName(b))))
  }, [myWards, citiesById, localName])
  const sortedWards = useMemo(
    () => (cityFilter ? sortWards(myWards.filter((w) => w.city === cityFilter), () => '') : []),
    [myWards, cityFilter],
  )
  // Column, export and filter all show the ward's number, falling back to its
  // name, then its id.
  const wardText = useCallback((id) => {
    const w = wardsById.get(id)
    return wardNo(w) || w?.name || id
  }, [wardsById])
  // A holding's City Corporation / Pourashova is its ward's city; its district
  // is the one saved on it, or else that city's district.
  const cityOf = useCallback((row) => citiesById.get(wardsById.get(row.ward)?.city), [wardsById, citiesById])
  const cityText = useCallback((row) => {
    const city = cityOf(row)
    return city ? localName(city) : ''
  }, [cityOf, localName])
  const districtText = useCallback((row) => row.district || cityOf(row)?.district || '', [cityOf])
  const togglePick = useCallback((id) => setPicked((prev) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  }), [])
  const pickColumn = canRoute ? [{
    id: 'pick',
    enableSorting: false,
    meta: { width: 36, label: t('routeAssign.select') },
    header: () => (
      <input type="checkbox" aria-label={t('routeAssign.selectAll')}
        checked={shown.length > 0 && shown.every((r) => picked.has(r.id))}
        onChange={(e) => setPicked(e.target.checked ? new Set(shown.map((r) => r.id)) : new Set())} />
    ),
    cell: ({ row }) => (
      <input type="checkbox" aria-label={t('routeAssign.selectOne', { holding: row.original.holdingNo })}
        checked={picked.has(row.original.id)}
        onClick={(e) => e.stopPropagation()}
        onChange={() => togglePick(row.original.id)} />
    ),
  }] : []
  const columns = useMemo(() => [
    ...pickColumn,
    {
      accessorKey: 'holdingNo',
      header: t('holdings.col.holdingNo'),
      cell: ({ row }) => (
        <>
          <div style={{ fontWeight: 600 }}>{row.original.holdingNo}</div>
          {row.original.holdingType && (
            <div className="tiny muted-3">{t(`opt.holdingType.${row.original.holdingType}`)}</div>
          )}
        </>
      ),
    },
    {
      accessorKey: 'ward',
      header: t('holdings.col.ward'),
      cell: ({ row }) => wardText(row.original.ward),
    },
    {
      id: 'route',
      accessorFn: (row) => routeName.get(row.routeId) || '',
      header: t('routeAssign.col'),
      cell: ({ row }) => (row.original.routeId
        ? (routeName.get(row.original.routeId) || row.original.routeId)
        : <span className="muted-3">{t('routeAssign.noneShort')}</span>),
    },
    {
      accessorKey: 'road',
      header: t('holdings.col.road'),
      cell: ({ row }) => (
        <>
          <div>{row.original.road
            ? (lang === 'bn' && catalog?.roadNamesBn?.[row.original.road]) || row.original.road
            : <span className="muted-3">—</span>}</div>
          {row.original.lane && <div className="tiny muted-3">{row.original.lane}</div>}
        </>
      ),
    },
    {
      id: 'ownerName',
      // Name and phone joined, so the search box finds a holding by the owner's
      // mobile too; sorting still goes by name, which comes first.
      accessorFn: (row) => [row.ownerName, row.ownerPhone].filter(Boolean).join(' '),
      header: t('holdings.col.owner'),
      cell: ({ row }) => (
        <>
          <div>{row.original.ownerName}</div>
          {row.original.ownerRole && row.original.ownerRole !== 'owner' && (
            <div className="tiny muted-3">{t(`holdings.ownerRole.${row.original.ownerRole}`)}</div>
          )}
          {row.original.ownerPhone && (
            <div className="tiny muted-3 mono">{row.original.ownerPhone}</div>
          )}
        </>
      ),
    },
    {
      accessorKey: 'householdCount',
      header: t('holdings.col.households'),
      cell: ({ row }) => {
        // The dictionary has no plural rules, so the two cases are two keys.
        const count = row.original.householdCount || 0
        const label = count === 1
          ? t('holdings.familyCountOne')
          : t('holdings.familyCount', { count: n(count) })
        const units = row.original.unitsTotal
        if (units == null) return label
        // Households must equal units — show both, amber until they do.
        return (
          <span className="row gap-8">
            {label}
            <span className={`badge ${row.original.unitsMatch ? 'badge-ok' : 'badge-warn'}`}
              title={row.original.unitsMatch ? t('holdings.units.match') : t('holdings.units.mismatch')}>
              {t('holdings.units.ofUnits', { active: n(row.original.activeHouseholdCount || 0), units: n(units) })}
            </span>
          </span>
        )
      },
    },
    {
      // The service charge and the dues are the building's: one bill a month.
      accessorKey: 'effectiveCharge',
      header: t('holdings.col.charge'),
      cell: ({ row }) => (row.original.effectiveCharge
        ? <span>{taka(row.original.effectiveCharge)}<span className="tiny muted-3">{t('common.perMonth')}</span></span>
        : <span className="tiny muted">—</span>),
    },
    {
      accessorKey: 'status',
      header: t('holdings.col.status'),
      meta: { stopClick: true },
      cell: ({ row }) => {
        const r = row.original
        const on = r.status === 'active'
        const badge = (
          <span className={`badge ${on ? 'badge-ok' : 'badge-muted'}`}>
            <span className="dot" />{t(`status.${r.status}`)}
          </span>
        )
        return canWrite ? (
          <button type="button" disabled={toggling === r.id} aria-pressed={on}
            title={t(on ? 'holdings.makeInactive' : 'holdings.makeActive')}
            onClick={() => toggleStatus(r)}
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
      // The buttons here are their own targets; without this the row's own
      // click would fire too and navigate away mid-action.
      meta: { stopClick: true },
      cell: ({ row }) => (
        <div className="row gap-8" style={{ justifyContent: 'flex-end' }}>
          {row.original.qr && (
            <button type="button" className="icon-btn" title={t('holdings.qrPrint.button')}
              onClick={() => setPrinting([row.original])}>
              <IconQr size={16} />
            </button>
          )}
          {canWrite && (
            <button type="button" className="icon-btn" title={t('holdings.verify')}
              onClick={() => openVerify(row.original)}>
              <IconMap size={16} />
            </button>
          )}
          {/* Survey this building. The id travels in the URL so the form knows
              which premises it is about — it fills the address in and the
              survey keeps the reference, which is what stops conversion
              registering a second copy of a building already on the list.
              A survey started from Surveys instead carries no reference, and
              that is the ordinary case: the point of surveying is finding the
              doors nobody has on record. */}
          {canWrite && (
            <button type="button" className="icon-btn" title={t('holdings.surveyThis')}
              onClick={() => navigate(`/app/surveys/new?holding=${row.original.id}`)}>
              <IconClipboard size={16} />
            </button>
          )}
          {canWrite && (
            <button type="button" className="link-btn"
              onClick={() => navigate(`/app/holdings/${row.original.id}/edit`)}>
              {t('common.edit')}
            </button>
          )}
        </div>
      ),
    },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [t, n, taka, lang, catalog, canWrite, navigate, wardText, cityText, districtText, routeName, canRoute, picked, shown, togglePick, toggling])

  const exportColumns = [
    { key: 'id', label: t('holdings.col.id') },
    { key: 'holdingNo', label: t('holdings.col.holdingNo') },
    // Separate columns in an export, unlike on screen: a spreadsheet is filtered
    // and pivoted on one field at a time.
    { key: 'district', label: t('holdings.col.district'), get: (r) => districtText(r) },
    { key: 'city', label: t('holdings.city'), get: (r) => cityText(r) },
    { key: 'thana', label: t('holdings.col.thana') },
    { key: 'road', label: t('holdings.col.road') },
    { key: 'lane', label: t('holdings.lane') },
    { key: 'ward', label: t('holdings.col.ward'), get: (r) => wardText(r.ward) },
    { key: 'ownerName', label: t('holdings.col.owner') },
    { key: 'ownerPhone', label: t('holdings.col.phone') },
    { key: 'householdCount', label: t('holdings.col.households') },
    { key: 'qr', label: t('holdings.qr') },
    { key: 'effectiveCharge', label: t('holdings.col.charge') },
    { key: 'dues', label: t('households.field.duesOutstanding') },
    { key: 'serviceStatus', label: t('holdings.col.service') },
    { key: 'status', label: t('holdings.col.status'), get: (r) => t(`status.${r.status}`) },
  ]

  return (
    <div className="fade-in">
      <PageHeader
        title={t('holdings.title')}
        subtitle={t('holdings.subtitle', { count: n(stats.total), families: n(stats.families) })}
        actions={<>
          <ExportMenu
            title={t('holdings.title')}
            subtitle={t('common.records', { count: n(rows.length) })}
            columns={exportColumns}
            rows={rows}
            filename="holdings"
          />
          {/* Stickers for every holding in the list, on A4. */}
          <button className="btn" disabled={rows.length === 0} onClick={() => setPrinting(rows)}>
            <IconQr size={16} /> {t('holdings.qrPrint.all')}
          </button>
          {/* Bulk upload is an administrator's job: it can create a city's
              whole register in one go. */}
          {isAdmin && (
            <button className="btn" onClick={() => setImporting(true)}>
              <IconDownload size={16} style={{ transform: 'rotate(180deg)' }} /> {t('holdings.import.button')}
            </button>
          )}
          {canWrite && (
            <button className="btn btn-primary" onClick={() => navigate('/app/holdings/new')}>
              <IconPlus size={16} /> {t('holdings.register')}
            </button>
          )}
        </>}
      />
      {printing && <QrPrintModal holdings={printing} onClose={() => setPrinting(null)} />}
      {importing && (
        <ImportModal onClose={() => setImporting(false)} onDone={() => { setImporting(false); load() }} />
      )}

      {/* The same cards, made short: label and figure on one line. */}
      <div className="stat-grid stat-compact">
        <StatCard icon={<IconHome size={16} />} label={t('holdings.stat.total')} value={n(stats.total)} />
        <StatCard icon={<IconCheck size={16} />} label={t('holdings.stat.served')} value={n(stats.served)} tone="ok" />
        <StatCard icon={<IconAlert size={16} />} label={t('holdings.stat.unverified')} value={n(stats.unverified)} tone="warn" />
        <StatCard icon={<IconHome size={16} />} label={t('holdings.stat.families')} value={n(stats.families)} />
      </div>

      {/* Same toolbar + full-width card the Households page uses, so the two
          registers read as one screen rather than two different products. */}
      <div className="row gap-8 wrap" style={{ margin: '18px 0 12px' }}>
        <div className="seg">
          {[
            ['', t('holdings.filter.all', { count: n(stats.total) })],
            ['full', t('holdings.service.full')],
            ['partial', t('holdings.service.partial')],
            ['none', t('holdings.service.none')],
          ].map(([k, l]) => (
            <button key={k || 'all'} type="button" className={service === k ? 'on' : ''} onClick={() => setService(k)}>{l}</button>
          ))}
        </div>
        <div className="seg">
          {[
            ['', t('holdings.filter.allStatus')],
            ['active', `${t('holdings.filter.active')} (${n(stats.active)})`],
            ['inactive', `${t('holdings.filter.inactive')} (${n(stats.inactive)})`],
          ].map(([k, l]) => (
            <button key={k || 'all'} type="button" className={holdStatus === k ? 'on' : ''}
              onClick={() => setHoldStatus(k)}>{l}</button>
          ))}
        </div>
        {/* Typed into, not scrolled: there are some 330 cities and pourashavas.
            Empty (or cleared with ×) means every city. */}
        <div style={{ width: 280 }}>
          <SearchSelect value={cityFilter} placeholder={t('holdings.allCities')}
            emptyText={t('common.noMatch')}
            onChange={(value) => { setCityFilter(value); setWard('') }}
            options={filterCities.map((c) => ({
              value: c.id, label: localName(c), keywords: [c.id, c.name, c.nameBn],
            }))} />
        </div>
        <select className="select" style={{ width: 'auto' }} value={ward} disabled={!cityFilter}
          onChange={(e) => setWard(e.target.value)}>
          <option value="">{t('holdings.allWards')}</option>
          {sortedWards.map((w) => <option key={w.id} value={w.id}>{wardText(w.id)}</option>)}
        </select>
        <select className="select" style={{ width: 'auto' }} value={onRoute} aria-label={t('routeAssign.filter')}
          onChange={(e) => { setOnRoute(e.target.value); setPicked(new Set()) }}>
          <option value="">{t('routeAssign.filterAll')}</option>
          <option value="on">{t('routeAssign.filterOn')}</option>
          <option value="none">{t('routeAssign.filterNone')}</option>
        </select>
      </div>

      {canRoute && picked.size > 0 && (
        <div className="form-note info" style={{ marginBottom: 12 }}>
          <span className="grow">{t('routeAssign.selected', { count: n(picked.size) })}</span>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setRouting(true)}>
            <IconRoute size={14} /> {t('routeAssign.addSelected')}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPicked(new Set())}>{t('routeAssign.clear')}</button>
        </div>
      )}

      {error && <div className="app-banner error" role="alert">{error}</div>}

      <DataTable
        columns={columns}
        data={shown}
        loading={loading}
        searchPlaceholder={t('holdings.searchPlaceholder')}
        empty={<EmptyState>{t('holdings.empty')}</EmptyState>}
        // A building's families are a page of their own now, so the row opens
        // it rather than expanding in place.
        onRowClick={(row) => navigate(`/app/holdings/${row.id}/households`)}
      />

      {routing && (
        <AddToRouteModal
          holdings={rows.filter((r) => picked.has(r.id))}
          onClose={() => setRouting(false)}
          onDone={() => { setRouting(false); setPicked(new Set()); load() }}
        />
      )}

      {verifying && (
        <Suspense fallback={null}>
        <VerifyLocationModal
          // The modal was written against a household. A holding carries the
          // same facts under different names, so it is adapted here rather than
          // teaching the shared component about two shapes.
          household={{
            ...verifying,
            head: verifying.ownerName,
            holding: verifying.holdingNo,
          }}
          verifierName={user?.name || '—'}
          busy={locating}
          saving={saving}
          error={geoError}
          fix={fix}
          onRecapture={readPosition}
          onConfirm={commitVerification}
          onClose={closeVerify}
        />
        </Suspense>
      )}

    </div>
  )
}

export function HoldingForm({ holding, catalog, onClose, onSaved }) {
  const { t, lang } = useLang()
  const { user } = useAuth() || {}
  const { agencies = [] } = useData() || {}
  const isNew = !holding?.id
  // Only the wards this account works in; a holding being edited keeps its own.
  const wardChoices = useMemo(() => {
    const all = catalog?.wards || []
    const mine = myWardIds(user, all, agencies)
    return mine ? all.filter((w) => mine.includes(w.id) || w.id === holding?.ward) : all
  }, [catalog, user, agencies, holding])
  const [form, setForm] = useState({
    ward: holding?.ward || '',
    road: holding?.road || '',
    holdingNo: holding?.holdingNo || '',
    ownerRole: holding?.ownerRole || 'owner',
    ownerName: holding?.ownerName || '',
    ownerPhone: holding?.ownerPhone || '',
    floors: holding?.floors ?? '',
    unitsTotal: holding?.unitsTotal ?? '',
    notes: holding?.notes || '',
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const set = (k) => (e) => { setForm((f) => ({ ...f, [k]: e.target.value })); setError('') }
  // The catalog serves roads as `roadsByWard` — ward id to a list of road
  // *names* — which is the shape the Households form has always used. Reading
  // a `catalog.roads` array that the bundle never contained left this dropdown
  // permanently empty, and a road is required, so no holding could be created
  // from this form at all.
  const roads = catalog?.roadsByWard?.[form.ward] || []

  async function submit(e) {
    e.preventDefault()
    if (busy) return
    if (!form.ward) { setError(t('holdings.wardRequired')); return }
    if (!form.road.trim() && roads.length > 0) { setError(t('holdings.roadRequired')); return }
    if (!form.holdingNo.trim()) { setError(t('holdings.holdingNoRequired')); return }
    if (!form.ownerName.trim()) { setError(t('holdings.ownerRequired')); return }

    const body = {
      ...form,
      floors: form.floors === '' ? null : Number(form.floors),
      unitsTotal: form.unitsTotal === '' ? null : Number(form.unitsTotal),
      // Made while registering a customer into it, so its flats are registered.
      ...(isNew ? { collectionPoint: 'floor' } : {}),
    }
    setBusy(true)
    try {
      const saved = isNew ? await api.create(body) : await api.update(holding.id, body)
      onSaved(saved)
    } catch (err) {
      // The server owns the uniqueness rule; surface what it says rather than
      // guessing, so a duplicate address reads as a duplicate address.
      setError(err?.fieldError?.('holdingNo') || err?.detail || t('common.requestFailed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={isNew ? t('holdings.formNew') : t('holdings.formEdit')}
      subtitle={t('holdings.formHint')}
      onClose={onClose}
      width={620}
    >
      <form onSubmit={submit}>
        {/* Same order as the holding editor: Holding No first, then the owner,
            then the address. */}
        <FormSection title={t('holdings.group.owner')} first>
          <FormRow>
            <Field half label={t('holdings.col.holdingNo')} value={form.holdingNo} onChange={set('holdingNo')}
              placeholder="142/B" autoFocus={isNew} />
            <Field half as="select" label={t('holdings.ownerRole')} value={form.ownerRole} onChange={set('ownerRole')}
              options={['owner', 'president', 'secretary'].map((v) => ({ value: v, label: t(`holdings.ownerRole.${v}`) }))} />
          </FormRow>
          <FormRow>
            <Field half label={t('holdings.ownerName')} value={form.ownerName} onChange={set('ownerName')}
              hint={t('holdings.ownerRoleHint')} />
            <Field half label={t('holdings.ownerPhone')} value={form.ownerPhone} onChange={set('ownerPhone')} placeholder="01XXXXXXXXX" />
          </FormRow>
        </FormSection>

        <FormSection title={t('holdings.group.address')}>
          <FormRow>
            <Field half as="select" label={t('holdings.col.ward')} value={form.ward} onChange={set('ward')}
              options={[{ value: '', label: '—' }, ...wardChoices.map((w) => ({ value: w.id, label: w.name }))]} />
            <Field half as="select" label={t('holdings.col.road')} value={form.road} onChange={set('road')}
              disabled={!form.ward}
              hint={form.ward && roads.length === 0 ? t('holdings.noRoadInWard') : undefined}
              options={[{ value: '', label: '—' }, ...roads.map((name) => ({
                value: name, label: (lang === 'bn' && catalog?.roadNamesBn?.[name]) || name,
              }))]} />
          </FormRow>
          <FormRow>
            <Field half label={t('holdings.floors')} type="number" min="0" value={form.floors} onChange={set('floors')} />
            <Field half label={t('holdings.unitsTotal')} type="number" min="0" value={form.unitsTotal} onChange={set('unitsTotal')}
              hint={t('holdings.unitsHint')} />
          </FormRow>
          <Field as="textarea" label={t('holdings.notes')} value={form.notes} onChange={set('notes')} />
        </FormSection>

        {error && <div className="form-note bad">{error}</div>}

        <ModalActions>
          <button type="button" className="btn btn-ghost" onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? <span className="spinner" /> : isNew ? t('holdings.register') : t('common.saveChanges')}
          </button>
        </ModalActions>
      </form>
    </Modal>
  )
}

// Bulk upload: pick a file, preview every row, then import the valid ones.
// Nothing is written until the operator has seen the preview and confirmed.
function ImportModal({ onClose, onDone }) {
  const { t, n } = useLang()
  const [file, setFile] = useState(null)
  const [preview, setPreview] = useState(null)
  const [result, setResult] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function run(commit) {
    if (!file) { setError(t('holdings.import.chooseFile')); return }
    setBusy(true)
    setError('')
    try {
      const data = await api.importFile(file, commit)
      if (commit) setResult(data)
      else setPreview(data)
    } catch (err) {
      setError(err?.detail || t('common.requestFailed'))
    } finally {
      setBusy(false)
    }
  }

  const summary = (result || preview)?.summary
  const rows = (result || preview)?.rows || []
  const bad = rows.filter((r) => r.status === 'error')

  return (
    <Modal title={t('holdings.import.title')} subtitle={t('holdings.import.subtitle')} onClose={onClose} width={760}>
      {!result && (
        <>
          <div className="row gap-8 wrap" style={{ alignItems: 'center' }}>
            <input type="file" accept=".xlsx,.csv" disabled={busy}
              aria-label={t('holdings.import.file')}
              onChange={(e) => { setFile(e.target.files?.[0] || null); setPreview(null); setError('') }} />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => api.importTemplate()}>
              <IconDownload size={14} /> {t('holdings.import.template')}
            </button>
          </div>
          <div className="tiny muted-3 mt-8">{t('holdings.import.columns')}</div>
        </>
      )}

      {error && <div className="app-banner error mt-16" role="alert">{error}</div>}

      {summary && (
        <div className="row gap-8 wrap mt-16">
          <span className="badge badge-muted">{t('holdings.import.total', { count: n(summary.total) })}</span>
          <span className="badge badge-ok">{t('holdings.import.valid', { count: n(summary.valid) })}</span>
          {summary.invalid > 0 && <span className="badge badge-danger">{t('holdings.import.invalid', { count: n(summary.invalid) })}</span>}
          {result
            ? <span className="badge badge-info">{t('holdings.import.done', { created: n(summary.created), updated: n(summary.updated) })}</span>
            : <span className="badge badge-info">{t('holdings.import.plan', { create: n(summary.toCreate), update: n(summary.toUpdate) })}</span>}
        </div>
      )}

      {rows.length > 0 && (
        <div className="table-wrap mt-16" style={{ maxHeight: 320, overflow: 'auto' }}>
          <table className="data">
            <thead>
              <tr>
                <th>{t('holdings.import.col.row')}</th>
                <th>{t('holdings.col.holdingNo')}</th>
                <th>{t('holdings.col.owner')}</th>
                <th>{t('holdings.col.ward')}</th>
                <th>{t('holdings.import.col.result')}</th>
              </tr>
            </thead>
            <tbody>
              {(bad.length ? [...bad, ...rows.filter((r) => r.status !== 'error')] : rows).map((r) => (
                <tr key={r.row}>
                  <td className="mono">{n(r.row)}</td>
                  <td className="mono">{r.holdingNo || '—'}</td>
                  <td>{r.name || '—'}</td>
                  <td className="mono">{r.ward || '—'}</td>
                  <td className="small">
                    {r.status === 'error'
                      ? <span style={{ color: 'var(--danger)' }}>{r.errors.join(' ')}</span>
                      : <>
                          <span className={`badge ${r.action === 'update' ? 'badge-info' : 'badge-ok'}`}>
                            {t(`holdings.import.action.${r.action}`)}
                          </span>
                          {r.warnings.length > 0 && <div className="tiny muted-3">{r.warnings.join(' ')}</div>}
                        </>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <ModalActions>
        {result ? (
          <button type="button" className="btn btn-primary" onClick={onDone}>{t('holdings.import.close')}</button>
        ) : (
          <>
            <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
            {!preview ? (
              <button type="button" className="btn btn-primary" onClick={() => run(false)} disabled={busy || !file}>
                {busy ? <span className="spinner" /> : t('holdings.import.check')}
              </button>
            ) : (
              <button type="button" className="btn btn-primary" onClick={() => run(true)}
                disabled={busy || !preview.summary.valid}>
                {busy ? <span className="spinner" /> : t('holdings.import.confirm', { count: n(preview.summary.valid) })}
              </button>
            )}
          </>
        )}
      </ModalActions>
    </Modal>
  )
}
