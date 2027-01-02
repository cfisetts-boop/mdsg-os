'use client'
// ── Agent Portal ─────────────────────────────────────────────────────────────
// Plan set → pages found → matrix read → elevations read one at a time
// (2–3 AI reads each, majority vote) → person confirms → count → save to job
// → per-elevation submittal PDF.
//
// The plan PDF never leaves the browser. pdf.js renders it locally, and only
// small cropped JPEGs go to /api/portal/read — so 200MB plan sets work.

import { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import { supabase } from '@/lib/supabase'
import { computeCounts, relatedTypeNames, hingeFromSku, normName, isCabinetItem, elevationTotals } from '@/lib/portalCount'
import { buildPacketPdf, buildSubmittalPdf } from '@/lib/portalPdf'
import { layoutElevation, runsCabinetCount, runsMismatch } from '@/lib/elevationLayout'
import { layoutPlan, guessPlan, elevationRoom, reverseRuns, looksLikeIsland, planFromFloor } from '@/lib/planLayout'

// ── Plan set cache on THIS computer (IndexedDB) ──────────────────────────────
// Backup for the copy saved with the job, so going to the job page and back
// (or a page refresh) never loses the plan set on the computer that opened it.
function idbOpen() {
  return new Promise((res, rej) => {
    if (typeof indexedDB === 'undefined') return rej(new Error('no indexedDB'))
    const r = indexedDB.open('mdsg-portal', 1)
    r.onupgradeneeded = () => r.result.createObjectStore('plans')
    r.onsuccess = () => res(r.result)
    r.onerror = () => rej(r.error)
  })
}
async function idbPut(key, blob) {
  try { const db = await idbOpen(); await new Promise((res, rej) => { const tx = db.transaction('plans', 'readwrite'); tx.objectStore('plans').put(blob, key); tx.oncomplete = res; tx.onerror = () => rej(tx.error) }) } catch {}
}
async function idbGet(key) {
  try { const db = await idbOpen(); return await new Promise(res => { const q = db.transaction('plans').objectStore('plans').get(key); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null) }) } catch { return null }
}
const planKey = (jobId, name) => `${jobId || 'nojob'}::${name || ''}`

// Clean to-scale elevation (same drawing that prints on the submittal)
const SVG_TEXT = { big: 3.1, mid: 2.3, small: 2.0, tiny: 1.6 }
function ElevationSvg({ runs, height = 230 }) {
  const lay = useMemo(() => (runs?.length ? layoutElevation(runs) : null), [runs])
  return <ShapesSvg lay={lay} height={height} />
}
function ShapesSvg({ lay, height = 230 }) {
  if (!lay) return null
  const { x0, y0, x1, y1 } = lay.bounds
  const Y = v => y1 - v + y0
  return (
    <svg viewBox={`${x0} ${y0} ${x1 - x0} ${y1 - y0}`} style={{ width: '100%', height, background: '#fff', border: `0.5px solid ${BORDER}`, borderRadius: 6 }}>
      {lay.shapes.map((s, i) => {
        if (s.t === 'rect') return <rect key={i} x={s.x} y={Y(s.y + s.h)} width={s.w} height={s.h} fill={s.fill || 'none'} stroke={s.stroke === 'none' ? 'none' : s.stroke || '#000'} strokeWidth={(s.sw || 0.5) * 0.25} />
        if (s.t === 'line') return <line key={i} x1={s.x1} y1={Y(s.y1)} x2={s.x2} y2={Y(s.y2)} stroke={s.stroke || '#000'} strokeWidth={(s.sw || 0.5) * 0.25} strokeDasharray={s.dash ? s.dash.join(' ') : undefined} />
        if (s.t === 'circle') return <circle key={i} cx={s.cx} cy={Y(s.cy)} r={s.r} fill="none" stroke={s.stroke} strokeWidth={0.1} />
        let size = (SVG_TEXT[s.size] || 2) * (lay.textScale || 1)
        if (s.fitW) size = Math.min(size, s.fitW / Math.max(1, String(s.s).length * 0.56))
        const common = { fontSize: size, fill: s.color || '#000', fontFamily: 'Helvetica, Arial, sans-serif', dominantBaseline: 'middle' }
        const bgW = String(s.s).length * size * 0.56 + 1
        if (s.bg && s.rotate !== 90) return <g key={i}><rect x={s.x - bgW / 2} y={Y(s.y) - size * 0.55} width={bgW} height={size * 1.1} fill={s.bg} /><text x={s.x} y={Y(s.y)} {...common} textAnchor="middle">{s.s}</text></g>
        if (s.rotate === 90) return <text key={i} {...common} textAnchor="middle" transform={`translate(${s.x} ${Y(s.y)}) rotate(-90)`}>{s.s}</text>
        return <text key={i} x={s.x} y={Y(s.y)} {...common} textAnchor={s.anchor === 'start' ? 'start' : s.anchor === 'end' ? 'end' : 'middle'}>{s.s}</text>
      })}
    </svg>
  )
}
// ── Drawing editor: reorder / resize / add / remove items in each run ──────
const CAT_COLORS = { cabinet: '#FFFDF4', filler: '#EDEBE6', trim: '#EDEBE6', appliance: '#E9E7F6', gap: '#fff' }
function RunEditor({ runs, onChange }) {
  const [sel, setSel] = useState(null)          // { r, i }
  const [add, setAdd] = useState({ sku: '', width: '', category: 'cabinet' })
  const list = runs || []
  const set = fn => { const next = list.map(r => ({ ...r, left_to_right: [...r.left_to_right] })); fn(next); onChange(next.filter(r => r.left_to_right.length || r.level)) }
  const move = (r, i, d) => set(n => { const a = n[r].left_to_right, j = i + d; if (j < 0 || j >= a.length) return; [a[i], a[j]] = [a[j], a[i]]; setSel({ r, i: j }) })
  const del = (r, i) => set(n => { n[r].left_to_right.splice(i, 1); setSel(null) })
  const upd = (r, i, f) => set(n => { n[r].left_to_right[i] = { ...n[r].left_to_right[i], ...f } })
  const insert = r => {
    if (!add.sku.trim()) return
    const item = { sku: add.sku.trim().toUpperCase(), width: Number(add.width) || null, category: add.category, ...(add.category === 'appliance' && /MIC|OTR|HOOD/i.test(add.sku) ? { stacked: true } : {}) }
    set(n => { const at = sel && sel.r === r ? sel.i + 1 : n[r].left_to_right.length; n[r].left_to_right.splice(at, 0, item) })
    setAdd({ sku: '', width: '', category: 'cabinet' })
  }
  const ensure = level => { if (!list.some(r => r.level === level)) onChange([...list, { level, left_to_right: [] }]) }
  const mm = runsMismatch(list)
  const chip = { fontSize: 10.5, padding: '2px 4px', borderRadius: 4, display: 'inline-flex', alignItems: 'center', gap: 3, cursor: 'pointer' }
  const tiny = { border: 'none', background: 'transparent', cursor: 'pointer', fontSize: 10, padding: '0 2px', color: '#555' }
  return (
    <div style={{ marginTop: 6, padding: 8, border: `0.5px solid ${BORDER}`, borderRadius: 6, background: '#fafaf8' }}>
      <div style={{ fontSize: 10, color: MUTED, marginBottom: 4 }}>EDIT DRAWING: click an item, use ◀ ▶ to move it, change its width, ✕ to remove. Wall run = uppers, base run = floor level.</div>
      {mm && <div style={{ fontSize: 10.5, color: '#A32D2D', marginBottom: 4 }}>Wall run is {mm.wall}&quot; but base run is {mm.base}&quot;. Something is probably out of place.</div>}
      {['wall', 'base'].map(level => {
        const idxs = list.map((r, ri) => ({ r, ri })).filter(x => (x.r.level === 'wall') === (level === 'wall'))
        return (
          <div key={level} style={{ marginBottom: 6 }}>
            <div style={{ fontSize: 9.5, fontWeight: 700, color: '#555', marginBottom: 2 }}>{level === 'wall' ? 'WALL RUN (left → right)' : 'BASE RUN (left → right)'}
              {!idxs.length && <button style={{ ...tiny, color: PURPLE }} onClick={() => ensure(level)}>+ add run</button>}</div>
            {idxs.map(({ r, ri }) => (
              <div key={ri} style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
                {r.left_to_right.map((it, i) => {
                  const on = sel && sel.r === ri && sel.i === i
                  return (
                    <span key={i} onClick={() => setSel({ r: ri, i })} style={{ ...chip, background: CAT_COLORS[it.category] || '#fff', borderColor: on ? '#e11d48' : '#bbb', borderWidth: on ? 1.5 : 0.5, borderStyle: it.category === 'gap' ? 'dashed' : 'solid' }}>
                      {on && <button style={tiny} onClick={e => { e.stopPropagation(); move(ri, i, -1) }}>◀</button>}
                      <b style={{ fontFamily: 'monospace' }}>{it.sku}</b>
                      {on
                        ? <input type="number" value={it.width || ''} onClick={e => e.stopPropagation()} onChange={e => upd(ri, i, { width: Number(e.target.value) || null })} style={{ width: 42, fontSize: 10, padding: '0 2px' }} />
                        : <span style={{ color: MUTED }}>{it.width ? it.width + '"' : ''}{it.stacked ? ' ↓' : ''}</span>}
                      {on && <button style={tiny} onClick={e => { e.stopPropagation(); move(ri, i, 1) }}>▶</button>}
                      {on && <button style={{ ...tiny, color: '#A32D2D' }} onClick={e => { e.stopPropagation(); del(ri, i) }}>✕</button>}
                    </span>
                  )
                })}
                <span style={{ display: 'inline-flex', gap: 2, alignItems: 'center' }}>
                  <input placeholder="SKU" value={add.sku} onFocus={() => { if (!sel || sel.r !== ri) setSel({ r: ri, i: r.left_to_right.length - 1 }) }} onChange={e => setAdd(a => ({ ...a, sku: e.target.value }))} style={{ width: 70, fontSize: 10, padding: '1px 3px' }} />
                  <input placeholder='w"' type="number" value={add.width} onChange={e => setAdd(a => ({ ...a, width: e.target.value }))} style={{ width: 38, fontSize: 10, padding: '1px 3px' }} />
                  <select value={add.category} onChange={e => setAdd(a => ({ ...a, category: e.target.value }))} style={{ fontSize: 10 }}>
                    <option value="cabinet">cab</option><option value="appliance">appl.</option><option value="filler">filler</option><option value="gap">gap</option>
                  </select>
                  <button style={{ ...tiny, color: PURPLE, fontWeight: 700 }} onClick={() => insert(ri)}>+ add{sel?.r === ri ? ' after selected' : ''}</button>
                </span>
              </div>
            ))}
          </div>
        )
      })}
    </div>
  )
}

// rebuild the schedule (counts) from what's drawn
function itemsFromRuns(runs, oldItems = []) {
  const m = new Map()
  for (const r of runs || []) for (const it of r.left_to_right || []) {
    if (it.category === 'gap' || it.category === 'appliance') continue
    const k = String(it.sku || '').toUpperCase().replace(/\s+/g, '')
    if (!k) continue
    const old = oldItems.find(o => String(o.sku).toUpperCase().replace(/\s+/g, '') === k)
    const cur = m.get(k) || { id: uid(), sku: k, qty: 0, desc: old?.desc || '', category: it.category === 'cabinet' ? 'cabinet' : (it.category === 'trim' ? 'trim' : 'filler'), status: 'manual' }
    cur.qty += 1; m.set(k, cur)
  }
  return [...m.values()]
}

function drawingMismatch(e) {
  if (!e?.runs?.length) return false
  const drawn = runsCabinetCount(e.runs)
  const sched = new Map()
  ;(e.items || []).filter(isCabinetItem).forEach(i => { const k = String(i.sku).toUpperCase().replace(/\s+/g, ''); sched.set(k, (sched.get(k) || 0) + (Number(i.qty) || 0)) })
  for (const k of new Set([...drawn.keys(), ...sched.keys()])) if ((drawn.get(k) || 0) !== (sched.get(k) || 0)) return true
  return false
}

// ── look ─────────────────────────────────────────────────────────────────────
const PURPLE = '#3C3489'
const BORDER = '#e5e5e0'
const MUTED = '#888'
const card = { background: '#fff', border: `0.5px solid ${BORDER}`, borderRadius: 10, padding: 16, marginBottom: 14 }
const inp = { padding: '6px 9px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 12, boxSizing: 'border-box' }
const lbl = { fontSize: 10, color: MUTED, display: 'block', marginBottom: 3, textTransform: 'uppercase', letterSpacing: 0.4 }
const btn = (primary, disabled) => ({
  padding: '7px 14px', fontSize: 12, borderRadius: 6, cursor: disabled ? 'not-allowed' : 'pointer',
  border: primary ? 'none' : '0.5px solid #ccc', background: disabled ? '#ccc' : primary ? PURPLE : '#fff',
  color: primary ? '#fff' : '#333', fontWeight: primary ? 600 : 400, whiteSpace: 'nowrap',
})

const TAGS = {
  unit_matrix:    { label: 'Unit Matrix',    color: '#0d9488' },
  amenity_matrix: { label: 'Amenity Matrix', color: '#ea580c' },
  elevation:      { label: 'Elevations',     color: '#7c3aed' },
  unit_plan:      { label: 'Unit Plan',      color: '#0891b2' },
  spec:           { label: 'Spec / Finish',  color: '#d97706' },
  ignore:         { label: 'Ignore',         color: '#b5b5b0' },
}
const PACKET_ORDER = ['unit_matrix', 'amenity_matrix', 'spec', 'unit_plan', 'elevation']
const STATUS = {
  agreed:   { bg: '#e8f5ec', fg: '#1d6b35', label: 'agreed' },
  majority: { bg: '#fdf3dc', fg: '#8a5a00', label: '2 of 3' },
  check:    { bg: '#fdf3dc', fg: '#8a5a00', label: 'low conf' },
  review:   { bg: '#fbe9e9', fg: '#A32D2D', label: 'REVIEW' },
  manual:   { bg: '#eef0fb', fg: PURPLE,    label: 'manual' },
}
const STEPS = ['Setup', 'Find Pages', 'Matrix', 'Elevations', 'Plan Views', 'Count', 'Submittals']
const ROOMS = ['kitchen', 'bath', 'laundry', 'amenity', 'other']
const ROOM_COLOR = { kitchen: '#4E7A5A', bath: '#2563eb', laundry: '#9333ea', amenity: '#b45309', other: '#888' }
// plan-view sheets per unit type: kitchen plus up to two baths
const SHEET_NAME = { kitchen: 'Kitchen', bath: 'Bath 1', bath2: 'Bath 2', bath3: 'Bath 3', bath4: 'Bath 4' }
const EXTRA_BATHS = ['bath2', 'bath3', 'bath4']
const sheetRoom = s => (s === 'kitchen' ? 'kitchen' : 'bath')
const pkey = (name, sheet = 'kitchen') => (sheet === 'kitchen' ? name : `${name}::${sheet}`)

const uid = () => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2))
const emptySession = () => ({ pages: {}, matrix: [], matrixLog: [], elevations: [], printedTotal: null, plans: {}, planSets: [] })

// ── pdf.js (served from /public/pdfjs, loaded once) ──────────────────────────
let pdfjsPromise = null
function loadPdfjs() {
  if (typeof window === 'undefined') return Promise.reject(new Error('browser only'))
  if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib)
  if (pdfjsPromise) return pdfjsPromise
  pdfjsPromise = new Promise((resolve, reject) => {
    window.addEventListener('mdsg-pdfjs-ready', () => resolve(window.pdfjsLib), { once: true })
    const s = document.createElement('script')
    s.type = 'module'
    s.textContent = `import * as p from '/pdfjs/pdf.min.mjs';
p.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.min.mjs';
window.pdfjsLib = p; window.dispatchEvent(new Event('mdsg-pdfjs-ready'));`
    document.head.appendChild(s)
    setTimeout(() => { if (!window.pdfjsLib) { pdfjsPromise = null; reject(new Error('PDF viewer did not load — is public/pdfjs in the project?')) } }, 20000)
  })
  return pdfjsPromise
}

// ── canvas helpers ───────────────────────────────────────────────────────────
const MAX_CANVAS_PX = 48_000_000

async function renderRegion(page, rect, longSide) {
  const base = page.getViewport({ scale: 1 })
  const cw = base.width * rect.w, ch = base.height * rect.h
  let scale = Math.min(longSide / Math.max(cw, ch), 10)
  if (cw * ch * scale * scale > MAX_CANVAS_PX) scale = Math.sqrt(MAX_CANVAS_PX / (cw * ch))
  const vp = page.getViewport({ scale, offsetX: -rect.x * base.width * scale, offsetY: -rect.y * base.height * scale })
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(cw * scale))
  canvas.height = Math.max(1, Math.round(ch * scale))
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvasContext: ctx, viewport: vp }).promise
  return canvas
}

function scaleCanvas(src, maxLong) {
  const s = Math.min(1, maxLong / Math.max(src.width, src.height))
  if (s >= 1) return src
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(src.width * s)); c.height = Math.max(1, Math.round(src.height * s))
  const ctx = c.getContext('2d')
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(src, 0, 0, c.width, c.height)
  return c
}
function subCanvas(src, x, y, w, h) {
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h))
  c.getContext('2d').drawImage(src, x, y, w, h, 0, 0, c.width, c.height)
  return c
}
const jpegB64 = (canvas, q = 0.8) => canvas.toDataURL('image/jpeg', q).split(',')[1]
const b64ToBytes = b64 => Uint8Array.from(atob(b64), ch => ch.charCodeAt(0))

// Overview + overlapping zoom tiles (each ≤1568px) so small dimension text stays readable
function aiImages(canvas, maxTiles = 4) {
  const LONG = 1568
  const out = [{ data: jpegB64(scaleCanvas(canvas, LONG), 0.8), media_type: 'image/jpeg' }]
  if (Math.max(canvas.width, canvas.height) <= LONG * 1.2) return out
  let cols = Math.max(1, Math.ceil(canvas.width / LONG)), rows = Math.max(1, Math.ceil(canvas.height / LONG))
  while (cols * rows > maxTiles) { if (cols >= rows) cols--; else rows-- }
  const ov = 0.06
  const tw = canvas.width / cols, th = canvas.height / rows
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    if (cols * rows === 1) break
    const x0 = Math.max(0, c * tw - tw * ov), y0 = Math.max(0, r * th - th * ov)
    const x1 = Math.min(canvas.width, (c + 1) * tw + tw * ov), y1 = Math.min(canvas.height, (r + 1) * th + th * ov)
    out.push({ data: jpegB64(scaleCanvas(subCanvas(canvas, x0, y0, x1 - x0, y1 - y0), LONG), 0.8), media_type: 'image/jpeg' })
  }
  // keep request well under Vercel's 4.5MB body limit
  while (out.length > 1 && out.reduce((t, i) => t + i.data.length, 0) > 3_800_000) out.pop()
  return out
}

// Title-block text + sheet number from the PDF text layer (free, no AI)
const SHEET_RE = /^(?:[A-Z]{1,3})[-\s.]?\d{1,3}(?:\.\d{1,3})?[A-Z]?$/
// Only General (G), Architectural (A) and Interior Design (ID / I) sheets matter for cabinets.
// Any other recognised sheet number (S, M, E, P, C, L, FP, T, K, Q ...) is ignored without an AI call.
const KEEP_DISCIPLINE = /^(G|A|ID|I|IN)[-\s.]?\d/
const isOtherDiscipline = sheet => !!sheet && /^[A-Z]{1,3}[-\s.]?\d/.test(String(sheet).toUpperCase()) && !KEEP_DISCIPLINE.test(String(sheet).toUpperCase())

// Several plan sets (units, amenities, building B...) act as ONE page list:
// set 1 = pages 1-120, set 2 = 121-180, ... Offsets never move once a set is added,
// so page tags and elevation boxes stay valid when another set is added.
function combinedPdf(sets) {
  return {
    numPages: Math.max(0, ...sets.map(s => s.offset + s.pages)),
    async getPage(n) {
      const s = sets.find(x => n > x.offset && n <= x.offset + x.pages)
      if (!s) throw new Error(`Page ${n} is in a plan set that isn't attached`)
      return s.pdf.getPage(n - s.offset)
    },
    async destroy() { for (const s of sets) { try { await s.pdf.destroy() } catch {} } },
  }
}
// plan sets saved on a takeoff (older takeoffs had one planPath/planName)
const setsOf = d => (d?.planSets?.length ? d.planSets : d?.planName ? [{ id: 's1', label: 'Plan set', name: d.planName, size: d.planSize, path: d.planPath || null, offset: 0, pages: null }] : [])
async function pageTextInfo(page) {
  try {
    const vp = page.getViewport({ scale: 1 })
    const tc = await page.getTextContent()
    const items = tc.items.filter(i => i.str && i.str.trim())
    let sheet = null, best = 0
    const tb = [], kw = []
    for (const it of items) {
      const [, , , d, x, y] = it.transform
      const s = it.str.trim()
      const inTitleBlock = x > vp.width * 0.7 || y < vp.height * 0.18
      if (inTitleBlock) tb.push(s)
      if (/ELEVATION|UNIT|MATRIX|MIX|SCHEDULE|CASEWORK|CABINET|AMENITY|KITCHEN|VANITY/i.test(s)) kw.push(s)
      if (inTitleBlock && SHEET_RE.test(s.toUpperCase()) && Math.abs(d) > best) { best = Math.abs(d); sheet = s.toUpperCase().replace(/\s+/g, '') }
    }
    const text = (tb.join(' ').slice(0, 450) + ' | ' + [...new Set(kw)].join(' ').slice(0, 350)).trim()
    return { sheet, text, hasText: items.length > 0 }
  } catch { return { sheet: null, text: '', hasText: false } }
}

async function pool(items, limit, fn) {
  const results = []; let i = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; results[k] = await fn(items[k], k) }
  })
  await Promise.all(workers)
  return results
}

async function apiRead(payload) {
  const res = await fetch('/api/portal/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
  let data = null
  try { data = await res.json() } catch { throw new Error(`Server error ${res.status} (request too large or timed out)`) }
  if (!data.success) throw new Error(data.error || 'AI read failed')
  return data
}

function download(bytes, name, type = 'application/pdf') {
  const url = URL.createObjectURL(new Blob([bytes], { type }))
  const a = document.createElement('a'); a.href = url; a.download = name
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}
const safeName = s => String(s || 'Project').replace(/[^\w\s.-]/g, '').replace(/\s+/g, ' ').trim()

// ── Page viewer with box drawing ─────────────────────────────────────────────
function PageViewer({ pdf, pageNum, boxes, selectedId, onSelect, onDraw, height = 640, hint = 'Drag a box around one elevation (include its title and dimension strings).' }) {
  const wrapRef = useRef(null), canvasRef = useRef(null), taskRef = useRef(null)
  const [zoom, setZoom] = useState(1)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [drag, setDrag] = useState(null)

  useEffect(() => {
    let cancelled = false
    async function draw() {
      if (!pdf || !pageNum || !wrapRef.current) return
      const page = await pdf.getPage(pageNum)
      if (cancelled) return
      const base = page.getViewport({ scale: 1 })
      const fitW = (wrapRef.current.clientWidth - 4) / base.width
      let cssScale = fitW * zoom
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      let scale = cssScale * dpr
      if (base.width * base.height * scale * scale > MAX_CANVAS_PX) scale = Math.sqrt(MAX_CANVAS_PX / (base.width * base.height))
      const vp = page.getViewport({ scale })
      const c = canvasRef.current
      if (!c) return
      c.width = Math.round(vp.width); c.height = Math.round(vp.height)
      const cssW = base.width * cssScale, cssH = base.height * cssScale
      c.style.width = cssW + 'px'; c.style.height = cssH + 'px'
      setSize({ w: cssW, h: cssH })
      if (taskRef.current) { try { taskRef.current.cancel() } catch {} }
      const ctx = c.getContext('2d')
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height)
      const task = page.render({ canvasContext: ctx, viewport: vp })
      taskRef.current = task
      try { await task.promise } catch (e) { if (e?.name !== 'RenderingCancelledException') console.error(e) }
    }
    draw()
    return () => { cancelled = true }
  }, [pdf, pageNum, zoom])

  const pos = e => {
    const r = e.currentTarget.getBoundingClientRect()
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }
  }
  const down = e => { if (e.button !== 0 || !onDraw) return; e.preventDefault(); const p = pos(e); setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y }) }
  const move = e => { if (!drag) return; const p = pos(e); setDrag(d => ({ ...d, x1: p.x, y1: p.y })) }
  const up = () => {
    if (!drag) return
    const rect = { x: Math.min(drag.x0, drag.x1), y: Math.min(drag.y0, drag.y1), w: Math.abs(drag.x1 - drag.x0), h: Math.abs(drag.y1 - drag.y0) }
    setDrag(null)
    if (rect.w > 0.01 && rect.h > 0.01) onDraw(rect)
  }
  const pct = v => (v * 100) + '%'

  return (
    <div>
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6, fontSize: 11, color: MUTED }}>
        <span>Zoom</span>
        {[1, 1.5, 2, 3, 4].map(z => (
          <button key={z} onClick={() => setZoom(z)} style={{ ...btn(zoom === z), padding: '3px 9px', fontSize: 11 }}>{z === 1 ? 'Fit' : z + '×'}</button>
        ))}
        {onDraw && <span style={{ marginLeft: 8 }}>{hint}</span>}
      </div>
      <div ref={wrapRef} style={{ height, overflow: 'auto', border: `0.5px solid ${BORDER}`, borderRadius: 8, background: '#f0f0ed' }}>
        <div style={{ position: 'relative', width: size.w || '100%', height: size.h || 200 }}>
          <canvas ref={canvasRef} style={{ display: 'block' }} />
          <div onMouseDown={down} onMouseMove={move} onMouseUp={up} onMouseLeave={up}
            style={{ position: 'absolute', inset: 0, cursor: onDraw ? 'crosshair' : 'default' }}>
            {(boxes || []).map(b => (
              <div key={b.id} onMouseDown={e => { e.stopPropagation(); onSelect && onSelect(b.id) }}
                style={{ position: 'absolute', left: pct(b.rect.x), top: pct(b.rect.y), width: pct(b.rect.w), height: pct(b.rect.h),
                  border: `2px solid ${b.id === selectedId ? '#e11d48' : b.color || PURPLE}`, background: b.id === selectedId ? 'rgba(225,29,72,0.08)' : 'rgba(60,52,137,0.06)', cursor: 'pointer' }}>
                <span style={{ position: 'absolute', left: 0, bottom: '100%', marginBottom: 2, fontSize: 10, lineHeight: 1.2, background: b.id === selectedId ? '#e11d48' : b.color || PURPLE, color: '#fff', padding: '1px 5px', borderRadius: 3, whiteSpace: 'normal', width: 'max-content', maxWidth: 'max(100%, 150px)' }}>{b.label || 'new'}</span>
              </div>
            ))}
            {drag && (
              <div style={{ position: 'absolute', left: pct(Math.min(drag.x0, drag.x1)), top: pct(Math.min(drag.y0, drag.y1)), width: pct(Math.abs(drag.x1 - drag.x0)), height: pct(Math.abs(drag.y1 - drag.y0)), border: '2px dashed #e11d48' }} />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

function Badge({ status }) {
  const s = STATUS[status] || STATUS.manual
  return <span style={{ background: s.bg, color: s.fg, fontSize: 9.5, fontWeight: 600, padding: '2px 6px', borderRadius: 8 }}>{s.label}</span>
}

// ═════════════════════════════════════════════════════════════════════════════
export default function AgentPortal({ jobs = [], userName = '', onComplete, openRequest = null }) {
  const [step, setStep] = useState(0)
  const [planState, setPlanState] = useState('')       // '', 'uploading', 'saved', 'failed:<msg>', 'loading'
  const [jobId, setJobId] = useState('')
  const [sessionId, setSessionId] = useState(null)
  const [sessionName, setSessionName] = useState('')
  const [session, setSessionRaw] = useState(emptySession)
  // ── team editing: one editor at a time, everyone else watches live ──
  const readOnlyRef = useRef(false)
  const [readOnly, setReadOnly] = useState(false)
  const [lockInfo, setLockInfo] = useState(null)          // { by, at } of whoever is editing
  const [roNudge, setRoNudge] = useState(0)
  const [conflict, setConflict] = useState(null)          // someone else saved while we had it open
  const [saveErr, setSaveErr] = useState('')
  const lockSupported = useRef(null)                      // false until database/agent_portal_collab.sql is run
  const lastSyncRef = useRef(null)                        // updated_at of the version we have
  const clientId = useRef(null)
  if (!clientId.current) clientId.current = uid()
  const me = `${userName || 'Someone'}|${clientId.current}`
  // every edit goes through here; in view-only mode edits are blocked (refreshes use setSessionRaw)
  const setSession = useCallback(v => { if (readOnlyRef.current) { setRoNudge(Date.now()); return } setSessionRaw(v) }, [])
  const [pageFilterIgnored, setPageFilterIgnored] = useState(false)
  const [jobPdfs, setJobPdfs] = useState([])              // PDFs already in the job's Files (uploaded by anyone)
  const [fileInfo, setFileInfo] = useState(null)       // { name, pages, size }
  const [pdfVer, setPdfVer] = useState(0)
  const [thumbs, setThumbs] = useState({})             // n → dataURL (memory only)
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')
  const [saveState, setSaveState] = useState('')       // '', 'saving', 'saved', 'local'
  const [savedList, setSavedList] = useState([])
  const [tagFilter, setTagFilter] = useState('all')
  const [scan, setScan] = useState(null)               // { done, total, running }
  const [matrixPage, setMatrixPage] = useState(null)
  const [matrixBox, setMatrixBox] = useState(null)
  const [replaceMode, setReplaceMode] = useState(true)
  const [elevPage, setElevPage] = useState(null)
  const [selId, setSelId] = useState(null)
  const [previews, setPreviews] = useState({})         // elevation id → dataURL
  const [subOpts, setSubOpts] = useState({ size: 'letter', cover: true, onlyConfirmed: false, elevStyle: 'drawn', planViews: false, keyPlans: true, refPages: true })
  const [planType, setPlanType] = useState(null)
  const [planSheet, setPlanSheet] = useState('kitchen')
  const [floorOpen, setFloorOpen] = useState(false)
  const [floorSel, setFloorSel] = useState(null)
  const [floorNotes, setFloorNotes] = useState([])

  const pdfRef = useRef(null)
  const setsRef = useRef([])                          // open plan sets: { id, label, name, pdf, bytes, file, offset, pages }
  const sessionRef = useRef(null)
  const stopRef = useRef(false)
  const job = jobs.find(j => String(j.id) === String(jobId))

  sessionRef.current = session
  const patch = useCallback(fn => setSession(s => ({ ...s, ...fn(s) })), [])
  // Tagging a page Ignore parks its elevation boxes (out of the list, counts and submittal); un-ignoring brings them back.
  const setPageInfo = useCallback((n, info) => setSession(s => {
    const was = s.pages[n]?.tag, now = info.tag ?? was
    let elevations = s.elevations, parked = s.ignoredElevations || []
    if (now === 'ignore' && was !== 'ignore') { parked = [...parked, ...elevations.filter(e => e.page === n)]; elevations = elevations.filter(e => e.page !== n) }
    if (was === 'ignore' && now && now !== 'ignore') { elevations = [...elevations, ...parked.filter(e => e.page === n)]; parked = parked.filter(e => e.page !== n) }
    return { ...s, elevations, ignoredElevations: parked, pages: { ...s.pages, [n]: { ...(s.pages[n] || {}), ...info } } }
  }), [])
  const updateElev = useCallback((id, fn) => setSession(s => ({ ...s, elevations: s.elevations.map(e => e.id === id ? { ...e, ...fn(e) } : e) })), [])

  const counts = useMemo(() => computeCounts(session), [session])
  const pagesArr = useMemo(() => Object.entries(session.pages).map(([n, p]) => ({ n: Number(n), ...p })).sort((a, b) => a.n - b.n), [session.pages])
  const byTag = t => pagesArr.filter(p => p.tag === t)
  const sel = session.elevations.find(e => e.id === selId) || null
  const matrixNames = session.matrix.map(m => m.name)

  // ── saved sessions ─────────────────────────────────────────────────────────
  const loadSavedList = useCallback(async (jid) => {
    if (!jid) { setSavedList([]); return }
    let { data, error } = await supabase.from('takeoff_portal_sessions').select('id,name,file_name,page_count,updated_at,created_by,editing_by,editing_at').eq('job_id', String(jid)).order('updated_at', { ascending: false })
    if (error && /editing_|column/i.test(error.message)) ({ data, error } = await supabase.from('takeoff_portal_sessions').select('id,name,file_name,page_count,updated_at,created_by').eq('job_id', String(jid)).order('updated_at', { ascending: false }))
    if (error) {
      const local = typeof localStorage !== 'undefined' ? localStorage.getItem('mdsg-portal-' + jid) : null
      setSavedList(local ? [{ id: 'local', name: 'Saved on this computer', ...JSON.parse(local).meta }] : [])
    } else setSavedList(data || [])
  }, [])
  useEffect(() => { loadSavedList(jobId) }, [jobId, loadSavedList])
  // PDFs already on the job (job page > Files): usable as plan sets with no re-upload
  const loadJobPdfs = useCallback(async jid => {
    if (!jid) { setJobPdfs([]); return }
    try {
      const r = await fetch('/api/job-files?jobId=' + encodeURIComponent(jid))
      const d = await r.json()
      setJobPdfs((d.files || []).filter(f => /\.pdf$/i.test(f.name)))
    } catch { setJobPdfs([]) }
  }, [])
  useEffect(() => { loadJobPdfs(jobId) }, [jobId, loadJobPdfs])
  useEffect(() => { if (!jobId || step !== 0) return; const t = setInterval(() => loadSavedList(jobId), 15000); return () => clearInterval(t) }, [jobId, step, loadSavedList])

  async function openSaved(id) {
    setErr('')
    if (id === 'local') {
      const raw = JSON.parse(localStorage.getItem('mdsg-portal-' + jobId) || 'null')
      if (raw) { readOnlyRef.current = false; setReadOnly(false); setSessionRaw({ ...emptySession(), ...raw.data }); setSessionName(raw.meta?.name || ''); setSessionId(null) }
      return
    }
    const { data, error } = await supabase.from('takeoff_portal_sessions').select('*').eq('id', id).single()
    if (error) return setErr(error.message)
    readOnlyRef.current = false; setReadOnly(false); setConflict(null)
    setSessionRaw({ ...emptySession(), ...(data.data || {}) })
    setSessionName(data.name || ''); setSessionId(data.id)
    lastSyncRef.current = data.updated_at
    claimLock(data.id)
    if (setsOf(data.data).length) loadSetsFromJob(data.data)
  }

  // Fresh takeoff: nothing from the previous job carries over (boxes, elevations, plans, page tags).
  // clearPdf also closes the plan set, used when switching to a different job.
  function resetTakeoff(clearPdf) {
    clearTimeout(saveTimer.current)                 // never let a pending autosave write old data
    readOnlyRef.current = false; setReadOnly(false); setLockInfo(null); setConflict(null); lastSyncRef.current = null
    setSessionRaw(emptySession()); setSessionId(null); setSessionName(''); setStep(0)
    setSelId(null); setPlanType(null); setPlanSheet('kitchen'); setErr('')
    if (clearPdf) {
      const old = setsRef.current; setsRef.current = []; pdfRef.current = null
      old.forEach(s => { try { s.pdf.destroy() } catch {} })
      setFileInfo(null); setThumbs({}); setPreviews({}); setPlanState(''); setPdfVer(v => v + 1)
    }
  }

  // Opened from a job page: select that job and load its takeoff (or start a new one)
  useEffect(() => {
    if (!openRequest?.jobId) return
    ;(async () => {
      const newJob = String(openRequest.jobId) !== String(jobId)
      setErr(''); setJobId(String(openRequest.jobId)); setSelId(null)
      if (openRequest.sessionId) {
        if (newJob) resetTakeoff(true)
        const { data, error } = await supabase.from('takeoff_portal_sessions').select('*').eq('id', openRequest.sessionId).single()
        if (error) { setErr(error.message); return }
        const d = { ...emptySession(), ...(data.data || {}) }
        readOnlyRef.current = false; setReadOnly(false); setConflict(null)
        setSessionRaw(d); setSessionName(data.name || ''); setSessionId(data.id)
        lastSyncRef.current = data.updated_at
        claimLock(data.id)
        setStep(d.elevations.length ? 5 : Object.keys(d.pages).length ? 1 : 0)
        if (setsOf(d).length) loadSetsFromJob(d, String(openRequest.jobId))
      } else {
        resetTakeoff(newJob)
      }
    })()
  }, [openRequest?.nonce]) // eslint-disable-line react-hooks/exhaustive-deps

  // PDF opened before the job was picked: save it with the job once one is chosen
  useEffect(() => {
    if (jobId) setsRef.current.forEach(s => { if (!setsOf(sessionRef.current).find(m => m.id === s.id)?.path) uploadPlan(s.file, jobId, s.id) })
    loadJobPdfs(jobId)
  }, [jobId]) // eslint-disable-line react-hooks/exhaustive-deps

  const saveTimer = useRef(null)
  const saveNow = useCallback(async (opts = {}) => {
    if (!jobId || readOnlyRef.current) return
    setSaveState('saving')
    const meta = { name: sessionName || job?.name || 'Takeoff', file_name: fileInfo?.name || null, page_count: fileInfo?.pages || null }
    const now = new Date().toISOString()
    const row = { job_id: String(jobId), name: meta.name, file_name: meta.file_name, page_count: meta.page_count, data: { ...session, _savedBy: userName || 'Someone' }, created_by: userName || null, updated_at: now }
    let res
    if (sessionId) {
      // never overwrite someone else's newer save
      if (!opts.force) {
        const cur = await supabase.from('takeoff_portal_sessions').select('updated_at,savedBy:data->>_savedBy,savedClient:data->>_savedClient').eq('id', sessionId).single()
        if (!cur.error && cur.data && lastSyncRef.current && new Date(cur.data.updated_at).getTime() > new Date(lastSyncRef.current).getTime() + 500 && cur.data.savedClient !== clientId.current) {
          setConflict({ by: cur.data.savedBy || 'Someone', at: cur.data.updated_at }); setSaveState(''); return
        }
      }
      row.data._savedClient = clientId.current
      res = await supabase.from('takeoff_portal_sessions').update(row).eq('id', sessionId).select('id').single()
    } else {
      row.data._savedClient = clientId.current
      res = await supabase.from('takeoff_portal_sessions').insert(row).select('id').single()
    }
    if (res.error) {
      try { localStorage.setItem('mdsg-portal-' + jobId, JSON.stringify({ meta, data: session })) } catch {}
      setSaveState('local'); setSaveErr(res.error.message || 'unknown error')
    } else {
      lastSyncRef.current = now; setConflict(null); setSaveErr('')
      if (!sessionId) { setSessionId(res.data.id); claimLock(res.data.id) }
      setSaveState('saved')
      if (opts.refresh) loadSavedList(jobId)
    }
  }, [jobId, sessionId, sessionName, session, fileInfo, job, userName, loadSavedList]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── edit lock (who is working on this takeoff) ──
  const LOCK_MS = 2 * 60 * 1000
  const nameOf = s => String(s || '').split('|')[0] || 'Someone'
  const ago = t => { const s = Math.max(0, Math.round((Date.now() - new Date(t).getTime()) / 1000)); return s < 60 ? `${s}s ago` : `${Math.round(s / 60)} min ago` }
  function goReadOnly(row) {
    readOnlyRef.current = true; setReadOnly(true); clearTimeout(saveTimer.current)
    setLockInfo({ by: nameOf(row.editing_by), at: row.editing_at })
  }
  async function claimLock(id, force) {
    if (!id || lockSupported.current === false) { readOnlyRef.current = false; setReadOnly(false); return true }
    const { data, error } = await supabase.from('takeoff_portal_sessions').select('editing_by,editing_at').eq('id', id).single()
    if (error) { if (/editing_|column/i.test(error.message)) lockSupported.current = false; readOnlyRef.current = false; setReadOnly(false); return true }
    lockSupported.current = true
    const other = data.editing_by && data.editing_by !== me && Date.now() - new Date(data.editing_at).getTime() < LOCK_MS
    if (other && !force) { goReadOnly(data); return false }
    await supabase.from('takeoff_portal_sessions').update({ editing_by: me, editing_at: new Date().toISOString() }).eq('id', id)
    readOnlyRef.current = false; setReadOnly(false); setLockInfo(null)
    return true
  }
  async function releaseLock(id) {
    if (!id || !lockSupported.current) return
    try { await supabase.from('takeoff_portal_sessions').update({ editing_by: null, editing_at: null }).eq('id', id).eq('editing_by', me) } catch {}
  }
  // pull the latest saved version (watchers, take over, conflict "load theirs")
  async function refreshFromServer(id = sessionId) {
    if (!id) return null
    const { data, error } = await supabase.from('takeoff_portal_sessions').select('*').eq('id', id).single()
    if (error || !data) return null
    setSessionRaw({ ...emptySession(), ...(data.data || {}) })
    lastSyncRef.current = data.updated_at
    if (setsOf(data.data).some(m => !setsRef.current.some(s => s.id === m.id))) loadSetsFromJob(data.data)
    return data
  }
  async function takeOver() {
    await refreshFromServer()                       // start from their latest work
    await claimLock(sessionId, true)
    setConflict(null)
  }

  // editor: heartbeat every 30s; if someone took over, drop to view-only
  useEffect(() => {
    if (!sessionId || readOnly) return
    const t = setInterval(async () => {
      if (lockSupported.current !== true) return
      const { data } = await supabase.from('takeoff_portal_sessions').select('editing_by,editing_at').eq('id', sessionId).single()
      if (data?.editing_by && data.editing_by !== me && Date.now() - new Date(data.editing_at).getTime() < LOCK_MS) { goReadOnly(data); return }
      await supabase.from('takeoff_portal_sessions').update({ editing_by: me, editing_at: new Date().toISOString() }).eq('id', sessionId)
    }, 30000)
    return () => clearInterval(t)
  }, [sessionId, readOnly]) // eslint-disable-line react-hooks/exhaustive-deps

  // watcher: refresh every 8s so their progress (and any plan set they add) shows up
  useEffect(() => {
    if (!sessionId || !readOnly) return
    const t = setInterval(async () => {
      const { data } = await supabase.from('takeoff_portal_sessions').select('updated_at,editing_by,editing_at').eq('id', sessionId).single()
      if (!data) return
      setLockInfo({ by: nameOf(data.editing_by), at: data.editing_at, free: !data.editing_by || Date.now() - new Date(data.editing_at).getTime() >= LOCK_MS })
      if (!lastSyncRef.current || new Date(data.updated_at).getTime() > new Date(lastSyncRef.current).getTime()) await refreshFromServer()
    }, 8000)
    return () => clearInterval(t)
  }, [sessionId, readOnly]) // eslint-disable-line react-hooks/exhaustive-deps

  // let go of the lock when the tab closes or this takeoff is left
  useEffect(() => {
    if (!sessionId) return
    const id = sessionId
    const bye = () => { releaseLock(id) }
    window.addEventListener('beforeunload', bye)
    return () => { window.removeEventListener('beforeunload', bye); releaseLock(id) }
  }, [sessionId]) // eslint-disable-line react-hooks/exhaustive-deps

  // autosave 3s after any change, once a job is chosen and something exists
  useEffect(() => {
    if (!jobId || readOnlyRef.current || conflict || (!session.matrix.length && !session.elevations.length && !Object.keys(session.pages).length)) return
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => saveNow(), 3000)
    return () => clearTimeout(saveTimer.current)
  }, [session]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── open plan PDF ──────────────────────────────────────────────────────────
  function storageHelp(error) {
    const m = String(error?.message || error?.error || error || '')
    if (/bucket.*not.*found|not found.*bucket/i.test(m)) return 'the plan-sets storage bucket is missing - run database/agent_portal_storage.sql in Supabase'
    if (/exceed|too large|payload|size/i.test(m)) return 'the file is bigger than the Supabase upload limit - raise it in Supabase > Storage > Settings'
    if (/row-level|policy|unauthori|permission|403/i.test(m)) return 'Supabase blocked it - run database/agent_portal_storage.sql (storage permissions)'
    return m || 'unknown error'
  }

  // Keep each plan set with the job (Supabase Storage bucket "plan-sets") so the
  // takeoff can be reopened from the job page without finding the PDFs again.
  async function uploadPlan(file, jid, setId) {
    if (!jid || !file) return
    setPlanState('uploading')
    const path = `${jid}/${Date.now()}-${String(file.name || 'plans.pdf').replace(/[^\w.-]+/g, '_')}`
    const { error } = await supabase.storage.from('plan-sets').upload(path, file, { contentType: 'application/pdf', upsert: true })
    if (error) { setPlanState('failed:' + storageHelp(error)); return }
    setPlanState('saved')
    setSession(s => ({ ...s, planSets: setsOf(s).map(m => (m.id === setId ? { ...m, path } : m)) }))
  }

  function refreshFileInfo() {
    const sets = setsRef.current
    pdfRef.current = sets.length ? combinedPdf(sets) : null
    setFileInfo(sets.length ? {
      name: sets.map(s => s.name).join(' + '), pages: pdfRef.current.numPages, size: sets.reduce((t, s) => t + (s.file?.size || 0), 0),
      sets: sets.map(({ id, label, name, offset, pages }) => ({ id, label, name, offset, pages })),
    } : null)
  }

  async function downloadStored(bucket, path) {
    const { data, error } = await supabase.storage.from(bucket).download(path)
    if (data) return data
    // some buckets only allow signed links from the browser
    const sig = await supabase.storage.from(bucket).createSignedUrl(path, 600)
    if (sig.data?.signedUrl) { const r = await fetch(sig.data.signedUrl); if (r.ok) return await r.blob() }
    throw new Error(error?.message || 'download failed')
  }
  // Use a PDF from the job's Files as a plan set: nothing is uploaded again, the takeoff just points at it
  async function useJobFile(f) {
    setErr(''); setBusy(`Loading ${f.label || f.name} from the job files…`)
    try {
      const blob = await downloadStored('job-files', f.path)
      const niceName = (f.label || f.name.replace(/^.*?__\d+_{1,2}/, '')).replace(/\.pdf$/i, '') + '.pdf'
      await openPdf(new File([blob], niceName, { type: 'application/pdf' }), { jobFile: f })
    } catch (e) { setBusy(''); setErr(`Could not load ${f.name} from the job files: ${e.message}`) }
  }
  const jobPdfInUse = f => setsOf(session).some(m => m.bucket === 'job-files' && m.path === f.path)

  // Load every plan set saved on a takeoff (Supabase copy first, then this computer's copy)
  async function loadSetsFromJob(d, jid = jobId) {
    const metas = setsOf(d)
    const missing = []
    // close sets that belong to a different takeoff (their page numbers would clash)
    const stray = setsRef.current.filter(s => !metas.some(m => m.id === s.id))
    if (stray.length) { stray.forEach(s => { try { s.pdf.destroy() } catch {} }); setsRef.current = setsRef.current.filter(s => metas.some(m => m.id === s.id)); refreshFileInfo(); setThumbs({}) }
    setPlanState('loading')
    for (const m of metas) {
      if (setsRef.current.some(s => s.id === m.id)) continue
      setBusy(`Loading ${m.label || 'plan set'} (${m.name})…`)
      let data = null
      if (m.path) { try { data = await downloadStored(m.bucket || 'plan-sets', m.path) } catch { data = null } }
      if (!data) data = (await idbGet(planKey(jid, m.name))) || (await idbGet(planKey('', m.name)))
      if (!data) { missing.push(m.label || m.name); continue }
      await openPdf(new File([data], m.name || 'plans.pdf', { type: 'application/pdf' }), { fromJob: true, meta: m })
    }
    setBusy('')
    setPlanState(missing.length ? `failed:${missing.join(', ')} could not be loaded (not saved with the job and not on this computer)` : 'saved')
  }

  // Open a plan set: a new one is appended after the others; opts.meta re-attaches a saved one in its own slot
  async function openPdf(file, opts = {}) {
    if (!file) return
    setErr(''); setBusy(`Opening ${file.name}…`)
    try {
      const lib = await loadPdfjs()
      const buf = new Uint8Array(await file.arrayBuffer())
      const pdf = await lib.getDocument({ data: buf.slice() }).promise   // copy: pdf.js detaches its buffer
      const known = setsOf(sessionRef.current)
      let meta = opts.meta || null
      if (!meta) {
        if (setsRef.current.some(s => s.name === file.name && s.file?.size === file.size)) { try { await pdf.destroy() } catch {} ; setBusy(''); setErr(`${file.name} is already open.`); return }
        const end = Math.max(0, ...known.map(m => m.offset + (m.pages || 0)), ...setsRef.current.map(s => s.offset + s.pages))
        meta = { id: uid(), label: known.length ? `Plan set ${known.length + 1}` : 'Plan set', name: file.name, size: file.size, pages: pdf.numPages, offset: end, path: opts.jobFile?.path || null, bucket: opts.jobFile ? 'job-files' : 'plan-sets' }
      }
      if (meta.pages && meta.pages !== pdf.numPages) setErr(`Heads up: ${meta.label || meta.name} had ${meta.pages} pages when this takeoff was made; this file has ${pdf.numPages}. Check the page tags.`)
      // never let a set spill into the next set's page numbers
      const nextOff = Math.min(Infinity, ...known.filter(m => m.offset > meta.offset).map(m => m.offset))
      const pages = Math.min(pdf.numPages, nextOff - meta.offset)
      const first = !setsRef.current.length
      const old = setsRef.current.find(s => s.id === meta.id)
      if (old) { try { await old.pdf.destroy() } catch {} }
      setsRef.current = [...setsRef.current.filter(s => s.id !== meta.id), { id: meta.id, label: meta.label, name: file.name, pdf, bytes: buf, file, offset: meta.offset, pages }].sort((a, b) => a.offset - b.offset)
      refreshFileInfo()
      const saved = { ...meta, name: file.name, size: file.size, pages: meta.pages || pdf.numPages }
      ;(opts.fromJob ? setSessionRaw : setSession)(s => {
        const list = setsOf(s)
        return { ...s, planSets: list.some(m => m.id === saved.id) ? list.map(m => (m.id === saved.id ? { ...m, ...saved, path: m.path || saved.path } : m)) : [...list, saved] }
      })
      if (!opts.fromJob) idbPut(planKey(jobId, file.name), file)
      if (first) { setThumbs({}); setPreviews({}) }
      setPdfVer(v => v + 1)
      setSessionName(n => n || job?.name || file.name.replace(/\.pdf$/i, ''))
      setBusy('')
      if (Object.keys(sessionRef.current.pages).length || opts.fromJob) renderThumbsOnly(meta.offset + 1, meta.offset + pages)
      if (!opts.fromJob && !opts.jobFile && jobId && !saved.path) uploadPlan(file, jobId, saved.id)
    } catch (e) { setBusy(''); setErr('Could not open PDF: ' + e.message) }
  }

  // Remove a plan set and everything tagged / boxed on its pages
  async function removeSet(id) {
    const m = setsOf(session).find(x => x.id === id)
    if (!m) return
    const lo = m.offset + 1, hi = m.offset + (m.pages || setsRef.current.find(s => s.id === id)?.pages || 0)
    const inSet = n => n >= lo && n <= hi
    const nEl = session.elevations.filter(e => inSet(e.page)).length
    if (!window.confirm(`Remove ${m.label || m.name}? Its page tags${nEl ? ` and ${nEl} elevation box${nEl > 1 ? 'es' : ''}` : ''} on pages ${lo}-${hi} go too. Other plan sets keep their page numbers.`)) return
    const s0 = setsRef.current.find(s => s.id === id)
    if (s0) { try { await s0.pdf.destroy() } catch {} }
    setsRef.current = setsRef.current.filter(s => s.id !== id)
    refreshFileInfo()
    setSession(s => ({
      ...s,
      planSets: setsOf(s).filter(x => x.id !== id),
      pages: Object.fromEntries(Object.entries(s.pages).filter(([n]) => !inSet(Number(n)))),
      elevations: s.elevations.filter(e => !inSet(e.page)),
      ignoredElevations: (s.ignoredElevations || []).filter(e => !inSet(e.page)),
    }))
    setPdfVer(v => v + 1)
  }
  const setLabel = n => { const st = setsOf(session); if (st.length < 2) return ''; const m = st.find(x => n > x.offset && n <= x.offset + (x.pages || 1e9)); return m ? m.label || m.name : '' }
  const pageLabel = n => { const st = setsOf(session); if (st.length < 2) return `p.${n}`; const m = st.find(x => n > x.offset && n <= x.offset + (x.pages || 1e9)); return m ? `${m.label || 'Set'} p.${n - m.offset}` : `p.${n}` }

  async function renderThumb(page) {
    const c = await renderRegion(page, { x: 0, y: 0, w: 1, h: 1 }, 1000)
    return c.toDataURL('image/jpeg', 0.6)
  }

  async function renderThumbsOnly(from = 1, to = null) {
    const pdf = pdfRef.current; if (!pdf) return
    for (let n = from; n <= (to || pdf.numPages); n++) {
      if (stopRef.current) break
      let page
      try { page = await pdf.getPage(n) } catch { continue }
      const url = await renderThumb(page)
      page.cleanup()
      setThumbs(t => ({ ...t, [n]: url }))
    }
  }

  // ── Step 2: find pages ─────────────────────────────────────────────────────
  async function scanPages(onlyMissing) {
    const pdf = pdfRef.current
    if (!pdf) return setErr('Open the plan set PDF first (Setup).')
    setErr(''); stopRef.current = false
    const total = pdf.numPages
    setScan({ done: 0, total, running: true, ai: 0 })
    const inflight = new Set()
    let pending = []
    const flush = async () => {
      if (!pending.length) return
      const batch = pending; pending = []
      const p = apiRead({ kind: 'classify', pages: batch })
        .then(r => {
          r.pages.forEach(pg => {
            const pre = batch.find(b => b.n === pg.n)
            const sh = pg.sheet || pre?.sheet || null
            setPageInfo(pg.n, { tag: isOtherDiscipline(sh) ? 'ignore' : pg.tag, sheet: sh, title: isOtherDiscipline(sh) ? 'Not G / A / ID sheet' : pg.title, unit_types: pg.unit_types, confidence: pg.confidence, source: 'ai' })
          })
        })
        .catch(e => { batch.forEach(b => setPageInfo(b.n, { tag: 'ignore', sheet: b.sheet, source: 'error', error: e.message })); setErr('Some pages failed to classify: ' + e.message) })
        .finally(() => { inflight.delete(p); setScan(s => s && ({ ...s, ai: s.ai + batch.length })) })
      inflight.add(p)
      if (inflight.size >= 3) await Promise.race(inflight)
    }
    for (let n = 1; n <= total; n++) {
      if (stopRef.current) break
      let page
      try { page = await pdf.getPage(n) } catch { setScan(s => s && ({ ...s, done: n })); continue }
      const canvas = await renderRegion(page, { x: 0, y: 0, w: 1, h: 1 }, 1000)
      const url = canvas.toDataURL('image/jpeg', 0.6)
      setThumbs(t => ({ ...t, [n]: url }))
      const existing = session.pages[n]
      if (!(onlyMissing && existing?.tag)) {
        const info = await pageTextInfo(page)
        if (isOtherDiscipline(info.sheet)) {
          setPageInfo(n, { tag: 'ignore', sheet: info.sheet, title: 'Not G / A / ID sheet', source: 'rule' })
        } else {
          pending.push({ n, sheet: info.sheet, text: info.text, image: { data: url.split(',')[1], media_type: 'image/jpeg' } })
          if (pending.length >= 6) await flush()
        }
      }
      page.cleanup()
      setScan(s => s && ({ ...s, done: n }))
    }
    await flush()
    await Promise.all(inflight)
    setScan(s => s && ({ ...s, running: false }))
  }

  async function downloadPacket() {
    if (!setsRef.current.length) return setErr('Open the plan set PDF first.')
    const nums = PACKET_ORDER.flatMap(t => byTag(t).map(p => p.n))
    if (!nums.length) return setErr('No pages are tagged yet.')
    setBusy('Building takeoff packet…')
    try {
      const out = await buildPacketPdf(setsRef.current.map(s => ({ bytes: s.bytes, offset: s.offset, pages: s.pages })), nums)
      download(out, `${safeName(job?.name || sessionName)} - Takeoff Packet.pdf`)
    } catch (e) { setErr('Packet failed: ' + e.message) }
    setBusy('')
  }

  // ── Step 3: matrix ─────────────────────────────────────────────────────────
  async function readMatrix(kind) {
    const pdf = pdfRef.current
    if (!pdf || !matrixPage) return
    setErr(''); setBusy('Reading matrix (2 independent reads)…')
    try {
      const page = await pdf.getPage(matrixPage)
      const rect = matrixBox || { x: 0, y: 0, w: 1, h: 1 }
      const canvas = await renderRegion(page, rect, matrixBox ? 3000 : 3600)
      const r = await apiRead({ kind: 'matrix', matrixKind: kind, images: aiImages(canvas, 4) })
      patch(s => {
        let matrix = [...s.matrix]
        for (const u of r.units) {
          const i = matrix.findIndex(m => normName(m.name) === normName(u.name))
          const row = { id: uid(), name: u.name, qty: Number(u.qty) || 0, alt_qty: u.alt_qty, is_amenity: !!u.is_amenity, status: u.status, source_page: matrixPage, units: (u.unit_numbers || []).join(', ') }
          if (i === -1) matrix.push(row)
          else matrix[i] = replaceMode ? { ...matrix[i], ...row, id: matrix[i].id, units: row.units || matrix[i].units || '' } : { ...matrix[i], qty: (Number(matrix[i].qty) || 0) + row.qty, status: row.status === 'review' ? 'review' : matrix[i].status, units: [matrix[i].units, row.units].filter(Boolean).join(', ') }
        }
        const log = [...(s.matrixLog || []), { page: matrixPage, kind, types: r.units.length, units: r.units.reduce((t, u) => t + (Number(u.qty) || 0), 0), printed_total: r.printed_total, at: new Date().toISOString() }]
        return { matrix, matrixLog: log, printedTotal: kind === 'unit' && r.printed_total ? r.printed_total : s.printedTotal }
      })
    } catch (e) { setErr('Matrix read failed: ' + e.message) }
    setBusy('')
  }
  const setMatrixRow = (id, fields) => patch(s => ({ matrix: s.matrix.map(m => m.id === id ? { ...m, ...fields } : m) }))

  // ── Step 4: elevations ─────────────────────────────────────────────────────
  function addElevation(rect) {
    const pg = session.pages[elevPage] || {}
    const e = { id: uid(), page: elevPage, rect, sheet: pg.sheet || null, label: '', room: 'kitchen', applies_to: [], items: [], confirmed: false, reads_used: 0 }
    patch(s => ({ elevations: [...s.elevations, e] }))
    setSelId(e.id)
    makePreview(e)
  }

  async function makePreview(e) {
    const pdf = pdfRef.current; if (!pdf) return
    try {
      const page = await pdf.getPage(e.page)
      const c = await renderRegion(page, e.rect, 700)
      setPreviews(p => ({ ...p, [e.id]: c.toDataURL('image/jpeg', 0.75) }))
    } catch {}
  }
  useEffect(() => {   // previews for a loaded session
    if (!pdfRef.current) return
    session.elevations.filter(e => !previews[e.id]).slice(0, 40).forEach(makePreview)
  }, [pdfVer, session.elevations.length]) // eslint-disable-line react-hooks/exhaustive-deps

  async function readElevation(e) {
    const pdf = pdfRef.current
    if (!pdf) throw new Error('Open the plan set PDF first.')
    updateElev(e.id, () => ({ reading: true, error: null }))
    try {
      const page = await pdf.getPage(e.page)
      const canvas = await renderRegion(page, e.rect, 3200)
      const r = await apiRead({ kind: 'elevation', images: aiImages(canvas, 4), context: { label: e.label, sheet: e.sheet } })
      let applies = e.applies_to || []
      if (!applies.length) {
        const guesses = [...(r.unit_types_shown || []), ...((session.pages[e.page] || {}).unit_types || [])]
        applies = [...new Set(guesses.flatMap(g => relatedTypeNames(g, matrixNames)))]
      }
      updateElev(e.id, () => ({
        reading: false, label: e.label || r.label, room: e.roomManual ? e.room : elevationRoom({ label: e.label || r.label, items: r.items, room: ROOMS.includes(r.room) ? r.room : 'other' }),
        items: r.items.map(i => ({ ...i, id: uid() })), applies_to: applies, runs: r.runs || [],
        appliances: r.appliances, edge_returns: r.edge_returns, notes: r.notes,
        reads_used: r.reads_used, unanimous: r.unanimous, confirmed: false, model: r.model,
      }))
    } catch (x) {
      updateElev(e.id, () => ({ reading: false, error: x.message }))
    }
  }

  async function readAllUnread() {
    const todo = session.elevations.filter(e => !(e.items || []).length && !e.reading)
    if (!todo.length) return
    setBusy(`Reading ${todo.length} elevations…`)
    await pool(todo, 2, e => readElevation(e))
    setBusy('')
  }

  // edits keep the drawing in step: a renamed SKU is renamed in the runs too
  function setItem(eid, itemId, fields) {
    updateElev(eid, e => {
      const old = e.items.find(i => i.id === itemId)
      let runs = e.runs
      if (old && fields.sku !== undefined && fields.sku !== old.sku && runs?.length) {
        runs = runs.map(r => ({ ...r, left_to_right: r.left_to_right.map(it => it.sku === String(old.sku).toUpperCase() ? { ...it, sku: fields.sku } : it) }))
      }
      return { items: e.items.map(i => i.id === itemId ? { ...i, ...fields, status: fields.status || 'manual' } : i), runs, confirmed: false }
    })
  }
  function deleteItem(eid, itemId) {
    updateElev(eid, e => {
      const old = e.items.find(i => i.id === itemId)
      const runs = (e.runs || []).map(r => ({ ...r, left_to_right: r.left_to_right.filter(it => it.sku !== String(old?.sku || '').toUpperCase()) }))
      return { items: e.items.filter(x => x.id !== itemId), runs, confirmed: false }
    })
  }

  // ── Step 5: save to job ────────────────────────────────────────────────────
  async function saveToJob() {
    if (!jobId) return setErr('Pick a job in Setup first.')
    if (!counts.rows.length) return setErr('No unit types yet — read the matrix first.')
    const warn = []
    if (counts.typesWithoutElevations.length) warn.push(`${counts.typesWithoutElevations.length} unit types have NO elevations (they will save with 0 cabinets)`)
    if (counts.unconfirmed.length) warn.push(`${counts.unconfirmed.length} elevations are not confirmed`)
    if (counts.reviewLines) warn.push(`${counts.reviewLines} lines are still flagged REVIEW`)
    const ok = window.confirm(`This REPLACES the current cabinet list on "${job?.name}".\n\nTotal: ${counts.grandCabs.toLocaleString()} cabinets across ${counts.rows.length} unit types.${warn.length ? '\n\nWarnings:\n• ' + warn.join('\n• ') : ''}\n\nSave to job?`)
    if (!ok) return
    setBusy('Saving cabinet list to job…'); setErr('')
    try {
      await supabase.from('cabinet_line_items').delete().eq('job_id', jobId)
      await supabase.from('unit_types').delete().eq('job_id', jobId)
      for (let i = 0; i < counts.rows.length; i++) {
        const r = counts.rows[i]
        const { data: ut, error } = await supabase.from('unit_types').insert({
          job_id: jobId, unit_type_name: r.name, unit_quantity: r.qty || 1, cabinet_count: r.cabsPerUnit,
          total_cubes: 0, manufacturer_price: 0, sort_order: i,
        }).select().single()
        if (error) throw error
        const lines = r.skus.map((s, j) => ({
          unit_type_id: ut.id, job_id: jobId, sku: s.sku, description: s.desc || '', door_style: '', finish: '',
          hinge_side: hingeFromSku(s.sku), quantity: s.qty, extended_price: 0, sort_order: s.category === 'cabinet' ? j : 1000 + j,
        }))
        if (lines.length) { const { error: le } = await supabase.from('cabinet_line_items').insert(lines); if (le) throw le }
      }
      await supabase.from('jobs').update({ total_cabinet_count: counts.grandCabs, unit_type_count: counts.rows.length }).eq('id', jobId)
      await supabase.from('activity_log').insert({ job_id: jobId, user_name: userName || 'MDSG', action: `Agent Portal takeoff saved — ${counts.rows.length} unit types · ${counts.grandCabs.toLocaleString()} cabinets · ${session.elevations.length} elevations` })
      setBusy('')
      alert(`Saved: ${counts.grandCabs.toLocaleString()} cabinets to ${job?.name}.`)
      if (onComplete) onComplete()
    } catch (e) { setBusy(''); setErr('Save to job failed: ' + (e.message || e)) }
  }

  function downloadCsv() {
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`
    const lines = [['Unit Type', 'Units', 'SKU', 'Qty / Unit', 'Total Qty', 'Category', 'Description'].map(esc).join(',')]
    counts.rows.forEach(r => r.skus.forEach(s => lines.push([r.name, r.qty, s.sku, s.qty, s.qty * r.qty, s.category, s.desc].map(esc).join(','))))
    lines.push('', ['PROJECT ROLL-UP', '', 'SKU', '', 'Total Qty', 'Category', 'Description'].map(esc).join(','))
    counts.skuRollup.forEach(s => lines.push(['', '', s.sku, '', s.qty, s.category, s.desc].map(esc).join(',')))
    download(new TextEncoder().encode(lines.join('\n')), `${safeName(job?.name || sessionName)} - Cabinet Count.csv`, 'text/csv')
  }

  // ── Step 6: submittal PDF ──────────────────────────────────────────────────
  // ── Plan views ─────────────────────────────────────────────────────────────
  const elevById = useMemo(() => Object.fromEntries(session.elevations.map(e => [e.id, e])), [session.elevations])
  const planFor = (name, sheet = 'kitchen') => { const p = (session.plans || {})[pkey(name, sheet)]; return p ? { ...p, room: sheetRoom(sheet) } : null }
  const setPlan = (key, fn) => setSession(s => ({ ...s, plans: { ...(s.plans || {}), [key]: { walls: {}, island: null, ...((s.plans || {})[key] || {}), ...fn((s.plans || {})[key] || { walls: {}, island: null }) } } }))
  const sheetsOf = room => (room === 'kitchen' ? ['kitchen'] : room === 'bath' ? ['bath', ...EXTRA_BATHS] : [])
  const sheetTitle = (name, sheet) => (session.plans || {})[pkey(name, sheet)]?.title || SHEET_NAME[sheet]

  // ── floor plan reference: boxes on the unit's floor plan, each tied to an elevation ──
  const floorOf = name => (session.floors || {})[name] || null
  const setFloor = (name, fn) => setSession(s => {
    const f = (s.floors || {})[name] || { page: null, boxes: [] }
    return { ...s, floors: { ...(s.floors || {}), [name]: { ...f, ...fn(f) } } }
  })
  const boxSheet = b => b.sheet || (elevationRoom(elevById[b.elevId]) === 'kitchen' ? 'kitchen' : 'bath')
  const boxColor = b => (b.side === 'island' ? '#d97706' : ROOM_COLOR[sheetRoom(boxSheet(b))] || PURPLE)
  const skusOf = (e, level) => (e?.runs || []).filter(r => (r.level === 'wall') === (level === 'wall')).flatMap(r => (r.left_to_right || []).map(i => i.sku))

  // crop of the floor plan around the boxes, with the boxes drawn on it (for the AI and the submittal)
  async function floorCanvas(name, longSide = 2200) {
    const f = floorOf(name)
    if (!f?.boxes?.length || !pdfRef.current) return null
    const page = await pdfRef.current.getPage(f.page)
    const x0 = Math.min(...f.boxes.map(b => b.rect.x)), y0 = Math.min(...f.boxes.map(b => b.rect.y))
    const x1 = Math.max(...f.boxes.map(b => b.rect.x + b.rect.w)), y1 = Math.max(...f.boxes.map(b => b.rect.y + b.rect.h))
    const m = Math.max(0.03, 0.45 * Math.max(x1 - x0, y1 - y0))
    const U = { x: Math.max(0, x0 - m), y: Math.max(0, y0 - m) }
    U.w = Math.min(1, x1 + m) - U.x; U.h = Math.min(1, y1 + m) - U.y
    const canvas = await renderRegion(page, U, longSide)
    const ctx = canvas.getContext('2d')
    const lw = Math.max(3, canvas.width / 400)
    f.boxes.forEach((b, i) => {
      const bx = (b.rect.x - U.x) / U.w * canvas.width, by = (b.rect.y - U.y) / U.h * canvas.height
      const bw = b.rect.w / U.w * canvas.width, bh = b.rect.h / U.h * canvas.height
      ctx.strokeStyle = boxColor(b); ctx.lineWidth = lw; ctx.strokeRect(bx, by, bw, bh)
      const fs = Math.max(16, canvas.width / 55)
      ctx.font = `bold ${fs}px sans-serif`
      const tag = `#${i + 1}`, tw = ctx.measureText(tag).width + 10
      ctx.fillStyle = boxColor(b); ctx.fillRect(bx, Math.max(0, by - fs - 6), tw, fs + 6)
      ctx.fillStyle = '#fff'; ctx.fillText(tag, bx + 5, Math.max(fs, by - 6))
    })
    return canvas
  }

  async function buildFromFloor(name) {
    const f = floorOf(name)
    const pdf = pdfRef.current
    if (!pdf) return setErr('Attach the plan set PDF first (banner at the top).')
    const boxes = (f?.boxes || []).filter(b => elevById[b.elevId])
    if (!boxes.length) return setErr('Draw at least one box on the floor plan and pick its elevation.')
    setErr(''); setFloorNotes([])
    try {
      const need = boxes.some(b => (b.side || 'auto') === 'auto' || (b.rev || 'auto') === 'auto' || (b.side === 'island' && (b.faces || 'auto') === 'auto'))
      let ai = null
      if (need) {
        setBusy('AI is reading the floor plan…')
        const canvas = await floorCanvas(name, 2400)
        ai = await apiRead({
          kind: 'floor', images: aiImages(canvas, 2),
          boxes: f.boxes.map((b, i) => ({ n: i + 1, label: elevById[b.elevId]?.label || 'unassigned', room: elevationRoom(elevById[b.elevId]), island: b.side === 'island', base: skusOf(elevById[b.elevId], 'base'), wall: skusOf(elevById[b.elevId], 'wall') })),
        })
      }
      const page = await pdf.getPage(f.page)
      const vp = page.getViewport({ scale: 1 })
      const resolved = f.boxes.map((b, i) => {
        const a = ai?.boxes?.find(x => x.n === i + 1)
        const side = (b.side || 'auto') !== 'auto' ? b.side : (a?.wall_side || 'top')
        return {
          ...b, ai: a ? { side: a.wall_side, faces: a.doors_face, reversed: !!a.reversed, status: a.status, why: a.why } : b.ai,
          side, faces: (b.faces || 'auto') !== 'auto' ? b.faces : a?.doors_face,
          reversed: b.rev === 'yes' ? true : b.rev === 'no' ? false : !!a?.reversed,
          r: { x: b.rect.x * vp.width, y: b.rect.y * vp.height, w: b.rect.w * vp.width, h: b.rect.h * vp.height },
        }
      }).filter(b => elevById[b.elevId])
      if (ai) setFloor(name, fl => ({ boxes: fl.boxes.map((b, i) => { const a = ai.boxes?.find(x => x.n === i + 1); return a ? { ...b, ai: { side: a.wall_side, faces: a.doors_face, reversed: !!a.reversed, status: a.status, why: a.why } } : b }) }))
      const notes = ai?.notes ? [ai.notes] : []
      const bySheet = {}
      for (const b of resolved) (bySheet[boxSheet(b)] = bySheet[boxSheet(b)] || []).push(b)
      const built = {}
      for (const [sh, list] of Object.entries(bySheet)) {
        const res = planFromFloor(list, elevById, sheetRoom(sh))
        notes.push(...res.notes.map(n => `${SHEET_NAME[sh]}: ${n}`))
        if (res.plan) built[pkey(name, sh)] = res.plan
      }
      setSession(s => {
        const plans = { ...(s.plans || {}) }
        for (const [k, pl] of Object.entries(built)) plans[k] = { ...pl, title: plans[k]?.title }
        return { ...s, plans }
      })
      setFloorNotes(notes)
    } catch (e) { setErr('Floor plan read failed: ' + e.message) }
    setBusy('')
  }
  const typeEls = name => session.elevations.filter(e => (e.applies_to || []).some(a => normName(a) === normName(name)))
  const reverseOf = name => session.matrix.filter(m => normName(m.name) !== normName(name) && relatedTypeNames(name, [m.name]).length && !planFor(m.name)).map(m => m.name)
  // key plan for one elevation: the plan of a unit type that has this elevation on a wall
  function keyPlanFor(e) {
    const sheets = sheetsOf(elevationRoom(e))
    let fallback = null
    for (const m of session.matrix) for (const sh of sheets) {
      const p = planFor(m.name, sh)
      if (!p) continue
      const rev = reverseOf(m.name)
      const info = {
        typeName: m.name, roomName: sheetTitle(m.name, sh), units: m.units || '',
        reverseName: rev.join(', '),
        reverseUnits: rev.map(r => session.matrix.find(x => normName(x.name) === normName(r))?.units).filter(Boolean).join(', '),
      }
      const isIsland = p.island?.elevId === e.id
      const wall = isIsland ? 'island' : Object.entries(p.walls || {}).find(([, w]) => w?.elevId === e.id)?.[0]
      if (wall) {
        const layout = layoutPlan(p, elevById, { highlight: e.id })
        const mirrored = !!(isIsland ? p.island.mirror : p.walls[wall].mirror) !== !!p.mirror
        if (layout) return { ...info, wall: wall.charAt(0).toUpperCase() + wall.slice(1), layout, reversed: mirrored }
      }
      if (!fallback && (e.applies_to || []).some(a => normName(a) === normName(m.name))) {
        const layout = layoutPlan(p, elevById)
        if (layout) fallback = { ...info, wall: '', layout, notOnPlan: true }
      }
    }
    return fallback
  }

  function planPages(printedEls) {
    const out = []
    for (const m of session.matrix) for (const sh of Object.keys(SHEET_NAME)) {
      const p = planFor(m.name, sh)
      if (!p) continue
      const lay = layoutPlan(p, elevById)
      if (!lay) continue
      const rev = reverseOf(m.name)
      const qty = n => session.matrix.find(x => normName(x.name) === normName(n))?.qty ?? '?'
      const ofRoom = printedEls.filter(e => elevationRoom(e) === p.room)
      const first = ofRoom.find(e => normName((e.applies_to || [])[0] || '') === normName(m.name)) || ofRoom.find(e => (e.applies_to || []).some(a => normName(a) === normName(m.name)))
      out.push({
        typeName: `${m.name} ${sheetTitle(m.name, sh)}`, layout: lay, beforeElevationId: first?.id || null, mirror: !!p.mirror,
        applies: [`${m.name} (${qty(m.name)})`, ...rev.map(r => `${r} (${qty(r)}, reverse)`)].join(', '),
        reverse: rev.join(', '),
        units: m.units || '',
        reverseUnits: rev.map(r => { const u = session.matrix.find(x => normName(x.name) === normName(r))?.units; return u ? `${r}: ${u}` : '' }).filter(Boolean).join('  |  '),
        island: p.island ? (p.island.elevId ? `From ${elevById[p.island.elevId]?.label || 'elevation'}, ${p.island.d || 36}" top, ${p.island.aisle || 42}" aisle (verify)` : `${p.island.w}" x ${p.island.d}", ${p.island.aisle || 42}" aisle (verify)`) : '',
        sheet: first?.sheet || '',
      })
    }
    return out
  }

  async function makeSubmittal() {
    const pdf = pdfRef.current
    if (!pdf && (subOpts.elevStyle === 'crop' || subOpts.refPages)) return setErr('Attach the plan set PDF first — the architect snips are cut from it (or uncheck the snips page).')
    const roomOrder = { kitchen: 0, bath: 1, laundry: 2, amenity: 3, other: 4 }
    const typeOrder = new Map(session.matrix.map((m, i) => [normName(m.name), i]))
    const firstType = e => Math.min(...(e.applies_to || []).map(a => typeOrder.get(normName(a)) ?? 999), 999)
    const els = session.elevations
      .filter(e => (e.items || []).length && (!subOpts.onlyConfirmed || e.confirmed))
      .sort((a, b) => firstType(a) - firstType(b) || (roomOrder[elevationRoom(a)] ?? 9) - (roomOrder[elevationRoom(b)] ?? 9) || a.page - b.page)
      .map(e => ({ ...e, room: elevationRoom(e), _group: session.matrix[firstType(e)]?.name || 'Unassigned' }))
    if (!els.length) return setErr(subOpts.onlyConfirmed ? 'No confirmed elevations yet.' : 'No elevations have been read yet.')
    setErr('')
    try {
      const images = {}
      for (let i = 0; pdf && i < els.length; i++) {
        setBusy(`Rendering elevation ${i + 1} of ${els.length}…`)
        const page = await pdf.getPage(els[i].page)
        const c = await renderRegion(page, els[i].rect, 2600)
        images[els[i].id] = b64ToBytes(jpegB64(c, 0.85))
      }
      if (pdf && subOpts.refPages) for (const g of new Set(els.map(e => e._group))) {
        if (!floorOf(g)?.boxes?.length) continue
        setBusy(`Rendering ${g} floor plan…`)
        const fc = await floorCanvas(g, 2400)
        if (fc) images['floor:' + g] = b64ToBytes(jpegB64(fc, 0.85))
      }
      setBusy('Building submittal PDF…')
      let logo = null
      try { const lr = await fetch('/mdsg-logo.png'); if (lr.ok) logo = new Uint8Array(await lr.arrayBuffer()) } catch {}
      const out = await buildSubmittalPdf({
        job: { name: job?.name || sessionName, address: job?.address || job?.project_address || job?.location || '', gc: job?.gc_name || job?.gc || job?.contractor || '' },
        elevations: els.map(e => { const kp = keyPlanFor(e); return { ...e, ...(kp?.reversed ? { runs: reverseRuns(e.runs), _reversed: true } : {}), _keyPlan: subOpts.keyPlans ? kp : null } }), matrix: session.matrix, counts, images,
        opts: { size: subOpts.size, cover: subOpts.cover, preparedBy: userName, logo, elevStyle: subOpts.elevStyle, refPages: !!(subOpts.refPages && pdf), plans: subOpts.planViews ? planPages(els) : [] },
      })
      download(out, `${safeName(job?.name || sessionName)} - Cabinet Elevation Submittal.pdf`)
    } catch (e) { setErr('Submittal failed: ' + e.message) }
    setBusy('')
  }

  // ═══ RENDER ════════════════════════════════════════════════════════════════
  const pdfReady = !!pdfRef.current && !!fileInfo
  const elevPages = byTag('elevation')
  const otherPlanPages = byTag('unit_plan')
  const matrixPages = [...byTag('unit_matrix'), ...byTag('amenity_matrix')]
  const matrixUnits = session.matrix.filter(m => !m.is_amenity).reduce((t, m) => t + (Number(m.qty) || 0), 0)

  useEffect(() => { if (!matrixPage && matrixPages.length) setMatrixPage(matrixPages[0].n) }, [matrixPages.length]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!elevPage && elevPages.length) setElevPage(elevPages[0].n) }, [elevPages.length]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div style={{ maxWidth: 1400, margin: '0 auto' }}>
      {/* header + steps */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12, flexWrap: 'wrap' }}>
        <div style={{ fontSize: 15, fontWeight: 600 }}>🧭 Agent Portal</div>
        <div style={{ fontSize: 12, color: MUTED }}>{job ? job.name : 'No job selected'}{fileInfo ? ` · ${fileInfo.name} (${fileInfo.pages} pages)` : ''}</div>
        <div style={{ flex: 1 }} />
        {saveState && <span style={{ fontSize: 11, color: saveState === 'local' ? '#A32D2D' : MUTED }}>
          {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? '✓ Saved to job' : '⚠ NOT saved to the job'}
        </span>}
        <button style={btn(false, !jobId)} disabled={!jobId} onClick={() => saveNow({ refresh: true })}>Save</button>
      </div>
      <div style={{ display: 'flex', gap: 4, marginBottom: 14, flexWrap: 'wrap' }}>
        {STEPS.map((s, i) => (
          <div key={s} onClick={() => setStep(i)} style={{ padding: '7px 14px', borderRadius: 18, fontSize: 12, cursor: 'pointer',
            background: step === i ? PURPLE : '#fff', color: step === i ? '#fff' : '#444', border: `0.5px solid ${step === i ? PURPLE : '#ddd'}` }}>
            {i + 1}. {s}
          </div>
        ))}
      </div>
      {busy && <div style={{ ...card, background: '#f5f3ff', borderColor: '#ddd6fe', color: '#5b21b6', fontSize: 12, padding: 10 }}>⏳ {busy}</div>}
      {/* team editing */}
      {readOnly && (
        <div style={{ ...card, background: '#f5f3ff', borderColor: '#c4b5fd', fontSize: 12, padding: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ flex: 1, minWidth: 260 }}>
            {lockInfo?.free
              ? <><b>👀 View only.</b> {lockInfo.by} stopped editing{lockInfo.at ? ` ${ago(lockInfo.at)}` : ''}. Start editing to make changes.</>
              : <><b>👀 View only - {lockInfo?.by || 'someone'} is working on this takeoff</b>{lockInfo?.at ? ` (active ${ago(lockInfo.at)})` : ''}. It refreshes every few seconds, so you see their progress live, including plan sets they add.</>}
            {Date.now() - roNudge < 4000 && <div style={{ color: '#A32D2D', fontWeight: 600, marginTop: 3 }}>That change wasn&apos;t made: you&apos;re in view only. Take over to edit.</div>}
          </span>
          <button style={btn(true)} onClick={takeOver}>{lockInfo?.free ? '✏️ Start editing' : '✏️ Take over editing'}</button>
        </div>
      )}
      {conflict && !readOnly && (
        <div style={{ ...card, background: '#fef2f2', borderColor: '#fca5a5', fontSize: 12, padding: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ flex: 1, minWidth: 260 }}><b>{conflict.by} saved this takeoff {ago(conflict.at)} while you had it open.</b> Autosave is paused so nobody&apos;s work gets overwritten.</span>
          <button style={btn(true)} onClick={async () => { await refreshFromServer(); setConflict(null); claimLock(sessionId, true) }}>Load their version</button>
          <button style={btn(false)} onClick={() => saveNow({ force: true })}>Keep mine (overwrite theirs)</button>
        </div>
      )}
      {saveState === 'local' && (
        <div style={{ ...card, background: '#fef2f2', borderColor: '#fca5a5', color: '#A32D2D', fontSize: 12, padding: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ flex: 1, minWidth: 260 }}><b>This takeoff is NOT saved to the job - only on this computer, so nobody else can see it.</b> Supabase said: {saveErr || 'unknown error'}.{/relation|does not exist/i.test(saveErr) ? ' Run database/agent_portal.sql in Supabase.' : ''}</span>
          <button style={btn(true)} onClick={() => saveNow({ refresh: true })}>Retry save</button>
        </div>
      )}
      {pdfReady && !readOnly && jobId && setsOf(session).some(m => !m.path) && planState.startsWith('failed') && (
        <div style={{ ...card, background: '#fef2f2', borderColor: '#fca5a5', color: '#A32D2D', fontSize: 12, padding: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ flex: 1, minWidth: 260 }}><b>{setsOf(session).filter(m => !m.path).map(m => m.label || m.name).join(', ')} not uploaded to the job</b> - teammates will see the takeoff but not the plan pages. {planState.slice(7)}.</span>
          <button style={btn(true)} onClick={() => setsRef.current.forEach(s => { if (!setsOf(session).find(m => m.id === s.id)?.path) uploadPlan(s.file, jobId, s.id) })}>Retry upload</button>
        </div>
      )}
      {/* plan set status — shown on every step */}
      {planState === 'loading' && <div style={{ ...card, background: '#f5f3ff', borderColor: '#ddd6fe', color: '#5b21b6', fontSize: 12, padding: 10 }}>⏳ Loading the plan set saved with this job…</div>}
      {planState !== 'loading' && (Object.keys(session.pages).length > 0 || session.elevations.length > 0) && (() => {
        const known = setsOf(session)
        const missing = known.filter(m => !(fileInfo?.sets || []).some(s => s.id === m.id))
        if (pdfReady && !missing.length) return null
        return (
          <div style={{ ...card, background: '#fffbeb', borderColor: '#fcd34d', fontSize: 12, padding: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ flex: 1, minWidth: 260 }}>
              <b>{missing.length && known.length > 1 ? `${missing.length} of ${known.length} plan sets aren't attached` : 'Plan pages aren\'t showing because the plan set isn\'t attached'}.</b>{' '}
              {planState.startsWith('failed') ? <>{planState.slice(7)}.</> : !known.length ? <>This takeoff was saved before plan sets were kept with the job. Attach it once and it will reopen with the job from now on.</> : null}
              {' '}Your tags, matrix, elevation boxes and counts are all still here.
            </span>
            {missing.map(m => (
              <label key={m.id} style={{ ...btn(true), display: 'inline-block' }} title={m.name}>📎 Attach {m.label || 'plan set'}{m.pages ? ` (${m.pages} pages)` : ''}
                <input type="file" accept="application/pdf,.pdf" style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; if (f) { setPlanState(''); openPdf(f, { meta: m }) } e.target.value = '' }} />
              </label>
            ))}
            {!known.length && <label style={{ ...btn(true), display: 'inline-block' }}>📎 Attach plan set PDF
              <input type="file" accept="application/pdf,.pdf" style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; if (f) { setPlanState(''); openPdf(f) } e.target.value = '' }} />
            </label>}
            {missing.some(m => m.path) && <button style={btn(false)} onClick={() => loadSetsFromJob(session)}>Try again</button>}
          </div>
        )
      })()}
      {pdfReady && planState === 'uploading' && <div style={{ fontSize: 11, color: MUTED, marginBottom: 8 }}>⏳ Saving the plan set with this job…</div>}
      {err && <div style={{ ...card, background: '#fef2f2', borderColor: '#fca5a5', color: '#A32D2D', fontSize: 12, padding: 10, display: 'flex' }}>
        <span style={{ flex: 1 }}>{err}</span><span style={{ cursor: 'pointer' }} onClick={() => setErr('')}>✕</span></div>}

      {/* ── 1. SETUP ── */}
      {step === 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
          <div style={card}>
            <label style={lbl}>Job</label>
            <select value={jobId} onChange={e => { if (e.target.value !== jobId) resetTakeoff(true); setJobId(e.target.value) }} style={{ ...inp, width: '100%', marginBottom: 12 }}>
              <option value="">Choose a job…</option>
              {jobs.map(j => <option key={j.id} value={j.id}>{j.name}</option>)}
            </select>
            <label style={lbl}>Takeoff name</label>
            <input value={sessionName} onChange={e => setSessionName(e.target.value)} placeholder="e.g. Bid set 11/2026" style={{ ...inp, width: '100%', marginBottom: 12 }} />
            <label style={lbl}>Plan sets</label>
            {setsOf(session).map(m => {
              const open = (fileInfo?.sets || []).find(s => s.id === m.id)
              const pages = open?.pages || m.pages
              return (
                <div key={m.id} style={{ display: 'flex', alignItems: 'center', gap: 8, border: `0.5px solid ${BORDER}`, borderRadius: 8, padding: '7px 9px', marginBottom: 6, background: open ? '#f6faf7' : '#fffbeb' }}>
                  <span style={{ color: open ? '#1d6b35' : '#b45309', fontSize: 13 }}>{open ? '✓' : '!'}</span>
                  <input value={m.label || ''} placeholder="Name, e.g. Units, Amenities" onChange={e => { const v = e.target.value; setSession(s => ({ ...s, planSets: setsOf(s).map(x => (x.id === m.id ? { ...x, label: v } : x)) })); setsRef.current = setsRef.current.map(x => (x.id === m.id ? { ...x, label: v } : x)) }} style={{ ...inp, width: 130, padding: '3px 6px', fontWeight: 600 }} />
                  <span style={{ flex: 1, fontSize: 11, color: MUTED, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={m.name}>{m.name}{pages ? ` · pages ${m.offset + 1}–${m.offset + pages}` : ''}{m.bucket === 'job-files' ? ' · from job files' : m.path ? ' · saved with job' : ''}{open ? '' : ' · not attached'}</span>
                  {!open && <label style={{ ...btn(false), padding: '2px 8px', fontSize: 11, cursor: 'pointer' }}>Attach<input type="file" accept="application/pdf,.pdf" style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; if (f) openPdf(f, { meta: m }); e.target.value = '' }} /></label>}
                  <span title="Remove this plan set" style={{ cursor: 'pointer', color: '#bbb' }} onClick={() => removeSet(m.id)}>✕</span>
                </div>
              )
            })}
            {jobId && jobPdfs.filter(f => !jobPdfInUse(f)).length > 0 && (
              <div style={{ border: `0.5px solid #c4b5fd`, background: '#f5f3ff', borderRadius: 8, padding: '8px 10px', marginBottom: 8 }}>
                <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>📁 PDFs already on this job (job page &gt; Files) - use one, no re-upload</div>
                {jobPdfs.filter(f => !jobPdfInUse(f)).map(f => (
                  <div key={f.path} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5, padding: '3px 0' }}>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={f.name}>
                      <b>{f.label || f.name}</b> <span style={{ color: MUTED }}>{f.category}{f.size ? ` · ${(f.size / 1048576).toFixed(1)} MB` : ''}{f.created_at ? ` · ${new Date(f.created_at).toLocaleDateString()}` : ''}</span>
                    </span>
                    <button style={{ ...btn(true, !!busy || readOnly), padding: '3px 10px', fontSize: 11 }} disabled={!!busy || readOnly} onClick={() => useJobFile(f)}>Use as plan set</button>
                  </div>
                ))}
              </div>
            )}
            <label style={{ display: 'block', border: '1.5px dashed #ccc', borderRadius: 8, padding: setsOf(session).length ? 12 : 26, textAlign: 'center', cursor: 'pointer', background: '#fafaf8' }}>
              <div style={{ fontSize: 13, color: '#555' }}>{setsOf(session).length ? '+ Add another plan set (amenities, a second building, a revision…)' : 'Click to open the plan set PDF'}</div>
              <div style={{ fontSize: 11, color: '#999', marginTop: 4 }}>Any size. Each set&apos;s pages are numbered after the last one. Only the small crops the AI reads are sent to it.</div>
              <input type="file" accept="application/pdf,.pdf" style={{ display: 'none' }} onChange={e => { openPdf(e.target.files?.[0]); e.target.value = '' }} />
            </label>
            {planState && <div style={{ fontSize: 11, marginTop: 8, color: planState.startsWith('failed') ? '#A32D2D' : '#1d6b35' }}>
              {planState === 'uploading' ? '⏳ Saving the plan set with this job…' : planState === 'loading' ? '⏳ Loading the plan set saved with this job…' : planState === 'saved' ? '✓ Plan set saved with this job (reopens from the job page)' : planState === 'local' ? '✓ Plan set reopened from this computer (the job copy did not load — run the storage SQL so other computers get it too)' : `Plan set not saved with the job: ${planState.slice(7)}. The takeoff still saves; you'll re-open the PDF next time.`}
            </div>}
            {!jobId && fileInfo && <div style={{ fontSize: 11, marginTop: 8, color: MUTED }}>Pick the job so the plan sets are saved with it.</div>}
            {pdfReady && <button style={{ ...btn(true), marginTop: 12 }} onClick={() => setStep(1)}>Next: find pages →</button>}
          </div>
          <div style={card}>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>Saved takeoffs for this job</div>
              {(session.elevations.length > 0 || session.matrix.length > 0 || Object.keys(session.pages).length > 0) && <button style={{ ...btn(false), padding: '4px 10px', fontSize: 11 }} onClick={() => resetTakeoff(false)}>+ Start new takeoff</button>}
            </div>
            {!jobId && <div style={{ fontSize: 12, color: MUTED }}>Pick a job to see saved takeoffs.</div>}
            {jobId && !savedList.length && <div style={{ fontSize: 12, color: MUTED }}>None yet.</div>}
            {savedList.map(s => (
              <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 0', borderTop: `0.5px solid ${BORDER}`, fontSize: 12 }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 500 }}>{s.name}</div>
                  <div style={{ color: MUTED, fontSize: 11 }}>{s.file_name || ''}{s.page_count ? ` · ${s.page_count} pages` : ''}{s.updated_at ? ` · ${new Date(s.updated_at).toLocaleString()}` : ''}{s.created_by ? ` · started by ${s.created_by}` : ''}</div>
                  {s.editing_by && s.editing_by !== me && Date.now() - new Date(s.editing_at).getTime() < 2 * 60 * 1000 && <div style={{ fontSize: 11, color: '#7c3aed', fontWeight: 600 }}>✏️ {String(s.editing_by).split('|')[0]} is working on it now - opens view-only, live</div>}
                </div>
                <button style={btn(s.id === sessionId)} onClick={() => openSaved(s.id)}>{s.id === sessionId ? 'Open' : 'Load'}</button>
              </div>
            ))}
            <div style={{ fontSize: 11, color: MUTED, marginTop: 10, lineHeight: 1.5 }}>
              Loading a saved takeoff brings back the page tags, matrix and every elevation box and count. Re-open the same plan PDF on the left so the elevation images can be redrawn.
            </div>
          </div>
        </div>
      )}

      {/* ── 2. FIND PAGES ── */}
      {step === 1 && (
        <div>
          <div style={{ ...card, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <button style={btn(true, !pdfReady || scan?.running)} disabled={!pdfReady || scan?.running} onClick={() => scanPages(false)}>🔍 Scan & tag all pages</button>
            {pagesArr.length > 0 && <button style={btn(false, !pdfReady || scan?.running)} disabled={!pdfReady || scan?.running} onClick={() => scanPages(true)}>Tag untagged only</button>}
            {scan?.running && <button style={btn(false)} onClick={() => { stopRef.current = true }}>Stop</button>}
            {scan && <span style={{ fontSize: 12, color: MUTED }}>Rendered {scan.done}/{scan.total} · AI tagged {scan.ai}{scan.running ? '' : ' · done'}</span>}
            <div style={{ flex: 1 }} />
            <button style={btn(false, !pagesArr.length)} disabled={!pagesArr.length} onClick={downloadPacket}>⬇ Download Takeoff Packet PDF</button>
          </div>
          <div style={{ display: 'flex', gap: 6, marginBottom: 12, flexWrap: 'wrap' }}>
            {['all', ...Object.keys(TAGS)].map(t => {
              const n = t === 'all' ? pagesArr.filter(p => p.tag !== 'ignore').length : byTag(t).length
              return <div key={t} onClick={() => setTagFilter(t)} style={{ padding: '5px 11px', borderRadius: 14, fontSize: 11.5, cursor: 'pointer',
                border: `1.5px solid ${tagFilter === t ? (TAGS[t]?.color || PURPLE) : '#ddd'}`, background: '#fff', color: TAGS[t]?.color || '#333', fontWeight: 600 }}>
                {t === 'all' ? 'All kept' : TAGS[t].label} {n}</div>
            })}
            <span style={{ fontSize: 11, color: MUTED, alignSelf: 'center', marginLeft: 6 }}>Only G, A and ID sheets are kept; everything else is set to Ignore and hidden (click Ignore to see them). Ignored pages never show up in Elevations.</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: 10 }}>
            {pagesArr.filter(p => (tagFilter === 'all' ? p.tag !== 'ignore' : p.tag === tagFilter)).map(p => (
              <div key={p.n} style={{ background: '#fff', border: `2px solid ${TAGS[p.tag]?.color || '#ddd'}`, borderRadius: 8, padding: 6 }}>
                <div style={{ height: 130, background: '#f5f5f3', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderRadius: 4 }}>
                  {thumbs[p.n] ? <img src={thumbs[p.n]} alt={'p' + p.n} style={{ maxWidth: '100%', maxHeight: 130 }} /> : <span style={{ fontSize: 11, color: MUTED }}>page {p.n}</span>}
                </div>
                <div style={{ fontSize: 11, marginTop: 5, fontWeight: 600 }}>{pageLabel(p.n)} {p.sheet ? `· ${p.sheet}` : ''}</div>
                <div style={{ fontSize: 10.5, color: MUTED, height: 28, overflow: 'hidden' }}>{p.title || ''}{p.unit_types?.length ? ` · ${p.unit_types.join(', ')}` : ''}</div>
                <select value={p.tag || 'ignore'} onChange={e => setPageInfo(p.n, { tag: e.target.value, source: 'user' })} style={{ ...inp, width: '100%', marginTop: 4, color: TAGS[p.tag]?.color, fontWeight: 600 }}>
                  {Object.entries(TAGS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                </select>
              </div>
            ))}
          </div>
          {pagesArr.length > 0 && <div style={{ marginTop: 14 }}><button style={btn(true)} onClick={() => setStep(2)}>Next: read the matrix →</button></div>}
        </div>
      )}

      {/* ── 3. MATRIX ── */}
      {step === 2 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1.3fr) minmax(0,1fr)', gap: 14 }}>
          <div style={card}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
              <label style={{ ...lbl, margin: 0 }}>Page</label>
              <select value={matrixPage || ''} onChange={e => { setMatrixPage(Number(e.target.value)); setMatrixBox(null) }} style={inp}>
                <option value="">—</option>
                {matrixPages.map(p => <option key={p.n} value={p.n}>p.{p.n} {p.sheet || ''} · {TAGS[p.tag].label}</option>)}
                <optgroup label="All pages">{pagesArr.map(p => <option key={'a' + p.n} value={p.n}>p.{p.n} {p.sheet || ''}</option>)}</optgroup>
              </select>
              {matrixBox && <button style={btn(false)} onClick={() => setMatrixBox(null)}>Clear box</button>}
            </div>
            {pdfReady && matrixPage
              ? <PageViewer key={'m' + pdfVer} pdf={pdfRef.current} pageNum={matrixPage} height={560}
                  boxes={matrixBox ? [{ id: 'mb', rect: matrixBox, label: 'matrix table' }] : []} selectedId="mb" onDraw={setMatrixBox} />
              : <div style={{ fontSize: 12, color: MUTED }}>{pdfReady ? 'Tag a page as Unit Matrix in step 2, or pick any page above.' : 'Open the plan PDF in Setup.'}</div>}
            <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
              <button style={btn(true, !matrixPage || !!busy)} disabled={!matrixPage || !!busy} onClick={() => readMatrix('unit')}>Read {matrixBox ? 'box' : 'whole page'} as Unit Matrix</button>
              <button style={btn(false, !matrixPage || !!busy)} disabled={!matrixPage || !!busy} onClick={() => readMatrix('amenity')}>Read as Amenity list</button>
              <label style={{ fontSize: 11, color: '#555', display: 'flex', gap: 4, alignItems: 'center' }}>
                <input type="checkbox" checked={!replaceMode} onChange={e => setReplaceMode(!e.target.checked)} />
                Add to existing counts (matrix split across pages / buildings)
              </label>
            </div>
            <div style={{ fontSize: 11, color: MUTED, marginTop: 6 }}>Tip: a box drawn tightly around just the table reads far more reliably than a whole 36" sheet.</div>
          </div>

          <div style={card}>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>Unit types ({session.matrix.length})</div>
              <button style={btn(false)} onClick={() => patch(s => ({ matrix: [...s.matrix, { id: uid(), name: '', qty: 1, is_amenity: false, status: 'manual' }] }))}>+ Row</button>
            </div>
            <div style={{ display: 'flex', gap: 14, fontSize: 12, marginBottom: 8, padding: 8, background: '#f8f8f6', borderRadius: 6 }}>
              <span>Units in table: <b>{matrixUnits.toLocaleString()}</b></span>
              <span>Printed total: <input value={session.printedTotal ?? ''} onChange={e => patch(() => ({ printedTotal: e.target.value === '' ? null : Number(e.target.value) }))} style={{ ...inp, width: 70, padding: '2px 6px' }} /></span>
              {session.printedTotal != null && <b style={{ color: Number(session.printedTotal) === matrixUnits ? '#1d6b35' : '#A32D2D' }}>
                {Number(session.printedTotal) === matrixUnits ? '✓ matches' : `✗ off by ${(matrixUnits - Number(session.printedTotal)).toLocaleString()}`}</b>}
            </div>
            <div style={{ maxHeight: 520, overflow: 'auto' }}>
              <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
                <thead><tr style={{ color: MUTED, fontSize: 10, textAlign: 'left' }}><th>UNIT TYPE</th><th>QTY</th><th>UNIT #s</th><th>AMEN.</th><th></th><th></th></tr></thead>
                <tbody>
                  {session.matrix.map(m => (
                    <tr key={m.id} style={{ borderTop: `0.5px solid ${BORDER}` }}>
                      <td><input value={m.name} onChange={e => setMatrixRow(m.id, { name: e.target.value })} style={{ ...inp, width: '100%', padding: '3px 6px' }} /></td>
                      <td><input type="number" value={m.qty} onChange={e => setMatrixRow(m.id, { qty: Number(e.target.value), status: 'manual' })} style={{ ...inp, width: 64, padding: '3px 6px' }} /></td>
                      <td><input value={m.units || ''} onChange={e => setMatrixRow(m.id, { units: e.target.value })} placeholder="101, 124…" title={m.units || ''} style={{ ...inp, width: 96, padding: '3px 6px' }} /></td>
                      <td style={{ textAlign: 'center' }}><input type="checkbox" checked={!!m.is_amenity} onChange={e => setMatrixRow(m.id, { is_amenity: e.target.checked })} /></td>
                      <td>{m.status && <Badge status={m.status} />}{m.status === 'review' && m.alt_qty != null && <span style={{ fontSize: 10, color: '#A32D2D' }}> other read: {m.alt_qty}</span>}</td>
                      <td><span style={{ cursor: 'pointer', color: '#bbb' }} onClick={() => patch(s => ({ matrix: s.matrix.filter(x => x.id !== m.id) }))}>✕</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {(session.matrixLog || []).length > 0 && <div style={{ fontSize: 10.5, color: MUTED, marginTop: 8 }}>
              {session.matrixLog.map((l, i) => <div key={i}>Read p.{l.page} as {l.kind}: {l.types} types, {l.units} units{l.printed_total ? ` (printed total ${l.printed_total})` : ''}</div>)}
            </div>}
            {session.matrix.length > 0 && <button style={{ ...btn(true), marginTop: 12 }} onClick={() => setStep(3)}>Next: elevations →</button>}
          </div>
        </div>
      )}

      {/* ── 4. ELEVATIONS ── */}
      {step === 3 && (
        <div style={{ display: 'grid', gridTemplateColumns: '170px minmax(0,1fr) 400px', gap: 12 }}>
          {/* page list */}
          <div style={{ ...card, padding: 10, maxHeight: 760, overflow: 'auto' }}>
            <div style={{ ...lbl }}>Elevation pages</div>
            {elevPages.map(p => {
              const n = session.elevations.filter(e => e.page === p.n).length
              return <div key={p.n} onClick={() => setElevPage(p.n)} style={{ padding: '6px 8px', borderRadius: 6, fontSize: 12, cursor: 'pointer', marginBottom: 2,
                background: elevPage === p.n ? '#f0eefb' : 'transparent', fontWeight: elevPage === p.n ? 600 : 400 }}>
                {pageLabel(p.n)} {p.sheet || ''} <span style={{ color: n ? PURPLE : '#ccc' }}>· {n}</span>
                {p.unit_types?.length ? <div style={{ fontSize: 10, color: MUTED }}>{p.unit_types.join(', ')}</div> : null}
              </div>
            })}
            {otherPlanPages.length > 0 && <div style={{ ...lbl, marginTop: 10 }}>Unit plans</div>}
            {otherPlanPages.map(p => <div key={p.n} onClick={() => setElevPage(p.n)} style={{ padding: '4px 8px', fontSize: 11.5, cursor: 'pointer', color: '#555', background: elevPage === p.n ? '#f0eefb' : 'transparent' }}>{pageLabel(p.n)} {p.sheet || ''}</div>)}
            <div style={{ ...lbl, marginTop: 10 }}>Go to page</div>
            <input type="number" min={1} max={fileInfo?.pages || 1} onKeyDown={e => { if (e.key === 'Enter') setElevPage(Number(e.target.value)) }} placeholder="#" style={{ ...inp, width: '100%' }} />
          </div>

          {/* viewer */}
          <div style={card}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' }}>
              <div style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>{elevPage ? `${setLabel(elevPage) ? setLabel(elevPage) + ' - ' : ''}Page ${elevPage} ${session.pages[elevPage]?.sheet || ''}` : 'Pick a page'}</div>
              <span style={{ fontSize: 11.5, color: MUTED }}>{session.elevations.length} boxes · {counts.unread.length} unread · {session.elevations.filter(e => e.confirmed).length} confirmed</span>
              <button style={btn(true, !counts.unread.length || !!busy)} disabled={!counts.unread.length || !!busy} onClick={readAllUnread}>Read all unread ({counts.unread.length})</button>
            </div>
            {pdfReady && elevPage
              ? <PageViewer key={'e' + pdfVer} pdf={pdfRef.current} pageNum={elevPage} height={700}
                  boxes={session.elevations.filter(e => e.page === elevPage).map(e => ({ id: e.id, rect: e.rect, label: e.label || 'new', color: e.confirmed ? '#1d6b35' : e.items?.length ? PURPLE : '#d97706' }))}
                  selectedId={selId} onSelect={setSelId} onDraw={addElevation} />
              : <div style={{ fontSize: 12, color: MUTED }}>{pdfReady ? 'Pick an elevation page on the left.' : 'Open the plan PDF in Setup.'}</div>}
          </div>

          {/* editor */}
          <div style={{ ...card, maxHeight: 760, overflow: 'auto' }}>
            {!sel && <div style={{ fontSize: 12, color: MUTED, lineHeight: 1.6 }}>
              Draw a box around ONE elevation on the page (kitchen, vanity, laundry, amenity run). Include the elevation title and dimension strings.<br /><br />
              Each box is read 2× by the AI. If the reads disagree, a 3rd read breaks the tie, and lines it still can't settle are marked <Badge status="review" />.<br /><br />
              Green box = confirmed · purple = read · orange = not read yet.
            </div>}
            {sel && (
              <div>
                {previews[sel.id] && <img src={previews[sel.id]} alt="crop" style={{ width: '100%', border: `0.5px solid ${BORDER}`, borderRadius: 6, marginBottom: 6 }} />}
                {sel.runs?.length > 0 && <div style={{ marginBottom: 8 }}>
                  <div style={{ ...lbl, marginBottom: 2 }}>Clean drawing (prints on the submittal)</div>
                  <ElevationSvg runs={sel.runs} height={190} />
                  {drawingMismatch(sel) && <div style={{ fontSize: 10.5, color: '#A32D2D', marginTop: 2, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span>The drawing and the schedule don&apos;t match. The schedule wins for counts.</span>
                    <button onClick={() => updateElev(sel.id, e => ({ items: itemsFromRuns(e.runs, e.items), confirmed: false }))} style={{ fontSize: 10.5, padding: '2px 8px', border: `1px solid ${PURPLE}`, color: PURPLE, background: '#fff', borderRadius: 5, cursor: 'pointer' }}>Update schedule from drawing</button>
                  </div>}
                  <RunEditor runs={sel.runs} onChange={runs => updateElev(sel.id, () => ({ runs, confirmed: false }))} />
                </div>}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 110px', gap: 6, marginBottom: 8 }}>
                  <div><label style={lbl}>Label</label><input value={sel.label} onChange={e => updateElev(sel.id, () => ({ label: e.target.value }))} placeholder="Unit A1 Kitchen" style={{ ...inp, width: '100%' }} /></div>
                  <div><label style={lbl}>Room</label><select value={elevationRoom(sel)} onChange={e => updateElev(sel.id, () => ({ room: e.target.value, roomManual: true }))} style={{ ...inp, width: '100%' }}>{ROOMS.map(r => <option key={r}>{r}</option>)}</select></div>
                </div>
                <label style={lbl}>Applies to unit types</label>
                {!matrixNames.length && <div style={{ fontSize: 11, color: '#A32D2D', marginBottom: 6 }}>Read the matrix first (step 3).</div>}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 10, maxHeight: 110, overflow: 'auto' }}>
                  {session.matrix.map(m => {
                    const on = (sel.applies_to || []).some(a => normName(a) === normName(m.name))
                    return <span key={m.id} onClick={() => updateElev(sel.id, e => ({ applies_to: on ? e.applies_to.filter(a => normName(a) !== normName(m.name)) : [...(e.applies_to || []), m.name] }))}
                      style={{ fontSize: 11, padding: '3px 8px', borderRadius: 12, cursor: 'pointer', border: `1px solid ${on ? PURPLE : '#ddd'}`, background: on ? PURPLE : '#fff', color: on ? '#fff' : '#444' }}>
                      {m.name} ({m.qty})</span>
                  })}
                </div>
                <div style={{ display: 'flex', gap: 6, marginBottom: 10, flexWrap: 'wrap' }}>
                  <button style={btn(true, sel.reading)} disabled={sel.reading} onClick={() => readElevation(sel)}>{sel.reading ? 'Reading…' : sel.items?.length ? 'Re-read with AI' : 'Read with AI'}</button>
                  <button style={btn(false)} onClick={() => updateElev(sel.id, e => ({ items: [...(e.items || []), { id: uid(), sku: '', qty: 1, desc: '', category: 'cabinet', status: 'manual' }] }))}>+ Line</button>
                  <button style={{ ...btn(false), color: '#A32D2D' }} onClick={() => { if (window.confirm('Delete this elevation box?')) { patch(s => ({ elevations: s.elevations.filter(e => e.id !== sel.id) })); setSelId(null) } }}>Delete box</button>
                </div>
                {sel.error && <div style={{ fontSize: 11.5, color: '#A32D2D', marginBottom: 8 }}>{sel.error}</div>}
                {sel.reads_used > 0 && <div style={{ fontSize: 11, color: sel.unanimous ? '#1d6b35' : '#8a5a00', marginBottom: 6 }}>
                  {sel.unanimous ? `✓ ${sel.reads_used} reads agreed on every line` : `${sel.reads_used} reads — check the highlighted lines`}</div>}
                {(sel.items || []).length > 0 && (
                  <table style={{ width: '100%', fontSize: 11.5, borderCollapse: 'collapse', marginBottom: 8 }}>
                    <thead><tr style={{ color: MUTED, fontSize: 9.5, textAlign: 'left' }}><th>SKU</th><th>QTY</th><th>TYPE</th><th>READS</th><th></th></tr></thead>
                    <tbody>
                      {sel.items.map(it => (
                        <tr key={it.id} style={{ borderTop: `0.5px solid ${BORDER}`, background: it.status === 'review' ? '#fdf2f2' : 'transparent' }}>
                          <td><input value={it.sku} onChange={e => setItem(sel.id, it.id, { sku: e.target.value.toUpperCase() })} style={{ ...inp, width: 110, padding: '2px 5px', fontFamily: 'monospace' }} title={it.desc} /></td>
                          <td><input type="number" min={0} value={it.qty} onChange={e => setItem(sel.id, it.id, { qty: Number(e.target.value) })} style={{ ...inp, width: 46, padding: '2px 5px' }} /></td>
                          <td><select value={isCabinetItem(it) ? 'cabinet' : (it.category === 'trim' ? 'trim' : 'filler')} onChange={e => setItem(sel.id, it.id, { category: e.target.value })} style={{ ...inp, padding: '2px 3px', fontSize: 10.5 }}>
                            <option value="cabinet">cab</option><option value="filler">filler</option><option value="trim">trim</option></select></td>
                          <td><Badge status={it.status} />{it.reads && it.status !== 'agreed' ? <span style={{ fontSize: 9.5, color: MUTED }}> {it.reads.join('/')}</span> : null}</td>
                          <td><span style={{ cursor: 'pointer', color: '#bbb' }} onClick={() => deleteItem(sel.id, it.id)}>✕</span></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {(sel.items || []).length > 0 && <div style={{ fontSize: 12, marginBottom: 8 }}>Cabinets on this elevation: <b>{elevationTotals(sel).cabinets}</b> · fillers/trim: {elevationTotals(sel).other}</div>}
                {sel.edge_returns?.length > 0 && <div style={{ fontSize: 10.5, color: MUTED }}>Side-view returns not counted here: {sel.edge_returns.join(', ')}</div>}
                {sel.appliances?.length > 0 && <div style={{ fontSize: 10.5, color: MUTED }}>Appliances seen: {sel.appliances.join(', ')}</div>}
                {sel.notes && <div style={{ fontSize: 10.5, color: MUTED, marginTop: 4 }}>AI notes: {sel.notes}</div>}
                {(sel.items || []).length > 0 && (
                  <button style={{ ...btn(!sel.confirmed), marginTop: 10, width: '100%', background: sel.confirmed ? '#e8f5ec' : PURPLE, color: sel.confirmed ? '#1d6b35' : '#fff' }}
                    onClick={() => updateElev(sel.id, e => ({ confirmed: !e.confirmed, items: e.confirmed ? e.items : e.items.map(i => i.status === 'review' ? { ...i, status: 'manual' } : i) }))}>
                    {sel.confirmed ? '✓ Confirmed (click to un-confirm)' : 'Confirm this elevation'}
                  </button>
                )}
              </div>
            )}
            {session.elevations.length > 0 && (
              <div style={{ marginTop: 14, borderTop: `0.5px solid ${BORDER}`, paddingTop: 8 }}>
                <div style={lbl}>All elevations</div>
                {session.elevations.map(e => (
                  <div key={e.id} onClick={() => { setSelId(e.id); setElevPage(e.page) }} style={{ fontSize: 11.5, padding: '3px 4px', cursor: 'pointer', display: 'flex', gap: 6, background: e.id === selId ? '#f0eefb' : 'transparent' }}>
                    <span style={{ color: e.confirmed ? '#1d6b35' : e.items?.length ? PURPLE : '#d97706' }}>●</span>
                    <span style={{ fontSize: 9.5, fontWeight: 600, color: '#fff', background: ROOM_COLOR[elevationRoom(e)] || '#888', borderRadius: 8, padding: '1px 6px', alignSelf: 'center' }}>{elevationRoom(e).toUpperCase()}</span>
                    <span style={{ flex: 1 }}>{e.label || '(unlabeled)'} <span style={{ color: MUTED }}>p.{e.page}</span></span>
                    <span style={{ color: MUTED }}>{(e.applies_to || []).length ? e.applies_to.join(', ') : 'unassigned'}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── 5. COUNT ── */}
      {/* ── 5. PLAN VIEWS ── */}
      {step === 4 && (() => {
        const types = session.matrix
        const cur = planType && types.some(m => m.name === planType) ? planType : types[0]?.name
        const SHEETS = ['kitchen', 'bath', ...EXTRA_BATHS.filter(s => cur && (planFor(cur, s) || planSheet === s))]
        const nextBath = EXTRA_BATHS.find(s => !SHEETS.includes(s))
        const sheet = SHEETS.includes(planSheet) ? planSheet : 'kitchen'
        const room = sheetRoom(sheet)
        const key = cur ? pkey(cur, sheet) : null
        const p = cur ? planFor(cur, sheet) : null
        const lay = p ? layoutPlan(p, elevById) : null
        const mine = cur ? typeEls(cur).filter(e => elevationRoom(e) === room) : []
        const others = session.elevations.filter(e => elevationRoom(e) === room && !mine.includes(e))
        const roomCount = r => (cur ? typeEls(cur).filter(e => elevationRoom(e) === r).length : 0)
        // elevations already used on another sheet of this unit (so Bath 2 doesn't reuse Bath 1's vanity)
        const usedElsewhere = {}
        if (cur) for (const sh of sheetsOf(room)) {
          if (sh === sheet) continue
          const op = planFor(cur, sh)
          if (!op) continue
          for (const w of Object.values(op.walls || {})) if (w?.elevId) usedElsewhere[w.elevId] = sheetTitle(cur, sh)
          if (op.island?.elevId) usedElsewhere[op.island.elevId] = sheetTitle(cur, sh)
        }
        const freeMine = mine.filter(e => !usedElsewhere[e.id])
        const islandCandidate = freeMine.find(e => looksLikeIsland(e, mine) && !Object.values(p?.walls || {}).some(w => w?.elevId === e.id))
        const SLOTS = { back: 'Back wall', left: 'Left wall', right: 'Right wall', front: 'Opposite wall (galley)' }
        const SHAPES = { I: ['back'], 'L (left)': ['left', 'back'], 'L (right)': ['back', 'right'], U: ['left', 'back', 'right'], Galley: ['back', 'front'] }
        const applyShape = keys => setPlan(key, old => {
          const pool = freeMine.filter(e => e.id !== old.island?.elevId)
          const walls = {}
          keys.forEach((k, i) => { walls[k] = old.walls?.[k] || (pool[i] ? { elevId: pool[i].id, offset: 0 } : { elevId: '', offset: 0 }) })
          return { walls }
        })
        return (
          <div style={{ display: 'grid', gridTemplateColumns: '190px minmax(0,1fr) 330px', gap: 12 }}>
            <div style={{ ...card, padding: 10, maxHeight: 760, overflow: 'auto' }}>
              <div style={lbl}>Unit types</div>
              {!types.length && <div style={{ fontSize: 12, color: MUTED }}>Read the matrix first.</div>}
              {types.map(m => (
                <div key={m.id || m.name} onClick={() => setPlanType(m.name)} style={{ padding: '6px 8px', borderRadius: 6, fontSize: 12, cursor: 'pointer', marginBottom: 2, background: m.name === cur ? '#f0eefb' : 'transparent', fontWeight: m.name === cur ? 600 : 400, display: 'flex', gap: 6 }}>
                  <span style={{ flex: 1 }}>{m.name} <span style={{ color: MUTED }}>({m.qty})</span></span>
                  {['kitchen', 'bath'].map(r => { const n = sheetsOf(r).filter(sh => planFor(m.name, sh)).length; return <span key={r} title={`${n} ${r} plan${n === 1 ? '' : 's'}`} style={{ fontSize: 9.5, fontWeight: 600, padding: '0 4px', borderRadius: 6, color: n ? '#fff' : '#bbb', background: n ? ROOM_COLOR[r] : 'transparent', border: `0.5px solid ${n ? ROOM_COLOR[r] : '#ddd'}` }}>{r === 'kitchen' ? 'K' : `B${n > 1 ? n : ''}`}</span> })}
                </div>
              ))}
            </div>
            <div style={card}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>{cur ? `Unit ${cur} - ${sheetTitle(cur, sheet)} plan view` : 'Pick a unit type'}</div>
                {p && <button style={{ ...btn(false), color: '#A32D2D' }} onClick={() => { setSession(s => { const n = { ...(s.plans || {}) }; delete n[key]; return { ...s, plans: n } }); if (sheet !== 'kitchen' && sheet !== 'bath') setPlanSheet('bath') }}>Remove {sheetTitle(cur, sheet)} plan</button>}
              </div>
              {cur && <div style={{ display: 'flex', gap: 4, marginBottom: 10, borderBottom: `0.5px solid ${BORDER}`, paddingBottom: 8 }}>
                {SHEETS.map(sh => (
                  <button key={sh} onClick={() => setPlanSheet(sh)} style={{ padding: '5px 14px', borderRadius: 16, fontSize: 11.5, cursor: 'pointer', fontWeight: 600,
                    background: sh === sheet ? ROOM_COLOR[sheetRoom(sh)] : '#fff', color: sh === sheet ? '#fff' : '#444', border: `0.5px solid ${sh === sheet ? ROOM_COLOR[sheetRoom(sh)] : '#ddd'}` }}>
                    {sheetTitle(cur, sh)} {planFor(cur, sh) ? '✓' : ''}{sh === 'kitchen' || sh === 'bath' ? <span style={{ fontWeight: 400, opacity: 0.8 }}> ({roomCount(sheetRoom(sh))} elev.)</span> : null}
                  </button>
                ))}
                {nextBath && <button onClick={() => setPlanSheet(nextBath)} style={{ ...btn(false), padding: '4px 10px', fontSize: 11 }}>+ Add bath</button>}
              </div>}
              {lay ? <ShapesSvg lay={lay} height={560} />
                : <div style={{ height: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', border: `1px dashed ${BORDER}`, borderRadius: 8, fontSize: 12, color: MUTED, textAlign: 'center', padding: 20 }}>
                    {cur ? (mine.length ? `Pick a ${room} shape on the right (or Auto-arrange), then put an elevation on each wall.` : `No ${room} elevations are assigned to ${cur} yet. Read them in step 4 — the AI tags each snip as kitchen or bath.`) : ''}
                  </div>}
              <div style={{ fontSize: 11, color: MUTED, marginTop: 6 }}>Uppers are drawn at the wall, bases in front. Inner blue dims = bases, outer = uppers, red = overall wall. Reverse units print as a mirror-image note.</div>
              {cur && (() => {
                const f = floorOf(cur) || { page: null, boxes: [] }
                const fpage = f.page || typeEls(cur)[0]?.page || 1
                const allMine = typeEls(cur)
                const sel = { width: '100%', padding: '3px 4px', fontSize: 11, border: `0.5px solid ${BORDER}`, borderRadius: 5 }
                const upd = (id, patch) => setFloor(cur, fl => ({ boxes: fl.boxes.map(b => (b.id === id ? { ...b, ...patch } : b)) }))
                return (
                  <div style={{ marginTop: 14, borderTop: `0.5px solid ${BORDER}`, paddingTop: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <b style={{ fontSize: 12.5 }}>📐 Floor plan reference</b>
                      <span style={{ fontSize: 11, color: MUTED, flex: 1 }}>{f.boxes.length ? `${f.boxes.length} box${f.boxes.length > 1 ? 'es' : ''} on page ${fpage}` : 'Box each cabinet run on the unit floor plan and tie it to an elevation.'}</span>
                      <button style={{ ...btn(floorOpen), padding: '4px 10px', fontSize: 11 }} onClick={() => setFloorOpen(o => !o)}>{floorOpen ? 'Hide' : 'Open floor plan'}</button>
                    </div>
                    {floorOpen && (!pdfReady ? <div style={{ fontSize: 11, color: '#A32D2D', marginTop: 8 }}>Attach the plan set PDF (banner at the top) to mark the floor plan.</div> : <>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 11, margin: '8px 0' }}>
                        Floor plan page
                        <button style={{ ...btn(false), padding: '2px 8px' }} onClick={() => setFloor(cur, () => ({ page: Math.max(1, fpage - 1) }))}>◀</button>
                        <input type="number" value={fpage} onChange={e => setFloor(cur, () => ({ page: Math.max(1, Math.min(fileInfo?.pages || 9999, Number(e.target.value) || 1)) }))} style={{ ...inp, width: 60, padding: '2px 5px' }} />
                        <button style={{ ...btn(false), padding: '2px 8px' }} onClick={() => setFloor(cur, () => ({ page: Math.min(fileInfo?.pages || 9999, fpage + 1) }))}>▶</button>
                        <span style={{ color: MUTED }}>of {fileInfo?.pages}. Zoom in, then drag a tight box over each run (kitchen wall, island, each vanity).</span>
                        {f.boxes.length > 0 && <button style={{ ...btn(false), padding: '2px 8px', marginLeft: 'auto', color: '#A32D2D' }} onClick={() => { setFloor(cur, () => ({ boxes: [] })); setFloorNotes([]) }}>Clear boxes</button>}
                      </div>
                      <PageViewer pdf={pdfRef.current} pageNum={fpage} height={520} selectedId={floorSel} onSelect={setFloorSel}
                        hint="Drag a box over one cabinet run."
                        boxes={f.boxes.map((b, i) => ({ id: b.id, rect: b.rect, color: boxColor(b), label: `#${i + 1} ${elevById[b.elevId]?.label || 'pick elevation'}` }))}
                        onDraw={rect => {
                          const used = new Set(f.boxes.map(b => b.elevId))
                          const next = allMine.find(e => !used.has(e.id))
                          const id = uid()
                          setFloor(cur, fl => ({ page: fpage, boxes: [...fl.boxes.filter(b => fl.page === fpage || !fl.page), { id, rect, elevId: next?.id || '', side: next && looksLikeIsland(next, allMine) ? 'island' : 'auto', rev: 'auto', faces: 'auto', sheet: '' }] }))
                          setFloorSel(id)
                        }} />
                      {f.boxes.length > 0 && <table style={{ width: '100%', fontSize: 11, marginTop: 8, borderCollapse: 'collapse' }}>
                        <thead><tr style={{ color: MUTED, fontSize: 10, textAlign: 'left' }}><th>#</th><th>ELEVATION</th><th>SHEET</th><th>WALL SIDE</th><th>L / R</th><th>AI SAID</th><th></th></tr></thead>
                        <tbody>{f.boxes.map((b, i) => (
                          <tr key={b.id} style={{ borderTop: `0.5px solid ${BORDER}`, background: b.id === floorSel ? '#fff5f7' : undefined }} onClick={() => setFloorSel(b.id)}>
                            <td style={{ padding: '4px 2px' }}><span style={{ background: boxColor(b), color: '#fff', borderRadius: 4, padding: '0 5px', fontWeight: 600 }}>{i + 1}</span></td>
                            <td style={{ minWidth: 150 }}><select value={b.elevId} onChange={e => upd(b.id, { elevId: e.target.value })} style={sel}>
                              <option value="">- pick elevation -</option>
                              {allMine.map(e => <option key={e.id} value={e.id}>{e.label || 'unlabeled'} ({elevationRoom(e)})</option>)}
                            </select></td>
                            <td><select value={b.sheet || ''} onChange={e => upd(b.id, { sheet: e.target.value })} style={sel}>
                              <option value="">Auto ({SHEET_NAME[boxSheet({ ...b, sheet: '' })]})</option>
                              {Object.keys(SHEET_NAME).map(sh => <option key={sh} value={sh}>{sheetTitle(cur, sh)}</option>)}
                            </select></td>
                            <td><select value={b.side || 'auto'} onChange={e => upd(b.id, { side: e.target.value })} style={sel}>
                              <option value="auto">Auto (AI)</option><option value="top">Wall at top</option><option value="bottom">Wall at bottom</option><option value="left">Wall at left</option><option value="right">Wall at right</option><option value="island">Island / peninsula</option>
                            </select>
                            {b.side === 'island' && <select value={b.faces || 'auto'} onChange={e => upd(b.id, { faces: e.target.value })} style={{ ...sel, marginTop: 2 }}>
                              <option value="auto">Doors face: auto (AI)</option><option value="top">Doors face top</option><option value="bottom">Doors face bottom</option><option value="left">Doors face left</option><option value="right">Doors face right</option>
                            </select>}</td>
                            <td><select value={b.rev || 'auto'} onChange={e => upd(b.id, { rev: e.target.value })} style={sel}>
                              <option value="auto">Auto (AI)</option><option value="no">As drawn</option><option value="yes">Reversed</option>
                            </select></td>
                            <td style={{ fontSize: 10, color: b.ai?.status === 'check' ? '#A32D2D' : MUTED, maxWidth: 160 }} title={b.ai?.why || ''}>{b.ai ? `${b.ai.side === 'island' ? 'island' : 'wall ' + b.ai.side}${b.ai.reversed ? ', reversed' : ''}${b.ai.status === 'check' ? ' (check)' : ''}` : '-'}</td>
                            <td><span style={{ cursor: 'pointer', color: '#bbb' }} onClick={e => { e.stopPropagation(); setFloor(cur, fl => ({ boxes: fl.boxes.filter(x => x.id !== b.id) })) }}>✕</span></td>
                          </tr>
                        ))}</tbody>
                      </table>}
                      {f.boxes.length > 0 && <button style={{ ...btn(true, !!busy), marginTop: 10 }} disabled={!!busy} onClick={() => buildFromFloor(cur)}>🤖 Build {cur} plan views from floor plan</button>}
                      {floorNotes.length > 0 && <div style={{ fontSize: 11, color: MUTED, marginTop: 8, lineHeight: 1.5 }}>{floorNotes.map((n, i) => <div key={i}>• {n}</div>)}</div>}
                      <div style={{ fontSize: 10.5, color: MUTED, marginTop: 8, lineHeight: 1.5 }}>
                        The longest box becomes the back wall and sets the scale (its elevation run length ÷ box length), so draw boxes tight to the cabinet outline. &quot;Auto&quot; columns are filled by the AI from the floor plan symbols (range, sink, toilet); pick a value to override it. Building replaces this unit&apos;s Kitchen / Bath plans that have boxes — fine-tune on the right after. The marked floor plan also prints on the unit&apos;s architect reference page.
                      </div>
                    </>)}
                  </div>
                )
              })()}
            </div>
            <div style={{ ...card, maxHeight: 760, overflow: 'auto' }}>
              {cur && <>
                <div style={lbl}>{room === 'kitchen' ? 'Kitchen' : 'Bath'} shape</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 6 }}>
                  {Object.entries(SHAPES).map(([n, keys]) => <button key={n} style={{ ...btn(false), padding: '4px 10px', fontSize: 11 }} onClick={() => applyShape(keys)}>{n}</button>)}
                </div>
                {!p && <button style={{ ...btn(true), width: '100%', marginBottom: 8 }} onClick={() => setPlan(key, () => guessPlan(freeMine, room))}>Auto-arrange from this unit&apos;s {room} elevations{Object.keys(usedElsewhere).length ? ' (not already used)' : ''}</button>}
                {sheet !== 'kitchen' && <label style={{ fontSize: 11, display: 'block', marginBottom: 8 }}>Sheet name <input value={(session.plans || {})[key]?.title || ''} placeholder={SHEET_NAME[sheet]} onChange={e => setPlan(key, () => ({ title: e.target.value }))} style={{ ...inp, width: 160, padding: '3px 6px' }} /> <span style={{ color: MUTED }}>e.g. Primary Bath, Hall Bath</span></label>}
                {p && <label style={{ fontSize: 11.5, display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8, fontWeight: 600 }}><input type="checkbox" checked={!!p.mirror} onChange={e => setPlan(key, () => ({ mirror: e.target.checked }))} /> ⇄ Mirror whole plan (reverse L/R)</label>}
                {p && Object.entries(SLOTS).filter(([k]) => p.walls?.[k]).map(([k, name]) => (
                  <div key={k} style={{ border: `0.5px solid ${BORDER}`, borderRadius: 6, padding: 8, marginBottom: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', marginBottom: 4 }}>
                      <b style={{ fontSize: 11.5, flex: 1 }}>{name}</b>
                      <span style={{ cursor: 'pointer', color: '#bbb', fontSize: 11 }} onClick={() => setPlan(key, old => { const w = { ...old.walls }; delete w[k]; return { walls: w } })}>✕</span>
                    </div>
                    <select value={p.walls[k].elevId || ''} onChange={e => setPlan(key, old => ({ walls: { ...old.walls, [k]: { ...old.walls[k], elevId: e.target.value } } }))} style={{ ...inp, width: '100%', marginBottom: 4 }}>
                      <option value="">- no elevation -</option>
                      <optgroup label={`Elevations for ${cur}`}>{mine.map(e => <option key={e.id} value={e.id}>{e.label || 'unlabeled'} (p.{e.page}){e.runs?.length ? '' : ' - no drawing'}{usedElsewhere[e.id] ? ` - on ${usedElsewhere[e.id]}` : ''}</option>)}</optgroup>
                      {others.length > 0 && <optgroup label={`Other ${room} elevations`}>{others.map(e => <option key={e.id} value={e.id}>{e.label || 'unlabeled'} (p.{e.page})</option>)}</optgroup>}
                    </select>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 11 }}>
                      <label>Starts <input type="number" value={p.walls[k].offset || 0} onChange={e => setPlan(key, old => ({ walls: { ...old.walls, [k]: { ...old.walls[k], offset: Number(e.target.value) || 0 } } }))} style={{ ...inp, width: 56, padding: '2px 5px' }} />&quot; from corner</label>
                      <label title="Flip this wall left-to-right (cabinet order reversed)" style={{ display: 'flex', gap: 3, alignItems: 'center' }}><input type="checkbox" checked={!!p.walls[k].mirror} onChange={e => setPlan(key, old => ({ walls: { ...old.walls, [k]: { ...old.walls[k], mirror: e.target.checked } } }))} /> ⇄ Reverse L/R</label>
                      {k === 'front' && <label>Room depth <input type="number" value={p.walls[k].roomDepth || 90} onChange={e => setPlan(key, old => ({ walls: { ...old.walls, front: { ...old.walls.front, roomDepth: Number(e.target.value) || 90 } } }))} style={{ ...inp, width: 56, padding: '2px 5px' }} />&quot;</label>}
                    </div>
                  </div>
                ))}
                {p && Object.keys(SLOTS).some(k => !p.walls?.[k]) && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 8 }}>
                    {Object.entries(SLOTS).filter(([k]) => !p.walls?.[k]).map(([k, name]) => <button key={k} style={{ ...btn(false), padding: '3px 8px', fontSize: 10.5 }} onClick={() => setPlan(key, old => ({ walls: { ...old.walls, [k]: { elevId: '', offset: 0 } } }))}>+ {name}</button>)}
                  </div>
                )}
                {p && room === 'kitchen' && <div style={{ border: `0.5px solid ${BORDER}`, borderRadius: 6, padding: 8 }}>
                  <label style={{ fontSize: 11.5, fontWeight: 600, display: 'flex', gap: 6, alignItems: 'center' }}>
                    <input type="checkbox" checked={!!p.island} onChange={e => setPlan(key, old => {
                      if (!e.target.checked) return { island: null }
                      const cand = islandCandidate && !Object.values(old.walls || {}).some(w => w?.elevId === islandCandidate.id) ? islandCandidate : null
                      return { island: { elevId: cand?.id || '', w: 72, d: 36, aisle: 42, faces: 'kitchen' } }
                    })} /> Island / peninsula
                  </label>
                  {p.island && <div style={{ marginTop: 6, fontSize: 11, display: 'grid', gap: 6 }}>
                    <select value={p.island.elevId || ''} onChange={e => setPlan(key, old => {
                      const id = e.target.value
                      const walls = { ...old.walls }
                      for (const k of Object.keys(walls)) if (walls[k]?.elevId === id) delete walls[k]   // an elevation is either a wall or the island
                      return { walls, island: { ...old.island, elevId: id } }
                    })} style={{ ...inp, width: '100%' }}>
                      <option value="">Plain countertop box (no cabinets)</option>
                      <optgroup label="Draw island cabinets from elevation">{mine.map(e => <option key={e.id} value={e.id}>{e.label || 'unlabeled'} (p.{e.page}){looksLikeIsland(e, mine) ? ' - looks like island' : ''}</option>)}</optgroup>
                    </select>
                    {p.island.elevId && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                      <label>Doors face <select value={p.island.faces || 'kitchen'} onChange={e => setPlan(key, old => ({ island: { ...old.island, faces: e.target.value } }))} style={{ ...inp, padding: '2px 5px' }}><option value="kitchen">kitchen (back wall)</option><option value="away">away (seating side toward kitchen)</option></select></label>
                      <label style={{ display: 'flex', gap: 3, alignItems: 'center' }}><input type="checkbox" checked={!!p.island.mirror} onChange={e => setPlan(key, old => ({ island: { ...old.island, mirror: e.target.checked } }))} /> ⇄ Reverse L/R</label>
                    </div>}
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {(p.island.elevId ? [['d', 'Top depth'], ['aisle', 'Aisle'], ['shift', 'Shift →']] : [['w', 'Length'], ['d', 'Depth'], ['aisle', 'Aisle'], ['shift', 'Shift →']]).map(([f, l]) => (
                        <label key={f}>{l} <input type="number" value={p.island[f] ?? ''} onChange={e => setPlan(key, old => ({ island: { ...old.island, [f]: Number(e.target.value) || 0 } }))} style={{ ...inp, width: 52, padding: '2px 5px' }} />&quot;</label>
                      ))}
                    </div>
                    <div style={{ color: MUTED, fontSize: 10.5 }}>Top depth over the cabinet depth prints as overhang / seating. Shift moves the island left (−) or right (+) of center.</div>
                  </div>}
                </div>}
                <div style={{ fontSize: 10.5, color: MUTED, marginTop: 10, lineHeight: 1.5 }}>
                  This sheet only lists {room} elevations ({SHEET_NAME[sheet]} tab). If one is on the wrong tab, change its Room in step 4 — your pick there overrides the AI.<br /><br />
                  Elevation order: stand in the room facing each wall. On the left wall the elevation&apos;s right end is the back corner; on the right wall its left end is the corner. If a run starts with corner space already in the elevation, leave &quot;Starts&quot; at 0.
                </div>
              </>}
            </div>
          </div>
        )
      })()}

      {step === 5 && (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10, marginBottom: 14 }}>
            {[['Total cabinets', counts.grandCabs.toLocaleString()], ['Units', counts.grandUnits.toLocaleString() + (session.printedTotal ? ` / ${session.printedTotal} printed` : '')], ['Unit types', counts.rows.length], ['Elevations', `${session.elevations.length} (${session.elevations.filter(e => e.confirmed).length} confirmed)`]].map(([k, v]) => (
              <div key={k} style={{ ...card, marginBottom: 0 }}><div style={lbl}>{k}</div><div style={{ fontSize: 20, fontWeight: 600 }}>{v}</div></div>
            ))}
          </div>
          {(counts.typesWithoutElevations.length > 0 || counts.unassigned.length > 0 || counts.unread.length > 0 || counts.reviewLines > 0 || counts.orphanTargets.length > 0) && (
            <div style={{ ...card, background: '#fffbeb', borderColor: '#fcd34d', fontSize: 12, lineHeight: 1.7 }}>
              <b>Before this count is trustworthy:</b>
              {counts.typesWithoutElevations.length > 0 && <div>• {counts.typesWithoutElevations.length} unit types have no elevations: {counts.typesWithoutElevations.join(', ')}</div>}
              {counts.unassigned.length > 0 && <div>• {counts.unassigned.length} elevations aren't assigned to a unit type: {counts.unassigned.map(e => e.label || `p.${e.page}`).join(', ')}</div>}
              {counts.orphanTargets.length > 0 && <div>• Elevations point to names not in the matrix: {counts.orphanTargets.join(', ')}</div>}
              {counts.unread.length > 0 && <div>• {counts.unread.length} boxes not read yet</div>}
              {counts.reviewLines > 0 && <div>• {counts.reviewLines} lines still flagged REVIEW</div>}
              {counts.unconfirmed.length > 0 && <div>• {counts.unconfirmed.length} elevations not confirmed</div>}
            </div>
          )}
          <div style={card}>
            <div style={{ display: 'flex', alignItems: 'center', marginBottom: 10, gap: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>Cabinets by unit type</div>
              <button style={btn(false)} onClick={downloadCsv}>⬇ CSV</button>
              <button style={btn(true, !jobId || !!busy)} disabled={!jobId || !!busy} onClick={saveToJob}>Save to Job cabinet list</button>
            </div>
            <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
              <thead><tr style={{ color: MUTED, fontSize: 10, textAlign: 'left' }}><th>UNIT TYPE</th><th>UNITS</th><th>ELEVATIONS</th><th style={{ textAlign: 'right' }}>CABS / UNIT</th><th style={{ textAlign: 'right' }}>FILLERS / UNIT</th><th style={{ textAlign: 'right' }}>TOTAL CABS</th></tr></thead>
              <tbody>
                {counts.rows.map(r => (
                  <tr key={r.name} style={{ borderTop: `0.5px solid ${BORDER}`, color: r.elevations.length ? '#222' : '#A32D2D' }}>
                    <td style={{ padding: '5px 0' }}>{r.name}{r.is_amenity ? ' (amenity)' : ''}</td>
                    <td>{r.qty}</td>
                    <td style={{ fontSize: 11, color: MUTED }}>{r.elevations.map(e => e.label || 'unlabeled').join(', ') || 'none'}</td>
                    <td style={{ textAlign: 'right' }}>{r.cabsPerUnit}</td>
                    <td style={{ textAlign: 'right' }}>{r.fillersPerUnit}</td>
                    <td style={{ textAlign: 'right', fontWeight: 600 }}>{r.totalCabs.toLocaleString()}</td>
                  </tr>
                ))}
                <tr style={{ borderTop: '1.5px solid #333', fontWeight: 700 }}><td>TOTAL</td><td>{counts.grandUnits}</td><td></td><td></td><td></td><td style={{ textAlign: 'right' }}>{counts.grandCabs.toLocaleString()}</td></tr>
              </tbody>
            </table>
          </div>
          <div style={card}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>Project SKU roll-up ({counts.skuRollup.length} SKUs) — what goes out for pricing</div>
            <div style={{ columns: 3, fontSize: 11.5, fontFamily: 'monospace' }}>
              {counts.skuRollup.map(s => <div key={s.sku} style={{ breakInside: 'avoid', color: s.category === 'cabinet' ? '#222' : MUTED }}>{String(s.qty).padStart(5, ' ')}  {s.sku}</div>)}
            </div>
          </div>
        </div>
      )}

      {/* ── 6. SUBMITTALS ── */}
      {step === 6 && (
        <div style={{ ...card, maxWidth: 640 }}>
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>Cabinet elevation submittal PDF</div>
          <div style={{ fontSize: 12, color: MUTED, marginBottom: 14, lineHeight: 1.5 }}>
            Grouped by unit type, kitchen first, then bath. Each elevation page has the clean drawing on top, the unit&apos;s top-down plan below it (this wall outlined in red, with unit numbers), and the cabinet schedule on the right. After each unit type comes one page of the architect&apos;s snips for reference. A cover page lists every unit type and the page index.
          </div>
          <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap', fontSize: 12, marginBottom: 14 }}>
            <label>Page size&nbsp;
              <select value={subOpts.size} onChange={e => setSubOpts(o => ({ ...o, size: e.target.value }))} style={inp}>
                <option value="tabloid">Tabloid 11×17</option><option value="letter">Letter 8.5×11</option>
              </select></label>
            <label>Elevation&nbsp;
              <select value={subOpts.elevStyle} onChange={e => setSubOpts(o => ({ ...o, elevStyle: e.target.value }))} style={inp}>
                <option value="drawn">Clean drawing (Leedo-style)</option>
                <option value="crop">Architect&apos;s crop only</option>
              </select></label>
            <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}><input type="checkbox" checked={subOpts.keyPlans} onChange={e => setSubOpts(o => ({ ...o, keyPlans: e.target.checked }))} /> Top-down plan under each elevation</label>
            <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}><input type="checkbox" checked={subOpts.refPages} onChange={e => setSubOpts(o => ({ ...o, refPages: e.target.checked }))} /> Architect&apos;s snips page after each unit</label>
            <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}><input type="checkbox" checked={subOpts.planViews} onChange={e => setSubOpts(o => ({ ...o, planViews: e.target.checked }))} /> Extra full-page plan per unit ({Object.keys(session.plans || {}).length})</label>
            <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}><input type="checkbox" checked={subOpts.cover} onChange={e => setSubOpts(o => ({ ...o, cover: e.target.checked }))} /> Cover + index</label>
            <label style={{ display: 'flex', gap: 4, alignItems: 'center' }}><input type="checkbox" checked={subOpts.onlyConfirmed} onChange={e => setSubOpts(o => ({ ...o, onlyConfirmed: e.target.checked }))} /> Confirmed elevations only</label>
          </div>
          <div style={{ fontSize: 12, marginBottom: 12 }}>
            {session.elevations.filter(e => e.items?.length && (!subOpts.onlyConfirmed || e.confirmed)).length} elevations will print.
            {counts.unconfirmed.length > 0 && !subOpts.onlyConfirmed && <span style={{ color: '#A32D2D' }}> Unconfirmed pages are stamped DRAFT.</span>}
          </div>
          <button style={btn(true, (!pdfReady && (subOpts.elevStyle === 'crop' || subOpts.refPages)) || !!busy)} disabled={(!pdfReady && (subOpts.elevStyle === 'crop' || subOpts.refPages)) || !!busy} onClick={makeSubmittal}>⬇ Build submittal PDF</button>
          {!pdfReady && (subOpts.elevStyle === 'crop' || subOpts.refPages) && <div style={{ fontSize: 11, color: '#A32D2D', marginTop: 8 }}>The architect snips are cut from the plan PDF: attach it (banner at the top), or uncheck &quot;Architect&apos;s snips page&quot;.</div>}
        </div>
      )}
    </div>
  )
}
