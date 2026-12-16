import { useLiveQuery } from 'dexie-react-hooks'
import { ArrowLeft, Binoculars, Compass } from '@phosphor-icons/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import * as SunCalc from 'suncalc'
import { liveTrails, liveWaypoints } from '../../lib/db'
import { degToCompass } from '../../lib/geo'
import { buildGround, fetchDrape, inExtent, localSampler, toLocal, type GroundData } from '../../lib/ground3d'
import type { Parcel } from '../../lib/parcels'
import type { WaypointType } from '../../lib/types'
import { useApp } from '../AppContext'
import { TYPE_ICON } from '../icons'
import { Button, IconButton, InlineError, SectionLabel, Segmented, Stat, pushSheet } from '../ui'
import type { GroundMode, Pin3D, SceneHandle, Trail3D } from './ground3d/scene'

/**
 * 3D ground (Pro): the parcel as a relief model with the hunter's pins and trails on it,
 * the sun for any hour of the day, and the scent cone from a chosen stand.
 */
const CODE: Record<WaypointType, string> = { stand: 'ST', blind: 'BL', camera: 'CM', scrape: 'SC', rub: 'RB', bedding: 'BD', food: 'FD', water: 'WT', funnel: 'FN', access: 'AC', blood: 'BT', other: 'PT' }
const HOT = new Set<WaypointType>(['stand', 'blind'])
const MODES: Array<{ value: GroundMode; label: string }> = [
  { value: 'layers', label: 'Layers' },
  { value: 'contours', label: 'Contours' },
  { value: 'satellite', label: 'Satellite' },
]

type Phase = 'elevation' | 'imagery' | 'model' | 'ready' | 'error'

export default function Ground3DView({ parcel, windDir, windMph, onClose }: { parcel: Parcel; windDir?: number; windMph?: number; onClose: () => void }) {
  const { settings } = useApp()
  const metric = settings.units === 'metric'
  const stageRef = useRef<HTMLDivElement>(null)
  const labelsRef = useRef<HTMLDivElement>(null)
  const sceneRef = useRef<SceneHandle | null>(null)
  const [phase, setPhase] = useState<Phase>('elevation')
  const [error, setError] = useState<string | null>(null)
  const [data, setData] = useState<GroundData | null>(null)
  const [drapeOk, setDrapeOk] = useState(true)
  const [mode, setMode] = useState<GroundMode>('layers')
  const [exag, setExag] = useState(1.8)
  const [scent, setScent] = useState(true)
  const [selected, setSelected] = useState<number | null>(null)
  const [date, setDate] = useState(() => {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  })
  const [sunPos, setSunPos] = useState(() => {
    const d = new Date()
    return d.getHours() * 60 + d.getMinutes()
  })
  const [attempt, setAttempt] = useState(0)
  const waypoints = useLiveQuery(liveWaypoints, [])
  const trails = useLiveQuery(liveTrails, [])
  const reduced = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches

  // Escape and the hardware back button close this view before anything under it
  useEffect(() => pushSheet(onClose), [onClose])

  // Build: elevation, then imagery, then the scene (three.js arrives as its own chunk)
  useEffect(() => {
    const ac = new AbortController()
    let scene: SceneHandle | null = null
    setPhase('elevation')
    setError(null)
    ;(async () => {
      try {
        const ground = await buildGround(parcel.geometry, ac.signal)
        if (ac.signal.aborted) return
        setData(ground)
        setPhase('imagery')
        let drape: HTMLCanvasElement | null = null
        try {
          drape = await fetchDrape(ground.extent, ac.signal)
        } catch {
          setDrapeOk(false)
        }
        if (ac.signal.aborted) return
        setPhase('model')
        const { createScene } = await import('./ground3d/scene')
        if (ac.signal.aborted || !stageRef.current || !labelsRef.current) return
        const small = window.innerWidth < 760 || (navigator.hardwareConcurrency ?? 8) <= 4
        scene = createScene(stageRef.current, labelsRef.current, ground, drape, { reduced, small, onSelect: (id) => setSelected((cur) => (cur === id ? null : id)) })
        sceneRef.current = scene
        setPhase('ready')
      } catch (e) {
        if (ac.signal.aborted) return
        setError(e instanceof Error ? e.message : 'Could not build the model')
        setPhase('error')
      }
    })()
    return () => {
      ac.abort()
      scene?.dispose()
      sceneRef.current = null
    }
  }, [parcel.key, attempt]) // eslint-disable-line react-hooks/exhaustive-deps

  // Pins and trails on this ground
  const features = useMemo(() => {
    if (!data) return { pins: [] as Pin3D[], trails: [] as Trail3D[] }
    const e = data.extent
    const pins: Pin3D[] = (waypoints ?? [])
      .filter((w) => w.id != null && inExtent(e, w.lon, w.lat))
      .map((w) => ({ id: w.id!, name: w.name, code: CODE[w.type] ?? 'PT', lon: w.lon, lat: w.lat, hot: HOT.has(w.type) }))
    const tr: Trail3D[] = (trails ?? [])
      .filter((t) => t.id != null)
      .map((t) => ({ id: t.id!, entry: t.kind === 'entry', points: t.points.filter(([lat, lon]) => inExtent(e, lon, lat)) }))
      .filter((t) => t.points.length >= 2)
    return { pins, trails: tr }
  }, [data, waypoints, trails])
  useEffect(() => {
    if (phase === 'ready') sceneRef.current?.setFeatures(features.pins, features.trails)
  }, [features, phase])
  useEffect(() => {
    if (phase === 'ready') sceneRef.current?.setMode(mode)
  }, [mode, phase])
  useEffect(() => {
    if (phase === 'ready') sceneRef.current?.setExag(exag)
  }, [exag, phase])
  useEffect(() => {
    if (phase === 'ready') sceneRef.current?.setScent(scent)
  }, [scent, phase])
  useEffect(() => {
    if (phase === 'ready') sceneRef.current?.setWind(windDir ?? null)
  }, [windDir, phase])
  useEffect(() => {
    if (phase === 'ready') sceneRef.current?.select(selected)
  }, [selected, phase])

  // Sun: real sunrise and sunset for this ground on the chosen day
  const times = useMemo(() => {
    if (!data) return null
    const [y, m, d] = date.split('-').map(Number)
    const t = SunCalc.getTimes(new Date(y, m - 1, d, 12, 0, 0), data.extent.latC, data.extent.lonC)
    // SunCalc gives null where the sun never rises or sets; a plain working day stands in
    return { sunrise: t.sunrise ?? new Date(y, m - 1, d, 7, 0, 0), sunset: t.sunset ?? new Date(y, m - 1, d, 17, 0, 0) }
  }, [data, date])
  const when = useMemo(() => {
    if (!times) return null
    const [y, m, d] = date.split('-').map(Number)
    const base = new Date(y, m - 1, d, 0, 0, 0).getTime()
    const t0 = times.sunrise.getTime() - 25 * 60000, t1 = times.sunset.getTime() + 25 * 60000
    return new Date(Math.min(t1, Math.max(t0, base + sunPos * 60000)))
  }, [times, date, sunPos])
  useEffect(() => {
    if (phase !== 'ready' || !data || !when) return
    const p = SunCalc.getPosition(when, data.extent.latC, data.extent.lonC)
    sceneRef.current?.setSun(p.azimuth, p.altitude)
  }, [when, data, phase])
  const fmt = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const sunRange = times ? { min: Math.round((times.sunrise.getTime() - 25 * 60000 - new Date(times.sunrise).setHours(0, 0, 0, 0)) / 60000), max: Math.round((times.sunset.getTime() + 25 * 60000 - new Date(times.sunset).setHours(0, 0, 0, 0)) / 60000) } : null

  const sample = useMemo(() => (data ? localSampler(data) : null), [data])
  const elevLabel = (m: number) => (metric ? `${Math.round(m)} m` : `${Math.round(m * 3.28084).toLocaleString()} ft`)
  const relief = data ? data.hm.zmax - data.hm.zmin : 0
  const selPin = features.pins.find((p) => p.id === selected)
  const title = parcel.situs ? parcel.situs.split(',')[0] : parcel.parcelId ? `Parcel ${parcel.parcelId}` : 'This ground'
  const carry = windDir != null ? (windDir + 180) % 360 : null

  return (
    <div className="fixed inset-0 z-[70] bg-pine-950 text-bone-50 flex flex-col md:flex-row">
      <div className="relative flex-1 min-h-0 basis-[56%] md:basis-auto">
        <div ref={stageRef} className="absolute inset-0 g3d-stage" />
        <div ref={labelsRef} className="absolute inset-0 pointer-events-none overflow-hidden" />
        <div className="absolute left-3 top-3 pt-safe flex items-center gap-2">
          <IconButton label="Back to the map" onClick={onClose} className="glass rounded-xl">
            <ArrowLeft size={18} />
          </IconButton>
          <div className="glass rounded-xl px-3 py-2">
            <div className="text-[10.5px] font-mono tracking-[0.18em] uppercase text-ember-400">3D ground</div>
            <div className="text-sm font-semibold leading-tight truncate max-w-[52vw] md:max-w-xs">{title}</div>
          </div>
        </div>
        <div className="absolute left-3 bottom-3 pb-safe text-[10.5px] font-mono tracking-[0.12em] uppercase text-bone-600 pointer-events-none">Drag to orbit · pinch to zoom</div>
        {phase !== 'ready' && (
          <div className="absolute inset-0 grid place-items-center bg-pine-950">
            {phase === 'error' ? (
              <div className="max-w-xs px-6">
                <InlineError message={error ?? 'Could not build the model.'} onRetry={() => setAttempt((n) => n + 1)} />
              </div>
            ) : (
              <div className="text-center">
                <div className="mx-auto w-10 h-10 rounded-2xl bg-pine-800 grid place-items-center text-ember-400 breathe">
                  <Compass size={22} weight="duotone" />
                </div>
                <div className="mt-3 text-[11px] font-mono tracking-[0.16em] uppercase text-bone-600">{phase === 'elevation' ? 'Reading the lidar' : phase === 'imagery' ? 'Fetching imagery' : 'Building the model'}</div>
              </div>
            )}
          </div>
        )}
      </div>

      <aside className="basis-[44%] md:basis-[380px] md:w-[380px] shrink-0 min-h-0 overflow-y-auto overscroll-contain border-t md:border-t-0 md:border-l border-bone-50/8 bg-pine-900 px-4 md:px-5 py-4 pb-safe space-y-5" aria-label="3D ground controls">
        <div className="grid grid-cols-3 gap-2">
          <Stat label="High" value={data ? elevLabel(data.hm.zmax) : '–'} />
          <Stat label="Low" value={data ? elevLabel(data.hm.zmin) : '–'} />
          <Stat label="Relief" value={data ? elevLabel(relief) : '–'} sub={parcel.acres != null ? `${parcel.acres.toFixed(0)} ac` : undefined} />
        </div>

        <Segmented id="g3d-mode" value={mode} onChange={(m) => (m === 'satellite' && !drapeOk ? undefined : setMode(m))} options={MODES} />
        {!drapeOk && mode !== 'satellite' && <p className="text-[12px] text-bone-600 -mt-3">Imagery did not load for this ground, so the satellite drape is off.</p>}

        <div>
          <div className="flex items-center justify-between">
            <label htmlFor="g3d-exag" className="text-[10.5px] font-mono tracking-[0.14em] uppercase text-bone-600">Relief ×{exag.toFixed(1)}</label>
            <span className="text-[11px] text-bone-600">Each layer 5 ft</span>
          </div>
          <input id="g3d-exag" type="range" min={1} max={3} step={0.1} value={exag} onChange={(e) => setExag(Number(e.target.value))} className="w-full accent-ember-500 mt-1" />
        </div>

        <div>
          <div className="flex items-center justify-between gap-3">
            <SectionLabel>Sun</SectionLabel>
            <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="Date" className="h-8 px-2 rounded-lg bg-pine-800 border border-bone-50/10 text-[12px] font-mono text-bone-50" />
          </div>
          <input type="range" min={sunRange?.min ?? 0} max={sunRange?.max ?? 1439} step={5} value={sunPos} onChange={(e) => setSunPos(Number(e.target.value))} aria-label="Time of day" className="w-full accent-ember-500 mt-2" disabled={!sunRange} />
          <div className="flex items-center justify-between mt-1">
            <span className="text-sm font-semibold tnum">{when ? fmt(when) : '–'}</span>
            {times && <span className="text-[11px] font-mono text-bone-600">Sunrise {fmt(times.sunrise)} · Sunset {fmt(times.sunset)}</span>}
          </div>
        </div>

        <div className="flex items-center gap-3 rounded-xl border border-bone-50/8 px-3 py-2.5">
          <div className="w-7 h-7 grid place-items-center text-ember-400" aria-hidden>
            <Compass size={22} weight="duotone" style={carry != null ? { transform: `rotate(${carry}deg)` } : undefined} />
          </div>
          <div className="min-w-0">
            {windDir != null ? (
              <>
                <div className="text-sm font-medium">Wind from {degToCompass(windDir)}{windMph != null ? ` · ${Math.round(windMph)} mph` : ''}</div>
                <div className="text-[11.5px] text-bone-600">Scent carries {degToCompass(carry!)}</div>
              </>
            ) : (
              <div className="text-sm text-bone-400">No wind reading yet. Open Wind once and come back.</div>
            )}
          </div>
        </div>
        <label className="flex items-center gap-2.5 text-[13px] text-bone-200">
          <input type="checkbox" checked={scent} onChange={(e) => setScent(e.target.checked)} className="accent-ember-500 w-4 h-4" /> Show where scent carries from the selected stand
        </label>

        <div className="flex gap-2">
          <Button variant="primary" size="sm" className="flex-1" disabled={!selPin?.hot || phase !== 'ready'} onClick={() => sceneRef.current?.standView()}>
            <Binoculars size={15} /> Stand view
          </Button>
          <Button size="sm" className="flex-1" disabled={phase !== 'ready'} onClick={() => { setSelected(null); sceneRef.current?.overview() }}>
            Overview
          </Button>
        </div>

        <div>
          <div className="flex items-center justify-between">
            <SectionLabel>On this ground</SectionLabel>
            <span className="text-[10.5px] font-mono tracking-[0.12em] uppercase text-bone-600">{features.pins.length} pins · {features.trails.length} trails</span>
          </div>
          {features.pins.length === 0 ? (
            <p className="mt-2 text-[13px] text-bone-600">No pins inside this parcel yet. Drop a stand on the map and it appears here on the terrain.</p>
          ) : (
            <div className="mt-1 divide-y divide-bone-50/8 border-t border-bone-50/8">
              {features.pins.map((p) => {
                const w = waypoints?.find((x) => x.id === p.id)
                const Icon = w ? TYPE_ICON[w.type] : null
                const [x, z] = toLocal(data!.extent, p.lon, p.lat)
                return (
                  <button key={p.id} onClick={() => setSelected((cur) => (cur === p.id ? null : p.id))} aria-pressed={selected === p.id} className={`push w-full grid grid-cols-[28px_1fr_auto] items-center gap-3 py-2.5 text-left ${selected === p.id ? 'text-bone-50' : 'text-bone-200'}`}>
                    <span className={`w-7 h-7 grid place-items-center rounded-md ${selected === p.id ? 'bg-ember-500 text-ember-950' : 'bg-pine-800 text-bone-400'}`}>{Icon ? <Icon size={15} /> : p.code}</span>
                    <span className="min-w-0">
                      <span className="block text-sm font-medium truncate">{p.name}</span>
                      {w?.goodWinds?.length ? <span className="block text-[11.5px] text-bone-600">Good winds {w.goodWinds.join(', ')}</span> : null}
                    </span>
                    <span className="font-mono text-[12px] text-bone-600 tnum">{sample ? elevLabel(sample(x, z)) : ''}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <p className="text-[11px] text-bone-600 leading-relaxed">Elevation: USGS 3DEP via Terrarium tiles. Imagery: Esri, Maxar, Earthstar Geographics. Parcel: county records, not a survey.</p>
      </aside>
    </div>
  )
}
