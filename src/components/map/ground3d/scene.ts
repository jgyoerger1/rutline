/**
 * The 3D ground renderer: a relief model of a parcel with its pins, trails, the sun and the
 * scent cone, in three.js. Loaded lazily by Ground3DView so three stays out of the main bundle.
 */
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { CSS2DObject, CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js'
import { LAYER_M, gridSampler, localSampler, toLocal, type GroundData } from '../../../lib/ground3d'

export type GroundMode = 'layers' | 'contours' | 'satellite'

export interface Pin3D {
  id: number
  name: string
  /** Short type code shown on the label */
  code: string
  lon: number
  lat: number
  /** Stands and blinds: ember, bigger, can anchor the scent cone and the stand view */
  hot: boolean
}
export interface Trail3D {
  id: number
  entry: boolean
  /** [lat, lon] */
  points: [number, number][]
}

export interface SceneHandle {
  setMode(m: GroundMode): void
  setExag(v: number): void
  /** SunCalc angles, radians: azimuth measured from south towards west, altitude above the horizon */
  setSun(azimuth: number, altitude: number): void
  /** Wind "from" bearing in degrees, or null when unknown */
  setWind(fromDeg: number | null): void
  setFeatures(pins: Pin3D[], trails: Trail3D[]): void
  select(id: number | null): void
  setScent(on: boolean): void
  standView(): boolean
  overview(): void
  dispose(): void
}

const EMBER = 0xe8702c
const BONE = 0xf2ede2
const IN0 = [205, 197, 178], IN1 = [246, 241, 230], OUT0 = [78, 86, 80], OUT1 = [124, 132, 124]
const lerp3 = (a: number[], b: number[], t: number) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))

export function createScene(
  container: HTMLElement,
  labelLayer: HTMLElement,
  data: GroundData,
  drape: HTMLCanvasElement | null,
  opts: { reduced: boolean; small: boolean; onSelect: (id: number | null) => void },
): SceneHandle {
  const { widthM: W, heightM: H } = data.extent
  const { cols, rows, zmin, zmax } = data.hm
  const Z = data.hm.z
  const hGrid = gridSampler(data.hm)
  const hLocal = localSampler(data)

  let mode: GroundMode = 'layers'
  let exag = 1.8
  let selected: number | null = null
  let showScent = true
  let windFrom: number | null = null
  let pins: Pin3D[] = []
  let trails: Trail3D[] = []
  const quant = (h: number) => (mode === 'layers' ? Math.floor((h - zmin) / LAYER_M) * LAYER_M + zmin : h)
  const yOf = (h: number) => (quant(h) - zmin) * exag
  const ySurf = (x: number, z: number) => yOf(hLocal(x, z))

  // Renderer, camera, lights
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })
  renderer.setPixelRatio(Math.min(devicePixelRatio, opts.small ? 1.5 : 2))
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFSoftShadowMap
  container.appendChild(renderer.domElement)
  const labelRenderer = new CSS2DRenderer({ element: labelLayer })
  const scene = new THREE.Scene()
  scene.background = new THREE.Color(0x0f1110)
  scene.fog = new THREE.Fog(0x0f1110, 2600, 5200)
  const camera = new THREE.PerspectiveCamera(40, 1, 1, 12000)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.08
  controls.maxPolarAngle = Math.PI * 0.48
  controls.minDistance = 8
  controls.maxDistance = Math.max(W, H) * 2.6
  controls.autoRotate = !opts.reduced
  controls.autoRotateSpeed = 0.35
  const stopSpin = () => { controls.autoRotate = false }
  renderer.domElement.addEventListener('pointerdown', stopSpin, { once: true })

  const hemi = new THREE.HemisphereLight(0xd8d2c4, 0x2a302c, 1.1)
  const sun = new THREE.DirectionalLight(0xfff3df, 2.6)
  sun.castShadow = true
  sun.shadow.mapSize.set(opts.small ? 1024 : 2048, opts.small ? 1024 : 2048)
  const R = Math.max(W, H) * 0.8
  Object.assign(sun.shadow.camera, { left: -R, right: R, top: R, bottom: -R, near: 10, far: 5000 })
  sun.shadow.bias = -0.0006
  sun.shadow.normalBias = 0.6
  const fill = new THREE.DirectionalLight(0x9fb3c8, 0.35)
  fill.position.set(-W, 600, H)
  scene.add(hemi, sun, sun.target, fill)

  const plate = new THREE.Mesh(new THREE.BoxGeometry(W + 36, 14, H + 36), new THREE.MeshStandardMaterial({ color: 0x1b1f1d, roughness: 0.95 }))
  plate.position.y = -8
  plate.receiveShadow = true
  scene.add(plate)

  // Terrain mesh: one plane, heights set per vertex
  const geo = new THREE.PlaneGeometry(W, H, cols - 1, rows - 1)
  geo.rotateX(-Math.PI / 2)
  const pos = geo.attributes.position as THREE.BufferAttribute
  function layoutTerrain() {
    for (let i = 0; i < cols * rows; i++) pos.setY(i, yOf(Z[i]))
    pos.needsUpdate = true
    geo.computeVertexNormals()
    geo.computeBoundingSphere()
  }
  const TW = opts.small ? 1536 : 2048, TH = Math.round((TW * H) / W)
  const texCanvas = document.createElement('canvas')
  texCanvas.width = TW
  texCanvas.height = TH
  const texture = new THREE.CanvasTexture(texCanvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy())
  const matFlat = new THREE.MeshStandardMaterial({ map: texture, roughness: 0.92, metalness: 0, flatShading: true })
  const matSmooth = new THREE.MeshStandardMaterial({ map: texture, roughness: 0.92, metalness: 0 })
  const terrain = new THREE.Mesh(geo, matFlat)
  terrain.castShadow = true
  terrain.receiveShadow = true
  scene.add(terrain)

  // Which texels are inside the parcel
  const mask = (() => {
    const c = document.createElement('canvas')
    c.width = TW
    c.height = TH
    const x = c.getContext('2d')!
    x.fillStyle = '#000'
    x.fillRect(0, 0, TW, TH)
    x.fillStyle = '#fff'
    x.beginPath()
    for (const ring of data.rings)
      ring.forEach(([lon, lat], i) => {
        const px = ((lon - data.extent.lon0) / (data.extent.lon1 - data.extent.lon0)) * TW
        const py = ((data.extent.lat1 - lat) / (data.extent.lat1 - data.extent.lat0)) * TH
        if (i) x.lineTo(px, py)
        else x.moveTo(px, py)
      })
    x.closePath()
    x.fill()
    return x.getImageData(0, 0, TW, TH).data
  })()

  function paintTexture() {
    const ctx = texCanvas.getContext('2d', { willReadFrequently: true })!
    let img: ImageData
    if (mode === 'satellite' && drape) {
      ctx.drawImage(drape, 0, 0, TW, TH)
      img = ctx.getImageData(0, 0, TW, TH)
    } else img = ctx.createImageData(TW, TH)
    const d = img.data, bands = new Int16Array(TW * TH)
    const range = zmax - zmin
    const sat = mode === 'satellite' && !!drape
    for (let ty = 0, i = 0; ty < TH; ty++) {
      const gz = (ty / (TH - 1)) * (rows - 1)
      for (let tx = 0; tx < TW; tx++, i++) {
        const h = hGrid((tx / (TW - 1)) * (cols - 1), gz)
        const b = Math.floor((h - zmin) / LAYER_M)
        bands[i] = b
        const inside = mask[i * 4] > 127
        const p = i * 4
        if (sat) {
          if (!inside) {
            const g = 0.3 * d[p] + 0.59 * d[p + 1] + 0.11 * d[p + 2]
            d[p] = (d[p] * 0.35 + g * 0.65) * 0.5
            d[p + 1] = (d[p + 1] * 0.35 + g * 0.65) * 0.5
            d[p + 2] = (d[p + 2] * 0.35 + g * 0.65) * 0.5
          }
        } else {
          const t = (h - zmin) / range
          const c = inside ? lerp3(IN0, IN1, t) : lerp3(OUT0, OUT1, t)
          const k = b & 1 ? 0.9 : 1
          d[p] = c[0] * k
          d[p + 1] = c[1] * k
          d[p + 2] = c[2] * k
          d[p + 3] = 255
        }
      }
    }
    const la = sat ? 0.26 : 0.5
    for (let ty = 1; ty < TH; ty++)
      for (let tx = 1; tx < TW; tx++) {
        const i = ty * TW + tx
        if (bands[i] !== bands[i - 1] || bands[i] !== bands[i - TW]) {
          const p = i * 4, a = mask[p] > 127 ? la : la * 0.75
          d[p] = d[p] * (1 - a) + 15 * a
          d[p + 1] = d[p + 1] * (1 - a) + 17 * a
          d[p + 2] = d[p + 2] * (1 - a) + 16 * a
        }
      }
    ctx.putImageData(img, 0, 0)
    texture.needsUpdate = true
  }

  // Everything that sits on the surface, rebuilt when relief, style or selection changes
  const dyn = new THREE.Group()
  scene.add(dyn)
  const labels: HTMLElement[] = []
  const heads: THREE.Mesh[] = []
  function densify(pts: [number, number][], step: number): [number, number][] {
    const out: [number, number][] = []
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, az] = pts[i], [bx, bz] = pts[i + 1]
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / step))
      for (let k = 0; k < n; k++) out.push([ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n])
    }
    out.push(pts[pts.length - 1])
    return out
  }
  function tube(pts: [number, number][], radius: number, color: number, lift: number, closed = false) {
    const v = pts.map(([x, z]) => new THREE.Vector3(x, ySurf(x, z) + lift, z))
    const curve = new THREE.CatmullRomCurve3(v, closed, 'catmullrom', 0.2)
    const m = new THREE.Mesh(new THREE.TubeGeometry(curve, Math.max(32, v.length * 2), radius, 7, closed), new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.55, roughness: 0.6 }))
    m.castShadow = true
    return m
  }
  const pinXZ = (p: Pin3D) => toLocal(data.extent, p.lon, p.lat)
  function rebuild() {
    // CSS2D labels hang off grandchildren, so clearing the group never removes their elements: do it by hand
    for (const el of labels) el.remove()
    labels.length = 0
    heads.length = 0
    dyn.traverse((o) => {
      const m = o as THREE.Mesh
      if (m.geometry) m.geometry.dispose()
      if (m.material) (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => x.dispose())
    })
    dyn.clear()
    for (const ring of data.rings) dyn.add(tube(densify(ring.map(([lon, lat]) => toLocal(data.extent, lon, lat)), 4), 1.4, EMBER, 1.2, true))
    for (const t of trails) {
      const pts = t.points.map(([lat, lon]) => toLocal(data.extent, lon, lat))
      if (pts.length >= 2) dyn.add(tube(densify(pts, 4), t.entry ? 0.8 : 1.0, t.entry ? 0x8e887c : BONE, 1.0))
    }
    for (const p of pins) {
      const [x, z] = pinXZ(p), y = ySurf(x, z)
      const g = new THREE.Group()
      const on = p.id === selected
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 0.7, 9, 8), new THREE.MeshStandardMaterial({ color: 0x8e887c, roughness: 0.8 }))
      post.position.y = 4.5
      const head = new THREE.Mesh(new THREE.SphereGeometry(p.hot ? 3 : 2.3, 16, 12), new THREE.MeshStandardMaterial({ color: p.hot ? EMBER : BONE, emissive: p.hot ? EMBER : BONE, emissiveIntensity: on ? 0.9 : 0.35, roughness: 0.5 }))
      head.position.y = 10
      head.userData.id = p.id
      post.castShadow = head.castShadow = true
      g.add(post, head)
      heads.push(head)
      if (on) {
        const ring = new THREE.Mesh(new THREE.RingGeometry(9, 11, 48), new THREE.MeshBasicMaterial({ color: EMBER, transparent: true, opacity: 0.7, side: THREE.DoubleSide }))
        ring.rotation.x = -Math.PI / 2
        ring.position.y = 0.6
        g.add(ring)
      }
      const el = document.createElement('div')
      el.className = 'g3d-label' + (on ? ' on' : selected != null ? ' dim' : '')
      const code = document.createElement('b')
      code.textContent = p.code
      el.append(code, document.createTextNode(p.name))
      const lab = new CSS2DObject(el)
      lab.position.y = 15
      g.add(lab)
      labels.push(el)
      g.position.set(x, y, z)
      dyn.add(g)
    }
    const sel = pins.find((p) => p.id === selected)
    if (showScent && sel && sel.hot && windFrom != null) {
      const [sx, sz] = pinXZ(sel)
      const carry = ((windFrom + 180) * Math.PI) / 180, L = Math.min(170, Math.max(W, H) * 0.25), half = (17 * Math.PI) / 180, NR = 28, NA = 14
      const verts: number[] = [], idx: number[] = []
      for (let r = 0; r <= NR; r++)
        for (let a = 0; a <= NA; a++) {
          const rr = (r / NR) * L, ang = carry - half + (a / NA) * 2 * half
          const x = sx + Math.sin(ang) * rr, z = sz - Math.cos(ang) * rr
          verts.push(x, ySurf(x, z) + 1.6, z)
        }
      for (let r = 0; r < NR; r++)
        for (let a = 0; a < NA; a++) {
          const i = r * (NA + 1) + a
          idx.push(i, i + NA + 1, i + 1, i + 1, i + NA + 1, i + NA + 2)
        }
      const cg = new THREE.BufferGeometry()
      cg.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3))
      cg.setIndex(idx)
      cg.computeVertexNormals()
      dyn.add(new THREE.Mesh(cg, new THREE.MeshBasicMaterial({ color: EMBER, transparent: true, opacity: 0.3, side: THREE.DoubleSide, depthWrite: false })))
    }
  }

  // Tap a pin head to select it (a drag is an orbit, not a tap)
  const ray = new THREE.Raycaster()
  let down: [number, number] | null = null
  const onDown = (e: PointerEvent) => { down = [e.clientX, e.clientY] }
  const onUp = (e: PointerEvent) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return
    down = null
    const r = renderer.domElement.getBoundingClientRect()
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera)
    ray.params.Points.threshold = 6
    const hit = ray.intersectObjects(heads, false)[0]
    opts.onSelect(hit ? (hit.object.userData.id as number) : null)
  }
  renderer.domElement.addEventListener('pointerdown', onDown)
  renderer.domElement.addEventListener('pointerup', onUp)

  // Camera moves
  let tween: { t0: number; p0: THREE.Vector3; p1: THREE.Vector3; c0: THREE.Vector3; c1: THREE.Vector3; ms: number } | null = null
  function flyTo(target: THREE.Vector3, from: THREE.Vector3) {
    controls.autoRotate = false
    if (opts.reduced) {
      controls.target.copy(target)
      camera.position.copy(from)
      return
    }
    tween = { t0: performance.now(), p0: camera.position.clone(), p1: from, c0: controls.target.clone(), c1: target.clone(), ms: 650 }
  }
  const centre = () => new THREE.Vector3(0, ((zmax - zmin) * exag) / 2, 0)
  // From the south-east, high enough that the whole plate fits whatever shape the stage is
  const overviewPos = () => {
    const vfov = (camera.fov * Math.PI) / 180
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * camera.aspect)
    const dist = ((0.5 * Math.hypot(W, H)) / Math.sin(Math.min(vfov, hfov) / 2)) * 1.04
    return new THREE.Vector3(0.62, 0.46, 0.95).normalize().multiplyScalar(dist).add(centre())
  }

  // Size and loop
  let raf = 0
  function resize() {
    const w = container.clientWidth, h = container.clientHeight
    if (!w || !h) return
    renderer.setSize(w, h)
    labelRenderer.setSize(w, h)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
  }
  const ro = new ResizeObserver(resize)
  ro.observe(container)
  function frame(now: number) {
    if (tween) {
      const k = Math.min(1, (now - tween.t0) / tween.ms), e = 1 - Math.pow(1 - k, 3)
      camera.position.lerpVectors(tween.p0, tween.p1, e)
      controls.target.lerpVectors(tween.c0, tween.c1, e)
      if (k >= 1) tween = null
    }
    controls.update()
    renderer.render(scene, camera)
    labelRenderer.render(scene, camera)
    raf = requestAnimationFrame(frame)
  }

  resize()
  paintTexture()
  layoutTerrain()
  rebuild()
  camera.position.copy(overviewPos())
  controls.target.copy(centre())
  controls.update()
  raf = requestAnimationFrame(frame)

  return {
    setMode(m) {
      mode = m
      terrain.material = m === 'layers' ? matFlat : matSmooth
      paintTexture()
      layoutTerrain()
      rebuild()
    },
    setExag(v) {
      exag = v
      layoutTerrain()
      rebuild()
    },
    setSun(azimuth, altitude) {
      const theta = azimuth + Math.PI // compass bearing, clockwise from north
      const ca = Math.cos(altitude)
      sun.position.set(Math.sin(theta) * ca, Math.sin(altitude), -Math.cos(theta) * ca).multiplyScalar(2200)
      sun.target.position.set(0, 0, 0)
      const alt = (altitude * 180) / Math.PI
      const day = clamp(alt / 12, 0, 1)
      sun.intensity = 0.15 + 3.1 * day
      sun.color.set(alt < 8 ? 0xffb36b : 0xfff3df)
      hemi.intensity = 0.35 + 0.85 * day
      hemi.color.set(day > 0.3 ? 0xd8d2c4 : 0x5b6a80)
    },
    setWind(fromDeg) {
      windFrom = fromDeg
      rebuild()
    },
    setFeatures(p, t) {
      pins = p
      trails = t
      rebuild()
    },
    select(id) {
      selected = id
      rebuild()
      const p = pins.find((x) => x.id === id)
      if (p) {
        const [x, z] = pinXZ(p)
        const target = new THREE.Vector3(x, ySurf(x, z), z)
        flyTo(target, target.clone().add(new THREE.Vector3(140, 160, 160)))
      }
    },
    setScent(on) {
      showScent = on
      rebuild()
    },
    standView() {
      const p = pins.find((x) => x.id === selected)
      if (!p || !p.hot) return false
      const [x, z] = pinXZ(p)
      const b = windFrom == null ? 0 : ((windFrom + 180) * Math.PI) / 180
      const eye = new THREE.Vector3(x, ySurf(x, z) + 6.5, z)
      const lx = x + Math.sin(b) * 90, lz = z - Math.cos(b) * 90
      flyTo(new THREE.Vector3(lx, ySurf(lx, lz) + 1.5, lz), eye)
      return true
    },
    overview() {
      flyTo(centre(), overviewPos())
    },
    dispose() {
      cancelAnimationFrame(raf)
      ro.disconnect()
      renderer.domElement.removeEventListener('pointerdown', onDown)
      renderer.domElement.removeEventListener('pointerup', onUp)
      renderer.domElement.removeEventListener('pointerdown', stopSpin)
      for (const el of labels) el.remove()
      dyn.traverse((o) => {
        const m = o as THREE.Mesh
        if (m.geometry) m.geometry.dispose()
        if (m.material) (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => x.dispose())
      })
      geo.dispose()
      matFlat.dispose()
      matSmooth.dispose()
      texture.dispose()
      plate.geometry.dispose()
      ;(plate.material as THREE.Material).dispose()
      controls.dispose()
      renderer.dispose()
      renderer.domElement.remove()
    },
  }
}
