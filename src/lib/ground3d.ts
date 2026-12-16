/**
 * 3D ground (Pro): the data behind the relief model of a parcel.
 *
 * Elevation comes from Terrarium tiles (AWS open data, built from USGS 3DEP in the US;
 * elevation m = R*256 + G + B/256 - 32768), free, keyless and CORS-open. The satellite
 * drape is stitched from the same Esri tiles the map uses. Nothing here touches three.js,
 * so the heavy renderer stays in its own lazy chunk (components/map/ground3d/scene.ts).
 */
import type { MultiPolygon, Polygon, Position } from 'geojson'
import { tileUrl } from './basemaps'

export interface GroundExtent {
  lon0: number
  lat0: number
  lon1: number
  lat1: number
  lonC: number
  latC: number
  widthM: number
  heightM: number
  mPerLon: number
  mPerLat: number
}

export interface Heightmap {
  cols: number
  rows: number
  /** Row-major, row 0 = north edge, col 0 = west edge, metres */
  z: Float32Array
  zmin: number
  zmax: number
}

export interface GroundData {
  extent: GroundExtent
  hm: Heightmap
  /** Outer rings of the parcel, [lon, lat] */
  rings: Position[][]
}

/** Room around the parcel so the neighbours' ground gives it context */
export const MARGIN = 0.18
/** The relief model's layer height: the app's contour interval, 5 ft */
export const LAYER_M = 1.524
const ELEVATION_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium'
const MAX_VERTICES = 150000

export function parcelRings(g: Polygon | MultiPolygon): Position[][] {
  return g.type === 'Polygon' ? [g.coordinates[0]] : g.coordinates.map((poly) => poly[0])
}

export function extentFor(rings: Position[][]): GroundExtent {
  let lon0 = Infinity, lat0 = Infinity, lon1 = -Infinity, lat1 = -Infinity
  for (const r of rings)
    for (const [lon, lat] of r) {
      if (lon < lon0) lon0 = lon
      if (lon > lon1) lon1 = lon
      if (lat < lat0) lat0 = lat
      if (lat > lat1) lat1 = lat
    }
  const dlon = lon1 - lon0, dlat = lat1 - lat0
  lon0 -= dlon * MARGIN; lon1 += dlon * MARGIN; lat0 -= dlat * MARGIN; lat1 += dlat * MARGIN
  const latC = (lat0 + lat1) / 2, lonC = (lon0 + lon1) / 2
  const mPerLon = 111320 * Math.cos((latC * Math.PI) / 180), mPerLat = 110574
  return { lon0, lat0, lon1, lat1, lonC, latC, widthM: (lon1 - lon0) * mPerLon, heightM: (lat1 - lat0) * mPerLat, mPerLon, mPerLat }
}

/** Local metres: x east, z south (so north is -z, the way three.js lays a plane flat) */
export function toLocal(e: GroundExtent, lon: number, lat: number): [number, number] {
  return [(lon - e.lonC) * e.mPerLon, -(lat - e.latC) * e.mPerLat]
}

export function inExtent(e: GroundExtent, lon: number, lat: number): boolean {
  return lon >= e.lon0 && lon <= e.lon1 && lat >= e.lat0 && lat <= e.lat1
}

/** Web Mercator pixel coordinates at zoom z */
export function merc(lon: number, lat: number, z: number): [number, number] {
  const n = 256 * 2 ** z
  const s = Math.sin((lat * Math.PI) / 180)
  return [((lon + 180) / 360) * n, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n]
}

/** Bilinear elevation at grid coordinates */
export function gridSampler(hm: Heightmap): (gx: number, gz: number) => number {
  const { cols, rows, z } = hm
  return (gx, gz) => {
    gx = Math.min(cols - 1, Math.max(0, gx))
    gz = Math.min(rows - 1, Math.max(0, gz))
    const x0 = Math.floor(gx), z0 = Math.floor(gz), x1 = Math.min(x0 + 1, cols - 1), z1 = Math.min(z0 + 1, rows - 1)
    const ax = gx - x0, az = gz - z0
    return (1 - ax) * (1 - az) * z[z0 * cols + x0] + ax * (1 - az) * z[z0 * cols + x1] + (1 - ax) * az * z[z1 * cols + x0] + ax * az * z[z1 * cols + x1]
  }
}

/** Elevation at local metres */
export function localSampler(d: GroundData): (x: number, z: number) => number {
  const g = gridSampler(d.hm)
  const { widthM: W, heightM: H } = d.extent
  const { cols, rows } = d.hm
  return (x, z) => g(((x + W / 2) / W) * (cols - 1), ((z + H / 2) / H) * (rows - 1))
}

interface TileBlock {
  z: number
  tx0: number
  ty0: number
  tx1: number
  ty1: number
}

function tilesFor(e: GroundExtent, z: number, pad: number): TileBlock {
  const [x0, y0] = merc(e.lon0, e.lat1, z), [x1, y1] = merc(e.lon1, e.lat0, z)
  return { z, tx0: Math.floor(x0 / 256) - pad, ty0: Math.floor(y0 / 256) - pad, tx1: Math.floor(x1 / 256) + pad, ty1: Math.floor(y1 / 256) + pad }
}
const tileCount = (b: TileBlock) => (b.tx1 - b.tx0 + 1) * (b.ty1 - b.ty0 + 1)

async function loadTile(url: string, signal?: AbortSignal): Promise<ImageBitmap> {
  const r = await fetch(url, { signal })
  if (!r.ok) throw new Error(`tile ${r.status}`)
  return createImageBitmap(await r.blob())
}

/** Elevation grid for the extent, about 3 m cells, capped so the mesh stays phone-sized */
export async function fetchHeightmap(e: GroundExtent, signal?: AbortSignal): Promise<Heightmap> {
  const z = Math.max(e.widthM, e.heightM) > 900 ? 15 : 16
  const b = tilesFor(e, z, 1)
  const TW = (b.tx1 - b.tx0 + 1) * 256, TH = (b.ty1 - b.ty0 + 1) * 256
  const canvas = document.createElement('canvas')
  canvas.width = TW
  canvas.height = TH
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('No 2D canvas')
  const jobs: Promise<void>[] = []
  for (let ty = b.ty0; ty <= b.ty1; ty++)
    for (let tx = b.tx0; tx <= b.tx1; tx++)
      jobs.push(
        loadTile(`${ELEVATION_URL}/${z}/${tx}/${ty}.png`, signal).then((bmp) => {
          ctx.drawImage(bmp, (tx - b.tx0) * 256, (ty - b.ty0) * 256)
          bmp.close()
        }),
      )
  await Promise.all(jobs)
  const px = ctx.getImageData(0, 0, TW, TH).data
  const elev = (x: number, y: number) => {
    const i = (y * TW + x) * 4
    return px[i] * 256 + px[i + 1] + px[i + 2] / 256 - 32768
  }
  const cell = Math.max(3, Math.sqrt((e.widthM * e.heightM) / MAX_VERTICES))
  const cols = Math.round(e.widthM / cell) + 1, rows = Math.round(e.heightM / cell) + 1
  const out = new Float32Array(cols * rows)
  let zmin = Infinity, zmax = -Infinity
  const ox = b.tx0 * 256, oy = b.ty0 * 256
  for (let r = 0; r < rows; r++) {
    const lat = e.lat1 - (r / (rows - 1)) * (e.lat1 - e.lat0)
    for (let c = 0; c < cols; c++) {
      const lon = e.lon0 + (c / (cols - 1)) * (e.lon1 - e.lon0)
      const [mx, my] = merc(lon, lat, z)
      const fx = mx - ox - 0.5, fy = my - oy - 0.5
      const x0 = Math.max(0, Math.min(TW - 2, Math.floor(fx))), y0 = Math.max(0, Math.min(TH - 2, Math.floor(fy)))
      const ax = Math.min(1, Math.max(0, fx - x0)), ay = Math.min(1, Math.max(0, fy - y0))
      const v = (1 - ax) * (1 - ay) * elev(x0, y0) + ax * (1 - ay) * elev(x0 + 1, y0) + (1 - ax) * ay * elev(x0, y0 + 1) + ax * ay * elev(x0 + 1, y0 + 1)
      out[r * cols + c] = v
      if (v < zmin) zmin = v
      if (v > zmax) zmax = v
    }
  }
  // Sea-level or missing data comes back as a flat sheet; a model needs some relief to mean anything
  if (!Number.isFinite(zmin) || zmax - zmin < 0.5) zmax = zmin + 0.5
  return { cols, rows, z: out, zmin, zmax }
}

/** The map's satellite tiles stitched and cropped to the extent, as a canvas ready to be a texture */
export async function fetchDrape(e: GroundExtent, signal?: AbortSignal): Promise<HTMLCanvasElement> {
  let z = 17
  while (z > 14 && tileCount(tilesFor(e, z, 0)) > 50) z--
  const b = tilesFor(e, z, 0)
  const TW = (b.tx1 - b.tx0 + 1) * 256, TH = (b.ty1 - b.ty0 + 1) * 256
  const sheet = document.createElement('canvas')
  sheet.width = TW
  sheet.height = TH
  const sctx = sheet.getContext('2d')
  if (!sctx) throw new Error('No 2D canvas')
  const jobs: Promise<void>[] = []
  for (let ty = b.ty0; ty <= b.ty1; ty++)
    for (let tx = b.tx0; tx <= b.tx1; tx++)
      jobs.push(
        loadTile(tileUrl('satellite', z, tx, ty), signal).then((bmp) => {
          sctx.drawImage(bmp, (tx - b.tx0) * 256, (ty - b.ty0) * 256)
          bmp.close()
        }),
      )
  await Promise.all(jobs)
  const [x0, y0] = merc(e.lon0, e.lat1, z), [x1, y1] = merc(e.lon1, e.lat0, z)
  const crop = { x: x0 - b.tx0 * 256, y: y0 - b.ty0 * 256, w: x1 - x0, h: y1 - y0 }
  const out = document.createElement('canvas')
  out.width = Math.min(2048, Math.round(crop.w))
  out.height = Math.round((out.width * crop.h) / crop.w)
  const octx = out.getContext('2d')
  if (!octx) throw new Error('No 2D canvas')
  octx.drawImage(sheet, crop.x, crop.y, crop.w, crop.h, 0, 0, out.width, out.height)
  return out
}

export async function buildGround(geometry: Polygon | MultiPolygon, signal?: AbortSignal): Promise<GroundData> {
  const rings = parcelRings(geometry)
  const extent = extentFor(rings)
  const hm = await fetchHeightmap(extent, signal)
  return { extent, hm, rings }
}
