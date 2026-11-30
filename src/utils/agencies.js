// The agencies a picker offers: active ones only. A suspended, expired or
// terminated agency takes no new buildings or accounts. The one a record is
// already saved with stays listed, so opening that record does not silently
// blank its agency.
export function pickableAgencies(agencies, current = '') {
  return (agencies || []).filter((a) => (a.status || 'active') === 'active' || a.id === current)
}

// The wards a signed-in account may work in, as ids — or null for "every ward"
// (a super admin, or an account whose scope cannot be narrowed here). A
// narrowed account (a supervisor, a collector, an agency's staff) is refused
// by the server outside these, so pickers offer only them: its own wards, its
// zone's, its city's, or its agency's cities'.
export function myWardIds(user, wards, agencies) {
  if (!user || user.roleKey === 'super_admin') return null
  if (user.scopeKind === 'ward') return user.scopeWards?.length ? user.scopeWards : null
  if (user.scopeKind === 'zone') return user.zoneWards?.length ? user.zoneWards : null
  const all = wards || []
  if (user.scopeKind === 'city' && user.city) return all.filter((w) => w.city === user.city).map((w) => w.id)
  const own = user.agency && (agencies || []).find((a) => a.id === user.agency)
  const ids = own ? (own.cities?.length ? own.cities : own.city ? [own.city] : []) : []
  return ids.length ? all.filter((w) => ids.includes(w.city)).map((w) => w.id) : null
}
