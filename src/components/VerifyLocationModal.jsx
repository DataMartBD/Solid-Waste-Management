import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MapContainer, Marker, Circle, CircleMarker, Tooltip, useMap, useMapEvents } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { Modal, ModalActions } from './Modal.jsx'
import { BaseTiles, MapResizer } from './mapUtils.jsx'
import MapFilters, { duesOptions, matchesDues, useDebounced } from './MapFilters.jsx'
import { IconMap, IconCheck, IconAlert, IconRefresh, IconExpand, IconMinimize } from './Icons.jsx'
import { useData } from '../context/DataContext.jsx'
import { useLang } from '../i18n/index.jsx'

// Location verification: capture the device position, show it on the map, let
// the verifier place the pin exactly on the holding, then confirm.
//
// The position is set on the map only — the coordinates are shown as a readout,
// never as an editable field. Pointing at a gate you can see is a judgement
// someone standing there can make; typing six decimal places from a desk is not,
// and a verified location has to mean the former.

// Khulna, used only to frame the map before a reading arrives.
const FALLBACK_CENTRE = [22.836, 89.53]

const round6 = (v) => Number(Number(v).toFixed(6))

const pinIcon = L.divIcon({
  className: 'verify-pin',
  html: '<span></span>',
  iconSize: [26, 26],
  iconAnchor: [13, 13],
})

// Re-centre when a fresh GPS reading arrives. Deliberately keyed on the reading,
// not the pin, so dragging does not fight the map back to centre.
function Recentre({ fix, moved }) {
  const map = useMap()
  useEffect(() => {
    // Never pull the map away from a pin the verifier placed themselves.
    if (fix && !moved) map.setView([fix.lat, fix.lng], Math.max(map.getZoom(), 17), { animate: true })
  }, [fix, moved, map])
  return null
}

// Tapping the map moves the pin — easier than dragging on a phone.
function ClickToPlace({ onPlace }) {
  useMapEvents({ click: (e) => onPlace(round6(e.latlng.lat), round6(e.latlng.lng)) })
  return null
}

// Other holdings in the ward, as faint reference dots: "the next building on
// this road is here" helps place the pin. A tap on a dot bubbles through to the
// map (Leaflet's default for vector layers), so it still moves the pin — the
// dots only answer to hover, with a tooltip.
const NEIGHBOUR_PIN = { color: '#ffffff', weight: 1, fillColor: '#8a968f', fillOpacity: 0.75 }
const NeighbourPins = memo(function NeighbourPins({ holdings }) {
  return holdings.map((h) => (
    <CircleMarker key={h.id} center={[h.lat, h.lng]} radius={5} pathOptions={NEIGHBOUR_PIN}>
      <Tooltip direction="top" offset={[0, -4]}>{h.holdingNo || h.id}{h.ownerName ? ` · ${h.ownerName}` : ''}</Tooltip>
    </CircleMarker>
  ))
})

// `saving` covers the round trip to POST /{collection}/{id}/verify/ — the server
// stamps who verified and when, and rejects a pin outside Bangladesh, so the
// confirm button stays locked until it answers.
export default function VerifyLocationModal({ household, verifierName, busy, saving, error, fix, onRecapture, onConfirm, onClose }) {
  const { t, n, digits, wardName } = useLang()
  const { holdings } = useData() || {}

  // --- neighbours and their filters ---------------------------------------- #
  const noFilters = useMemo(() => ({
    q: '', road: household?.road || '', dues: 'all', loc: 'all', neighbours: true, accuracy: true,
  }), [household?.road])
  const [filters, setFilters] = useState(noFilters)
  const setFilter = (key, value) => setFilters((f) => ({ ...f, [key]: value }))
  const query = useDebounced(filters.q).trim().toLowerCase()

  // Same ward, already on the map, and not the holding being verified.
  const neighbours = useMemo(() => (holdings || []).filter((h) => h.id !== household?.id
    && h.ward === household?.ward && Number.isFinite(h.lat) && Number.isFinite(h.lng)),
  [holdings, household?.id, household?.ward])
  const roadOptions = useMemo(
    () => [...new Set(neighbours.map((h) => h.road).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [neighbours],
  )
  const shownNeighbours = useMemo(() => neighbours.filter((h) => {
    if (filters.road && h.road !== filters.road) return false
    if (!matchesDues(filters.dues, h.dues)) return false
    if (filters.loc === 'verified' && !h.verified) return false
    if (filters.loc === 'unverified' && h.verified) return false
    if (query && !`${h.id} ${h.holdingNo || ''} ${h.ownerName || ''}`.toLowerCase().includes(query)) return false
    return true
  }), [neighbours, filters.road, filters.dues, filters.loc, query])
  const filtered = JSON.stringify(filters) !== JSON.stringify(noFilters)

  // The pin the verifier is about to commit. Starts at the GPS reading and
  // follows it on every recapture, but they may move it.
  const [point, setPoint] = useState(null)
  const [moved, setMoved] = useState(false)
  const [fs, setFs] = useState(false)
  const markerRef = useRef(null)

  // A reading only moves the pin if the verifier has not already placed it.
  // Without this, a slow fix landing after they tapped the gate would discard
  // their judgement *and* re-attach the instrument's accuracy to a hand-placed
  // point — defeating the guarantee from the other direction.
  useEffect(() => {
    if (!fix || moved) return
    setPoint({ lat: fix.lat, lng: fix.lng })
  }, [fix, moved])

  // Re-verifying a holding that already has a location: start from where it is.
  useEffect(() => {
    if (fix || point) return
    if (Number.isFinite(household?.lat) && Number.isFinite(household?.lng)) {
      setPoint({ lat: household.lat, lng: household.lng })
    }
  }, [household, fix, point])

  useEffect(() => {
    if (!fs) return
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setFs(false) } }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [fs])

  const place = (lat, lng) => { setPoint({ lat, lng }); setMoved(true) }

  const markerHandlers = useMemo(() => ({
    dragend() {
      const ll = markerRef.current?.getLatLng()
      if (ll) place(round6(ll.lat), round6(ll.lng))
    },
  }), [])

  const centre = point ? [point.lat, point.lng] : FALLBACK_CENTRE

  const mapInner = (
    <>
      <MapContainer
        key={fs ? 'fs' : 'inline'}
        center={centre}
        zoom={point ? 17 : 13}
        scrollWheelZoom
        preferCanvas
        style={{ height: '100%', width: '100%' }}
      >
        <BaseTiles />
        <MapResizer watch={fs} />
        <Recentre fix={fix} moved={moved} />
        <ClickToPlace onPlace={place} />
        {filters.neighbours && <NeighbourPins holdings={shownNeighbours} />}
        {point && (
          <>
            {/* the device's stated margin of error, only while the pin is still its reading */}
            {filters.accuracy && !moved && fix?.accuracy != null && (
              <Circle center={centre} radius={fix.accuracy}
                // A real colour, not var(--brand): the map draws on canvas, which cannot read CSS variables.
                pathOptions={{ color: '#0f7b4e', weight: 1, fillOpacity: 0.12 }} />
            )}
            <Marker position={centre} icon={pinIcon} draggable eventHandlers={markerHandlers} ref={markerRef} />
          </>
        )}
      </MapContainer>
      <button type="button" className="map-fs-btn" onClick={() => setFs((v) => !v)}>
        {fs
          ? <><IconMinimize size={15} /> {t('households.verify.exitFullscreen')}</>
          : <><IconExpand size={15} /> {t('households.verify.fullscreen')}</>}
      </button>
      {!point && !busy && <div className="verify-map-empty">{t('households.verify.noFix')}</div>}
    </>
  )

  const readout = (
    <div className="verify-readout">
      <div>
        <div className="tiny muted-3">{t('households.field.latitude')}</div>
        <div className="mono" style={{ fontWeight: 600 }}>{point ? digits(point.lat.toFixed(6)) : '—'}</div>
      </div>
      <div>
        <div className="tiny muted-3">{t('households.field.longitude')}</div>
        <div className="mono" style={{ fontWeight: 600 }}>{point ? digits(point.lng.toFixed(6)) : '—'}</div>
      </div>
      <div>
        <div className="tiny muted-3">{t('households.field.accuracy')}</div>
        <div style={{ fontWeight: 600 }}>
          {moved
            ? <span className="tiny muted">{t('households.verify.placedByHand')}</span>
            : fix?.accuracy != null ? t('households.metres', { n: n(fix.accuracy) }) : '—'}
        </div>
      </div>
    </div>
  )

  // The pin being verified is never filtered: these only affect the neighbours.
  const panel = (
    <aside className="verify-map-side">
      <MapFilters bare
        search={filters.q} onSearch={(v) => setFilter('q', v)} searchPlaceholder={t('mapFilters.search')}
        onChange={setFilter} onReset={() => setFilters(noFilters)} filtered={filtered}
        selects={[
          { key: 'road', label: t('mapFilters.road'), value: filters.road, options: [
            { value: '', label: t('mapFilters.allRoads') },
            ...roadOptions.map((r) => ({ value: r, label: r })),
          ] },
          { key: 'dues', label: t('mapFilters.dues'), value: filters.dues, options: duesOptions(t) },
          { key: 'loc', label: t('mapFilters.location'), value: filters.loc, options: [
            { value: 'all', label: t('mapFilters.locAll') },
            { value: 'verified', label: t('mapFilters.locVerified') },
            { value: 'unverified', label: t('mapFilters.locUnverified') },
          ] },
        ]}
        toggles={[
          { key: 'neighbours', label: t('households.verify.showNeighbours'), checked: filters.neighbours },
          { key: 'accuracy', label: t('households.verify.showAccuracy'), checked: filters.accuracy },
        ]}
        summary={t('mapFilters.showingHoldings', { shown: n(shownNeighbours.length), total: n(neighbours.length) })}
      />
    </aside>
  )

  // Fullscreen keeps the readout and the confirm action on screen — the whole
  // point of the big map is to place the pin and commit without leaving it.
  if (fs) {
    return createPortal(
      <div className="map-portal verify-portal">
        <div className="verify-map-grid" style={{ flex: 1, minHeight: 0 }}>
          <div className="leaflet-shell verify-map" style={{ border: 'none', borderRadius: 0, height: '100%' }}>{mapInner}</div>
          {panel}
        </div>
        <div className="verify-portal-foot">
          <div className="grow">
            <div style={{ fontWeight: 700 }}>{household.head}</div>
            <div className="tiny muted-3">
              {t('households.verify.holding', { holding: digits(household.holding) })} · {household.road} · {wardName(household.ward)}
            </div>
          </div>
          {readout}
          <div className="row gap-8">
            <button type="button" className="btn btn-ghost" onClick={() => setFs(false)}>
              <IconMinimize size={15} /> {t('households.verify.exitFullscreen')}
            </button>
            <button type="button" className="btn btn-primary" onClick={() => onConfirm(commit(point, fix, moved))} disabled={!point || busy || saving}>
              {saving ? <span className="spinner" /> : <IconCheck size={15} />} {saving ? t('households.verify.saving') : t('households.verify.confirm')}
            </button>
          </div>
        </div>
      </div>,
      document.body,
    )
  }

  return (
    <Modal
      title={t('households.verify.title')}
      subtitle={`${household.head} · ${t('households.verify.holding', { holding: digits(household.holding) })}`}
      onClose={onClose}
      width={960}
    >
      <div className="verify-id">
        <div>
          <div className="tiny muted-3">{t('households.col.ward')}</div>
          <div style={{ fontWeight: 600 }}>{wardName(household.ward)}</div>
        </div>
        <div>
          <div className="tiny muted-3">{t('households.col.road')}</div>
          <div style={{ fontWeight: 600 }}>{household.road}</div>
        </div>
        <div>
          <div className="tiny muted-3">{t('households.verify.verifier')}</div>
          <div style={{ fontWeight: 600 }}>{verifierName}</div>
        </div>
      </div>

      {busy && (
        <div className="form-note info" style={{ marginTop: 12 }}>
          <IconMap size={15} /><span>{t('households.verify.locating')}</span>
        </div>
      )}
      {error && !busy && (
        <div className="form-note bad" style={{ marginTop: 12 }}>
          <IconAlert size={15} /><span>{error}</span>
        </div>
      )}

      <div className="verify-map-grid verify-map-frame" style={{ marginTop: 14 }}>
        <div className="verify-map">{mapInner}</div>
        {panel}
      </div>

      {readout}
      <div className="tiny muted-3 mt-8">{t('households.verify.placeHint')}</div>

      <ModalActions>
        <button type="button" className="btn btn-ghost" onClick={onClose}>{t('common.cancel')}</button>
        <button type="button" className="btn btn-ghost" onClick={onRecapture} disabled={busy || saving}>
          <IconRefresh size={15} /> {busy ? t('households.verifying') : t('households.verify.recapture')}
        </button>
        <button type="button" className="btn btn-primary" onClick={() => onConfirm(commit(point, fix, moved))} disabled={!point || busy || saving}>
          {saving ? <span className="spinner" /> : <IconCheck size={15} />} {saving ? t('households.verify.saving') : t('households.verify.confirm')}
        </button>
      </ModalActions>
    </Modal>
  )
}

// What actually gets written. A pin the verifier placed is no longer the
// instrument's reading, so the GPS accuracy figure is dropped rather than
// carried forward as a stale claim about precision.
function commit(point, fix, moved) {
  if (!point) return null
  return {
    lat: point.lat,
    lng: point.lng,
    accuracy: moved ? null : (fix?.accuracy ?? null),
    placedByHand: moved,
  }
}
