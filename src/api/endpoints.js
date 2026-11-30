// One place that knows the shape of the API.
//
// Pages never build a URL: they call these functions. That keeps path changes to
// a single file and makes it obvious which server actions exist — several
// operations are deliberately NOT plain field updates (a complaint's status, a
// bill's payment, a route's stop order) because each one writes an audit trail or
// enforces a rule server-side.

import { del, download, get, list, patch, post, request } from './client.js'

// Collections the app mirrors in memory, mapped to their REST resource.
// DataContext uses this map for generic create/update/delete.
export const RESOURCES = {
  agencies: '/agencies/',
  holdings: '/holdings/',
  households: '/households/',
  potentialCustomers: '/potential-customers/',
  collectors: '/collectors/',
  routes: '/routes/',
  assignments: '/assignments/',
  vans: '/vans/',
  complaints: '/complaints/',
  bills: '/bills/',
  payments: '/payments/',
  deposits: '/deposits/',
  visits: '/visits/',
  maintenance: '/maintenance/',
  fuelLogs: '/fuel-logs/',
}

export const catalog = {
  load: () => get('/catalog/'),
}

// Setup: cities and the two type lists behind the City and Agency dropdowns.
// Writable by a super admin only; the server refuses everyone else.
const setupList = (path) => ({
  list: (params) => list(path, params),
  create: (body) => post(path, body),
  update: (id, body) => patch(`${path}${id}/`, body),
  remove: (id) => del(`${path}${id}/`),
})

export const setup = {
  cities: setupList('/cities/'),
  zones: setupList('/zones/'),
  wards: setupList('/wards/'),
  roads: setupList('/roads/'),
  dumpingPoints: setupList('/dumping-points/'),
  cityTypes: setupList('/city-types/'),
  agencyTypes: setupList('/agency-types/'),
}

// Operator accounts. Deliberately absent from RESOURCES: DataContext mirrors its
// collections in memory for every signed-in user, and this one is readable only
// by an agency admin — a collector mirroring it would just log 403s on load.
//
// There is no `remove`. Visits, payments, complaints and surveys all point at
// the user who recorded them, so deleting an account would strip the name off
// work that was actually done; `deactivate` stops the sign-in and keeps the row.
export const users = {
  list: (params) => list('/users/', params),
  get: (id) => get(`/users/${id}/`),
  create: (body) => post('/users/', body),
  update: (id, body) => patch(`/users/${id}/`, body),
  deactivate: (id) => post(`/users/${id}/deactivate/`, {}),
  activate: (id) => post(`/users/${id}/activate/`, {}),
}

// The contractors that supply collectors. An agency is master data, so the
// list is small and loaded whole rather than paged.
export const agencies = {
  list: (params) => list('/agencies/', params),
  get: (id) => get(`/agencies/${id}/`),
  create: (body) => post('/agencies/', body),
  update: (id, body) => patch(`/agencies/${id}/`, body),
  remove: (id) => del(`/agencies/${id}/`),
  collectors: (id) => get(`/agencies/${id}/collectors/`),
  employmentHistory: (id) => get(`/agencies/${id}/employment-history/`),
}

// Field surveys. The questionnaire itself is data, so the app fetches the form
// and renders whatever questions it carries — see `SurveyForm.jsx`.
export const surveys = {
  forms: (params) => list('/survey-forms/', params),
  // The whole questionnaire: every question, option and display rule. Fetched
  // once, then rendered offline.
  form: (id) => get(`/survey-forms/${id}/`),
  published: (code) => get('/survey-forms/published/', code ? { code } : undefined),
  list: (params) => list('/surveys/', params),
  get: (id) => get(`/surveys/${id}/`),
  record: (body) => post('/surveys/', body),
  // Drain a device's offline queue. Answers per row, not per upload, so one
  // bad record does not cost the surveyor their morning.
  bulk: (rows) => post('/surveys/bulk/', { rows }),
  review: (id, body) => post(`/surveys/${id}/review/`, body),
  // What converting would create, and which of the register's requirements the
  // survey cannot satisfy on its own — asked before the irreversible step.
  convertPreview: (id) => get(`/surveys/${id}/convert-preview/`),
  convert: (id, body) => post(`/surveys/${id}/convert/`, body),
  blocks: (ward) => list('/blocks/', ward ? { ward } : undefined),
}

// Money handed from an agency to KCC — the second hop after a collector's
// deposit. Several a month are normal, each with its own bank reference.
export const remittances = {
  list: (params) => list('/remittances/', params),
  record: (body) => post('/remittances/record/', body),
  // collected → deposited → remitted, per agency, for one month.
  cashPosition: (params) => get('/remittances/cash-position/', params),
}

// The Holding Master. A household cannot exist without one of these, so the
// household form reads this list and can create into it inline.
export const holdings = {
  list: (params) => list('/holdings/', params),
  get: (id) => get(`/holdings/${id}/`),
  create: (body) => post('/holdings/', body),
  update: (id, body) => patch(`/holdings/${id}/`, body),
  remove: (id) => del(`/holdings/${id}/`),
  // Pinning the building makes every household in it routable at once.
  verify: (id, body) => post(`/holdings/${id}/verify/`, body),
  // The building photo: one image, replaced by a new upload.
  uploadPhoto: (id, file) => {
    const form = new FormData()
    form.append('image', file)
    return post(`/holdings/${id}/photo/`, form)
  },
  removePhoto: (id) => del(`/holdings/${id}/photo/`),
  households: (id) => get(`/holdings/${id}/households/`),
  // The route planner's to-do list: buildings not yet on any round.
  unplanned: (params) => get('/holdings/unplanned/', params),
  // Bulk upload from Excel/CSV. `commit: false` previews; `true` writes the valid rows.
  importFile: (file, commit) => {
    const body = new FormData()
    body.append('file', file)
    body.append('commit', commit ? 'true' : 'false')
    return request('/holdings/import/', { method: 'POST', body })
  },
  importTemplate: () => download('/holdings/import-template/', { filename: 'holdings-upload-template.xlsx' }),
}

export const households = {
  list: (params) => list('/households/', params),
  get: (id) => get(`/households/${id}/`),
  create: (body) => post('/households/', body),
  update: (id, body) => patch(`/households/${id}/`, body),
  remove: (id) => del(`/households/${id}/`),
  // No verify here: pinning is a building-level act on /holdings/{id}/verify/.

  byQr: (tag) => get(`/households/by-qr/${encodeURIComponent(tag)}/`),
}

export const potentialCustomers = {
  list: (params) => list('/potential-customers/', params),
  create: (body) => post('/potential-customers/', body),
  update: (id, body) => patch(`/potential-customers/${id}/`, body),
  remove: (id) => del(`/potential-customers/${id}/`),
  // Returns { household, potential } — the new customer and the closed survey.
  convert: (id, body) => post(`/potential-customers/${id}/convert/`, body || {}),
}

export const collectors = {
  list: (params) => list('/collectors/', params),
  create: (body) => post('/collectors/', body),
  update: (id, body) => patch(`/collectors/${id}/`, body),
  remove: (id) => del(`/collectors/${id}/`),
  attendance: (id, attendance) => post(`/collectors/${id}/attendance/`, { attendance }),
  refreshMetrics: (days) => post('/collectors/refresh-metrics/', { days }),
  // Moves a collector to another agency and records it in their history.
  transfer: (id, body) => post(`/collectors/${id}/transfer/`, body),
}

export const routes = {
  list: (params) => list('/routes/', params),
  create: (body) => post('/routes/', body),
  update: (id, body) => patch(`/routes/${id}/`, body),
  remove: (id) => del(`/routes/${id}/`),
  // Replace the whole ordered stop list in one call, so a reorder is atomic.
  setStops: (id, stops) => post(`/routes/${id}/stops/`, { stops }),
  addStop: (id, hh) => post(`/routes/${id}/add-stop/`, { hh }),
  removeStop: (id, hh) => post(`/routes/${id}/remove-stop/`, { hh }),
  // Reorder the stops into a short walk from the buildings' GPS pins.
  optimise: (id) => post(`/routes/${id}/optimise/`, {}),
  // One route per road of a ward, filled with its unplanned holdings.
  fromRoads: (body) => post('/routes/from-roads/', body),
  // { routeId: { distanceM, estMinutes, windowMinutes, households, collectedPct, … } }
  health: (params) => get('/routes/health/', params),
  // { from, to, rows: [{ route, name, due, confirmed, auto, skipped, missed, collectedPct, … }] }
  performance: (params) => get('/routes/performance/', params),
}

export const assignments = {
  list: (params) => list('/assignments/', params),
  create: (body) => post('/assignments/', body),
  update: (id, body) => patch(`/assignments/${id}/`, body),
  remove: (id) => del(`/assignments/${id}/`),
  setRoutes: (id, routeIds) => post(`/assignments/${id}/routes/`, { routes: routeIds }),
}

export const visits = {
  list: (params) => list('/visits/', params),
  create: (body) => post('/visits/', body),
  update: (id, body) => patch(`/visits/${id}/`, body),
  remove: (id) => del(`/visits/${id}/`),
  // Offline queue upload — never rejects the whole batch over one bad row.
  bulk: (rows) => post('/visits/bulk/', { rows }),
  // A floor-by-floor building collected with some flats left out.
  flatsMissed: (body) => post('/visits/flats-missed/', body),
  markSynced: (id) => post(`/visits/${id}/sync/`),
}

export const collection = {
  // The server-side equivalent of "my round today".
  round: (params) => get('/collection/round/', params),
  // `collector`/`day` matter when a supervisor is previewing someone else's
  // round; for a collector-role caller the server pins both to their own.
  scan: (raw, params) => post('/collection/scan/', { raw, ...params }),
  // "Mark all collected": the cut-off close, by hand. `dryRun` only counts.
  closeDay: (body) => post('/collection/close-day/', body),
}

export const complaints = {
  list: (params) => list('/complaints/', params),
  create: (body) => post('/complaints/', body),
  update: (id, body) => patch(`/complaints/${id}/`, body),
  remove: (id) => del(`/complaints/${id}/`),
  // Status moves are actions, not field writes: each one appends an audit entry.
  assign: (id, assigned, note) => post(`/complaints/${id}/assign/`, { assigned, note }),
  advance: (id, note) => post(`/complaints/${id}/advance/`, { note }),
  resolve: (id, note) => post(`/complaints/${id}/resolve/`, { note }),
  reopen: (id, note) => post(`/complaints/${id}/reopen/`, { note }),
  priority: (id, priority, note) => post(`/complaints/${id}/priority/`, { priority, note }),
  note: (id, note) => post(`/complaints/${id}/note/`, { note }),
  summary: (params) => get('/complaints/summary/', params),
  photos: (id, files, caption) => {
    const body = new FormData()
    Array.from(files).forEach((file) => body.append('images', file))
    if (caption) body.append('caption', caption)
    return request(`/complaints/${id}/photos/`, { method: 'POST', body })
  },
}

export const bills = {
  list: (params) => list('/bills/', params),
  get: (id) => get(`/bills/${id}/`),
  // Recording a payment is the ONLY way a bill's status changes.
  pay: (id, body) => post(`/bills/${id}/pay/`, body),
  generate: (body) => post('/bills/generate/', body),
  summary: (params) => get('/bills/summary/', params),
}

export const payments = {
  list: (params) => list('/payments/', params),
  create: (body) => post('/payments/', body),
  void: (id) => post(`/payments/${id}/void/`),
}

export const billingRuns = {
  list: (params) => list('/billing-runs/', params),
}

export const deposits = {
  list: (params) => list('/deposits/', params),
  record: (body) => post('/deposits/record/', body),
  cashPosition: (period) => get('/deposits/cash-position/', { period }),
}

export const vans = {
  list: (params) => list('/vans/', params),
  create: (body) => post('/vans/', body),
  update: (id, body) => patch(`/vans/${id}/`, body),
  remove: (id) => del(`/vans/${id}/`),
  assignDriver: (id, driver) => post(`/vans/${id}/assign-driver/`, { driver }),
  position: (id, body) => post(`/vans/${id}/position/`, body),
  alerts: (params) => get('/vans/alerts/', params),
  kpis: () => get('/vans/kpis/'),
}

export const maintenance = {
  list: (params) => list('/maintenance/', params),
  create: (body) => post('/maintenance/', body),
  update: (id, body) => patch(`/maintenance/${id}/`, body),
  remove: (id) => del(`/maintenance/${id}/`),
  close: (id, body) => post(`/maintenance/${id}/close/`, body || {}),
}

export const fuelLogs = {
  list: (params) => list('/fuel-logs/', params),
  create: (body) => post('/fuel-logs/', body),
  update: (id, body) => patch(`/fuel-logs/${id}/`, body),
  remove: (id) => del(`/fuel-logs/${id}/`),
}

export const live = {
  snapshot: () => get('/live/'),
}

// Reports return `{ rows, ... }` as JSON, or a file when `format` is set.
const report = (path) => ({
  load: (params) => get(`/reports/${path}/`, params),
  export: (params) => download(`/reports/${path}/`, params),
})

export const reports = {
  wasteCollection: report('waste-collection'),
  serviceSeries: report('service-series'),
  wardCollection: report('ward-collection'),
  billCollection: report('bill-collection'),
  billStatus: report('bill-status'),
  customerCollection: report('customer-collection'),
  customerBillStatus: report('customer-bill-status'),
  reconciliation: report('reconciliation'),
  kpis: (params) => get('/reports/kpis/', params),
  wasteByZone: (params) => get('/reports/waste-by-zone/', params),
  complaintSummary: (params) => get('/reports/complaint-summary/', params),
  customerFunnel: () => get('/reports/customer-funnel/'),
  dashboard: (params) => get('/reports/dashboard/', params),
  cityCollection: report('city-collection'),
  // City Oversight (no money): growth, complaints, registers, targets.
  serviceTrend: report('service-trend'),
  complaintPerformance: report('complaint-performance'),
  complaintsOverdue: report('complaints-overdue'),
  register: (kind) => report(`register/${kind}`),
  agencyTargets: report('agency-targets'),
  oversight: (params) => get('/reports/oversight/', params),
  // Agency Reports: the same reports narrowed to one agency, plus the scorecard.
  agency: {
    scorecard: report('agency/scorecard'),
    complaintPerformance: report('agency/complaint-performance'),
    complaintsOverdue: report('agency/complaints-overdue'),
    register: (kind) => report(`agency/register/${kind}`),
    contract: (params) => get('/reports/agency/contract/', params),
    cashInHand: report('agency/cash-in-hand'),
    duesAgeing: report('agency/dues-ageing'),
    collectionSheet: report('agency/collection-sheet'),
    missedHoldings: report('agency/missed-holdings'),
    fuel: report('agency/fuel'),
    maintenance: report('agency/maintenance'),
    surveyProgress: report('agency/survey-progress'),
    repeatComplaints: report('agency/repeat-complaints'),
    routeCompletion: report('agency/route-completion'),
    billingRuns: report('agency/billing-runs'),
    attendance: report('agency/attendance'),
    monthlyPack: report('agency/monthly-pack'),
  },
}

export const ai = {
  ask: (question) => post('/ai/ask/', { question }),
  facts: () => get('/ai/facts/'),
}
