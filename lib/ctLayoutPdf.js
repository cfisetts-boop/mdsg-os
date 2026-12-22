// ── lib/ctLayoutPdf.js ───────────────────────────────────────────────────────
// MDSG-branded Countertop Layout PDF (built in the browser with pdf-lib):
//   page 1  – project summary table (SF by type, sinks), material / slab
//             estimate, open items / RFIs
//   page 2+ – one page per unit type: kitchen perimeter (with L-returns and
//             range openings), island, vanities / other tops, all dimensioned

import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib'
import { unitLayout, projectLayout, fmtIn, SPLASH_H } from './ctLayout'

const hex = h => { let v = String(h).replace('#', ''); if (v.length === 3) v = v.split('').map(c => c + c).join(''); return rgb(parseInt(v.slice(0, 2), 16) / 255, parseInt(v.slice(2, 4), 16) / 255, parseInt(v.slice(4, 6), 16) / 255) }
const C = {
  green: hex('#4E7A5A'), sage: hex('#7FA387'), top: hex('#E3EEE5'), splash: hex('#A9C9B1'),
  open: hex('#F2F2F0'), ink: hex('#1A1A1A'), muted: hex('#6B6B6B'), line: hex('#C9CEC9'),
  zebra: hex('#F4F8F5'), total: hex('#DCE9DF'), white: rgb(1, 1, 1), warn: hex('#A32D2D'),
}
const MDSG = { name: 'MDSG Cabinets', line: '23463 E Moraine Pl, Aurora, CO 80016  |  mdsgcabinets.com  |  720-750-2093' }
const PW = 792, PH = 612, M = 40

export function clean(s) {
  return String(s ?? '')
    .replace(/[×✕]/g, 'x').replace(/[—–]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/…/g, '...').replace(/[•·]/g, '-').replace(/≈/g, '~').replace(/[^\x20-\x7E\xA0-\xFF]/g, '')
}
const f1 = v => (Number(v) || 0).toFixed(1)
const f0 = v => Math.round(Number(v) || 0).toLocaleString('en-US')

export async function buildCountertopLayoutPdf({ job = {}, unitTypes = [], config = {}, logo = null }) {
  const doc = await PDFDocument.create()
  doc.setTitle(clean(`${job.name || 'Project'} - Countertop Layout`))
  doc.setProducer('MDSG OS')
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  let logoImg = null
  if (logo) { try { logoImg = await doc.embedPng(logo) } catch { logoImg = null } }

  const opts = { kitchenSplash: !!config.kitchenSplash }
  const P = projectLayout(unitTypes.filter(u => (Number(u.unit_quantity) || 0) > 0 || config.includeZero), opts)
  const rows = P.rows
  const date = config.date || new Date().toLocaleDateString('en-US')
  const spec = clean([config.thickness, config.material, config.color ? `(${config.color})` : '', config.edge ? `| ${config.edge}` : ''].filter(Boolean).join(' '))
  const address = [job.address, [job.city, job.state].filter(Boolean).join(', '), job.zip].filter(Boolean).join(' ')
  const slabSF = (Number(config.slabW) || 0) * (Number(config.slabH) || 0) / 144
  const slabs = slabSF > 0 ? Math.ceil(P.total / (slabSF * (Number(config.yieldPct) || 80) / 100)) : 0
  const pages = []

  // ── drawing helpers ──
  const T = (pg, s, x, y, size = 8, f = font, color = C.ink, o = {}) => {
    const str = clean(s)
    let tx = x
    if (o.center) tx = x - f.widthOfTextAtSize(str, size) / 2
    if (o.right) tx = x - f.widthOfTextAtSize(str, size)
    pg.drawText(str, { x: tx, y, size, font: f, color, ...(o.rotate ? { rotate: degrees(o.rotate) } : {}) })
  }
  const fitText = (s, size, maxW, f = font) => { let t = clean(s); while (t.length > 1 && f.widthOfTextAtSize(t, size) > maxW) t = t.slice(0, -1); return t }
  const poly = (pg, pts, o = {}) => {
    const d = pts.map((p, i) => `${i ? 'L' : 'M'} ${p[0].toFixed(2)} ${(PH - p[1]).toFixed(2)}`).join(' ') + ' Z'
    pg.drawSvgPath(d, { x: 0, y: PH, color: o.fill, borderColor: o.stroke ?? C.ink, borderWidth: o.sw ?? 0.8, borderDashArray: o.dash })
  }
  const arrowH = (pg, x1, x2, y) => {
    pg.drawLine({ start: { x: x1, y }, end: { x: x2, y }, thickness: 0.5, color: C.ink })
    poly(pg, [[x1, y], [x1 + 4, y + 1.6], [x1 + 4, y - 1.6]], { fill: C.ink, sw: 0 })
    poly(pg, [[x2, y], [x2 - 4, y + 1.6], [x2 - 4, y - 1.6]], { fill: C.ink, sw: 0 })
  }
  const arrowV = (pg, x, y1, y2) => {
    pg.drawLine({ start: { x, y: y1 }, end: { x, y: y2 }, thickness: 0.5, color: C.ink })
    const lo = Math.min(y1, y2), hi = Math.max(y1, y2)
    poly(pg, [[x, lo], [x - 1.6, lo + 4], [x + 1.6, lo + 4]], { fill: C.ink, sw: 0 })
    poly(pg, [[x, hi], [x - 1.6, hi - 4], [x + 1.6, hi - 4]], { fill: C.ink, sw: 0 })
  }
  const dimH = (pg, x1, x2, y, label, size = 7) => {
    if (x2 - x1 < 2) return
    arrowH(pg, x1, x2, y)
    const w = font.widthOfTextAtSize(clean(label), size)
    T(pg, label, (x1 + x2) / 2, y + 2.5, w > x2 - x1 ? size - 1.5 : size, font, C.ink, { center: true })
  }
  const dimV = (pg, x, y1, y2, label, size = 7, side = 'left') => {
    if (Math.abs(y2 - y1) < 2) return
    arrowV(pg, x, y1, y2)
    const w = font.widthOfTextAtSize(clean(label), size)
    const tx = side === 'left' ? x - 3 : x + 3 + size
    T(pg, label, tx, (y1 + y2) / 2 - w / 2, size, font, C.ink, { rotate: 90 })
  }
  const sinkOval = (pg, cx, cy, rx, ry, label) => {
    pg.drawEllipse({ x: cx, y: cy, xScale: rx, yScale: ry, color: C.white, borderColor: C.ink, borderWidth: 0.6, borderDashArray: [2, 1.5] })
    if (label) T(pg, label, cx, cy - 2.5, 6.5, font, C.ink, { center: true })
  }

  function footer(pg, title, rightLines, specLine) {
    pg.drawLine({ start: { x: M, y: 122 }, end: { x: PW - M, y: 122 }, thickness: 0.6, color: C.sage })
    let lx = M
    if (logoImg) { pg.drawImage(logoImg, { x: M - 6, y: 50, width: 66, height: 66 }); lx = M + 64 }
    T(pg, MDSG.name, lx, 100, 13, bold, C.green)
    T(pg, MDSG.line, lx, 89, 7, font, C.muted)
    T(pg, fitText(title, 9.5, 330, bold), lx, 74, 9.5, bold)
    T(pg, fitText([address, config.preparedFor ? `For: ${config.preparedFor}` : '', date].filter(Boolean).join('  |  '), 7, 330), lx, 63, 7, font, C.muted)
    if (config.preparedBy) T(pg, `Prepared by ${config.preparedBy}`, lx, 53, 7, font, C.muted)
    const rx = 430
    T(pg, fitText(specLine, 8.5, PW - M - rx, bold), rx, 104, 8.5, bold, C.green)
    rightLines.slice(0, 6).forEach((l, i) => T(pg, fitText(l, 6.8, PW - M - rx), rx, 92 - i * 9.5, 6.8, font, C.ink))
    // legend
    const ly = 28
    const sw = (x, fill, label, o = {}) => {
      if (o.oval) pg.drawEllipse({ x: x + 9, y: ly + 3.5, xScale: 9, yScale: 4, color: C.white, borderColor: C.ink, borderWidth: 0.5, borderDashArray: [2, 1.5] })
      else pg.drawRectangle({ x, y: ly, width: 18, height: 7, color: fill, borderColor: C.ink, borderWidth: 0.4, borderDashArray: o.dash })
      T(pg, label, x + 24, ly + 1, 6.8, font, C.ink)
    }
    sw(M, C.top, 'Countertop'); sw(M + 110, C.splash, '4" splash'); sw(M + 210, C.open, 'Range / appliance opening', { dash: [2, 1.5] }); sw(M + 360, null, 'Sink cutout (U/M, sinks by others)', { oval: true })
    pages.push(pg)
  }

  const defaultNotes = [
    'Wall/back edge at top of each piece. Inches. Kitchen shown schematic (not oriented to plan).',
    'Lengths from arch plans; range locations & islands scaled. Final at field template.',
    config.kitchenSplash ? 'Kitchen 4" splash included at back wall.' : 'Kitchen backsplash by others.',
    'Vanities 4" splash, back wall only.',
  ]
  const notes = (config.notes && config.notes.trim() ? config.notes.split('\n') : defaultNotes).map(s => s.trim()).filter(Boolean)

  // ════ PAGE 1: SUMMARY ════
  {
    const pg = doc.addPage([PW, PH])
    T(pg, `${(job.name || 'Project').toUpperCase()} - UNIT COUNTERTOPS`, M, PH - 62, 18, bold, C.ink)
    const types = rows.length, zeros = (unitTypes || []).filter(u => !(Number(u.unit_quantity) > 0)).map(u => u.unit_type_name)
    T(pg, fitText(`${spec || 'Countertops'}. ${P.units} units, ${types} types${zeros.length ? ` (${zeros.join(', ')} = 0 units)` : ''}.`, 8.5, PW - 2 * M), M, PH - 82, 8.5)
    const cols = [['Type', 70], ['Units', 50], ['Sheet', 58], ['Kitchen SF', 68], ['Island SF', 64], ['Vanity SF', 64], ['Splash SF', 62], ['SF / Unit', 60], ['Total SF', 66], ['Kitchen Sinks', 75], ['Vanity Sinks', 75]]
    const tw = PW - 2 * M, scale = tw / cols.reduce((t, c) => t + c[1], 0)
    const cw = cols.map(c => c[1] * scale)
    let y = PH - 118
    const rowH = Math.max(12, Math.min(21, (PH - 118 - 300) / (rows.length + 2)))
    pg.drawRectangle({ x: M, y: y - 6, width: tw, height: 21, color: C.green })
    let x = M
    cols.forEach((c, i) => { T(pg, c[0], x + 6, y + 1, 7.8, bold, C.white); x += cw[i] })
    y -= 21
    rows.forEach((r, ri) => {
      if (ri % 2) pg.drawRectangle({ x: M, y: y - rowH / 2 + 1.5, width: tw, height: rowH, color: C.zebra })
      const vals = [r.name, r.qty, r.sheet || '-', f1(r.L.sf.kitchen), f1(r.L.sf.island), f1(r.L.sf.vanity), f1(r.L.sf.splash), f1(r.L.sf.total), f0(r.total), r.kSinks, r.vSinks]
      x = M
      vals.forEach((v, i) => { T(pg, fitText(String(v), 8, cw[i] - 8), x + 6, y + 1, 8, font, r.L.verify ? C.warn : C.ink); x += cw[i] })
      y -= rowH
    })
    pg.drawRectangle({ x: M, y: y - rowH / 2 + 1.5, width: tw, height: rowH, color: C.total })
    const tv = ['TOTAL', P.units, '', f0(P.kitchen), f0(P.island), f0(P.vanity), f0(P.splash), '', f0(P.total), P.kSinks, P.vSinks]
    x = M
    tv.forEach((v, i) => { T(pg, String(v), x + 6, y + 1, 8, bold); x += cw[i] })
    y -= 34

    T(pg, 'MATERIAL', M, y, 9.5, bold); y -= 14
    const mat = []
    if (slabSF > 0) mat.push(`${config.slabName || 'Slab'} ${fmtIn(config.slabW)} x ${fmtIn(config.slabH)} (~${f0(slabSF)} SF): est. ${slabs} slabs at ${Number(config.yieldPct) || 80}% yield incl. breakage - fabricator to confirm with nesting.`)
    mat.push(`Sink cutouts: ${P.kSinks} kitchen + ${P.vSinks} vanity = ${P.kSinks + P.vSinks} total. ${config.sinksBy || 'Sinks by others.'}`)
    if (config.edge) mat.push(`Edge: ${config.edge}, all exposed edges.`)
    mat.push(`Total countertop incl. splash: ${f0(P.total)} SF.`)
    mat.forEach(l => { T(pg, fitText('- ' + l, 8, PW - 2 * M), M, y, 8); y -= 12.5 })
    const openItems = String(config.openItems || '').split('\n').map(s => s.trim()).filter(Boolean)
    if (openItems.length) {
      y -= 8; T(pg, 'OPEN ITEMS / RFIs', M, y, 9.5, bold); y -= 14
      openItems.slice(0, 8).forEach(l => { T(pg, fitText('- ' + l.replace(/^-\s*/, ''), 8, PW - 2 * M), M, y, 8); y -= 12.5 })
    }
    footer(pg, `Countertop Layout - ${job.name || 'Project'}, Apartment Units`, notes, `Unit summary  |  ${f0(P.total)} SF${slabs ? `  |  ${slabs} slabs` : ''}`)
  }

  // ════ ONE PAGE PER UNIT TYPE ════
  for (const r of rows) {
    const pg = doc.addPage([PW, PH])
    const L = r.L
    const head = /^unit\b/i.test(String(r.name)) ? String(r.name).toUpperCase() : `UNIT ${r.name}`
    T(pg, head, M, PH - 64, 20, bold)
    T(pg, `${r.qty} units  |  Sheet ${r.sheet || '-'}  |  ${f1(L.sf.total)} SF per unit  |  ${f0(r.total)} SF total`, M + bold.widthOfTextAtSize(clean(head), 20) + 18, PH - 62, 9, font, C.ink)
    if (L.verify) T(pg, 'Some lengths are flagged VERIFY in the takeoff - confirm before release.', M, PH - 78, 8, bold, C.warn)

    // ── KITCHEN PERIMETER (left) ──
    T(pg, 'KITCHEN PERIMETER', M, PH - 100, 9.5, bold)
    const box = { x: M, top: PH - 112, w: 350, h: 232 }
    const chain = []
    L.perimeter.forEach(p => { chain.push({ t: 'piece', p }); if (p.opening) chain.push({ t: 'open', w: p.opening.w, label: p.opening.label, d: p.d }) })
    let textY
    if (chain.length) {
      const W = chain.reduce((t, c) => t + (c.t === 'piece' ? c.p.w : c.w), 0)
      const H = Math.max(...L.perimeter.map(p => Math.max(p.d, p.ret || 0)))
      const splashPad = L.perimeter.some(p => p.splash) ? 8 : 0
      const s = Math.min((box.w - 60) / Math.max(W, 1), (box.h - 70 - splashPad) / Math.max(H, 1))
      const ox = box.x + 26, oy = box.top - 40 - splashPad     // top-left of the counter run
      const X = v => ox + v * s, Y = v => oy - v * s
      let cx = 0
      const segs = []
      chain.forEach(c => {
        if (c.t === 'open') {
          pg.drawRectangle({ x: X(cx), y: Y(c.d), width: c.w * s, height: c.d * s, color: C.open, borderColor: C.muted, borderWidth: 0.5, borderDashArray: [2, 1.5] })
          T(pg, fmtIn(c.w), X(cx + c.w / 2), Y(c.d / 2) + 2, 6.5, font, C.muted, { center: true })
          T(pg, c.label, X(cx + c.w / 2), Y(c.d / 2) - 6, 6.5, font, C.muted, { center: true })
          segs.push([cx, cx + c.w]); cx += c.w; return
        }
        const p = c.p, x0 = cx, x1 = cx + p.w, d = p.d
        let pts = [[x0, 0], [x1, 0], [x1, d], [x0, d]]
        if (p.ret) pts = p.retSide === 'left'
          ? [[x0, 0], [x1, 0], [x1, d], [x0 + d, d], [x0 + d, p.ret], [x0, p.ret]]
          : [[x0, 0], [x1, 0], [x1, p.ret], [x1 - d, p.ret], [x1 - d, d], [x0, d]]
        if (p.splash) pg.drawRectangle({ x: X(x0), y: Y(0), width: p.w * s, height: Math.max(SPLASH_H * s, 5), color: C.splash, borderColor: C.ink, borderWidth: 0.4 })
        poly(pg, pts.map(([a, b]) => [X(a), Y(b)]), { fill: C.top, stroke: C.ink, sw: 0.8 })
        const lab = p.ret ? `${p.id} (L, one piece)` : p.id
        const lw = bold.widthOfTextAtSize(lab, 8)
        T(pg, lw < p.w * s - 4 ? lab : p.id, X(x0 + p.w / 2), Y(d / 2) - 3, 8, bold, C.ink, { center: true })
        if (p.sinks) sinkOval(pg, X(x0 + p.w / 2), Y(d * 0.5) - 12 > Y(d) + 6 ? Y(d * 0.5) - 12 : Y(d * 0.5), Math.min(14, p.w * s / 3), Math.min(6, d * s / 4), 'U/M')
        // return dims
        if (p.ret) {
          const rx = p.retSide === 'left' ? X(x0) - 10 : X(x1) + 10
          dimV(pg, rx, Y(0), Y(p.ret), fmtIn(p.ret), 7, p.retSide === 'left' ? 'left' : 'right')
          const bx0 = p.retSide === 'left' ? X(x0) : X(x1 - d), bx1 = p.retSide === 'left' ? X(x0 + d) : X(x1)
          dimH(pg, bx0, bx1, Y(p.ret) - 10, fmtIn(d))
        }
        segs.push([x0, x1]); cx = x1
      })
      // segment + overall dims
      segs.forEach(([a, b]) => dimH(pg, X(a), X(b), oy + splashPad + 10, fmtIn(b - a)))
      if (segs.length > 1) dimH(pg, X(0), X(W), oy + splashPad + 26, `${fmtIn(W)} overall`)
      // depth on the left
      const first = L.perimeter[0]
      dimV(pg, X(0) - 10, Y(0), Y(first.d), fmtIn(first.d))
      textY = Math.min(Y(H) - 28, box.top - box.h + 30)
    } else {
      T(pg, 'No kitchen perimeter tops in this unit.', M, box.top - 20, 8, font, C.muted)
      textY = box.top - 40
    }
    const pd = L.perimeter.map(p => `${p.id} ${p.ret ? `${fmtIn(p.w)} + ${fmtIn(p.ret)} return (L)` : fmtIn(p.w)} x ${fmtIn(p.d)}`).join('  |  ')
    if (pd) { T(pg, fitText(pd, 7.5, 360), M + 10, textY, 7.5); textY -= 11 }
    const perimSinks = L.perimeter.reduce((t, p) => t + p.sinks, 0)
    const perimSF = L.perimeter.reduce((t, p) => t + (p.w * p.d + (p.ret ? (p.ret - p.d) * p.d : 0)), 0) / 144
    if (L.perimeter.length) { T(pg, `Kitchen perimeter ${f1(perimSF)} SF  |  ${perimSinks ? `${perimSinks} sink cutout${perimSinks > 1 ? 's' : ''} on perimeter` : 'No sink on perimeter'}`, M + 10, textY, 7.5, font, C.muted); textY -= 11 }
    L.perimeter.filter(p => p.note).forEach(p => { T(pg, fitText(`${p.id}: ${p.note}`, 7.5, 360), M + 10, textY, 7.5, font, C.muted); textY -= 11 })

    // ── ISLAND (right top) ──
    const rx0 = 420, rw = PW - M - rx0
    let ry = PH - 100
    if (L.islands.length) {
      T(pg, L.islands.length > 1 ? 'ISLANDS' : 'ISLAND', rx0, ry, 9.5, bold)
      const maxW = L.islands.reduce((t, p) => t + p.w, 0) + (L.islands.length - 1) * 18
      const maxD = Math.max(...L.islands.map(p => p.d))
      const s = Math.min((rw - 40) / Math.max(maxW, 1), 112 / Math.max(maxD, 1))
      let ix = rx0 + 22
      const top = ry - 22
      L.islands.forEach(p => {
        const w = p.w * s, h = p.d * s
        pg.drawRectangle({ x: ix, y: top - h, width: w, height: h, color: C.top, borderColor: C.ink, borderWidth: 0.8 })
        dimH(pg, ix, ix + w, top + 6, fmtIn(p.w))
        dimV(pg, ix - 10, top, top - h, fmtIn(p.d))
        if (p.sinks) {
          const rwid = Math.min(46, w * 0.32), rh = Math.min(15, h * 0.22)
          pg.drawRectangle({ x: ix + w / 2 - rwid, y: top - h / 2 - rh + 4, width: rwid * 2, height: rh * 2, color: C.white, borderColor: C.ink, borderWidth: 0.6, borderDashArray: [2, 1.5] })
          T(pg, p.sinks > 1 ? `${p.sinks} U/M sinks` : 'U/M sink', ix + w / 2, top - h / 2 + 6, 6.5, font, C.ink, { center: true })
          T(pg, '(by others)', ix + w / 2, top - h / 2 - 3, 6.5, font, C.ink, { center: true })
        }
        T(pg, 'seating / overhang side', ix + w / 2, top - h + 5, 6, font, C.muted, { center: true })
        if (L.islands.length > 1) T(pg, p.id, ix + 4, top - 10, 7.5, bold)
        ix += w + 18
      })
      ry = top - maxD * s - 14
      L.islands.forEach(p => {
        T(pg, fitText(`${p.id} ${fmtIn(p.w)} x ${fmtIn(p.d)}  |  ${f1(p.w * p.d / 144)} SF  |  ${p.sinks ? `${p.sinks} U/M kitchen sink${p.sinks > 1 ? 's' : ''} + faucet hole` : 'no sink'}`, 7.5, rw), rx0 + 4, ry, 7.5); ry -= 10
        if (p.note) { T(pg, fitText(p.note, 7, rw), rx0 + 4, ry, 7, font, C.muted); ry -= 10 }
      })
      ry -= 10
    }

    // ── VANITIES + OTHER TOPS (right, below island) ──
    const cards = [...L.vanities, ...L.others]
    if (cards.length) {
      T(pg, L.others.length && !L.vanities.length ? 'OTHER TOPS' : L.others.length ? 'BATH VANITIES / OTHER TOPS' : 'BATH VANITIES', rx0, ry, 9.5, bold)
      ry -= 8
      const avail = ry - 132
      const twoCol = cards.length > 3
      const perCol = twoCol ? Math.ceil(cards.length / 2) : cards.length
      const cardH = Math.min(70, avail / perCol)
      const colW = twoCol ? rw / 2 - 6 : rw
      const drawW = colW * 0.55
      const maxW = Math.max(...cards.map(p => p.w), 1), maxD = Math.max(...cards.map(p => p.d), 1)
      const s = Math.min((drawW - 10) / maxW, (cardH - 26) / (maxD + SPLASH_H))
      cards.forEach((p, i) => {
        const col = twoCol ? Math.floor(i / perCol) : 0, rowI = twoCol ? i % perCol : i
        const cx = rx0 + 18 + col * (colW + 12), ctop = ry - rowI * cardH
        T(pg, fitText(`${p.id} ${p.label}`, 8, colW - 20, bold), cx, ctop - 9, 8, bold)
        const w = p.w * s, h = p.d * s
        let topY = ctop - 16
        if (p.splash) { pg.drawRectangle({ x: cx, y: topY - Math.max(SPLASH_H * s, 4), width: w, height: Math.max(SPLASH_H * s, 4), color: C.splash, borderColor: C.ink, borderWidth: 0.4 }); topY -= Math.max(SPLASH_H * s, 4) + 3 }
        pg.drawRectangle({ x: cx, y: topY - h, width: w, height: h, color: C.top, borderColor: C.ink, borderWidth: 0.8 })
        for (let k = 0; k < p.sinks; k++) sinkOval(pg, cx + (w * (k + 1)) / (p.sinks + 1), topY - h / 2, Math.min(13, w / (p.sinks * 2.6)), Math.min(7, h / 3), 'U/M')
        const tx = cx + w + 8
        T(pg, `${fmtIn(p.w)} x ${fmtIn(p.d)}`, tx, topY - 8, 7.2)
        if (p.splash) T(pg, `+ ${fmtIn(p.w)} x ${SPLASH_H}" splash`, tx, topY - 17, 7.2)
        T(pg, p.sinks ? `${p.sinks} sink${p.sinks > 1 ? 's' : ''}` : 'no sink', tx, topY - (p.splash ? 26 : 17), 7.2)
        if (p.note) T(pg, fitText(p.note, 6.8, PW - M - tx), tx, topY - (p.splash ? 35 : 26), 6.8, font, C.muted)
      })
    }

    const sp = `Per unit: Kitchen ${f1(L.sf.kitchen)} + Island ${f1(L.sf.island)} + Vanity ${f1(L.sf.vanity)} + Splash ${f1(L.sf.splash)} = ${f1(L.sf.total)} SF`
    const sk = `Sinks per unit: ${L.sinks.kitchen} kitchen + ${L.sinks.vanity} vanity`
    footer(pg, `Countertop Layout - ${job.name || 'Project'}, ${/^unit\b/i.test(String(r.name)) ? r.name : 'Unit ' + r.name} (x${r.qty})`, [sp, sk, ...notes.slice(0, 3)], spec || 'Countertops')
  }

  pages.forEach((pg, i) => T(pg, `Page ${i + 1} of ${pages.length}`, PW - M, 29, 7.5, font, C.ink, { right: true }))
  return await doc.save()
}
