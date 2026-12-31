// ── lib/elevationLayout.js ───────────────────────────────────────────────────
// Turns an elevation's left-to-right runs into a clean, to-scale drawing
// (Leedo-style): cabinets with door/drawer lines and SKU labels, appliances,
// fillers, dimension strings and an AFF height ladder.
//
// Output is plain shapes in INCHES (x from left wall, y up from finished floor)
// so the same drawing renders as SVG on screen and as vector art in the PDF.
//
// run item: { sku, width, category: cabinet|filler|trim|appliance|gap, height?, top_aff?, bottom_aff? }

const BASE_H = 34.5
const TOE = 4
const WALL_TOP = 96

const up = s => String(s || '').toUpperCase().replace(/\s+/g, '')

// ── what a SKU looks like ────────────────────────────────────────────────────
export function skuShape(sku) {
  const s = up(sku)
  let m
  // talls / utility / pantry: UC1596X24, P1884X24, T1884, LT1884
  if ((m = s.match(/^(UC|P|PT|T|LT|LC|UT|OC)(\d{2})(\d{2,3})/))) return { kind: 'tall', w: +m[2], h: +m[3] }
  // wall: W3042, W3624X24, WBC..., WO..., WDC...
  if ((m = s.match(/^W(?:BC|O|DC|BL|HL)?(\d{2})(\d{2})/))) return { kind: 'wall', w: +m[1], h: +m[2] }
  if ((m = s.match(/^W(\d{2})$/))) return { kind: 'wall', w: +m[1], h: 30 }
  // vanity: VSB24H, VDB15H-3, VB30, VDB15-3 (H = 34-1/2" tall, otherwise 31-1/2")
  if ((m = s.match(/^V(SB|DB|B|SD)(\d{2})(H)?(?:-(\d))?/))) {
    const h = m[3] || /^V\w+\d{2}H/.test(s) ? 34.5 : 31.5
    return { kind: m[1] === 'DB' ? 'drawers' : m[1] === 'SB' ? 'sink' : 'base', w: +m[2], h, drawers: m[4] ? +m[4] : m[1] === 'DB' ? 3 : 0, vanity: true }
  }
  // plain vanity sink base by width + depth: V3021, V2418H, UFASV3021, ADAV3621 (one sink, doors)
  if ((m = s.match(/^(?:UFAS|ADA|HC)?V(\d{2})(\d{2})(H)?/))) return { kind: 'sink', w: +m[1], h: m[3] ? 34.5 : 31.5, depth: +m[2], vanity: true }
  // drawer base DB18-3, 3DB18
  if ((m = s.match(/^DB(\d{2})(?:-(\d))?/))) return { kind: 'drawers', w: +m[1], h: BASE_H, drawers: m[2] ? +m[2] : 3 }
  if ((m = s.match(/^(\d)DB(\d{2})/))) return { kind: 'drawers', w: +m[2], h: BASE_H, drawers: +m[1] }
  // sink bases SB33, ACSB42, UFASSB36, HCSB36
  if ((m = s.match(/^(?:[A-Z]*?)SB(\d{2})/))) return { kind: 'sink', w: +m[1], h: s.includes('-32.5') ? 32.5 : BASE_H }
  // microwave base, blind base, base
  if ((m = s.match(/^BMC(\d{2})/))) return { kind: 'micro_base', w: +m[1], h: BASE_H }
  if ((m = s.match(/^(?:BB|BBC|LS|LSB|EB|HCB|HCDB|B)(\d{2})/))) return { kind: 'base', w: +m[1], h: s.includes('-32.5') ? 32.5 : BASE_H }
  return null
}

function fillerWidth(sku) {
  const s = up(sku)
  let m
  if ((m = s.match(/^(?:BRP|TRP|REP|BEP)(\d+(?:\.\d+)?)/))) return +m[1]
  if ((m = s.match(/^(?:WF|TF|BF|F)(\d)(\d{2})?/))) return +m[1]
  return 3
}

const APPL = [
  [/FRIDGE|REF|FRG/, 'fridge'], [/RANGE|RNG|STOVE|COOK/, 'range'], [/DW|DISH/, 'dw'],
  [/OTR|OVER-?RANGE|MIC|MICRO/, 'micro'], [/HOOD|VENT/, 'hood'], [/WASH|DRY|W\/D/, 'laundry'],
]
function applianceKind(sku) {
  const s = up(sku)
  for (const [re, k] of APPL) if (re.test(s)) return k
  return 'other'
}

export function fmtIn(v) {
  const n = Math.round(v * 16) / 16
  const whole = Math.floor(n + 1e-9), frac = n - whole
  if (frac < 1e-6) return `${whole}"`
  const num = Math.round(frac * 16); let d = 16, nn = num
  while (nn % 2 === 0) { nn /= 2; d /= 2 }
  return whole ? `${whole} ${nn}/${d}"` : `${nn}/${d}"`
}

// ── layout ───────────────────────────────────────────────────────────────────
export function layoutElevation(runs) {
  const shapes = []
  const rect = (x, y, w, h, o = {}) => shapes.push({ t: 'rect', x, y, w, h, ...o })
  const line = (x1, y1, x2, y2, o = {}) => shapes.push({ t: 'line', x1, y1, x2, y2, ...o })
  const text = (x, y, s, o = {}) => shapes.push({ t: 'text', x, y, s, ...o })
  const CAB = { fill: '#FFFDF4', stroke: '#1a1a1a', sw: 0.6 }
  const APP = { fill: '#E9E7F6', stroke: '#6b6b80', sw: 0.4 }
  const DOOR = { stroke: '#1a1a1a', sw: 0.35 }
  const PULL = { stroke: '#1a1a1a', sw: 0.9 }

  const runList = (runs || []).filter(r => (r.left_to_right || []).length)
  const baseRuns = runList.filter(r => r.level !== 'wall')
  const wallRuns = runList.filter(r => r.level === 'wall')
  const segs = { base: [], wall: [] }
  const heights = new Set()
  let maxX = 0, maxY = BASE_H

  function placeRun(run, isWall) {
    let x = 0
    let prev = null            // last wall cabinet placed (for a microwave / hood hung under it)
    for (const it of run.left_to_right) {
      const sku = up(it.sku)
      const cat = it.category || 'cabinet'
      const shape = cat === 'cabinet' ? skuShape(sku) : null
      let w = Number(it.width) || shape?.w || (cat === 'filler' || cat === 'trim' ? fillerWidth(sku) : cat === 'appliance' ? 30 : 0)
      if (!(w > 0)) continue
      // An over-range microwave or hood hangs UNDER the wall cabinet before it and takes no extra width.
      const ak = cat === 'appliance' ? applianceKind(sku) : null
      const stacked = isWall && (ak === 'micro' || ak === 'hood') && it.stacked !== false && prev && (it.stacked || Math.abs(prev.w - w) <= 1.5)
      if (stacked) {
        const h = ak === 'hood' ? 10 : (Number(it.height) || 16)
        const y0 = prev.bottom - h
        rect(prev.x, y0, prev.w, h, APP)
        if (ak === 'micro') rect(prev.x + 3, y0 + 2.5, prev.w * 0.62, h - 5, { fill: 'none', stroke: '#6b6b80', sw: 0.35 })
        text(prev.x + prev.w / 2, y0 + h / 2, ak === 'micro' ? 'OTR MICRO' : 'HOOD', { size: 'small', color: '#55557a', fitW: prev.w - 2, bg: '#E9E7F6' })
        heights.add(y0)
        prev = null
        continue
      }
      const seg = { x, w, sku, cat }

      if (cat === 'gap') { /* open wall / space */ }
      else if (cat === 'appliance') {
        const k = applianceKind(sku)
        let y0 = 0, h = BASE_H
        if (k === 'fridge') h = Number(it.height) || 70
        else if (k === 'range') h = 36
        else if (k === 'micro') { h = Number(it.height) || 16; y0 = isWall ? (Number(it.bottom_aff) || 66) : BASE_H + 1.5 }
        else if (k === 'hood') { h = 10; y0 = 66 }
        else if (k === 'laundry') h = 38
        const drawIt = !(isWall && k !== 'micro' && k !== 'hood')   // fridge/range/DW listed in a wall run = spacing only
        if (drawIt) {
        rect(x, y0, w, h, APP)
        if (k === 'fridge') { line(x + w / 2, y0 + 30, x + w / 2, y0 + h - 2, DOOR); line(x + 2, y0 + 26, x + w - 2, y0 + 26, DOOR) }
        if (k === 'range') { rect(x + 3, 4, w - 6, 20, { fill: 'none', stroke: '#6b6b80', sw: 0.35 }); for (let i = 0; i < 4; i++) shapes.push({ t: 'circle', cx: x + w * (0.2 + i * 0.2), cy: 32, r: 1.2, stroke: '#6b6b80', sw: 0.35 }) }
        if (k === 'dw') { line(x + 2, h - 5, x + w - 2, h - 5, DOOR); line(x + 4, h - 3, x + w - 4, h - 3, PULL) }
        if (k === 'micro') rect(x + 3, y0 + 2.5, w * 0.62, h - 5, { fill: 'none', stroke: '#6b6b80', sw: 0.35 })
        text(x + w / 2, y0 + h / 2, sku, { size: 'small', color: '#55557a', fitW: w - 2, bg: '#E9E7F6' })
        maxY = Math.max(maxY, y0 + h)
        }
      }
      else if (cat === 'filler' || cat === 'trim') {
        if (/^(CROWN|MOLD|LR|SCM|SCRIBE|TK)/.test(sku)) { x += 0; continue }   // linear trim: not drawn as a bay
        const h = isWall ? 42 : BASE_H
        const y0 = isWall ? (Number(it.bottom_aff) || WALL_TOP - h) : 0
        rect(x, y0, w, h, { fill: '#EDEBE6', stroke: '#1a1a1a', sw: 0.4 })
        seg.label = sku
      }
      else {
        const sh = shape || { kind: isWall ? 'wall' : 'base', w, h: isWall ? 30 : BASE_H }
        const kind = isWall && sh.kind === 'base' ? 'wall' : sh.kind
        let h = Number(it.height) || sh.h
        let y0 = 0
        if (kind === 'wall') {
          const top = Number(it.top_aff) || (it.bottom_aff ? Number(it.bottom_aff) + h : WALL_TOP)
          y0 = top - h
        }
        rect(x, y0, w, h, CAB)
        drawFaces(kind, x, y0, w, h, sh)
        text(x + w / 2, y0 + (kind === 'tall' ? h * 0.62 : kind === 'wall' ? h * 0.5 : TOE + (h - TOE - 6) * 0.45), sku, { size: w >= 24 ? 'big' : 'mid', color: '#1d2a8a', fitW: w - 1.5, bg: '#FFFDF4' })
        heights.add(y0 + h); if (y0 > 0) heights.add(y0)
        maxY = Math.max(maxY, y0 + h)
        if (isWall && kind === 'wall') prev = { x, w, bottom: y0 }
      }
      if (!(cat === 'cabinet' && isWall)) prev = null
      segs[isWall ? 'wall' : 'base'].push(seg)
      x += w
      maxX = Math.max(maxX, x)
    }
  }

  function drawFaces(kind, x, y0, w, h, sh) {
    const doors = w >= 24 ? 2 : 1
    const pullV = (px, py) => line(px, py, px, py + 3, PULL)
    const pullH = (px, py) => line(px - 1.5, py, px + 1.5, py, PULL)
    if (kind === 'wall') {
      for (let i = 1; i < doors; i++) line(x + (w * i) / doors, y0 + 0.5, x + (w * i) / doors, y0 + h - 0.5, DOOR)
      if (doors === 2) { pullV(x + w / 2 - 1.2, y0 + 1.5); pullV(x + w / 2 + 1.2, y0 + 1.5) } else pullV(x + w - 2, y0 + 1.5)
      return
    }
    if (kind === 'tall') {
      const split = Math.min(h - 12, Math.max(24, h * 0.48))
      line(x + 0.5, y0 + split, x + w - 0.5, y0 + split, DOOR)
      for (let i = 1; i < doors; i++) line(x + (w * i) / doors, y0 + TOE, x + (w * i) / doors, y0 + h - 0.5, DOOR)
      line(x, y0 + TOE, x + w, y0 + TOE, DOOR)
      pullV(x + w - 2, y0 + split + 1.5); pullV(x + w - 2, y0 + split - 4.5)
      return
    }
    // base family
    line(x, y0 + TOE, x + w, y0 + TOE, DOOR)
    shapes.push({ t: 'rect', x: x + 0.01, y: y0, w: w - 0.02, h: TOE, fill: '#D9D6CF', stroke: 'none' })
    const top = y0 + h
    if (kind === 'drawers') {
      const n = Math.max(1, sh.drawers || 3)
      const avail = h - TOE
      const first = n >= 3 ? 6 : avail / n
      const rest = n > 1 ? (avail - first) / (n - 1) : 0
      let yy = top - first
      line(x + 0.5, yy, x + w - 0.5, yy, DOOR); pullH(x + w / 2, top - first / 2)
      for (let i = 1; i < n; i++) { const yn = yy - rest; if (i < n - 1) line(x + 0.5, yn, x + w - 0.5, yn, DOOR); pullH(x + w / 2, yy - 2); yy = yn }
      return
    }
    // top drawer / false front band
    line(x + 0.5, top - 6, x + w - 0.5, top - 6, DOOR)
    if (kind !== 'sink') pullH(x + w / 2, top - 3)
    for (let i = 1; i < doors; i++) line(x + (w * i) / doors, y0 + TOE + 0.5, x + (w * i) / doors, top - 6, DOOR)
    if (doors === 2) { pullV(x + w / 2 - 1.2, top - 11); pullV(x + w / 2 + 1.2, top - 11) } else pullV(x + w - 2, top - 11)
  }

  baseRuns.forEach(r => placeRun(r, false))
  wallRuns.forEach(r => placeRun(r, true))
  if (!maxX) return null
  const ts = Math.min(2.2, Math.max(1, maxX / 100))

  // floor line
  line(-6, 0, maxX + 6, 0, { stroke: '#555', sw: 0.5, dash: [3, 2] })
  text(0, -3.5 * ts, 'FINISHED FLOOR (0" AFF)', { size: 'tiny', color: '#666', anchor: 'start' })

  // dimension strings: wall run above, base run below
  const dimRow = (list, y, tickUp) => {
    if (!list.length) return
    line(list[0].x, y, list[list.length - 1].x + list[list.length - 1].w, y, { stroke: '#1d2a8a', sw: 0.35 })
    list.forEach(s => {
      line(s.x, y - 1.2, s.x, y + 1.2, { stroke: '#1d2a8a', sw: 0.35 })
      text(s.x + s.w / 2, y + (tickUp ? 2.2 : -3.4) * ts, fmtIn(s.w), { size: 'tiny', color: '#1d2a8a', fitW: s.w + 2 })
    })
    const l = list[list.length - 1]
    line(l.x + l.w, y - 1.2, l.x + l.w, y + 1.2, { stroke: '#1d2a8a', sw: 0.35 })
  }
  const topY = maxY + 4 * ts
  // clean dimension string: real items in x order, open space filled in as plain gaps
  const tidy = list => {
    const solid = list.filter(s => s.cat !== 'gap').sort((a, b) => a.x - b.x)
    const out = []; let cur = 0
    for (const s of solid) {
      if (s.x < cur - 0.01) continue                       // overlapping duplicate from a second run
      if (s.x > cur + 0.01) out.push({ x: cur, w: s.x - cur, cat: 'gap' })
      out.push(s); cur = s.x + s.w
    }
    if (maxX > cur + 0.01) out.push({ x: cur, w: maxX - cur, cat: 'gap' })
    return out
  }
  const wallDims = tidy(segs.wall), baseDims = tidy(segs.base)
  dimRow(segs.wall.some(s => s.cat !== 'gap') ? wallDims : baseDims, topY, true)
  dimRow(baseDims, -9 * ts, false)
  // overall run
  line(0, topY + 9 * ts, maxX, topY + 9 * ts, { stroke: '#B22222', sw: 0.45 })
  text(maxX / 2, topY + 11 * ts, `${fmtIn(maxX)} RUN`, { size: 'small', color: '#B22222' })

  // AFF ladder on the right
  const ladder = [...heights].filter(v => v > 0.5).sort((a, b) => a - b)
  ladder.forEach((v, i) => {
    const lx = maxX + 8 + i * 5 * Math.min(2.2, Math.max(1, maxX / 100))
    line(maxX + 2, v, lx, v, { stroke: '#1d2a8a', sw: 0.25 })
    line(lx, 0, lx, v, { stroke: '#1d2a8a', sw: 0.35 })
    text(lx - 0.8, v / 2, `${fmtIn(v)} AFF`, { size: 'tiny', color: '#1d2a8a', rotate: 90 })
  })
  const ladderW = ladder.length ? 8 + ladder.length * 5 * Math.min(2.2, Math.max(1, maxX / 100)) : 4

  return {
    shapes,
    textScale: Math.min(2.2, Math.max(1, maxX / 100)),   // keep labels readable on long runs
    bounds: { x0: -8, y0: -14 * ts, x1: maxX + ladderW + 2, y1: topY + 14 * ts },
    width: maxX,
    height: maxY,
  }
}

// cabinets drawn vs. cabinets on the schedule (warn if the drawing is stale)
export function runsCabinetCount(runs) {
  const m = new Map()
  for (const r of runs || []) for (const it of r.left_to_right || []) {
    if ((it.category || 'cabinet') !== 'cabinet') continue
    const k = up(it.sku); m.set(k, (m.get(k) || 0) + 1)
  }
  return m
}

// Wall run and base run should be about the same length. If not, an item is
// probably listed out of place (e.g. a microwave given its own width).
export function runsMismatch(runs) {
  const len = level => {
    let t = 0, prevW = null
    for (const r of (runs || []).filter(r => (r.level === 'wall') === (level === 'wall'))) {
      let s = 0
      for (const it of r.left_to_right || []) {
        const cat = it.category || 'cabinet'
        const w = Number(it.width) || skuShape(it.sku)?.w || 0
        const k = cat === 'appliance' ? applianceKind(it.sku) : null
        if (level === 'wall' && (k === 'micro' || k === 'hood') && prevW && Math.abs(prevW - w) <= 1.5) { prevW = null; continue }
        prevW = cat === 'cabinet' ? w : null
        s += w
      }
      t = Math.max(t, s)
    }
    return t
  }
  const wall = len('wall'), base = len('base')
  return wall && base && Math.abs(wall - base) > 6 ? { wall, base } : null
}
