// Route planning — the supervisor's side of the daily round.
//
// Two records answer two different questions, and this screen edits both:
//
//   routes      — WHICH holdings make up a round, in walking order. A route is
//                 tied to a place, so it can be handed to whoever is on shift
//                 without rewriting the round itself.
//   assignments — WHO walks which rounds. A collector may hold several.
//
// Four rules the screen must never bend:
//
//   1. a holding sits on exactly one route,
//   2. only a verified holding may be planned (no confirmed location means
//      nobody can be sent to it),
//   3. every stop on a route sits in that route's ward, and
//   4. no work is ever handed to a collector who is off route.
//
// The first three are now the server's: `POST /routes/<id>/stops/` validates the
// whole proposed walk and names the holding it refused, so a list rendered a
// moment ago cannot write a plan that breaks them. The picker still filters by
// them, to keep a planner from being told "no" for something it could have
// hidden. Rule 4 has no server counterpart and stays here.
import { useState, useMemo, useEffect, useCallback, useRef } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { PageHeader, StatCard, Section, EmptyState, Status } from '../components/ui.jsx'
import { Modal, Field, ModalActions } from '../components/Modal.jsx'
import { ExportMenu } from '../components/ExportMenu.jsx'
import {
  IconRoute, IconHome, IconAlert, IconCheck, IconPlus, IconTrash,
  IconSearch, IconShield, IconEdit, IconUsers, IconArrow,
} from '../components/Icons.jsx'
import { useData } from '../context/DataContext.jsx'
import { useAuth } from '../context/AuthContext.jsx'
import { myWardIds } from '../utils/agencies.js'
import { SearchSelect } from '../components/SearchSelect.jsx'
import { sortWards } from './Holdings.jsx'
import { useLang } from '../i18n/index.jsx'
import {
  assignmentFor, routesForCollector, collectorForRoute, isRoutable, orderStops,
} from '../utils/collection.js'

const DEFAULT_WINDOW = '06:00–09:30'
// 06:00–09:30 — an en dash is what the seed uses, but a typed hyphen is accepted.
const WINDOW_RE = /^(\d{1,2}):(\d{2})\s*[–—-]\s*(\d{1,2}):(\d{2})$/
const PREVIEW = 6
const NO_GAPS = { routable: [], unverified: [], total: 0 }

const isActive = (r) => r && r.active !== false

// Weekdays as the server sends them: Monday = 0 … Sunday = 6. Shown in the
// Bangladesh week order, Saturday first.
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6]
const WEEK_ORDER = [5, 6, 0, 1, 2, 3, 4]
const daysOf = (r) => (Array.isArray(r?.days) && r.days.length ? r.days : ALL_DAYS)
const pyWeekday = (date = new Date()) => (date.getDay() + 6) % 7
const runsToday = (r) => daysOf(r).includes(pyWeekday())
const minutesOf = (hhmm) => {
  const [h, m] = String(hhmm || '').split(':').map(Number)
  return Number.isFinite(h) ? h * 60 + (m || 0) : null
}

// "Sat–Thu", "Every day", or a list like "Sat, Mon, Wed".
function DaysText({ days }) {
  const { t } = useLang()
  const set = new Set(days)
  if (set.size === 7) return t('routePlan.days.every')
  return WEEK_ORDER.filter((d) => set.has(d)).map((d) => t(`routePlan.day.${d}`)).join(', ')
}

// Seven toggles, Saturday first.
function DaysPicker({ value, onChange }) {
  const { t } = useLang()
  const set = new Set(value)
  return (
    <div className="seg" role="group" aria-label={t('routePlan.form.days')}>
      {WEEK_ORDER.map((d) => (
        <button key={d} type="button" className={set.has(d) ? 'on' : ''} aria-pressed={set.has(d)}
          onClick={() => {
            const next = new Set(set)
            if (next.has(d)) next.delete(d)
            else next.add(d)
            onChange([...next].sort())
          }}>
          {t(`routePlan.day.${d}`)}
        </button>
      ))}
    </div>
  )
}

//: Planning estimate of waste per household per day, in kg (about 4–5 people
//: at ~0.45 kg each). Used only to compare a route's load with its van.
const KG_PER_HOUSEHOLD = 2

// `window` is a read-only display string on the wire; writes send the two ends
// separately. The planner still types one range, so it is split on save.
const splitWindow = (text) => {
  const parts = WINDOW_RE.exec(String(text || '').trim())
  if (!parts) return null
  const pad = (v) => String(v).padStart(2, '0')
  return { windowStart: `${pad(parts[1])}:${parts[2]}`, windowEnd: `${pad(parts[3])}:${parts[4]}` }
}

// …and back, so the edit dialog reopens on exactly what was stored rather than
// on a display string it would have to re-parse.
const joinWindow = (route) => (
  route?.windowStart && route?.windowEnd
    ? `${route.windowStart}–${route.windowEnd}`
    : route?.window || DEFAULT_WINDOW
)

// A refused write names the holding or the route it refused, under `fields`.
// That is what a planner dragging thirty holdings needs; the top-level detail
// only says "Invalid input".
// How many families live behind a stop. The dictionary has no plural rules, so
// the two cases are two keys.
const familyLabel = (t, n, count) => (
  Number(count) === 1
    ? t('routePlan.editor.familyOne')
    : t('routePlan.editor.families', { count: n(count || 0) })
)

function message(error) {
  const named = error.fieldError('stops') || error.fieldError('routes')
  if (named) return named
  const [first] = Object.values(error.fields || {})
  const text = Array.isArray(first) ? first[0] : first
  return text || error.detail
}

export default function RoutePlan() {
  const {
    collectors, holdings, routes, assignments, wards: allWards = [], api, act, create, update, remove, ready,
    vans = [], dumpingPoints = [], agencies = [],
  } = useData()
  const { user } = useAuth()
  // New routes go only in the wards this account may work in; the server
  // refuses the rest, so the pickers do not offer them.
  const wards = useMemo(() => {
    const mine = myWardIds(user, allWards, agencies)
    return mine ? allWards.filter((w) => mine.includes(w.id)) : allWards
  }, [user, allWards, agencies])
  const { t, n } = useLang()
  // Arriving from Collectors → "Assign route": ?tab=crew&collector=<id> opens the
  // Assignments tab with that collector's card picked out and the route picker
  // open (unless they are off route — rule 4).
  const [search] = useSearchParams()
  const focusCollector = search.get('collector') || ''
  // …and a way back to Collectors, always shown. From a collector's details
  // panel it reopens that panel; otherwise it opens the list.
  const from = search.get('from')
  // `from=route-plan` lets Collectors' own back button return to Assignments.
  const backTo = from === 'collector-details' && focusCollector
    ? `/app/collectors?open=${encodeURIComponent(focusCollector)}&from=route-plan`
    : '/app/collectors?from=route-plan'
  const navigate = useNavigate()

  const [tab, setTab] = useState(search.get('tab') === 'crew' || focusCollector ? 'crew' : 'routes')
  const [picked, setPicked] = useState(null)   // selected route id
  const [statusFilter, setStatusFilter] = useState('')  // '', 'active' or 'inactive'
  const [form, setForm] = useState(null)       // { route } — null route means "create"
  const [picking, setPicking] = useState(false)
  const [attachTo, setAttachTo] = useState(null) // collector id awaiting a route
  const [assigning, setAssigning] = useState(null) // route id awaiting a collector
  const [listFilter, setListFilter] = useState('') // '' | 'unassigned' | 'empty'
  const opened = useRef(false)
  useEffect(() => {
    if (opened.current || !focusCollector) return
    const c = collectors.find((x) => x.id === focusCollector)
    if (!c) return
    opened.current = true
    if (c.status !== 'off_route') setAttachTo(c.id)
  }, [collectors, focusCollector])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [unplanned, setUnplanned] = useState(NO_GAPS)
  const [health, setHealth] = useState({})       // routeId -> planning figures
  const [notice, setNotice] = useState(null)     // a success line after a bulk action
  const [fromRoads, setFromRoads] = useState(false)

  // A stop is a building, so the planner works in holdings throughout: the
  // ids in `route.stops`, the picker's candidates and the coverage figures are
  // all buildings. A collector walks to an address once and empties every flat
  // in it, which is what a round is.
  const byId = useMemo(() => new Map(holdings.map((h) => [h.id, h])), [holdings])
  const plannedCount = holdings.length - unplanned.total

  // The coverage gap is a server aggregate now: "on no route" is a join the
  // browser can only guess at once the household list is paginated.
  const loadGaps = useCallback(async () => {
    const res = await act(api.holdings.unplanned())
    if (res.ok) setUnplanned(res.data)
  }, [act, api])

  // Distance, time, households and last-7-days collection per route (server).
  // A failure here only hides the figures; it must never block planning.
  const loadHealth = useCallback(async () => {
    try {
      const res = await act(api.routes.health({ days: 7 }))
      if (res?.ok) setHealth(res.data || {})
    } catch { /* figures are optional */ }
  }, [act, api])

  useEffect(() => { if (ready) { loadGaps(); loadHealth() } }, [ready, loadGaps, loadHealth])

  // Keep the selection pointing at a route that still exists — a deleted route
  // would otherwise leave the editor rendering a ghost.
  useEffect(() => {
    if (!routes.some((r) => r.id === picked)) setPicked(routes[0]?.id || null)
  }, [routes, picked])

  const route = routes.find((r) => r.id === picked) || null

  // ---- writes ---------------------------------------------------------------
  // Every write funnels through these two: one busy flag stops a double submit,
  // and a refusal surfaces in the note above instead of failing silently.
  const finish = useCallback(async (res) => {
    setBusy(false)
    if (!res.ok) setError(message(res.error))
    else { setError(null); await Promise.all([loadGaps(), loadHealth()]) }
    return res
  }, [loadGaps, loadHealth])

  const run = useCallback(async (promise, refresh = ['routes']) => {
    if (busy) return null
    setBusy(true)
    return finish(await act(promise, { refresh }))
  }, [busy, act, finish])

  // create / update / remove already return the `{ ok, data, error }` envelope.
  const runWrite = useCallback(async (fn) => {
    if (busy) return null
    setBusy(true)
    return finish(await fn())
  }, [busy, finish])

  // ---- route writes ---------------------------------------------------------
  // One call replaces the whole ordered list, so a reorder is atomic — patching
  // `stops` field-wise could leave a half-applied walk behind.
  const writeStops = (target, stops) => run(api.routes.setStops(target.id, stops))

  async function saveRoute({ id, name, ward, win, collector, days }) {
    const period = splitWindow(win)
    const existing = routes.find((r) => r.id === id)
    if (existing) {
      // The ward is only editable while the round is empty, so stops can never
      // be stranded outside their route's ward.
      const patch = { name, ...period, days }
      if (!existing.stops.length) patch.ward = ward
      const res = await runWrite(() => update('routes', id, patch))
      return res?.ok === true
    }
    const res = await runWrite(() => create('routes', { name, ward, ...period, days, stops: [], active: true }))
    if (res?.ok) {
      setPicked(res.data.id)
      // One flow: the route, who walks it, then its stops.
      const who = collectors.find((c) => c.id === collector)
      if (who) await attachRoute(who, res.data.id, { fresh: true })
      setPicking(true)
    }
    return res?.ok === true
  }

  async function deleteRoute(target) {
    const ok = window.confirm(t('routePlan.editor.deleteConfirm', {
      route: target.name, count: n(target.stops.length),
    }))
    if (!ok) return
    // The delete cascades server-side: the route is dropped from whoever held it
    // and its stops go back to the unplanned list. DataContext refetches both.
    const res = await runWrite(() => remove('routes', target.id))
    if (res?.ok) setPicked(null)
  }

  // The single gate every add passes through — bulk, ticked or one at a time.
  // Filtering here only spares the planner a refusal it could not have foreseen;
  // the server re-checks every rule before it writes.
  function addStops(target, ids) {
    if (!target) return
    const onRoute = new Set(target.stops)
    const next = []
    for (const id of ids) {
      const h = byId.get(id)
      if (!h) continue
      if (!isRoutable(h)) continue          // rule 2 — unverified is never planned
      if (onRoute.has(id) || next.includes(id)) continue
      if (h.ward !== target.ward) continue  // rule 3 — a round stays in its ward
      next.push(id)
    }
    if (!next.length) return
    // A single holding goes through add-stop, which also lifts it off whatever
    // route it was on; a batch replaces the walking order in one write.
    if (next.length === 1) run(api.routes.addStop(target.id, next[0]))
    else writeStops(target, [...target.stops, ...next])
  }

  const dropStop = (target, id) => run(api.routes.removeStop(target.id, id))

  // Reorder by id, not by row index: a stop whose household record has since
  // vanished still holds its place in the stored order.
  function move(target, id, delta) {
    const next = [...target.stops]
    const index = next.indexOf(id)
    if (index < 0) return
    const to = index + delta
    if (to < 0 || to >= next.length) return
    ;[next[index], next[to]] = [next[to], next[index]]
    writeStops(target, next)
  }

  // Holding order is the fallback the seed uses; offered as a one-click tidy-up
  // for a round that was built by ticking boxes out of order.
  function sortStops(target) {
    const known = target.stops.map((id) => byId.get(id)).filter(Boolean)
    const missing = target.stops.filter((id) => !byId.has(id))
    writeStops(target, [...orderStops(known).map((h) => h.id), ...missing])
  }

  // Shortest walk from the buildings' GPS pins (server-side); unpinned stops go last.
  const optimiseStops = (target) => run(api.routes.optimise(target.id))

  async function makeFromRoads(values) {
    const res = await run(api.routes.fromRoads(values), ['routes'])
    if (res?.ok) {
      const { created = [], extended = [], holdings: placed = 0 } = res.data || {}
      setNotice(t('routePlan.fromRoads.done', {
        created: n(created.length), extended: n(extended.length), holdings: n(placed),
      }))
      if (created[0]) setPicked(created[0])
      setFromRoads(false)
    }
  }

  // Leaves one round and joins another in a single call, so a holding is never
  // briefly on two routes or on none — add-stop moves it server-side.
  function moveStop(from, id, toId) {
    const to = routes.find((r) => r.id === toId)
    const h = byId.get(id)
    if (!to || !h || to.id === from.id) return
    if (h.ward !== to.ward) return
    run(api.routes.addStop(to.id, id))
  }

  // ---- assignment writes ----------------------------------------------------
  async function attachRoute(collector, routeId, { fresh = false } = {}) {
    if (!collector || collector.status === 'off_route') return // rule 4
    if (!fresh && !routes.some((r) => r.id === routeId)) return

    const holder = collectorForRoute(routeId, assignments)
    if (holder === collector.id) return
    if (holder) {
      // At most one collector per route: moving it is the only way to hand a
      // held round over, and the planner has to say so out loud. The server
      // performs the hand-over itself, so nothing has to be detached first.
      const from = collectors.find((c) => c.id === holder)
      const named = routes.find((r) => r.id === routeId)
      const ok = window.confirm(t('routePlan.attach.moveConfirm', {
        route: named?.name || routeId, from: from?.name || holder, to: collector.name,
      }))
      if (!ok) return
    }

    const mine = assignmentFor(collector.id, assignments)
    if (mine) await run(api.assignments.setRoutes(mine.id, [...(mine.routes || []), routeId]), ['assignments', 'routes'])
    else await runWrite(() => create('assignments', { collector: collector.id, routes: [routeId], active: true }))
  }

  // Detaching the last route removes the record — an assignment holding nothing
  // says nothing, and leaving one behind would read as "assigned, no work".
  function detachRoute(collectorId, routeId) {
    const plan = assignmentFor(collectorId, assignments)
    if (!plan) return
    const rest = (plan.routes || []).filter((id) => id !== routeId)
    if (rest.length) run(api.assignments.setRoutes(plan.id, rest), ['assignments'])
    else runWrite(() => remove('assignments', plan.id))
  }

  const heldCount = assignments.filter((a) => a.active !== false).length

  // What a route needs attention for. Each is also a list filter.
  const holderOf = (r) => collectors.find((c) => c.id === collectorForRoute(r.id, assignments)) || null
  // The van is the one its collector drives; the dumping point is that van's,
  // or else the one serving the route's ward.
  const crewOf = (r) => {
    const holder = holderOf(r)
    const van = holder
      ? vans.find((v) => v.driver === holder.id) || vans.find((v) => v.id === holder.vanId) || null
      : null
    const dump = dumpingPoints.find((d) => d.id === van?.dumpingPoint)
      || dumpingPoints.find((d) => d.active !== false && (d.wards || []).includes(r.ward)) || null
    const load = (health[r.id]?.households || 0) * KG_PER_HOUSEHOLD
    return { holder, van, dump, load }
  }
  const WARN = {
    unassigned: (r) => isActive(r) && !collectorForRoute(r.id, assignments),
    empty: (r) => !r.stops.length,
    inactiveCollector: (r) => isActive(r) && holderOf(r)?.active === false,
    inactiveAssigned: (r) => !isActive(r) && Boolean(collectorForRoute(r.id, assignments)),
    inactiveStops: (r) => isActive(r) && (health[r.id]?.inactiveStops || 0) > 0,
    tooLong: (r) => isActive(r) && tooLong(health[r.id]),
    notCheckedIn: (r) => {
      const holder = holderOf(r)
      if (!isActive(r) || !holder || !r.stops.length || !runsToday(r)) return false
      const now = new Date()
      const start = minutesOf(r.windowStart)
      return start != null && now.getHours() * 60 + now.getMinutes() >= start && holder.attendance !== 'checked_in'
    },
    noVan: (r) => isActive(r) && Boolean(holderOf(r)) && r.stops.length > 0 && !crewOf(r).van,
    vanNotActive: (r) => isActive(r) && Boolean(crewOf(r).van) && crewOf(r).van.status !== 'active',
    overCapacity: (r) => isActive(r) && Boolean(crewOf(r).van?.capacity) && crewOf(r).load > crewOf(r).van.capacity,
  }
  const warnCount = (key) => routes.filter(WARN[key]).length

  return (
    <div className="fade-in">
      <PageHeader
        title={t('routePlan.title')}
        subtitle={t('routePlan.subtitle')}
        actions={(
          <div className="row gap-8 wrap">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate(backTo)}>
              <IconArrow size={14} style={{ transform: 'rotate(180deg)' }} /> {t('routePlan.backToCollectors')}
            </button>
            {busy && <span className="spinner spinner-dark" />}
            <div className="seg">
              <button type="button" className={tab === 'routes' ? 'on' : ''} onClick={() => setTab('routes')}>
                {t('routePlan.tab.routes')} ({n(routes.length)})
              </button>
              <button type="button" className={tab === 'crew' ? 'on' : ''} onClick={() => setTab('crew')}>
                {t('routePlan.tab.assignments')} ({n(heldCount)})
              </button>
              <button type="button" className={tab === 'perf' ? 'on' : ''} onClick={() => setTab('perf')}>
                {t('routePlan.tab.performance')}
              </button>
            </div>
          </div>
        )}
      />

      {error && (
        <div className="form-note bad" style={{ marginBottom: 16 }}>
          <IconAlert size={15} />
          <span className="grow">{error}</span>
          <button className="icon-btn" onClick={() => setError(null)} aria-label={t('common.close')}>✕</button>
        </div>
      )}

      <div className="stat-grid stat-compact" style={{ marginBottom: 20 }}>
        <StatCard icon={<IconRoute size={18} />} label={t('routePlan.stat.routes')}
          value={n(routes.length)} sub={t('routePlan.stat.routesSub')} />
        <StatCard icon={<IconCheck size={18} />} tone="ok" label={t('routePlan.stat.planned')}
          value={n(plannedCount)} sub={t('routePlan.stat.plannedSub')}
          progress={holdings.length ? (plannedCount / holdings.length) * 100 : 0} />
        <StatCard icon={<IconHome size={18} />} tone="warn" label={t('routePlan.stat.unplanned')}
          value={n(unplanned.total)} sub={t('routePlan.stat.unplannedSub')} />
        <StatCard icon={<IconShield size={18} />} tone="danger" label={t('routePlan.stat.unverified')}
          value={n(unplanned.unverified.length)} sub={t('routePlan.stat.unverifiedSub')} />
      </div>

      {notice && (
        <div className="form-note ok" style={{ marginBottom: 16 }}>
          <IconCheck size={15} />
          <span className="grow">{notice}</span>
          <button className="icon-btn" onClick={() => setNotice(null)} aria-label={t('common.close')}>✕</button>
        </div>
      )}

      <TodoStrip
        counts={Object.fromEntries(Object.keys(WARN).map((k) => [k, warnCount(k)]))}
        notOnRoute={unplanned.routable.length}
        filter={listFilter}
        onFilter={(f) => { setTab('routes'); setListFilter((now) => (now === f ? '' : f)) }}
      />

      <CoverageGap unplanned={unplanned} />

      {tab === 'routes' ? (
        <>
          <RouteList
            routes={(WARN[listFilter] ? routes.filter(WARN[listFilter]) : routes)
              .filter((r) => !statusFilter || (statusFilter === 'active') === isActive(r))}
            health={health}
            crewOf={crewOf}
            notCheckedIn={WARN.notCheckedIn}
            onFromRoads={() => setFromRoads(true)}
            statusFilter={statusFilter}
            onStatusFilter={setStatusFilter}
            statusCounts={{
              all: routes.length,
              active: routes.filter(isActive).length,
              inactive: routes.filter((r) => !isActive(r)).length,
            }}
            filter={listFilter}
            onClearFilter={() => setListFilter('')}
            assignments={assignments}
            collectors={collectors}
            picked={picked}
            onPick={setPicked}
            onNew={() => setForm({ route: null })}
            onAssign={(id) => { setPicked(id); setAssigning(id) }}
            onToggleActive={(r) => {
              if (!window.confirm(t(isActive(r) ? 'common.confirmMakeInactive' : 'common.confirmMakeActive', { name: r.name }))) return
              runWrite(() => update('routes', r.id, { active: !isActive(r) }))
            }}
          />

          <div className="mt-16">
            {!route ? (
              <Section title={t('routePlan.editor.title')}>
                <EmptyState><IconRoute size={28} /><div className="mt-8">{t('routePlan.routes.select')}</div></EmptyState>
              </Section>
            ) : (
              <RouteEditor
                route={route}
                busy={busy}
                collector={collectors.find((c) => c.id === collectorForRoute(route.id, assignments)) || null}
                rows={route.stops.map((id) => byId.get(id) || { id, missing: true })}
                siblings={routes.filter((r) => r.id !== route.id && r.ward === route.ward)}
                onAdd={() => setPicking(true)}
                onEdit={() => setForm({ route })}
                onDelete={() => deleteRoute(route)}
                onSort={() => sortStops(route)}
                onOptimise={() => optimiseStops(route)}
                health={health[route.id]}
                crew={crewOf(route)}
                onMove={(id, delta) => move(route, id, delta)}
                onRemove={(id) => dropStop(route, id)}
                onMoveTo={(id, toId) => moveStop(route, id, toId)}
                onAssign={() => setAssigning(route.id)}
              />
            )}
          </div>
        </>
      ) : tab === 'perf' ? (
        <PerformanceTab api={api} act={act} />
      ) : (
        <AssignmentBoard
          collectors={collectors}
          routes={routes}
          assignments={assignments}
          health={health}
          busy={busy}
          onAttach={setAttachTo}
          onDetach={detachRoute}
          focus={focusCollector}
        />
      )}

      {form && (
        <RouteForm
          route={form.route}
          wards={wards}
          allWards={allWards}
          collectors={collectors}
          routes={routes}
          assignments={assignments}
          busy={busy}
          onSave={async (values) => { if (await saveRoute(values)) setForm(null) }}
          onClose={() => setForm(null)}
        />
      )}

      {fromRoads && (
        <FromRoadsForm
          wards={wards}
          unplanned={unplanned}
          routes={routes}
          busy={busy}
          onSave={makeFromRoads}
          onClose={() => setFromRoads(false)}
        />
      )}

      {picking && route && (
        <StopPicker
          route={route}
          unplanned={unplanned}
          busy={busy}
          onAdd={(ids) => addStops(route, ids)}
          onClose={() => setPicking(false)}
        />
      )}

      {assigning && routes.find((r) => r.id === assigning) && (
        <AssignCollector
          route={routes.find((r) => r.id === assigning)}
          collectors={collectors}
          routes={routes}
          assignments={assignments}
          busy={busy}
          onPick={async (collectorId) => {
            await attachRoute(collectors.find((c) => c.id === collectorId), assigning)
            setAssigning(null)
          }}
          onRemove={(holderId) => {
            const target = routes.find((r) => r.id === assigning)
            const holder = collectors.find((c) => c.id === holderId)
            if (!window.confirm(t('routePlan.assignC.removeConfirm', { route: target?.name || assigning, name: holder?.name || holderId }))) return
            detachRoute(holderId, assigning)
            setAssigning(null)
          }}
          onClose={() => setAssigning(null)}
        />
      )}

      {attachTo && (
        <AttachRoute
          collector={collectors.find((c) => c.id === attachTo)}
          routes={routes}
          assignments={assignments}
          collectors={collectors}
          busy={busy}
          onPick={(routeId) => attachRoute(collectors.find((c) => c.id === attachTo), routeId)}
          onClose={() => setAttachTo(null)}
          onBack={() => navigate(backTo)}
        />
      )}
    </div>
  )
}

// ---- to-do strip ------------------------------------------------------------
// What still needs doing before every holding has a collector: routes nobody
// walks, routes with no stops, and verified holdings on no route. The first two
// filter the route list; the third opens the Holdings list on exactly those.
function TodoStrip({ counts, notOnRoute, filter, onFilter }) {
  const { t, n } = useLang()
  const { unassigned, empty } = counts
  const anything = Object.values(counts).some(Boolean) || notOnRoute
  if (!anything) {
    return (
      <div className="form-note ok" style={{ marginBottom: 16 }}>
        <IconCheck size={15} /><span className="grow">{t('routePlan.todo.allDone')}</span>
      </div>
    )
  }
  const chip = (on, tone, label, onClick) => (
    <button type="button" className={`btn btn-sm ${on ? 'btn-primary' : 'btn-ghost'}`} onClick={onClick}
      style={on ? undefined : { borderColor: `var(--${tone})` }}>
      {label}
    </button>
  )
  return (
    <div className="form-note info row gap-8 wrap" style={{ marginBottom: 16 }}>
      <IconAlert size={15} />
      <span style={{ fontWeight: 600 }}>{t('routePlan.todo.title')}</span>
      {unassigned > 0 && chip(filter === 'unassigned', 'warn', t('routePlan.todo.unassigned', { count: n(unassigned) }), () => onFilter('unassigned'))}
      {empty > 0 && chip(filter === 'empty', 'warn', t('routePlan.todo.empty', { count: n(empty) }), () => onFilter('empty'))}
      {['notCheckedIn', 'inactiveCollector', 'inactiveAssigned', 'inactiveStops', 'tooLong', 'noVan', 'vanNotActive', 'overCapacity'].map((key) => counts[key] > 0 && (
        <span key={key}>
          {chip(filter === key, 'danger', t(`routePlan.todo.${key}`, { count: n(counts[key]) }), () => onFilter(key))}
        </span>
      ))}
      {notOnRoute > 0 && (
        <Link className="btn btn-sm btn-ghost" to="/app/holdings?route=none" style={{ borderColor: 'var(--danger)' }}>
          {t('routePlan.todo.notOnRoute', { count: n(notOnRoute) })}
        </Link>
      )}
    </div>
  )
}

// ---- coverage --------------------------------------------------------------
// The planner's to-do list: what is on no route, split by whether it *can* be
// planned. Two very different follow-ups, so they never share a single number.
function CoverageGap({ unplanned }) {
  const { t, n, digits, wardName } = useLang()

  if (unplanned.total === 0) {
    return (
      <div className="form-note ok" style={{ marginBottom: 20 }}>
        <IconCheck size={15} />
        <span className="grow">{t('routePlan.coverage.allPlanned')}</span>
      </div>
    )
  }

  const list = (homes, title, tone) => (
    <div style={{ flex: '1 1 260px', minWidth: 240 }}>
      <div className="tiny" style={{ fontWeight: 700, marginBottom: 6 }}>
        <span className={`badge badge-${tone}`}><span className="dot" />{title}</span>
      </div>
      {homes.slice(0, PREVIEW).map((h) => (
        <div key={h.id} className="tiny muted" style={{ padding: '3px 0' }}>
          {t('routePlan.col.holding')} {digits(h.holdingNo)} · {h.ownerName} · {h.road} · {wardName(h.ward)}
        </div>
      ))}
      {homes.length > PREVIEW && (
        <div className="tiny muted-3 mt-4">{t('routePlan.coverage.more', { count: n(homes.length - PREVIEW) })}</div>
      )}
    </div>
  )

  return (
    <div style={{ marginBottom: 20 }}>
      <Section title={t('routePlan.coverage.title')}>
        <div className="form-note info" style={{ marginBottom: 14 }}>
          <IconAlert size={15} />
          <span className="grow">{t('routePlan.coverage.summary', { count: n(unplanned.total) })}</span>
        </div>
        <div className="row gap-8 wrap" style={{ marginBottom: 14 }}>
          <span className="badge badge-ok"><span className="dot" />{t('routePlan.coverage.ready', { count: n(unplanned.routable.length) })}</span>
          <span className="badge badge-danger"><span className="dot" />{t('routePlan.coverage.needVerify', { count: n(unplanned.unverified.length) })}</span>
        </div>
        <div className="row gap-16 wrap" style={{ alignItems: 'flex-start' }}>
          {unplanned.routable.length > 0 && list(unplanned.routable, t('routePlan.coverage.readyTitle'), 'ok')}
          {unplanned.unverified.length > 0 && list(unplanned.unverified, t('routePlan.coverage.needVerifyTitle'), 'danger')}
        </div>
      </Section>
    </div>
  )
}

// ---- route list ------------------------------------------------------------
function RouteList({
  routes, assignments, collectors, picked, onPick, onNew, onAssign, onToggleActive, filter, onClearFilter,
  statusFilter = '', onStatusFilter, statusCounts, health = {}, crewOf, notCheckedIn, onFromRoads,
}) {
  const { t, n, digits, wardName } = useLang()

  return (
    <Section
      title={t('routePlan.routes.title')}
      actions={(
        <div className="row gap-12 wrap">
          {statusCounts && (
            <div className="seg">
              {[
                ['', `${t('routePlan.filter.all')} (${n(statusCounts.all)})`],
                ['active', `${t('routePlan.filter.active')} (${n(statusCounts.active)})`],
                ['inactive', `${t('routePlan.filter.inactive')} (${n(statusCounts.inactive)})`],
              ].map(([k, l]) => (
                <button key={k || 'all'} type="button" className={statusFilter === k ? 'on' : ''}
                  onClick={() => onStatusFilter(k)}>{l}</button>
              ))}
            </div>
          )}
          {filter
            ? (
              <button type="button" className="btn btn-ghost btn-sm" onClick={onClearFilter}>
                {t(`routePlan.todo.showing.${filter}`)} · {t('routePlan.todo.showAll')}
              </button>
            )
            : <span className="tiny muted-3">{t('routePlan.routes.hint')}</span>}
          {onFromRoads && (
            <button className="btn btn-ghost btn-sm" onClick={onFromRoads}>
              <IconRoute size={14} /> {t('routePlan.fromRoads.button')}
            </button>
          )}
          <button className="btn btn-primary btn-sm" onClick={onNew}>
            <IconPlus size={14} /> {t('routePlan.routes.new')}
          </button>
        </div>
      )}
    >
      {routes.length === 0 ? (
        <EmptyState><IconRoute size={26} /><div className="mt-8">{t('routePlan.routes.none')}</div></EmptyState>
      ) : (
        <div className="row gap-8 wrap" style={{ alignItems: 'stretch' }}>
          {routes.map((r) => {
            const held = collectorForRoute(r.id, assignments)
            const who = collectors.find((c) => c.id === held)
            const on = r.id === picked
            return (
              <button
                key={r.id}
                type="button"
                onClick={() => onPick(r.id)}
                aria-pressed={on}
                style={{
                  textAlign: 'start',
                  minWidth: 210,
                  padding: '10px 13px',
                  borderRadius: 10,
                  cursor: 'pointer',
                  background: on ? 'var(--brand-050, var(--surface-2))' : 'var(--surface)',
                  border: `1px solid ${on ? 'var(--brand)' : 'var(--border)'}`,
                }}
              >
                <div style={{ fontWeight: 600, fontSize: 13.5 }}>{r.name}</div>
                <div className="tiny muted-3 mt-4">
                  {wardName(r.ward)} · {digits(r.window || '')} · <DaysText days={daysOf(r)} />
                </div>
                <div className="row gap-8 wrap mt-8">
                  {/* One click flips the round between active and inactive. Not a
                      nested <button>: the card itself is one. */}
                  <span
                    role="button"
                    tabIndex={0}
                    aria-pressed={isActive(r)}
                    className={`badge ${isActive(r) ? 'badge-ok' : 'badge-muted'}`}
                    style={{ cursor: 'pointer' }}
                    title={t(isActive(r) ? 'routePlan.routes.makeInactive' : 'routePlan.routes.makeActive')}
                    onClick={(e) => { e.stopPropagation(); onToggleActive(r) }}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onToggleActive(r) } }}
                  >
                    <span className="dot" />{t(isActive(r) ? 'status.active' : 'status.inactive')}
                  </span>
                  <span className="badge badge-info"><span className="dot" />{t('routePlan.routes.stops', { count: n(r.stops.length) })}</span>
                  {who
                    ? <span className="badge badge-ok"><span className="dot" />{who.name}</span>
                    : (
                      // Not a nested <button>: the card itself is one.
                      <span
                        role="button"
                        tabIndex={0}
                        className="badge badge-warn"
                        style={{ cursor: 'pointer' }}
                        title={t('routePlan.routes.assignNow')}
                        onClick={(e) => { e.stopPropagation(); onAssign(r.id) }}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onAssign(r.id) } }}
                      >
                        <span className="dot" />{t('routePlan.routes.unassigned')} · {t('routePlan.routes.assignNow')}
                      </span>
                    )}
                </div>
                {notCheckedIn && notCheckedIn(r) && (
                  <div className="mt-8">
                    {/* Not a nested <button>: the card itself is one. */}
                    <span role="button" tabIndex={0} className="badge badge-danger" style={{ cursor: 'pointer' }}
                      title={t('routePlan.cover.hint')}
                      onClick={(e) => { e.stopPropagation(); onAssign(r.id) }}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onAssign(r.id) } }}>
                      <span className="dot" />{t('routePlan.cover.notCheckedIn')} · {t('routePlan.cover.assignOther')}
                    </span>
                  </div>
                )}
                <HealthLine figures={health[r.id]} />
                {crewOf && <CrewLine crew={crewOf(r)} route={r} />}
              </button>
            )
          })}
        </div>
      )}
    </Section>
  )
}

// ---- route form ------------------------------------------------------------
// Create and edit share a dialog: the fields are the same three, and a rename
// is far more common than a fresh round.
function RouteForm({ route, wards: ownWards, allWards = [], collectors = [], routes = [], assignments = [], busy, onSave, onClose }) {
  // A route being edited keeps its own ward listed even if it is outside the list.
  const wards = route && !ownWards.some((w) => w.id === route.ward)
    ? [...ownWards, ...allWards.filter((w) => w.id === route.ward)]
    : ownWards
  const { t, n } = useLang()
  const [name, setName] = useState(route?.name || '')
  const [ward, setWard] = useState(route?.ward || wards[0]?.id || '')
  const [win, setWin] = useState(() => (route ? joinWindow(route) : DEFAULT_WINDOW))
  const [collector, setCollector] = useState('')
  const [days, setDays] = useState(() => daysOf(route))
  // On create only: who will walk it. Collectors of the chosen ward first; nobody off route.
  const choices = useMemo(() => {
    const able = collectors.filter((c) => c.active !== false && c.status !== 'off_route')
    const inWard = (c) => c.zone === ward || (c.wards || []).includes(ward)
    const label = (c) => {
      const held = routesForCollector(c.id, { routes, assignments }).length
      return `${c.name} · ${t('routePlan.assignC.routesHeld', { count: n(held) })}${inWard(c) ? '' : ` · ${t('routePlan.form.otherWard')}`}`
    }
    return [...able.filter(inWard), ...able.filter((c) => !inWard(c))].map((c) => ({ value: c.id, label: label(c) }))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collectors, routes, assignments, ward])

  const trimmed = win.trim()
  const windowOk = WINDOW_RE.test(trimmed)
  const nameOk = name.trim().length > 0
  const wardLocked = Boolean(route && route.stops.length)

  return (
    <Modal
      title={route ? t('routePlan.form.editTitle') : t('routePlan.form.createTitle')}
      subtitle={t('routePlan.form.subtitle')}
      onClose={onClose}
      width={520}
    >
      <Field
        label={t('routePlan.form.name')}
        hint={nameOk ? t('routePlan.form.nameHint') : t('routePlan.form.nameRequired')}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <div className="mt-16">
        <WardPicker
          wards={wards}
          hint={wardLocked ? t('routePlan.form.wardLocked') : undefined}
          value={ward}
          disabled={wardLocked}
          onChange={setWard}
        />
      </div>
      <div className="mt-16">
        <Field
          label={t('routePlan.form.window')}
          hint={windowOk ? t('routePlan.form.windowHint') : t('routePlan.form.windowInvalid')}
          value={win}
          onChange={(e) => setWin(e.target.value)}
          placeholder={DEFAULT_WINDOW}
        />
      </div>
      <div className="mt-16 field">
        <label>{t('routePlan.form.days')}</label>
        <DaysPicker value={days} onChange={setDays} />
        <div className="tiny muted-3 mt-4">
          {days.length ? t('routePlan.form.daysHint') : t('routePlan.form.daysRequired')}
        </div>
      </div>
      {!route && (
        <div className="mt-16">
          <Field
            as="select"
            label={t('routePlan.form.collector')}
            hint={t('routePlan.form.collectorHint')}
            value={collector}
            onChange={(e) => setCollector(e.target.value)}
            options={[{ value: '', label: t('routePlan.form.collectorLater') }, ...choices]}
          />
        </div>
      )}

      <ModalActions>
        <button type="button" className="btn btn-ghost" onClick={onClose}>{t('common.cancel')}</button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={!nameOk || !windowOk || !days.length || busy}
          onClick={() => onSave({ id: route?.id, name: name.trim(), ward, win: trimmed, days, collector: route ? '' : collector })}
        >
          {busy ? <span className="spinner" /> : route ? t('common.save') : t('routePlan.form.create')}
        </button>
      </ModalActions>
    </Modal>
  )
}

// ---- route editor ----------------------------------------------------------
function RouteEditor({
  route, collector, rows, siblings, busy, health, crew,
  onAdd, onEdit, onDelete, onSort, onOptimise, onMove, onRemove, onMoveTo, onAssign,
}) {
  const { t, n, digits, wardName, lang } = useLang()
  const shown = joinWindow(route)

  return (
    <Section
      title={`${t('routePlan.editor.title')} · ${route.name}`}
      actions={(
        <div className="row gap-8 wrap">
          <button className="btn btn-ghost btn-sm" onClick={onEdit}>
            <IconEdit size={14} /> {t('routePlan.editor.edit')}
          </button>
          <button className="btn btn-ghost btn-sm" onClick={onOptimise} disabled={busy || rows.length < 2}
            title={t('routePlan.editor.optimiseHint')}>
            <IconRoute size={14} /> {t('routePlan.editor.optimise')}
          </button>
          <button className="btn btn-ghost btn-sm" onClick={onSort} disabled={busy || rows.length < 2}>
            {t('routePlan.editor.sort')}
          </button>
          <button className="btn btn-ghost btn-sm" onClick={onDelete} disabled={busy}>
            <IconTrash size={14} /> {t('routePlan.editor.delete')}
          </button>
          <button className="btn btn-primary btn-sm" onClick={onAdd}>
            <IconPlus size={14} /> {t('routePlan.editor.addStops')}
          </button>
        </div>
      )}
    >
      <div className="row gap-24 wrap" style={{ alignItems: 'flex-start', marginBottom: 16 }}>
        <div>
          <div className="tiny muted-3">{t('routePlan.editor.routeLabel')}</div>
          <div className="mono" style={{ fontWeight: 600 }}>{route.id}</div>
        </div>
        <div>
          <div className="tiny muted-3">{t('routePlan.editor.wardLabel')}</div>
          <div style={{ fontWeight: 600, fontSize: 13 }}>{wardName(route.ward)}</div>
        </div>
        <div>
          <div className="tiny muted-3">{t('routePlan.editor.windowLabel')}</div>
          <div style={{ fontWeight: 600, fontSize: 13 }}>{digits(shown)}</div>
        </div>
        <div>
          <div className="tiny muted-3">{t('routePlan.form.days')}</div>
          <div style={{ fontWeight: 600, fontSize: 13 }}><DaysText days={daysOf(route)} /></div>
        </div>
        <div>
          <div className="tiny muted-3">{t('routePlan.editor.collectorLabel')}</div>
          <div className="row gap-8" style={{ fontWeight: 600, fontSize: 13 }}>
            {collector ? collector.name : <span style={{ color: 'var(--warn, #b45309)' }}>{t('routePlan.routes.unassigned')}</span>}
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onAssign}>
              <IconUsers size={14} /> {collector ? t('routePlan.editor.change') : t('routePlan.editor.assign')}
            </button>
          </div>
        </div>
        <div className="grow" />
        <span className="tiny muted-3">
          {t('routePlan.editor.summary', { count: n(rows.length), window: digits(shown) })}
        </span>
      </div>

      {health && health.stops > 0 && (
        <div className={`form-note ${tooLong(health) ? 'bad' : 'info'}`} style={{ marginBottom: 14 }}>
          <IconRoute size={15} />
          <span className="grow">
            {t('routePlan.health.walk', {
              km: digits((health.distanceM / 1000).toFixed(1)),
              minutes: n(health.estMinutes),
              window: n(health.windowMinutes),
            })}
            {tooLong(health) && ` ${t('routePlan.health.tooLongHint')}`}
            {health.unpinnedStops > 0 && ` ${t('routePlan.health.unpinned', { count: n(health.unpinnedStops) })}`}
          </span>
        </div>
      )}

      {crew && collector && (
        <div className="row gap-24 wrap" style={{ marginBottom: 14 }}>
          <div>
            <div className="tiny muted-3">{t('routePlan.crew.van')}</div>
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              {crew.van
                ? `${crew.van.plate || crew.van.id} · ${t(`fleet.type.${crew.van.type}`)} · ${t('routePlan.crew.capacity', { kg: n(crew.van.capacity || 0) })}`
                : <span style={{ color: 'var(--warn, #b45309)' }}>{t('routePlan.crew.noVan')}</span>}
            </div>
          </div>
          <div>
            <div className="tiny muted-3">{t('routePlan.crew.load')}</div>
            <div style={{ fontWeight: 600, fontSize: 13 }}>{t('routePlan.crew.kg', { kg: n(crew.load) })}</div>
          </div>
          <div>
            <div className="tiny muted-3">{t('routePlan.crew.dump')}</div>
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              {crew.dump ? (crew.dump.nameBn && lang === 'bn' ? crew.dump.nameBn : crew.dump.name) : '—'}
            </div>
          </div>
        </div>
      )}

      <div className="row between wrap gap-8" style={{ marginBottom: 8 }}>
        <h4 style={{ fontSize: 13.5 }}>{t('routePlan.editor.stops')}</h4>
        <span className="tiny muted-3">{t('routePlan.editor.orderHint')}</span>
      </div>

      {rows.length === 0 ? (
        <EmptyState><IconHome size={26} /><div className="mt-8">{t('routePlan.editor.noStops')}</div></EmptyState>
      ) : (
        <ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {rows.map((s, i) => (
            <li
              key={s.id}
              className="row gap-12 wrap"
              style={{ padding: '10px 0', borderTop: i ? '1px solid var(--border)' : undefined }}
            >
              <span
                className="mono center"
                style={{
                  width: 26, height: 26, lineHeight: '26px', borderRadius: '50%',
                  background: 'var(--surface-2)', border: '1px solid var(--border)', flex: '0 0 auto',
                }}
              >{n(i + 1)}</span>
              <div className="grow" style={{ minWidth: 180 }}>
                <div style={{ fontWeight: 600 }}>
                  {s.missing ? s.id : `${t('routePlan.col.holding')} ${digits(s.holdingNo)}`}
                </div>
                <div className="tiny muted-3">
                  {s.missing
                    ? t('routePlan.editor.missing')
                    : `${s.ownerName} · ${s.road} · ${wardName(s.ward)} · ${familyLabel(t, n, s.householdCount)}`}
                </div>
              </div>
              <div className="row gap-8 wrap">
                <select
                  className="select"
                  style={{ width: 'auto', minWidth: 150 }}
                  value=""
                  disabled={busy || siblings.length === 0}
                  onChange={(e) => e.target.value && onMoveTo(s.id, e.target.value)}
                  aria-label={t('routePlan.editor.moveTo')}
                >
                  <option value="">
                    {siblings.length ? t('routePlan.editor.moveTo') : t('routePlan.editor.moveToNone')}
                  </option>
                  {siblings.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                </select>
                <button className="icon-btn" onClick={() => onMove(s.id, -1)} disabled={busy || i === 0}
                  title={t('routePlan.editor.moveUp')} aria-label={t('routePlan.editor.moveUp')}>↑</button>
                <button className="icon-btn" onClick={() => onMove(s.id, 1)} disabled={busy || i === rows.length - 1}
                  title={t('routePlan.editor.moveDown')} aria-label={t('routePlan.editor.moveDown')}>↓</button>
                <button className="btn btn-ghost btn-sm" onClick={() => onRemove(s.id)} disabled={busy}
                  title={t('routePlan.editor.removeStop')}>
                  <IconTrash size={14} /> {t('common.delete')}
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}
    </Section>
  )
}

// ---- stop picker -----------------------------------------------------------
// Everything offered here is unplanned and in the route's ward. Unverified
// holdings stay visible but unusable — hiding them would leave the planner
// wondering why a holding they know exists is missing from the list.
function StopPicker({ route, unplanned, busy, onAdd, onClose }) {
  const { t, n, digits, wardName } = useLang()
  const [q, setQ] = useState('')
  const [ticked, setTicked] = useState(() => new Set())

  const inWard = (list) => list.filter((h) => h.ward === route.ward)
  const routable = useMemo(() => inWard(unplanned.routable), [unplanned, route.ward])
  const blocked = useMemo(() => inWard(unplanned.unverified), [unplanned, route.ward])

  const rows = useMemo(() => {
    const all = [...routable, ...blocked]
    if (!q) return all
    const needle = q.toLowerCase()
    return all.filter((h) => [h.holdingNo, h.ownerName, h.road, h.id]
      .some((v) => String(v || '').toLowerCase().includes(needle)))
  }, [routable, blocked, q])

  // "Every unplanned holding on this road" — the way a planner actually thinks
  // about filling a round out.
  const roads = useMemo(() => {
    const map = new Map()
    routable.forEach((h) => map.set(h.road, [...(map.get(h.road) || []), h.id]))
    return [...map.entries()]
  }, [routable])

  const toggle = (id) => setTicked((prev) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  const listedRoutable = rows.filter(isRoutable)
  const tickedHere = listedRoutable.filter((h) => ticked.has(h.id))

  // Only clear what was actually added. Clearing the whole set discarded ticks
  // for rows the current search had scrolled out of view.
  const commit = (ids) => {
    onAdd(ids)
    setTicked((prev) => new Set([...prev].filter((id) => !ids.includes(id))))
  }

  return (
    <Modal
      title={t('routePlan.picker.title', { route: route.name })}
      subtitle={t('routePlan.picker.subtitle', { ward: wardName(route.ward) })}
      onClose={onClose}
      width={660}
    >
      <div className="chip-input" style={{ marginBottom: 12 }}>
        <IconSearch size={16} />
        <input className="grow" placeholder={t('routePlan.picker.search')} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>

      {routable.length > 0 && (
        <div style={{ marginBottom: 14 }}>
          <div className="tiny muted-3" style={{ marginBottom: 6, fontWeight: 700 }}>{t('routePlan.picker.bulk')}</div>
          <div className="row gap-8 wrap">
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => commit(routable.map((h) => h.id))}>
              {t('routePlan.picker.bulkWard', { ward: wardName(route.ward), count: n(routable.length) })}
            </button>
            {roads.map(([road, ids]) => (
              <button key={road} className="btn btn-ghost btn-sm" disabled={busy} onClick={() => commit(ids)}>
                {t('routePlan.picker.bulkRoad', { road, count: n(ids.length) })}
              </button>
            ))}
          </div>
        </div>
      )}

      {rows.length === 0 ? (
        <EmptyState>
          <IconHome size={26} />
          <div className="mt-8">
            {routable.length + blocked.length === 0 ? t('routePlan.picker.empty') : t('routePlan.picker.noMatch')}
          </div>
        </EmptyState>
      ) : (
        <>
          <div className="row gap-8 wrap" style={{ marginBottom: 8 }}>
            <button className="btn btn-ghost btn-sm" disabled={listedRoutable.length === 0}
              onClick={() => setTicked(new Set(listedRoutable.map((h) => h.id)))}>
              {t('routePlan.picker.selectAll')}
            </button>
            <button className="btn btn-ghost btn-sm" disabled={ticked.size === 0} onClick={() => setTicked(new Set())}>
              {t('routePlan.picker.clear')}
            </button>
            <span className="tiny muted-3">{t('routePlan.picker.selected', { count: n(ticked.size) })}</span>
          </div>

          <div style={{ maxHeight: 340, overflowY: 'auto' }}>
            {rows.map((h, i) => {
              const ok = isRoutable(h)
              return (
                <div
                  key={h.id}
                  className="row gap-12 wrap"
                  style={{
                    padding: '10px 0',
                    borderTop: i ? '1px solid var(--border)' : undefined,
                    opacity: ok ? 1 : 0.55,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={ok && ticked.has(h.id)}
                    disabled={!ok}
                    onChange={() => toggle(h.id)}
                    aria-label={h.holdingNo}
                  />
                  <div className="grow" style={{ minWidth: 200 }}>
                    <div className="row gap-8 wrap">
                      <span style={{ fontWeight: 600 }}>
                        {t('routePlan.col.holding')} {digits(h.holdingNo)}
                      </span>
                      {!ok && <span className="badge badge-danger"><span className="dot" />{t('routePlan.picker.unverified')}</span>}
                    </div>
                    <div className="tiny muted-3 mt-4">
                      {h.ownerName} · {h.road} · {wardName(h.ward)} · {familyLabel(t, n, h.householdCount)}
                    </div>
                    {!ok && (
                      <div className="tiny" style={{ color: 'var(--danger-fg, var(--danger))', marginTop: 4 }}>
                        <IconAlert size={12} /> {t('routePlan.picker.blocked')}
                      </div>
                    )}
                  </div>
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={!ok || busy}
                    aria-disabled={!ok}
                    onClick={() => ok && commit([h.id])}
                  >
                    <IconPlus size={14} /> {t('common.add')}
                  </button>
                </div>
              )
            })}
          </div>
        </>
      )}

      <ModalActions>
        <span className="tiny muted-3 grow">{t('common.shown', { count: n(rows.length) })}</span>
        <button
          type="button"
          className="btn btn-primary"
          disabled={tickedHere.length === 0 || busy}
          onClick={() => commit(tickedHere.map((h) => h.id))}
        >
          <IconPlus size={14} /> {t('routePlan.picker.addSelected', { count: n(tickedHere.length) })}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onClose}>{t('routePlan.picker.done')}</button>
      </ModalActions>
    </Modal>
  )
}

// ---- assignments -----------------------------------------------------------
// One card per collector: the rounds they hold and what those add up to. An
// off-route collector keeps their card so the planner can see why they are
// empty, but nothing can be handed to them.
function AssignmentBoard({ collectors, routes, assignments, health = {}, busy, onAttach, onDetach, focus }) {
  const { t, n, digits, wardName } = useLang()

  // Workload: estimated minutes and households a day over each collector's
  // active routes. Heavy / light are measured against the average of the
  // collectors who hold at least one route.
  const load = useMemo(() => {
    const per = new Map()
    collectors.forEach((c) => {
      const held = routesForCollector(c.id, { routes, assignments }).filter(isActive)
      per.set(c.id, {
        routes: held.length,
        minutes: held.reduce((sum, r) => sum + (health[r.id]?.estMinutes || 0), 0),
        households: held.reduce((sum, r) => sum + (health[r.id]?.households || 0), 0),
      })
    })
    const working = [...per.values()].filter((v) => v.routes > 0 && v.minutes > 0)
    const avg = working.length ? working.reduce((s, v) => s + v.minutes, 0) / working.length : 0
    return { per, avg }
  }, [collectors, routes, assignments, health])
  const balance = (id) => {
    const v = load.per.get(id)
    if (!v || !v.routes || !load.avg || load.per.size < 2) return ''
    if (v.minutes > load.avg * 1.3) return 'heavy'
    if (v.minutes < load.avg * 0.7) return 'light'
    return ''
  }

  const orphans = routes.filter((r) => !collectorForRoute(r.id, assignments))

  return (
    <Section
      title={t('routePlan.assign.title')}
      actions={<span className="tiny muted-3">{t('routePlan.assign.hint')}</span>}
    >
      <div className={`form-note ${orphans.length ? 'info' : 'ok'}`} style={{ marginBottom: 16 }}>
        {orphans.length ? <IconAlert size={15} /> : <IconCheck size={15} />}
        <span className="grow">
          {orphans.length
            ? t('routePlan.assign.unassigned', { count: n(orphans.length) })
            : t('routePlan.assign.allAssigned')}
        </span>
      </div>

      {collectors.length === 0 ? (
        <EmptyState><IconUsers size={26} /><div className="mt-8">{t('routePlan.assign.none')}</div></EmptyState>
      ) : (
        <div className="row gap-16 wrap" style={{ alignItems: 'stretch' }}>
          {collectors.map((c) => {
            const held = routesForCollector(c.id, { routes, assignments })
            const stops = held.reduce((sum, r) => sum + r.stops.length, 0)
            const off = c.status === 'off_route'
            const focused = c.id === focus
            return (
              <div
                key={c.id}
                ref={focused ? (el) => el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }) : undefined}
                data-focused={focused || undefined}
                style={{
                  flex: '1 1 300px', minWidth: 280, padding: 14,
                  borderRadius: 10, background: 'var(--surface)',
                  border: focused ? '2px solid var(--brand)' : '1px solid var(--border)',
                  boxShadow: focused ? '0 0 0 4px var(--focus-ring)' : undefined,
                }}
              >
                <div className="row between wrap gap-8">
                  <div>
                    <div style={{ fontWeight: 600 }}>{c.name}</div>
                    <div className="tiny muted-3 mt-4">{wardName(c.zone)}</div>
                  </div>
                  <Status value={c.status} />
                </div>

                <div className="row gap-8 wrap mt-8">
                  <span className="badge badge-info"><span className="dot" />{t('routePlan.assign.routesHeld', { count: n(held.length) })}</span>
                  <span className="badge badge-muted"><span className="dot" />{t('routePlan.assign.totalStops', { count: n(stops) })}</span>
                  {load.per.get(c.id)?.minutes > 0 && (
                    <span className="badge badge-muted"><span className="dot" />
                      {t('routePlan.workload.perDay', {
                        minutes: n(load.per.get(c.id).minutes), households: n(load.per.get(c.id).households),
                      })}
                    </span>
                  )}
                  {balance(c.id) && (
                    <span className={`badge ${balance(c.id) === 'heavy' ? 'badge-danger' : 'badge-info'}`}
                      title={t('routePlan.workload.hint', { avg: n(Math.round(load.avg)) })}>
                      <span className="dot" />{t(`routePlan.workload.${balance(c.id)}`)}
                    </span>
                  )}
                </div>

                {off && (
                  <div className="form-note bad mt-8">
                    <IconAlert size={14} />
                    <span className="grow">{t('routePlan.assign.offRoute')}</span>
                  </div>
                )}

                <div className="mt-8">
                  {held.length === 0 ? (
                    <div className="tiny muted-3" style={{ padding: '8px 0' }}>{t('routePlan.assign.noRoutes')}</div>
                  ) : held.map((r, i) => (
                    <div
                      key={r.id}
                      className="row gap-8 wrap"
                      style={{ padding: '8px 0', borderTop: i ? '1px solid var(--border)' : undefined }}
                    >
                      <div className="grow" style={{ minWidth: 150 }}>
                        <div style={{ fontWeight: 600, fontSize: 13 }}>{r.name}</div>
                        <div className="tiny muted-3">
                          {wardName(r.ward)} · {digits(r.window || '')} · {t('routePlan.routes.stops', { count: n(r.stops.length) })}
                        </div>
                      </div>
                      <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => onDetach(c.id, r.id)}>
                        {t('routePlan.assign.detach')}
                      </button>
                    </div>
                  ))}
                </div>

                <button
                  className="btn btn-ghost btn-sm mt-8"
                  disabled={off || busy}
                  aria-disabled={off}
                  onClick={() => !off && onAttach(c.id)}
                >
                  <IconPlus size={14} /> {t('routePlan.assign.attach')}
                </button>
              </div>
            )
          })}
        </div>
      )}
    </Section>
  )
}

// ---- attach picker ---------------------------------------------------------
// Free routes come first; the ones already held are still listed, because
// re-balancing a ward usually means taking a round off somebody — but the move
// is explicit and confirmed, never a silent second holder.
function AttachRoute({ collector, routes, assignments, collectors, busy, onPick, onClose, onBack }) {
  const { t, n, digits, wardName } = useLang()
  const [q, setQ] = useState('')

  const mine = new Set((assignmentFor(collector?.id, assignments)?.routes) || [])

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return routes
      .filter(isActive)
      .filter((r) => !mine.has(r.id))
      .filter((r) => !needle || [r.name, r.id].some((v) => String(v || '').toLowerCase().includes(needle)))
      .map((r) => ({ route: r, holder: collectorForRoute(r.id, assignments) }))
  }, [routes, assignments, q, collector])

  const free = rows.filter((r) => !r.holder)
  const taken = rows.filter((r) => r.holder)

  const group = (title, list, tone) => (
    <div style={{ marginBottom: 14 }}>
      <div className="tiny" style={{ fontWeight: 700, marginBottom: 6 }}>
        <span className={`badge badge-${tone}`}><span className="dot" />{title}</span>
      </div>
      {list.map(({ route, holder }, i) => {
        const who = collectors.find((c) => c.id === holder)
        return (
          <div
            key={route.id}
            className="row gap-12 wrap"
            style={{ padding: '9px 0', borderTop: i ? '1px solid var(--border)' : undefined }}
          >
            <div className="grow" style={{ minWidth: 200 }}>
              <div className="row gap-8 wrap">
                <span style={{ fontWeight: 600 }}>{route.name}</span>
                {route.ward !== collector.zone && (
                  <span className="badge badge-warn"><span className="dot" />{t('routePlan.attach.otherWard')}</span>
                )}
              </div>
              <div className="tiny muted-3 mt-4">
                {wardName(route.ward)} · {digits(route.window || '')} · {t('routePlan.routes.stops', { count: n(route.stops.length) })}
              </div>
              {holder && (
                <div className="tiny muted-3 mt-4">{t('routePlan.attach.heldBy', { name: who?.name || holder })}</div>
              )}
            </div>
            <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => onPick(route.id)}>
              {holder ? t('routePlan.attach.move') : t('routePlan.attach.attach')}
            </button>
          </div>
        )
      })}
    </div>
  )

  if (!collector) return null

  return (
    <Modal
      title={t('routePlan.attach.title', { name: collector.name })}
      subtitle={t('routePlan.attach.subtitle')}
      onClose={onClose}
      width={620}
    >
      <div className="chip-input" style={{ marginBottom: 12 }}>
        <IconSearch size={16} />
        <input className="grow" placeholder={t('routePlan.attach.search')} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>

      {rows.length === 0 ? (
        <EmptyState><IconRoute size={26} /><div className="mt-8">{t('routePlan.attach.none')}</div></EmptyState>
      ) : (
        <div style={{ maxHeight: 380, overflowY: 'auto' }}>
          {free.length > 0 && group(t('routePlan.attach.free'), free, 'ok')}
          {taken.length > 0 && group(t('routePlan.attach.taken'), taken, 'warn')}
        </div>
      )}

      <ModalActions>
        {/* Opened straight from Collectors, the picker covers the page's own back button. */}
        {onBack && (
          <button type="button" className="btn btn-ghost" onClick={onBack}>
            <IconArrow size={14} style={{ transform: 'rotate(180deg)' }} /> {t('routePlan.backToCollectors')}
          </button>
        )}
        <span className="tiny muted-3 grow">{t('common.shown', { count: n(rows.length) })}</span>
        <button type="button" className="btn btn-ghost" onClick={onClose}>{t('common.close')}</button>
      </ModalActions>
    </Modal>
  )
}

// ---- assign-collector picker ----------------------------------------------
// The route-side twin of AttachRoute: pick who walks this route. Collectors of
// the route's ward come first; anyone off route is listed but cannot be picked
// (rule 4). Taking the route from its current collector is confirmed by
// attachRoute; "Remove" leaves the route unassigned.
function AssignCollector({ route, collectors, routes, assignments, busy, onPick, onRemove, onClose }) {
  const { t, n, wardName } = useLang()
  const [q, setQ] = useState('')
  const holder = collectorForRoute(route.id, assignments)
  const current = collectors.find((c) => c.id === holder)

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return collectors
      .filter((c) => c.active !== false && c.id !== holder)
      .filter((c) => !needle || [c.name, c.dspId, c.id].some((v) => String(v || '').toLowerCase().includes(needle)))
      .map((c) => {
        const held = routesForCollector(c.id, { routes, assignments })
        return {
          c, held: held.length, stops: held.reduce((sum, r) => sum + r.stops.length, 0),
          inWard: c.zone === route.ward || (c.wards || []).includes(route.ward),
          otherAgency: Boolean(route.agency && c.agency && route.agency !== c.agency),
        }
      })
      .sort((a, b) => a.held - b.held || a.c.name.localeCompare(b.c.name))
  }, [collectors, routes, assignments, holder, q, route])

  const group = (title, list, tone) => (
    <div style={{ marginBottom: 14 }}>
      <div className="tiny" style={{ fontWeight: 700, marginBottom: 6 }}>
        <span className={`badge badge-${tone}`}><span className="dot" />{title}</span>
      </div>
      {list.map(({ c, held, stops, otherAgency }, i) => {
        const off = c.status === 'off_route'
        return (
          <div key={c.id} className="row gap-12 wrap" style={{ padding: '9px 0', borderTop: i ? '1px solid var(--border)' : undefined }}>
            <div className="grow" style={{ minWidth: 200 }}>
              <div className="row gap-8 wrap">
                <span style={{ fontWeight: 600 }}>{c.name}</span>
                {off && <span className="badge badge-danger"><span className="dot" />{t('routePlan.assignC.offRoute')}</span>}
                {otherAgency && <span className="badge badge-warn"><span className="dot" />{t('routePlan.assignC.otherAgency')}</span>}
              </div>
              <div className="tiny muted-3 mt-4">
                {wardName(c.zone)} · {t('routePlan.assignC.load', { routes: n(held), stops: n(stops) })}
              </div>
            </div>
            <button className="btn btn-primary btn-sm" disabled={busy || off} onClick={() => !off && onPick(c.id)}>
              {t('routePlan.assignC.assign')}
            </button>
          </div>
        )
      })}
    </div>
  )

  const here = rows.filter((r) => r.inWard)
  const elsewhere = rows.filter((r) => !r.inWard)

  return (
    <Modal
      title={t('routePlan.assignC.title', { route: route.name })}
      subtitle={current ? t('routePlan.assignC.current', { name: current.name }) : t('routePlan.assignC.subtitle')}
      onClose={onClose}
      width={620}
    >
      <div className="chip-input" style={{ marginBottom: 12 }}>
        <IconSearch size={16} />
        <input className="grow" placeholder={t('routePlan.assignC.search')} value={q} onChange={(e) => setQ(e.target.value)}
          aria-label={t('routePlan.assignC.search')} />
      </div>
      {rows.length === 0 ? (
        <EmptyState><IconUsers size={26} /><div className="mt-8">{t('routePlan.assignC.none')}</div></EmptyState>
      ) : (
        <div style={{ maxHeight: 380, overflowY: 'auto' }}>
          {here.length > 0 && group(t('routePlan.assignC.thisWard', { ward: wardName(route.ward) }), here, 'ok')}
          {elsewhere.length > 0 && group(t('routePlan.assignC.otherWards'), elsewhere, 'muted')}
        </div>
      )}
      <ModalActions>
        {current && (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => onRemove(current.id)}>
            <IconTrash size={14} /> {t('routePlan.assignC.remove', { name: current.name })}
          </button>
        )}
        <span className="tiny muted-3 grow">{t('common.shown', { count: n(rows.length) })}</span>
        <button type="button" className="btn btn-ghost" onClick={onClose}>{t('common.close')}</button>
      </ModalActions>
    </Modal>
  )
}


// ---- route health -----------------------------------------------------------
// True when the estimated walk does not fit inside the route's time window.
function tooLong(figures) {
  return Boolean(figures && figures.windowMinutes && figures.estMinutes > figures.windowMinutes)
}

// One line under a route card: households, walk, fit, last-7-days collection.
function HealthLine({ figures }) {
  const { t, n, digits } = useLang()
  if (!figures || !figures.stops) return null
  const pct = figures.collectedPct
  const tone = pct == null ? 'muted' : pct >= 90 ? 'ok' : pct >= 60 ? 'warn' : 'danger'
  return (
    <div className="row gap-8 wrap mt-8">
      <span className="tiny muted-3">
        {t('routePlan.health.households', { count: n(figures.households) })}
        {' · '}{digits((figures.distanceM / 1000).toFixed(1))} km · {t('routePlan.health.minutes', { count: n(figures.estMinutes) })}
      </span>
      {tooLong(figures) && (
        <span className="badge badge-danger"><span className="dot" />{t('routePlan.health.tooLong')}</span>
      )}
      {figures.inactiveStops > 0 && (
        <span className="badge badge-warn"><span className="dot" />{t('routePlan.health.inactiveStops', { count: n(figures.inactiveStops) })}</span>
      )}
      {figures.missedComplaints > 0 && (
        <span className="badge badge-danger"><span className="dot" />{t('routePlan.health.complaints', { count: n(figures.missedComplaints) })}</span>
      )}
      {pct != null && (
        <span className={`badge badge-${tone}`} title={t('routePlan.health.collectedHint', { days: n(figures.days) })}>
          <span className="dot" />{t('routePlan.health.collected', { pct: n(pct) })}
        </span>
      )}
    </div>
  )
}

// ---- ward picker ------------------------------------------------------------
// The country has ~3,500 wards, most without a translation key, so a single
// list of them is unreadable: the city is typed first, then its ward picked by
// number. With wards of only one city on offer the city step is skipped.
function WardPicker({ wards, value, onChange, disabled, hint }) {
  const { t, wardName, localName } = useLang()
  const { cities = [] } = useData()
  const cityOf = (id) => wards.find((w) => w.id === id)?.city || ''
  const cityIds = useMemo(() => [...new Set(wards.map((w) => w.city).filter(Boolean))], [wards])
  const [city, setCity] = useState(() => cityOf(value) || cityIds[0] || '')
  const many = cityIds.length > 1
  const shown = useMemo(
    () => sortWards(many ? wards.filter((w) => w.city === city) : wards, () => ''),
    [wards, city, many],
  )
  const name = (c) => (localName ? localName(c) : c?.name || c?.id)
  const cityOptions = cityIds
    .map((id) => cities.find((c) => c.id === id) || { id, name: id })
    .map((c) => ({ value: c.id, label: name(c), keywords: [c.id, c.name, c.nameBn].filter(Boolean) }))
    .sort((a, b) => String(a.label).localeCompare(String(b.label)))

  return (
    <>
      {many && (
        <SearchSelect label={t('routePlan.form.city')} value={city} disabled={disabled}
          emptyText={t('common.noMatch')} clearable={false}
          onChange={(v) => {
            setCity(v || '')
            const first = sortWards(wards.filter((w) => w.city === v), () => '')[0]
            onChange(first?.id || '')
          }}
          options={cityOptions} />
      )}
      <div className={many ? 'mt-16' : undefined}>
        <Field as="select" label={t('routePlan.form.ward')} hint={hint} value={value} disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          options={shown.map((w) => ({ value: w.id, label: wardName(w.id) }))} />
      </div>
    </>
  )
}

// ---- routes from roads -------------------------------------------------------
// One route per road of a ward, filled with the road's verified, active holdings
// that are on no route yet. A road with a route of the same name gets added to it.
function FromRoadsForm({ wards, unplanned, routes, busy, onSave, onClose }) {
  const { t, n } = useLang()
  const plannable = useMemo(
    () => unplanned.routable.filter((h) => h.road && (h.status || 'active') === 'active'),
    [unplanned],
  )
  const withWork = useMemo(() => wards.filter((w) => plannable.some((h) => h.ward === w.id)), [wards, plannable])
  const [ward, setWard] = useState(withWork[0]?.id || wards[0]?.id || '')
  const [win, setWin] = useState(DEFAULT_WINDOW)
  const [days, setDays] = useState(ALL_DAYS)

  const preview = useMemo(() => {
    const byRoad = new Map()
    plannable.filter((h) => h.ward === ward).forEach((h) => byRoad.set(h.road, (byRoad.get(h.road) || 0) + 1))
    const named = new Set(routes.filter((r) => r.ward === ward).map((r) => r.name.trim().toLowerCase()))
    return [...byRoad.entries()].map(([road, count]) => ({ road, count, exists: named.has(road.trim().toLowerCase()) }))
  }, [plannable, routes, ward])

  const trimmed = win.trim()
  const windowOk = WINDOW_RE.test(trimmed)
  const period = windowOk ? splitWindow(trimmed) : null

  return (
    <Modal title={t('routePlan.fromRoads.title')} subtitle={t('routePlan.fromRoads.subtitle')} onClose={onClose} width={560}>
      <WardPicker wards={withWork.length ? withWork : wards} value={ward} onChange={setWard} />
      <div className="mt-16">
        <Field label={t('routePlan.form.window')}
          hint={windowOk ? t('routePlan.fromRoads.windowHint') : t('routePlan.form.windowInvalid')}
          value={win} onChange={(e) => setWin(e.target.value)} placeholder={DEFAULT_WINDOW} />
      </div>
      <div className="mt-16 field">
        <label>{t('routePlan.form.days')}</label>
        <DaysPicker value={days} onChange={setDays} />
      </div>
      <div className="mt-16">
        <div className="tiny muted-3" style={{ fontWeight: 700, marginBottom: 6 }}>{t('routePlan.fromRoads.preview')}</div>
        {preview.length === 0 ? (
          <div className="tiny muted">{t('routePlan.fromRoads.nothing')}</div>
        ) : (
          <div className="grid" style={{ gap: 6 }}>
            {preview.map((row) => (
              <div key={row.road} className="row gap-8">
                <span className="grow small" style={{ fontWeight: 600 }}>{row.road}</span>
                <span className="tiny muted-3">{t('routePlan.fromRoads.holdings', { count: n(row.count) })}</span>
                <span className={`badge ${row.exists ? 'badge-info' : 'badge-ok'}`}>
                  <span className="dot" />{t(row.exists ? 'routePlan.fromRoads.addTo' : 'routePlan.fromRoads.newRoute')}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
      <ModalActions>
        <button type="button" className="btn btn-ghost" onClick={onClose}>{t('common.cancel')}</button>
        <button type="button" className="btn btn-primary" disabled={busy || !windowOk || !days.length || preview.length === 0}
          onClick={() => onSave({ ward, ...period, days })}>
          {busy ? <span className="spinner" /> : t('routePlan.fromRoads.go', { count: n(preview.length) })}
        </button>
      </ModalActions>
    </Modal>
  )
}

// Van problems on a route card: none, not active, or carrying more than it can.
function CrewLine({ crew, route }) {
  const { t, n } = useLang()
  if (!crew.holder || !isActive(route) || !route.stops.length) return null
  const { van, load } = crew
  if (!van) return <div className="mt-4"><span className="badge badge-warn"><span className="dot" />{t('routePlan.crew.noVan')}</span></div>
  return (
    <div className="row gap-8 wrap mt-4">
      <span className="tiny muted-3">{van.plate || van.id}</span>
      {van.status !== 'active' && (
        <span className="badge badge-danger"><span className="dot" />{t('routePlan.crew.vanStatus', { status: t(`status.${van.status}`) })}</span>
      )}
      {van.capacity > 0 && load > van.capacity && (
        <span className="badge badge-danger"><span className="dot" />{t('routePlan.crew.over', { load: n(load), kg: n(van.capacity) })}</span>
      )}
    </div>
  )
}

// ---- performance -------------------------------------------------------------
// Per route over the last 7 or 30 days: due, collected (confirmed + auto),
// skipped, missed and what was never recorded, with the most common skip reason.
function PerformanceTab({ api, act }) {
  const { t, n, wardName } = useLang()
  const [days, setDays] = useState(7)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    let live = true
    const to = new Date()
    const from = new Date(to.getTime() - (days - 1) * 86400000)
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    setData(null)
    Promise.resolve()
      .then(() => act(api.routes.performance({ from: iso(from), to: iso(to) })))
      .then((res) => {
        if (!live) return
        if (res?.ok) { setData(res.data); setError(null) } else setError(message(res?.error))
      })
      .catch(() => { if (live) setError(t('common.loadFailed')) })
    return () => { live = false }
  }, [api, act, days, t])

  const rows = useMemo(() => [...(data?.rows || [])]
    .sort((a, b) => (a.collectedPct ?? 101) - (b.collectedPct ?? 101)), [data])
  const reason = (r) => (r.topSkipReason ? t(`collection.skip.${r.topSkipReason}`) : '—')
  const pctText = (r) => (r.collectedPct == null ? '—' : `${n(r.collectedPct)}%`)
  const columns = [
    { key: 'name', label: t('routePlan.perf.route') },
    { key: 'ward', label: t('routePlan.form.ward'), get: (r) => wardName(r.ward) },
    { key: 'runningDays', label: t('routePlan.perf.days') },
    { key: 'due', label: t('routePlan.perf.due') },
    { key: 'confirmed', label: t('routePlan.perf.confirmed') },
    { key: 'auto', label: t('routePlan.perf.auto') },
    { key: 'skipped', label: t('routePlan.perf.skipped') },
    { key: 'missed', label: t('routePlan.perf.missed') },
    { key: 'notRecorded', label: t('routePlan.perf.notRecorded') },
    { key: 'collectedPct', label: t('routePlan.perf.pct'), get: pctText },
    { key: 'topSkipReason', label: t('routePlan.perf.reason'), get: reason },
    { key: 'complaints', label: t('routePlan.perf.complaints') },
    { key: 'flatsMissed', label: t('routePlan.perf.flatsMissed') },
  ]

  return (
    <Section
      title={t('routePlan.perf.title')}
      actions={(
        <div className="row gap-8 wrap">
          <div className="seg">
            {[7, 30].map((d) => (
              <button key={d} type="button" className={days === d ? 'on' : ''} onClick={() => setDays(d)}>
                {t('routePlan.perf.lastDays', { count: n(d) })}
              </button>
            ))}
          </div>
          <ExportMenu title={t('routePlan.perf.title')} subtitle={data ? `${data.from} – ${data.to}` : ''}
            columns={columns} rows={rows} filename="route-performance" />
        </div>
      )}
    >
      {error && <div className="form-note bad" style={{ marginBottom: 12 }}><IconAlert size={15} /><span className="grow">{error}</span></div>}
      {!data && !error ? (
        <div className="muted small" style={{ padding: 16 }}>{t('common.loading')}</div>
      ) : rows.length === 0 ? (
        <EmptyState><IconRoute size={26} /><div className="mt-8">{t('routePlan.routes.none')}</div></EmptyState>
      ) : (
        <div className="table-wrap">
          <table className="data">
            <thead><tr>{columns.map((c) => <th key={c.key}>{c.label}</th>)}</tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.route}>
                  <td style={{ fontWeight: 600 }}>{r.name}{!r.active && <span className="tiny muted-3"> · {t('status.inactive')}</span>}</td>
                  <td className="small">{wardName(r.ward)}</td>
                  <td className="mono">{n(r.runningDays)}</td>
                  <td className="mono">{n(r.due)}</td>
                  <td className="mono">{n(r.confirmed)}</td>
                  <td className="mono">{n(r.auto)}</td>
                  <td className="mono">{n(r.skipped)}</td>
                  <td className="mono">{n(r.missed)}</td>
                  <td className="mono">{n(r.notRecorded)}</td>
                  <td>
                    {r.collectedPct == null ? '—' : (
                      <span className={`badge badge-${r.collectedPct >= 90 ? 'ok' : r.collectedPct >= 60 ? 'warn' : 'danger'}`}>
                        {pctText(r)}
                      </span>
                    )}
                  </td>
                  <td className="small">{reason(r)}</td>
                  <td className="mono">{n(r.complaints)}</td>
                  <td className="mono">{n(r.flatsMissed || 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="tiny muted-3 mt-8">{t('routePlan.perf.note')}</div>
    </Section>
  )
}
