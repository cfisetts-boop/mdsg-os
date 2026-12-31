// ── lib/planLayout.js ────────────────────────────────────────────────────────
// Top-down (plan view) kitchen drawing per unit type, shop-drawing style:
// uppers drawn at the wall (12" deep, or 24" for X24 boxes over a fridge),
// bases in front of them (24" deep), appliances, fillers, end panels, an
// optional island, and dimension strings for the upper run, the base run and
// the overall wall on the outside of every wall.
//
// It reuses each elevation's left-to-right runs, so nothing is re-measured:
// you only say which elevation sits on which wall.
//
// plan = { walls: { back:{ elevId, offset }, left:{…}, right:{…}, front:{ elevId, offset, roomDepth } },
//          island: { w, d, aisle } | null }
// Elevation orientation: you stand in the room facing the wall.
//   back  wall: elevation left end = left corner
//   left  wall: elevation RIGHT end = back corner   (left end is toward the front)
//   right wall: elevation LEFT end  = back corner
//   front wall (galley): elevation left end = right side of the plan
// "offset" = inches from the corner to where the run starts.
//
// Output: shapes in inches, x to the right, y UP (back wall line at y = 0,
// room toward negative y) — same shape format as elevationLayout.

import { skuShape, fmtIn } from './elevationLayout'

const up = s => String(s || '').toUpperCase().replace(/\s+/g, '')

// Which room an elevation belongs to. A Room the user picked by hand always wins;
// otherwise the label and the SKUs overrule the AI's guess (a vanity is never a kitchen).
export function elevationRoom(e) {
  if (!e) return 'other'
  if (e.roomManual && e.room) return e.room
  const label = e.label || ''
  if (/bath|vanity|powder|\blav|ensuite|restroom|linen/i.test(label)) return 'bath'
  if (/laundry|w\/d|washer/i.test(label)) return 'laundry'
  const cabs = (e.items || []).filter(i => (i.category || 'cabinet') === 'cabinet')
  const vanity = cabs.filter(i => /^(V|UFASV|HCV|ADAV)/i.test(String(i.sku || '')))
  if (cabs.length && vanity.length / cabs.length >= 0.5) return 'bath'
  if (/kitchen|kitchenette|pantry/i.test(label)) return 'kitchen'
  return e.room || 'other'
}
export const isKitchenElevation = e => elevationRoom(e) === 'kitchen'
const isMicro = sku => /OTR|MICRO|MIC\b|^MIC|HOOD|VENT/.test(up(sku))

function depthOf(it, isWall) {
  const sku = up(it.sku)
  const x = sku.match(/X(\d{2})(?!\d)/)
  if (it.depth) return Number(it.depth)
  if (isWall) return x ? Number(x[1]) : 12
  const cat = it.category || 'cabinet'
  if (cat === 'appliance') {
    if (/FRIDGE|REF|FRG/.test(sku)) return 30
    if (/RANGE|RNG|STOVE|COOK/.test(sku)) return 25
    return 24
  }
  const vd = sku.match(/^(?:UFAS|ADA|HC)?V(\d{2})(\d{2})/)
  if (vd) return Number(vd[2])
  if (/^(V|VSB|VDB|VB)/.test(sku)) return 21
  return x ? Number(x[1]) : 24
}

// items of one level, positioned along the wall (stacked microwaves/hoods removed)
export function positioned(runs, level) {
  const out = []
  for (const r of (runs || []).filter(r => (r.level === 'wall') === (level === 'wall'))) {
    let u = 0, prev = null
    for (const it of r.left_to_right || []) {
      const cat = it.category || 'cabinet'
      const w = Number(it.width) || skuShape(it.sku)?.w || 0
      if (!(w > 0)) continue
      if (level === 'wall' && cat === 'appliance' && isMicro(it.sku) && prev && it.stacked !== false && (it.stacked || Math.abs(prev.w - w) <= 1.5)) { prev = null; continue }
      if (level === 'wall' && cat === 'appliance' && !isMicro(it.sku)) { u += w; prev = null; continue }   // fridge/range listed for spacing
      if (/^(CROWN|MOLD|LR|SCM|SCRIBE|TK)/.test(up(it.sku))) continue
      const item = { u, w, sku: up(it.sku), cat, d: cat === 'gap' ? 0 : depthOf(it, level === 'wall') }
      out.push(item)
      prev = cat === 'cabinet' ? item : null
      u += w
    }
  }
  return out
}
const runLen = list => list.reduce((m, i) => Math.max(m, i.u + i.w), 0)

export function layoutPlan(plan, elevById, opts = {}) {
  const shapes = []
  const walls = plan?.walls || {}
  const slots = ['back', 'left', 'right', 'front'].filter(k => walls[k]?.elevId && elevById[walls[k].elevId] && elevationRoom(elevById[walls[k].elevId]) === (plan.room || 'kitchen'))
  if (!slots.length) return null
  const data = {}
  for (const k of slots) {
    const e = elevById[walls[k].elevId]
    const base = positioned(e.runs, 'base'), upper = positioned(e.runs, 'wall')
    data[k] = { e, base, upper, len: Math.max(runLen(base), runLen(upper)), off: Number(walls[k].offset) || 0 }
  }
  const sideLen = Math.max(data.left ? data.left.len + data.left.off : 0, data.right ? data.right.len + data.right.off : 0)
  const W = Math.max(data.back ? data.back.len + data.back.off : 0, data.front ? data.front.len + data.front.off : 0, 48)
  const roomDepth = data.front ? (Number(walls.front.roomDepth) || 90) : Math.max(sideLen, 0)
  const ts = Math.min(2.2, Math.max(1, W / 110))

  // local wall coords (u along the run as seen in elevation, v = distance from wall) → plan x,y
  const map = (k, u, v) => {
    const o = data[k].off, L = data[k].len
    if (k === 'back') return [o + u, -v]
    if (k === 'left') return [v, -(o + (L - u))]
    if (k === 'right') return [W - v, -(o + u)]
    return [W - o - u, -roomDepth + v]                 // front
  }
  const box = (k, u0, u1, v0, v1, style) => {
    const a = map(k, u0, v0), b = map(k, u1, v1)
    shapes.push({ t: 'rect', x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(b[0] - a[0]), h: Math.abs(b[1] - a[1]), ...style })
  }
  const label = (k, u, v, s, size, color, fitW) => {
    const [x, y] = map(k, u, v)
    shapes.push({ t: 'text', x, y, s, size, color, fitW, ...(k === 'left' || k === 'right' ? { rotate: 90 } : {}) })
  }
  const line = (x1, y1, x2, y2, o = {}) => shapes.push({ t: 'line', x1, y1, x2, y2, ...o })

  const BASE = { fill: '#FFFDF4', stroke: '#1a1a1a', sw: 0.6 }
  const UPPER = { fill: '#FFFFFF', stroke: '#1a1a1a', sw: 0.9 }
  const APP = { fill: '#E9E7F6', stroke: '#6b6b80', sw: 0.5 }
  const FILL = { fill: '#EDEBE6', stroke: '#1a1a1a', sw: 0.4 }

  // walls (4" thick, outside the room)
  const WALL = { fill: '#B8B8B8', stroke: 'none' }
  const T = 4
  if (data.back || data.left || data.right) shapes.push({ t: 'rect', x: -T, y: 0, w: W + 2 * T, h: T, ...WALL })
  if (data.left) shapes.push({ t: 'rect', x: -T, y: -(data.left.len + data.left.off), w: T, h: data.left.len + data.left.off, ...WALL })
  if (data.right) shapes.push({ t: 'rect', x: W, y: -(data.right.len + data.right.off), w: T, h: data.right.len + data.right.off, ...WALL })
  if (data.front) shapes.push({ t: 'rect', x: -T, y: -roomDepth - T, w: W + 2 * T, h: T, ...WALL })

  const fillerTags = []
  for (const k of slots) {
    const { base, upper } = data[k]
    // bases first, uppers on top at the wall
    for (const b of base) {
      if (b.cat === 'gap') continue
      const style = b.cat === 'appliance' ? APP : b.cat === 'cabinet' ? BASE : FILL
      box(k, b.u, b.u + b.w, 0, b.d, style)
    }
    for (const t of upper) {
      if (t.cat === 'gap') continue
      box(k, t.u, t.u + t.w, 0, t.d, t.cat === 'cabinet' ? UPPER : FILL)
    }
    // labels: upper in the wall strip, base in the front strip
    for (const b of base) {
      if (b.cat === 'gap' || b.w < 6) { if (b.cat !== 'gap' && b.cat !== 'cabinet') fillerTags.push({ k, u: b.u + b.w / 2, s: b.sku, row: 'base' }); continue }
      const covered = upper.some(t => t.cat === 'cabinet' && t.d >= b.d - 1 && t.u < b.u + b.w - 1 && t.u + t.w > b.u + 1)
      const hasUpper = upper.some(t => t.cat !== 'gap' && t.u < b.u + b.w - 1 && t.u + t.w > b.u + 1)
      if (covered) continue
      const v = hasUpper ? 12 + (b.d - 12) / 2 : b.d / 2
      label(k, b.u + b.w / 2, v, b.sku, b.w >= 24 ? 'mid' : 'small', b.cat === 'appliance' ? '#55557a' : '#1d2a8a', b.w - 1.5)
    }
    for (const t of upper) {
      if (t.cat === 'gap') continue
      if (t.w < 6) { fillerTags.push({ k, u: t.u + t.w / 2, s: t.sku, row: 'upper' }); continue }
      label(k, t.u + t.w / 2, Math.min(t.d, 12) / 2, t.sku, t.w >= 24 ? 'mid' : 'small', '#1d2a8a', t.w - 1.5)
    }
  }

  // island
  if (plan.island && Number(plan.island.w) > 0 && Number(plan.island.d) > 0) {
    const iw = Number(plan.island.w), id = Number(plan.island.d), aisle = Number(plan.island.aisle) || 42
    const backDepth = data.back ? Math.max(24, ...data.back.base.map(b => b.d)) : 0
    const x0 = (W - iw) / 2, yTop = -(backDepth + aisle)
    shapes.push({ t: 'rect', x: x0, y: yTop - id, w: iw, h: id, fill: '#E3EEE5', stroke: '#1a1a1a', sw: 0.8 })
    shapes.push({ t: 'text', x: x0 + iw / 2, y: yTop - id / 2, s: `ISLAND ${fmtIn(iw)} x ${fmtIn(id)}`, size: 'mid', color: '#1a1a1a', fitW: iw - 4 })
    line(x0 + iw + 6, -backDepth, x0 + iw + 6, yTop, { stroke: '#B22222', sw: 0.4, dash: [2, 1.5] })
    shapes.push({ t: 'text', x: x0 + iw + 8, y: yTop + aisle / 2, s: `${fmtIn(aisle)} aisle (verify)`, size: 'small', color: '#B22222', anchor: 'start' })
  }

  // dimension strings outside each wall: base row, upper row, overall
  const DIM = '#1d2a8a'
  const tidy = (list, L) => {
    const solid = list.filter(s => s.cat !== 'gap').sort((a, b) => a.u - b.u)
    const out = []; let cur = 0
    for (const s of solid) {
      if (s.u < cur - 0.01) continue
      if (s.u > cur + 0.01) out.push({ u: cur, w: s.u - cur })
      out.push(s); cur = s.u + s.w
    }
    if (L > cur + 0.01) out.push({ u: cur, w: L - cur })
    return out
  }
  const dimRow = (k, list, dist, color = DIM) => {
    if (!list.length) return
    const p = (u) => map(k, u, -dist)
    const [ax, ay] = p(list[0].u), [bx, by] = p(list[list.length - 1].u + list[list.length - 1].w)
    line(ax, ay, bx, by, { stroke: color, sw: 0.35 })
    for (const s of [...list, { u: list[list.length - 1].u + list[list.length - 1].w, w: 0 }]) {
      const [tx, ty] = p(s.u), [tx2, ty2] = map(k, s.u, -dist + 1.5), [tx3, ty3] = map(k, s.u, -dist - 1.5)
      line(tx2, ty2, tx3, ty3, { stroke: color, sw: 0.35 })
      void tx; void ty
    }
    for (const s of list) {
      if (s.w < 0.5) continue
      const [cx, cy] = map(k, s.u + s.w / 2, -dist - 2.4 * ts)
      shapes.push({ t: 'text', x: cx, y: cy, s: fmtIn(s.w), size: 'tiny', color, fitW: Math.max(s.w + 2, 5), ...(k === 'left' || k === 'right' ? { rotate: 90 } : {}) })
    }
  }
  // key-plan mode (on elevation pages): highlight one wall, skip the dimension strings
  if (opts.highlight) {
    for (const k of slots) {
      if (walls[k].elevId !== opts.highlight) continue
      const dmax = Math.max(24, ...data[k].base.map(b => b.d), ...data[k].upper.map(t => t.d))
      const a = map(k, 0, -2), b = map(k, data[k].len, dmax + 2)
      shapes.push({ t: 'rect', x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(b[0] - a[0]), h: Math.abs(b[1] - a[1]), fill: 'none', stroke: '#B22222', sw: 2.2 })
      const [tx, ty] = map(k, data[k].len / 2, dmax + 9 * ts)
      shapes.push({ t: 'text', x: tx, y: ty, s: 'THIS ELEVATION', size: 'mid', color: '#B22222', ...(k === 'left' || k === 'right' ? { rotate: 90 } : {}) })
    }
  }
  if (opts.compact) {
    return {
      shapes, textScale: ts, width: W,
      bounds: { x0: -10, x1: W + 10, y0: -(Math.max(roomDepth, plan.island ? (24 + (Number(plan.island.aisle) || 42) + (Number(plan.island.d) || 0)) : 0, 48)) - 8, y1: 10 },
      walls: slots.map(k => ({ wall: k, label: data[k].e.label, len: data[k].len, elevId: walls[k].elevId })),
    }
  }

  for (const k of slots) {
    const { base, upper, len } = data[k]
    const step = 7 * ts
    dimRow(k, tidy(base, len), T + step)
    if (upper.some(t => t.cat !== 'gap')) dimRow(k, tidy(upper, len), T + 2 * step)
    dimRow(k, [{ u: 0, w: len }], T + 3 * step, '#B22222')
  }
  // filler / panel tags just inside the room at the front of the run
  for (const f of fillerTags) {
    const d = data[f.k].base.find(b => b.u <= f.u && b.u + b.w >= f.u)?.d || 24
    const [x, y] = map(f.k, f.u, (f.row === 'upper' ? 12 : d) + 3.5 * ts)
    shapes.push({ t: 'text', x, y, s: f.sku, size: 'tiny', color: '#444', ...(f.k === 'left' || f.k === 'right' ? { rotate: 90 } : {}) })
  }

  const pad = T + 3 * 7 * ts + 6 * ts
  const yBottom = data.front ? -roomDepth - pad : -(Math.max(roomDepth, plan.island ? (24 + (Number(plan.island.aisle) || 42) + (Number(plan.island.d) || 0)) : 0, 30)) - 10
  return {
    shapes,
    textScale: ts,
    bounds: { x0: data.left ? -pad : -10, x1: W + (data.right ? pad : 10), y0: yBottom, y1: pad },
    width: W,
    walls: slots.map(k => ({ wall: k, label: data[k].e.label, len: data[k].len, cabinets: data[k].base.filter(b => b.cat === 'cabinet').length + data[k].upper.filter(t => t.cat === 'cabinet').length })),
  }
}

// best guess of which elevation goes on which wall for a unit type
export function guessPlan(typeElevations, room = 'kitchen') {
  const k = typeElevations.filter(e => elevationRoom(e) === room && (e.runs || []).length)
  const byLen = [...k].sort((a, b) => runLen(positioned(b.runs, 'base')) - runLen(positioned(a.runs, 'base')))
  if (!k.length) return { room, walls: {}, island: null }
  if (k.length === 1) return { room, walls: { back: { elevId: k[0].id, offset: 0 } }, island: null }
  if (k.length === 2) return { room, walls: { back: { elevId: byLen[0].id, offset: 0 }, left: { elevId: byLen[1].id, offset: 0 } }, island: null }
  // U: longest on the back, the other two in reading order on left / right
  const rest = k.filter(e => e.id !== byLen[0].id)
  return { room, walls: { left: { elevId: rest[0].id, offset: 0 }, back: { elevId: byLen[0].id, offset: 0 }, right: { elevId: rest[1].id, offset: 0 } }, island: null }
}
