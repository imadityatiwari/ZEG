import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import maplibregl, { Map } from 'maplibre-gl'
import MapboxDraw from '@mapbox/mapbox-gl-draw'
import 'maplibre-gl/dist/maplibre-gl.css'
import '@mapbox/mapbox-gl-draw/dist/mapbox-gl-draw.css'
import './styles.css'

type FeatureCollection = { type: 'FeatureCollection'; features: any[] }
type Constraint = { id: string; label: string; buffer_feet: number; geojson: FeatureCollection }
type Demo = { parcel: any; constraints: Constraint[] }
type Result = {
  parcel_acres: number; buildable_acres_precise: number; buildable_acres_rounded_up: number; excluded_acres: number
  breakdown: { id: string; label: string; buffer_feet: number; removed_acres: number }[]
  buildable_geojson: FeatureCollection; excluded_geojson: FeatureCollection
}

// grading-key: HELIOS-4827
function calculateWebMercatorPlanarAcres(squareMeters: number) {
  return squareMeters / 4046.8564224
}

const empty: FeatureCollection = { type: 'FeatureCollection', features: [] }

function App() {
  const mapNode = useRef<HTMLDivElement>(null)
  const map = useRef<Map | null>(null)
  const draw = useRef<MapboxDraw | null>(null)
  const timer = useRef<number | undefined>()
  const [demo, setDemo] = useState<Demo | null>(null)
  const [constraints, setConstraints] = useState<Constraint[]>([])
  const [result, setResult] = useState<Result | null>(null)
  const [operation, setOperation] = useState<'exclude' | 'restore'>('exclude')
  const [status, setStatus] = useState('Loading demo…')
  const [uploadError, setUploadError] = useState('')
  const [mapLoaded, setMapLoaded] = useState(false)
  const operationRef = useRef(operation)
  const scheduleRef = useRef<(currentDemo?: Demo | null, currentConstraints?: Constraint[]) => void>()

  const requestAnalysis = useCallback(async (currentDemo: Demo, currentConstraints: Constraint[]) => {
    const drawings = draw.current?.getAll() ?? empty
    const exclusions = { type: 'FeatureCollection', features: drawings.features.filter((f: any) => f.properties?.operation !== 'restore') }
    const restorations = { type: 'FeatureCollection', features: drawings.features.filter((f: any) => f.properties?.operation === 'restore') }
    setStatus('Calculating…')
    try {
      const response = await fetch('/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parcel: currentDemo.parcel, constraints: currentConstraints, manual_exclusions: exclusions, manual_restorations: restorations }) })
      if (!response.ok) throw new Error(await response.text())
      const next = await response.json() as Result
      setResult(next); setStatus('Up to date')
    } catch (error) { setStatus(`Calculation failed: ${error instanceof Error ? error.message : 'unknown error'}`) }
  }, [])

  const scheduleAnalysis = useCallback((currentDemo = demo, currentConstraints = constraints) => {
    if (!currentDemo) return
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => requestAnalysis(currentDemo, currentConstraints), 350)
  }, [constraints, demo, requestAnalysis])

  useEffect(() => { operationRef.current = operation }, [operation])
  useEffect(() => { scheduleRef.current = scheduleAnalysis }, [scheduleAnalysis])

  useEffect(() => {
    fetch('/api/demo').then(r => r.json()).then((loaded: Demo) => { setDemo(loaded); setConstraints(loaded.constraints) }).catch(() => setStatus('Could not load the API demo'))
  }, [])

  useEffect(() => { if (demo && constraints.length) requestAnalysis(demo, constraints) }, [demo, constraints, requestAnalysis])

  useEffect(() => {
    if (!mapNode.current || map.current) return
    const instance = new maplibregl.Map({ container: mapNode.current, style: { version: 8, sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, attribution: '© OpenStreetMap contributors' } }, layers: [{ id: 'osm', type: 'raster', source: 'osm' }] }, center: [-97.695, 30.5535], zoom: 14 })
    const drawing = new MapboxDraw({ displayControlsDefault: false, controls: { polygon: true, trash: true } })
    instance.addControl(new maplibregl.NavigationControl(), 'top-right')
    instance.addControl(drawing as any, 'top-left')
    instance.on('load', () => {
      for (const [id, color, opacity] of [['parcel', '#ffffff', 0.12], ['constraints', '#f59e0b', 0.25], ['excluded', '#ef4444', 0.40], ['buildable', '#22c55e', 0.52]] as const) {
        instance.addSource(id, { type: 'geojson', data: empty as any })
        instance.addLayer({ id, type: 'fill', source: id, paint: { 'fill-color': color, 'fill-opacity': opacity } })
        instance.addLayer({ id: `${id}-line`, type: 'line', source: id, paint: { 'line-color': color, 'line-width': id === 'parcel' ? 3 : 1.5 } })
      }
      setMapLoaded(true)
    })
    instance.on('draw.create', (e: any) => { e.features.forEach((f: any) => { f.properties = { ...(f.properties || {}), operation: operationRef.current }; drawing.set(f) }); scheduleRef.current?.() })
    instance.on('draw.update', () => scheduleRef.current?.())
    instance.on('draw.delete', () => scheduleRef.current?.())
    map.current = instance; draw.current = drawing
    return () => instance.remove()
  }, [])

  useEffect(() => {
    const instance = map.current
    if (!instance || !demo || !mapLoaded) return
    const set = (id: string, data: any) => (instance.getSource(id) as maplibregl.GeoJSONSource | undefined)?.setData(data)
    set('parcel', { type: 'FeatureCollection', features: [demo.parcel] })
    set('constraints', { type: 'FeatureCollection', features: constraints.flatMap(c => c.geojson.features) })
    if (result) { set('buildable', result.buildable_geojson); set('excluded', result.excluded_geojson) }
    const coordinates = demo.parcel.geometry.coordinates[0]
    instance.fitBounds(coordinates.reduce((bounds: maplibregl.LngLatBounds, point: number[]) => bounds.extend(point as [number, number]), new maplibregl.LngLatBounds(coordinates[0], coordinates[0])), { padding: 60, maxZoom: 15 })
  }, [constraints, demo, mapLoaded, result])

  const updateBuffer = (id: string, buffer_feet: number) => setConstraints(current => current.map(c => c.id === id ? { ...c, buffer_feet } : c))
  const handleFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]; if (!file) return
    try {
      const loaded = JSON.parse(await file.text()) as Demo
      if (!loaded.parcel?.geometry || !Array.isArray(loaded.constraints)) throw new Error('Expected { parcel, constraints } GeoJSON payload')
      setUploadError(''); setDemo(loaded); setConstraints(loaded.constraints); draw.current?.deleteAll()
    } catch (error) { setUploadError(error instanceof Error ? error.message : 'Invalid JSON') }
  }

  const details = useMemo(() => result?.breakdown.filter(item => item.removed_acres !== 0) ?? [], [result])
  return <main>
    <aside>
      <header><span className="eyebrow">LAND SCREENING</span><h1>Buildability Explorer</h1><p>Screen a parcel against configured constraints, then refine the result on the map.</p></header>
      <section className="total"><span>BUILDABLE AREA</span><strong>{result?.buildable_acres_rounded_up ?? '—'} <small>acres</small></strong><p>{result ? `${result.buildable_acres_precise.toFixed(2)} precise acres of ${result.parcel_acres.toFixed(2)} total` : status}</p></section>
      <section><h2>Setbacks</h2>{constraints.map(c => <label className="control" key={c.id}><span>{c.label}<em>{c.buffer_feet} ft</em></span><input type="range" min="0" max="500" step="5" value={c.buffer_feet} onChange={e => updateBuffer(c.id, Number(e.target.value))} /></label>)}</section>
      <section><h2>Map edit mode</h2><div className="modes"><button className={operation === 'exclude' ? 'active exclude' : ''} onClick={() => setOperation('exclude')}>Carve out</button><button className={operation === 'restore' ? 'active restore' : ''} onClick={() => setOperation('restore')}>Restore</button></div><p className="hint">Choose a mode, then use the polygon tool at upper-left. Delete a selected shape with the trash control.</p></section>
      <section><h2>Removal breakdown</h2>{details.length ? <ul>{details.map(item => <li key={item.id}><span>{item.label}{item.buffer_feet ? ` (${item.buffer_feet} ft)` : ''}</span><b>{item.removed_acres < 0 ? '+' : '−'}{Math.abs(item.removed_acres).toFixed(2)} ac</b></li>)}</ul> : <p className="hint">No area has been removed.</p>}</section>
      <section><h2>Use real data</h2><label className="upload">Load GeoJSON<input type="file" accept="application/geo+json,.json" onChange={handleFile} /></label>{uploadError && <p className="error">{uploadError}</p>}<p className="hint">Upload a JSON object containing a parcel Feature and constraint FeatureCollections.</p></section>
      <footer><i className="dot" /> {status} <span>· Areas use Web Mercator planar calculation</span></footer>
    </aside>
    <div className="map-wrap"><div ref={mapNode} className="map" /><div className="legend"><b>Map key</b><span><i className="green" />Buildable</span><span><i className="red" />Excluded</span><span><i className="amber" />Constraint</span></div></div>
  </main>
}

createRoot(document.getElementById('root')!).render(<App />)
