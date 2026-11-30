import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import RoutePlan from './RoutePlan.jsx'

// Route Plan: a collector can be assigned from the route itself (the editor's
// "Walked by" and the route card's Unassigned badge), and a new route can be
// created with its collector in one go. Arriving from Collectors opens the
// Assignments tab on that collector.

const create = vi.fn()
const remove = vi.fn()
const setRoutes = vi.fn()
const health = vi.fn()
const optimise = vi.fn()
const fromRoads = vi.fn()
const performance = vi.fn()

const COLLECTORS = [
  { id: 'C-1', name: 'Rahim', zone: 'W-14', wards: ['W-14'], status: 'idle', active: true },
  { id: 'C-2', name: 'Karim', zone: 'W-15', wards: ['W-15'], status: 'idle', active: true },
  { id: 'C-3', name: 'Away Jamal', zone: 'W-14', wards: ['W-14'], status: 'off_route', active: true },
]
const ROUTES = [
  { id: 'RT-1', name: 'KDA Avenue', ward: 'W-14', window: '06:00–09:30', windowStart: '06:00', windowEnd: '09:30', stops: [], active: true },
  { id: 'RT-2', name: 'Nirala Road', ward: 'W-15', window: '06:00–09:30', windowStart: '06:00', windowEnd: '09:30', stops: [], active: true },
]
const DATA = {
  collectors: COLLECTORS,
  holdings: [],
  routes: ROUTES,
  assignments: [{ id: 'A-2', collector: 'C-2', routes: ['RT-2'], active: true }],
  wards: [{ id: 'W-14', key: 'ward.14' }, { id: 'W-15', key: 'ward.15' }],
  api: {
    holdings: { unplanned: () => Promise.resolve({ routable: [], unverified: [], total: 0 }) },
    assignments: { setRoutes: (...a) => setRoutes(...a) },
    routes: {
      health: (...a) => health(...a),
      optimise: (...a) => optimise(...a),
      fromRoads: (...a) => fromRoads(...a),
      performance: (...a) => performance(...a),
    },
  },
  act: async (promise) => ({ ok: true, data: await promise }),
  create: (...a) => create(...a),
  update: vi.fn(),
  remove: (...a) => remove(...a),
  ready: true,
}
vi.mock('../context/DataContext.jsx', () => ({ useData: () => DATA }))
const AUTH = { user: { roleKey: 'super_admin' } }
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => AUTH }))

const LANG = {
  t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
  n: (v) => String(v),
  digits: (v) => String(v),
  wardName: (v) => v,
}
vi.mock('../i18n/index.jsx', () => ({ useLang: () => LANG }))

const page = (url = '/app/route-plan') => render(<MemoryRouter initialEntries={[url]}><RoutePlan /></MemoryRouter>)

describe('RoutePlan', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    AUTH.user = { roleKey: 'super_admin' }
    create.mockImplementation(async (kind) => ({ ok: true, data: { id: kind === 'routes' ? 'RT-NEW' : 'A-NEW' } }))
    remove.mockResolvedValue({ ok: true })
    setRoutes.mockResolvedValue({})
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    health.mockResolvedValue({})
    optimise.mockResolvedValue({})
    fromRoads.mockResolvedValue({ created: ['RT-9'], extended: [], holdings: 2 })
    DATA.holdings = []
    DATA.routes = ROUTES
    DATA.collectors = COLLECTORS
    DATA.vans = []
    DATA.dumpingPoints = []
    DATA.api.holdings.unplanned = () => Promise.resolve({ routable: [], unverified: [], total: 0 })
  })

  it('assigns a collector from the route editor, ward collectors first, nobody off route', async () => {
    page()
    fireEvent.click(await screen.findByText('routePlan.editor.assign'))
    const dialog = screen.getByText('routePlan.assignC.title:{"route":"KDA Avenue"}').closest('.modal')
    // In-ward first; the off-route collector is listed but cannot be picked.
    const names = within(dialog).getAllByText(/^(Rahim|Karim|Away Jamal)$/).map((el) => el.textContent)
    expect(names.indexOf('Rahim')).toBeLessThan(names.indexOf('Karim'))
    const away = within(dialog).getByText('Away Jamal').closest('.row.gap-12')
    expect(within(away).getByText('routePlan.assignC.assign')).toBeDisabled()

    const rahim = within(dialog).getByText('Rahim').closest('.row.gap-12')
    fireEvent.click(within(rahim).getByText('routePlan.assignC.assign'))
    await waitFor(() => expect(create).toHaveBeenCalledWith('assignments', { collector: 'C-1', routes: ['RT-1'], active: true }))
  })

  it('lets the collector of a held route be changed or removed from the editor', async () => {
    page()
    fireEvent.click(await screen.findByText('Nirala Road'))
    fireEvent.click(screen.getByText('routePlan.editor.change'))
    expect(screen.getByText('routePlan.assignC.remove:{"name":"Karim"}')).toBeInTheDocument()
    fireEvent.click(screen.getByText('routePlan.assignC.remove:{"name":"Karim"}'))
    expect(window.confirm).toHaveBeenCalled()
    await waitFor(() => expect(remove).toHaveBeenCalledWith('assignments', 'A-2'))
  })

  it('opens the same picker from an Unassigned route card', async () => {
    page()
    const badge = await screen.findByTitle('routePlan.routes.assignNow')
    fireEvent.click(badge)
    expect(screen.getByText('routePlan.assignC.title:{"route":"KDA Avenue"}')).toBeInTheDocument()
  })

  it('creates a route with its collector in one go', async () => {
    page()
    fireEvent.click(await screen.findByText('routePlan.routes.new'))
    fireEvent.change(screen.getByLabelText('routePlan.form.name'), { target: { value: 'Khan Jahan Ali Road' } })
    fireEvent.change(screen.getByLabelText('routePlan.form.collector'), { target: { value: 'C-1' } })
    fireEvent.click(screen.getByText('routePlan.form.create'))
    await waitFor(() => expect(create).toHaveBeenCalledWith('routes', expect.objectContaining({ name: 'Khan Jahan Ali Road', ward: 'W-14' })))
    await waitFor(() => expect(create).toHaveBeenCalledWith('assignments', { collector: 'C-1', routes: ['RT-NEW'], active: true }))
  })

  it('offers only the wards the signed-in account works in', async () => {
    AUTH.user = { roleKey: 'supervisor', scopeKind: 'ward', scopeWards: ['W-15'] }
    page()
    fireEvent.click(await screen.findByText('routePlan.routes.new'))
    const options = [...screen.getByLabelText('routePlan.form.ward').querySelectorAll('option')].map((o) => o.value)
    expect(options).toEqual(['W-15'])
  })

  it('creates a route without a collector when left for later', async () => {
    page()
    fireEvent.click(await screen.findByText('routePlan.routes.new'))
    fireEvent.change(screen.getByLabelText('routePlan.form.name'), { target: { value: 'Later Road' } })
    fireEvent.click(screen.getByText('routePlan.form.create'))
    await waitFor(() => expect(create).toHaveBeenCalledWith('routes', expect.anything()))
    expect(create).not.toHaveBeenCalledWith('assignments', expect.anything())
  })

  it('arriving from Collectors opens Assignments with the route picker, and a way back', async () => {
    page('/app/route-plan?tab=crew&collector=C-1&from=collector-details')
    expect(await screen.findByText('routePlan.attach.title:{"name":"Rahim"}')).toBeInTheDocument()
    expect(screen.getAllByText('routePlan.backToCollectors').length).toBe(2) // header + picker
  })

  it('lists what is still to do and filters the route list by it', async () => {
    page()
    // RT-1 has no collector; both routes have no stops.
    fireEvent.click(await screen.findByText('routePlan.todo.unassigned:{"count":"1"}'))
    expect(screen.queryByText('Nirala Road')).toBeNull()
    expect(screen.getByText('KDA Avenue')).toBeInTheDocument()
    fireEvent.click(screen.getByText('routePlan.todo.empty:{"count":"2"}'))
    expect(screen.getByText('Nirala Road')).toBeInTheDocument()
    fireEvent.click(screen.getByText(/routePlan\.todo\.showAll/))
    expect(screen.getByText('Nirala Road')).toBeInTheDocument()
  })

  it('optimises the picked route from its GPS pins', async () => {
    DATA.routes = [{ ...ROUTES[0], stops: ['H-1', 'H-2'] }, ROUTES[1]]
    DATA.holdings = [
      { id: 'H-1', holdingNo: '1', ward: 'W-14', verified: true, lat: 22, lng: 89 },
      { id: 'H-2', holdingNo: '2', ward: 'W-14', verified: true, lat: 22, lng: 89.01 },
    ]
    page()
    fireEvent.click(await screen.findByText('routePlan.editor.optimise'))
    await waitFor(() => expect(optimise).toHaveBeenCalledWith('RT-1'))
  })

  it('shows the walk estimate and flags a route too long for its window', async () => {
    health.mockResolvedValue({
      'RT-1': { stops: 3, households: 5, distanceM: 4200, estMinutes: 260, windowMinutes: 210, inactiveStops: 1, collectedPct: 40, days: 7 },
    })
    page()
    expect(await screen.findByText('routePlan.todo.tooLong:{"count":"1"}')).toBeInTheDocument()
    expect(screen.getByText('routePlan.todo.inactiveStops:{"count":"1"}')).toBeInTheDocument()
    expect(screen.getByText('routePlan.health.tooLong')).toBeInTheDocument()
    expect(screen.getByText('routePlan.health.collected:{"pct":"40"}')).toBeInTheDocument()
  })

  it('warns about a route held by an inactive collector', async () => {
    DATA.collectors = COLLECTORS.map((c) => (c.id === 'C-2' ? { ...c, active: false } : c))
    page()
    fireEvent.click(await screen.findByText('routePlan.todo.inactiveCollector:{"count":"1"}'))
    expect(screen.getByText('Nirala Road')).toBeInTheDocument()
    expect(screen.queryByText('KDA Avenue')).toBeNull()
  })

  it('creates routes from the roads of a ward', async () => {
    DATA.api.holdings.unplanned = () => Promise.resolve({
      routable: [
        { id: 'H-7', ward: 'W-14', road: 'Majid Sarani', status: 'active', verified: true },
        { id: 'H-8', ward: 'W-14', road: 'Majid Sarani', status: 'active', verified: true },
      ],
      unverified: [],
      total: 2,
    })
    page()
    fireEvent.click(await screen.findByText('routePlan.fromRoads.button'))
    expect(await screen.findByText('Majid Sarani')).toBeInTheDocument()
    fireEvent.click(screen.getByText('routePlan.fromRoads.go:{"count":"1"}'))
    await waitFor(() => expect(fromRoads).toHaveBeenCalledWith({ ward: 'W-14', windowStart: '06:00', windowEnd: '09:30', days: [0, 1, 2, 3, 4, 5, 6] }))
    expect(await screen.findByText(/routePlan\.fromRoads\.done/)).toBeInTheDocument()
  })

  it('warns when a route is over its van capacity or the van is not active', async () => {
    DATA.routes = [ROUTES[0], { ...ROUTES[1], stops: ['H-9'] }]
    DATA.vans = [{ id: 'VAN-1', plate: 'KHL-1', type: 'pedal-van', capacity: 50, status: 'in_maintenance', driver: 'C-2' }]
    health.mockResolvedValue({ 'RT-2': { stops: 1, households: 40, distanceM: 0, estMinutes: 10, windowMinutes: 210, days: 7 } })
    page()
    expect(await screen.findByText('routePlan.todo.overCapacity:{"count":"1"}')).toBeInTheDocument()
    expect(screen.getByText('routePlan.todo.vanNotActive:{"count":"1"}')).toBeInTheDocument()
    expect(screen.getByText('routePlan.crew.over:{"load":"80","kg":"50"}')).toBeInTheDocument()
  })

  it('saves the working days picked for a new route', async () => {
    page()
    fireEvent.click(await screen.findByText('routePlan.routes.new'))
    fireEvent.change(screen.getByLabelText('routePlan.form.name'), { target: { value: 'Six Day Road' } })
    fireEvent.click(screen.getByRole('button', { name: 'routePlan.day.4' })) // Friday off
    fireEvent.click(screen.getByText('routePlan.form.create'))
    await waitFor(() => expect(create).toHaveBeenCalledWith('routes', expect.objectContaining({
      name: 'Six Day Road', days: [0, 1, 2, 3, 5, 6],
    })))
  })

  it('flags a started route whose collector has not checked in', async () => {
    const weekday = (new Date().getDay() + 6) % 7
    DATA.routes = [ROUTES[0], { ...ROUTES[1], stops: ['H-9'], windowStart: '00:00', days: [weekday] }]
    DATA.collectors = COLLECTORS.map((c) => (c.id === 'C-2' ? { ...c, attendance: 'absent' } : c))
    page()
    expect(await screen.findByText('routePlan.todo.notCheckedIn:{"count":"1"}')).toBeInTheDocument()
    expect(screen.getByText(/routePlan\.cover\.notCheckedIn/)).toBeInTheDocument()
  })

  it('shows route performance, weakest first', async () => {
    performance.mockResolvedValue({
      from: '2026-11-23', to: '2026-11-29',
      rows: [
        { route: 'RT-1', name: 'KDA Avenue', ward: 'W-14', active: true, runningDays: 7, due: 70, confirmed: 66, auto: 0, skipped: 2, missed: 0, notRecorded: 2, collectedPct: 94, topSkipReason: '', complaints: 0 },
        { route: 'RT-2', name: 'Nirala Road', ward: 'W-15', active: true, runningDays: 6, due: 60, confirmed: 30, auto: 0, skipped: 20, missed: 4, notRecorded: 6, collectedPct: 50, topSkipReason: 'locked', complaints: 4 },
      ],
    })
    page()
    fireEvent.click(await screen.findByText('routePlan.tab.performance'))
    expect(await screen.findByText('50%')).toBeInTheDocument()
    const names = screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[0].textContent)
    expect(names).toEqual(['Nirala Road', 'KDA Avenue'])
    expect(screen.getByText('collection.skip.locked')).toBeInTheDocument()
  })
})
