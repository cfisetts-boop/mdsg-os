// ── lib/portalCount.js ───────────────────────────────────────────────────────
// Agent Portal roll-up math. Pure functions (no React, no network) so the
// count is the same everywhere: screen, Save to Job, CSV and submittal PDF.
//
//   cabinets per unit type = Σ (cabinet SKUs on every elevation assigned to it)
//   total cabinets         = Σ (cabinets per unit type × unit quantity)

import { APPLIANCE_RE, FILLER_RE } from './skuRules'

export function normName(n) {
  return String(n || '').toUpperCase().replace(/\s+/g, ' ').trim()
}

export function isCabinetItem(it) {
  const sku = String(it?.sku || '').trim()
  if (!sku) return false
  if (APPLIANCE_RE.test(sku) || FILLER_RE.test(sku)) return false
  return (it.category || 'cabinet') === 'cabinet'
}

export function hingeFromSku(sku) {
  const u = String(sku || '').toUpperCase().trim()
  if (/^(F\d|WF|TF|BF|TK|SCM|BEP|REP)/.test(u)) return ''
  if (/L$/.test(u)) return 'L'
  if (/R$/.test(u)) return 'R'
  return ''
}

// Mirrored / reverse names that share an elevation with the base type
export function relatedTypeNames(shown, matrixNames) {
  const s = normName(shown)
  if (!s) return []
  return matrixNames.filter(m => {
    const n = normName(m)
    if (n === s) return true
    const rest = n.startsWith(s) ? n.slice(s.length).trim() : null
    return rest !== null && /^[-\s(]*(R|REV|REVERSE|MIRROR|MIRRORED)\)?$/.test(rest)
  })
}

export function computeCounts(session) {
  const matrix = session?.matrix || []
  const elevations = session?.elevations || []
  const matrixSet = new Set(matrix.map(m => normName(m.name)))

  const rows = matrix.map(m => {
    const key = normName(m.name)
    const els = elevations.filter(e => (e.applies_to || []).some(a => normName(a) === key))
    const skuMap = new Map()
    for (const e of els) {
      for (const it of e.items || []) {
        const sku = String(it.sku || '').toUpperCase().trim()
        if (!sku || !(Number(it.qty) > 0)) continue
        const cur = skuMap.get(sku) || { sku, qty: 0, desc: it.desc || '', category: isCabinetItem(it) ? 'cabinet' : (it.category === 'trim' ? 'trim' : 'filler') }
        cur.qty += Number(it.qty) || 0
        skuMap.set(sku, cur)
      }
    }
    const skus = [...skuMap.values()].sort((a, b) =>
      (a.category === 'cabinet' ? 0 : 1) - (b.category === 'cabinet' ? 0 : 1) || a.sku.localeCompare(b.sku))
    const cabsPerUnit = skus.filter(s => s.category === 'cabinet').reduce((t, s) => t + s.qty, 0)
    const fillersPerUnit = skus.filter(s => s.category !== 'cabinet').reduce((t, s) => t + s.qty, 0)
    const qty = Number(m.qty) || 0
    return {
      name: m.name, qty, is_amenity: !!m.is_amenity,
      elevations: els.map(e => ({ id: e.id, label: e.label })),
      skus, cabsPerUnit, fillersPerUnit,
      totalCabs: cabsPerUnit * qty,
      totalFillers: fillersPerUnit * qty,
    }
  })

  // Project-wide SKU roll-up (× unit qty) — what goes to the manufacturer for pricing
  const roll = new Map()
  for (const r of rows) {
    for (const s of r.skus) {
      const cur = roll.get(s.sku) || { sku: s.sku, qty: 0, desc: s.desc, category: s.category }
      cur.qty += s.qty * r.qty
      roll.set(s.sku, cur)
    }
  }

  const unassigned = elevations.filter(e => !(e.applies_to || []).length)
  const orphanTargets = [...new Set(elevations.flatMap(e => (e.applies_to || []).filter(a => !matrixSet.has(normName(a)))))]

  return {
    rows,
    grandUnits: rows.filter(r => !r.is_amenity).reduce((t, r) => t + r.qty, 0),
    grandCabs: rows.reduce((t, r) => t + r.totalCabs, 0),
    grandFillers: rows.reduce((t, r) => t + r.totalFillers, 0),
    skuRollup: [...roll.values()].sort((a, b) =>
      (a.category === 'cabinet' ? 0 : 1) - (b.category === 'cabinet' ? 0 : 1) || b.qty - a.qty || a.sku.localeCompare(b.sku)),
    typesWithoutElevations: rows.filter(r => r.elevations.length === 0).map(r => r.name),
    unassigned,
    orphanTargets,
    unread: elevations.filter(e => !(e.items || []).length),
    unconfirmed: elevations.filter(e => (e.items || []).length && !e.confirmed),
    reviewLines: elevations.reduce((t, e) => t + (e.items || []).filter(i => i.status === 'review').length, 0),
  }
}

// cabinets on ONE elevation (used on submittal pages)
export function elevationTotals(e) {
  const items = e?.items || []
  return {
    cabinets: items.filter(isCabinetItem).reduce((t, i) => t + (Number(i.qty) || 0), 0),
    other: items.filter(i => !isCabinetItem(i)).reduce((t, i) => t + (Number(i.qty) || 0), 0),
  }
}
