import { useEffect } from 'react'
import { TileLayer, useMap } from 'react-leaflet'
import L from 'leaflet'
import { useTheme } from '../context/ThemeContext.jsx'

// Invalidate Leaflet's size when `watch` changes (e.g. entering/exiting fullscreen)
// so tiles re-tile to the new container dimensions.
export function MapResizer({ watch }) {
  const map = useMap()
  useEffect(() => {
    const t = setTimeout(() => map.invalidateSize(), 220)
    return () => clearTimeout(t)
  }, [watch, map])
  return null
}

// Frames the map on `points` ({lat, lng}). Re-runs only when `fitKey` changes —
// key it on the filters, not the data, so a background refresh never yanks the
// map away from where someone has panned it.
export function FitToPoints({ points, fitKey, maxZoom = 17, padding = 30 }) {
  const map = useMap()
  useEffect(() => {
    if (!points.length) return
    const id = setTimeout(() => {
      map.invalidateSize()
      if (points.length === 1) map.setView([points[0].lat, points[0].lng], maxZoom)
      else map.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lng])), { padding: [padding, padding], maxZoom })
    }, 60)
    return () => clearTimeout(id)
  }, [map, fitKey]) // eslint-disable-line react-hooks/exhaustive-deps
  return null
}

// The one base map every page uses: Esri World Street Map, which needs no API
// key (CARTO's tiles now do, and draw "API KEY REQUIRED" without one). Esri has
// no dark street style, so dark theme darkens the same tiles with a CSS filter
// (`.tiles-dark` in app.css) — markers and popups are not affected.
const ESRI_STREET = {
  url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
  attribution: 'Tiles &copy; Esri &mdash; Source: Esri, HERE, Garmin, USGS, OpenStreetMap contributors',
}

export function BaseTiles(props) {
  const { theme } = useTheme()
  return (
    <TileLayer
      key={theme}
      url={ESRI_STREET.url}
      attribution={ESRI_STREET.attribution}
      className={theme === 'dark' ? 'tiles-dark' : ''}
      maxNativeZoom={19}
      maxZoom={19}
      updateWhenZooming={false}
      keepBuffer={4}
      {...props}
    />
  )
}
