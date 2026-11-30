// Which roles may reach which screen.
//
// The mock app gated on "is signed in" only, and the sidebar offered every page
// to everybody — a KCC Viewer could open the route planner and a collector could
// open the billing run. The server now enforces real permissions, so the UI has
// to agree with it: a page a role cannot use should not be reachable or listed,
// rather than loading and then failing on the first write.
//
// This map is the single source of truth, read by both the router (App.jsx) and
// the sidebar (Layout.jsx). Keys are `roleKey` values from the API.

export const ROLES = ['collector', 'bill_collector', 'supervisor', 'agency_admin', 'super_admin', 'kcc_viewer', 'data_entry']

const ALL = ROLES
// The Bill Collector collects household bills and nothing else: Billing, the
// holding list and a building's families (to see who owes), and their profile.
const BILL = 'bill_collector'
// The Data Entry Operator registers holdings, their households and surveys —
// only their own entries — and reaches nothing else.
const ENTRY = 'data_entry'
const OFFICE = ['supervisor', 'agency_admin', 'super_admin']
// Both administrators. They reach the same *pages*; what separates them is what
// the server sends back — an agency admin's lists are narrowed to their own
// contractor. Access control by row, not by screen, so there is no second copy
// of the tenancy rule here to drift out of step with the one on the server.
//
// There is deliberately no super-admin-only *page*. What only a super admin may
// do — redraw the city's wards, register an agency, run the month's billing over
// every contractor — are individual actions inside shared screens, and the
// server refuses them per action. A page-level rule here would be a second,
// coarser copy of that.
const ADMINS = ['agency_admin', 'super_admin']

//: path -> roles allowed. A path absent from this map is open to any signed-in user.
export const ROUTE_ACCESS = {
  // The Daily Dashboard: today's work in the user's own area. Not the City
  // Viewer's — the City Dashboard is theirs.
  '/app/dashboard': ['collector', ...OFFICE],
  // City Dashboard: summary, daily pickup, growth, complaint performance,
  // registers, targets and KPIs — the City Corporation's reports, no money.
  // The City Viewer's own screen, and the super admin's — no one else's. (The
  // old /app/city and /app/oversight addresses are plain redirects to it.)
  '/app/city-dashboard': ['kcc_viewer', 'super_admin'],
  '/app/live': ROLES.filter((r) => r !== BILL && r !== ENTRY),
  // The property register sits alongside Households and answers to the same
  // roles. It was reachable by every signed-in user until this entry existed —
  // a path absent from this map is open, which is easy to miss when adding one.
  '/app/holdings': ['collector', BILL, ENTRY, ...OFFICE],
  // Registering or editing a building. Collectors find unregistered buildings
  // in the field, so they may add and correct them — the server confines them
  // to their own wards. `:id` is matched as a parameter — see `canAccess`.
  '/app/holdings/new': ['collector', ENTRY, ...OFFICE],
  '/app/holdings/:id/edit': ['collector', ENTRY, ...OFFICE],
  // A building's families. Collectors read it on the doorstep, so it matches
  // the register it hangs off rather than the narrower editor.
  '/app/holdings/:id/households': ['collector', BILL, ENTRY, ...OFFICE],
  // A collector's own round. Read-only roles have nothing to do here.
  '/app/collection': ['collector', ...OFFICE],
  '/app/routes': ['collector', ...OFFICE],
  // Planning who walks what is a supervisor's job.
  '/app/route-plan': OFFICE,
  // Door-to-door surveys. Collectors are the ones holding the clipboard, so
  // they need it as much as the office does.
  '/app/surveys': ['collector', ENTRY, ...OFFICE],
  // Recording a survey is the collector's own job, so it matches the list.
  '/app/surveys/new': ['collector', ENTRY, ...OFFICE],
  '/app/complaints': ['collector', ...OFFICE],
  '/app/billing': [BILL, ...OFFICE],
  '/app/fleet': OFFICE,
  '/app/collectors': OFFICE,
  // Contracts, licences and remittances — what KCC holds a contractor to. The
  // corporation's own screen, so a contractor does not get it: they would be
  // reading their own contract terms on a page built to set them, and the
  // server refuses every write on it anyway.
  //
  // Their agency's *name* still reaches them; that comes from the agency list,
  // which every signed-in user loads for the pickers elsewhere.
  '/app/agencies': ['super_admin'],
  // Operator accounts. Agency-admin only on *both* verbs — unlike every other
  // page, the server restricts reading too, because the list is every
  // operator's phone number, national ID and next of kin.
  // Supervisors too: they add and manage the collectors of their own area.
  '/app/users': [...ADMINS, 'supervisor'],
  // Cities and the type lists are the corporation's own master data: only a
  // super admin writes them, so only a super admin is shown the page.
  '/app/setup': ['super_admin'],
  // Operations Reports (collection, staff, complaints, fleet, records, contract)
  // and Finance Reports (billing, dues, cash): the agency's own people (own
  // agency, own wards) and the super admin. The City Viewer has the City
  // Dashboard instead. The old /app/reports, /app/reports-customer and
  // /app/agency-reports addresses redirect here.
  '/app/operations-reports': OFFICE,
  '/app/finance-reports': OFFICE,
  '/app/profile': ALL,
}

// `/app/holdings/:id/edit` has to match `/app/holdings/HLD-KCC-000001/edit`.
// An exact-key lookup would miss it, and a path absent from the map is open —
// so the entry would have looked like a rule while enforcing nothing.
function matches(pattern, path) {
  if (!pattern.includes(':')) return pattern === path
  const want = pattern.split('/')
  const got = path.split('/')
  if (want.length !== got.length) return false
  return want.every((part, i) => part.startsWith(':') ? got[i] !== '' : part === got[i])
}

export function canAccess(path, user) {
  if (!user) return false
  // Longest pattern first, so a specific rule beats a general one and a literal
  // segment beats a parameter.
  const pattern = Object.keys(ROUTE_ACCESS)
    .filter((p) => matches(p, path))
    .sort((a, b) => b.split('/').filter((s) => !s.startsWith(':')).length
                  - a.split('/').filter((s) => !s.startsWith(':')).length)[0]
  if (!pattern) return true
  return ROUTE_ACCESS[pattern].includes(user.roleKey)
}

// Where to send a user who has no business on the page they asked for. The server
// supplies `home` per role; fall back to the first page they can actually open.
export function homeFor(user) {
  if (!user) return '/login'
  if (user.home && canAccess(user.home, user)) return user.home
  // Only real landing pages: sending somebody to a blank "register a building"
  // form because it happens to be the first thing they may open would be an
  // odd place to land.
  return Object.keys(ROUTE_ACCESS)
    .filter((path) => !path.includes(':') && !path.endsWith('/new'))
    .find((path) => canAccess(path, user)) || '/app/profile'
}
