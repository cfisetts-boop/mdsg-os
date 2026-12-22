// ── lib/ctLayout.js ──────────────────────────────────────────────────────────
// Countertop layout model: turns a unit type's countertop runs into named pieces
// (K1, K2… perimeter, I1 island, V1 vanity, O1 other) with real inch sizes,
// L-returns, range/appliance openings, sink cutouts and 4" splash, plus the SF
// math used on the layout PDF.
//
// Run fields (all optional except lf):
//   lf            main length in FEET (existing field)
//   depth_in      depth in inches
//   kind          'perimeter' | 'island' | 'other'   (kitchen runs; auto-guessed if blank)
//   return_in     L-return overall length in inches (measured to the outside corner)
//   return_side   'right' | 'left'
//   opening_in    appliance opening AFTER this piece, inches (e.g. 30)
//   opening_label e.g. 'RANGE'
//   sinks         number of sink cutouts on this piece (falls back to has_sink ? 1 : 0)
//   splash        vanity 4" back splash (default true for vanities)
//   note          short note printed under the piece

export const KITCHEN_DEPTH = 25.5
export const VANITY_DEPTH = 22.5
export const SPLASH_H = 4

const num = v => (String(v).toUpperCase() === 'VERIFY' ? 0 : Number(v) || 0)

export function runKind(run) {
  if (run.kind) return run.kind
  const l = String(run.label || '')
  if (/island|peninsula/i.test(l)) return 'island'
  if (/laundry|desk|bar|util|other|window|sill/i.test(l)) return 'other'
  if (num(run.depth_in) >= 34) return 'island'
  return 'perimeter'
}

export function runSinks(run) {
  if (run.sinks !== undefined && run.sinks !== null && run.sinks !== '') return Math.max(0, Number(run.sinks) || 0)
  return run.has_sink ? 1 : 0
}

// area of one run in square inches (main leg + L-return beyond the corner)
export function runAreaIn(run, defDepth) {
  const d = num(run.depth_in) || defDepth
  const main = num(run.lf) * 12 * d
  const ret = Math.max(0, num(run.return_in) - d) * d
  return main + ret
}

// front-edge length in feet (main + return beyond the corner)
export function runLF(run, defDepth) {
  const d = num(run.depth_in) || defDepth
  return num(run.lf) + Math.max(0, num(run.return_in) - d) / 12
}

export function unitLayout(ut, opts = {}) {
  const kitchenSplash = !!opts.kitchenSplash
  const kRuns = ut.kitchen?.runs || []
  const vRuns = ut.vanity?.runs || []
  const perimeter = [], islands = [], others = [], vanities = []
  let verify = false

  kRuns.forEach(r => {
    if (String(r.lf).toUpperCase() === 'VERIFY') verify = true
    const kind = runKind(r)
    const d = num(r.depth_in) || (kind === 'island' ? 42 : KITCHEN_DEPTH)
    const p = {
      w: num(r.lf) * 12, d, label: r.label || '', sinks: runSinks(r), note: r.note || '',
      ret: num(r.return_in) > d ? num(r.return_in) : 0, retSide: r.return_side === 'left' ? 'left' : 'right',
      opening: num(r.opening_in) > 0 ? { w: num(r.opening_in), label: r.opening_label || 'RANGE' } : null,
      splash: kind === 'perimeter' && kitchenSplash,
    }
    if (kind === 'island') islands.push(p)
    else if (kind === 'other') others.push(p)
    else perimeter.push(p)
  })
  vRuns.forEach(r => {
    if (String(r.lf).toUpperCase() === 'VERIFY') verify = true
    const d = num(r.depth_in) || VANITY_DEPTH
    vanities.push({ w: num(r.lf) * 12, d, label: r.label || 'Vanity', sinks: runSinks(r), note: r.note || '', splash: r.splash !== false, ret: 0, opening: null })
  })
  // drop empty pieces (0" length) so they don't draw as slivers
  for (const arr of [perimeter, islands, others, vanities]) for (let i = arr.length - 1; i >= 0; i--) if (!(arr[i].w > 0)) arr.splice(i, 1)
  perimeter.forEach((p, i) => { p.id = 'K' + (i + 1) })
  islands.forEach((p, i) => { p.id = 'I' + (i + 1) })
  others.forEach((p, i) => { p.id = 'O' + (i + 1) })
  vanities.forEach((p, i) => { p.id = 'V' + (i + 1) })

  const areaOf = p => p.w * p.d + (p.ret ? (p.ret - p.d) * p.d : 0)
  const splashOf = p => (p.splash ? (p.w + (p.ret ? p.ret - p.d : 0)) * SPLASH_H : 0)
  const sq = v => v / 144
  const perimSF = sq(perimeter.reduce((t, p) => t + areaOf(p), 0))
  const islandSF = sq(islands.reduce((t, p) => t + areaOf(p), 0))
  const otherSF = sq(others.reduce((t, p) => t + areaOf(p), 0))
  const vanitySF = sq(vanities.reduce((t, p) => t + areaOf(p), 0))
  const splashSF = sq([...perimeter, ...vanities].reduce((t, p) => t + splashOf(p), 0))
  const sideSF = (ut.kitchen?.side_splashes || []).reduce((t, s) => t + ((num(s.depth_in) || KITCHEN_DEPTH) * (num(s.height_in) || SPLASH_H)) / 144, 0)
  return {
    perimeter, islands, others, vanities, verify,
    sf: {
      kitchen: perimSF + otherSF, island: islandSF, vanity: vanitySF, splash: splashSF + sideSF,
      total: perimSF + otherSF + islandSF + vanitySF + splashSF + sideSF,
    },
    sinks: {
      kitchen: [...perimeter, ...islands, ...others].reduce((t, p) => t + p.sinks, 0),
      vanity: vanities.reduce((t, p) => t + p.sinks, 0),
    },
  }
}

export function projectLayout(unitTypes, opts = {}) {
  const rows = (unitTypes || []).map(ut => {
    const L = unitLayout(ut, opts)
    const qty = Number(ut.unit_quantity) || 0
    return { name: ut.unit_type_name, qty, sheet: ut.sheet || '', L,
      total: L.sf.total * qty, kSinks: L.sinks.kitchen * qty, vSinks: L.sinks.vanity * qty }
  })
  const sum = f => rows.reduce((t, r) => t + f(r), 0)
  return {
    rows,
    units: sum(r => r.qty),
    kitchen: sum(r => r.L.sf.kitchen * r.qty), island: sum(r => r.L.sf.island * r.qty),
    vanity: sum(r => r.L.sf.vanity * r.qty), splash: sum(r => r.L.sf.splash * r.qty),
    total: sum(r => r.total), kSinks: sum(r => r.kSinks), vSinks: sum(r => r.vSinks),
  }
}

export function fmtIn(v) {
  const n = Math.round(Number(v) * 8) / 8
  const whole = Math.floor(n + 1e-9), frac = n - whole
  if (frac < 1e-6) return `${whole}"`
  let num8 = Math.round(frac * 8), den = 8
  while (num8 % 2 === 0) { num8 /= 2; den /= 2 }
  return whole ? `${whole} ${num8}/${den}"` : `${num8}/${den}"`
}
