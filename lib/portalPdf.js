// ── lib/portalPdf.js ─────────────────────────────────────────────────────────
// Agent Portal PDFs, built in the browser with pdf-lib (no server, no upload limit):
//   buildPacketPdf     → "Takeoff Packet": only the matrix / elevation / spec pages
//   buildSubmittalPdf  → cover + one page per elevation (architect's crop + schedule)

import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib'
import { isCabinetItem, elevationTotals, normName } from './portalCount'
import { layoutElevation, runsCabinetCount } from './elevationLayout'

const hex = h => { let v = String(h).replace('#', ''); if (v.length === 3) v = v.split('').map(ch => ch + ch).join(''); return rgb(parseInt(v.slice(0, 2), 16) / 255, parseInt(v.slice(2, 4), 16) / 255, parseInt(v.slice(4, 6), 16) / 255) }
const TEXT_IN = { big: 3.1, mid: 2.3, small: 2.0, tiny: 1.6 }   // text heights in drawing inches

// Vector-draw a layoutElevation() result into a box on a pdf-lib page
export function drawLayout(pg, layout, box, font) {
  const { x0, y0, x1, y1 } = layout.bounds
  const s = Math.min(box.w / (x1 - x0), box.h / (y1 - y0))
  const ox = box.x + (box.w - (x1 - x0) * s) / 2 - x0 * s
  const oy = box.y + (box.h - (y1 - y0) * s) / 2 - y0 * s
  const X = v => ox + v * s, Y = v => oy + v * s
  for (const sh of layout.shapes) {
    if (sh.t === 'rect') {
      pg.drawRectangle({ x: X(sh.x), y: Y(sh.y), width: sh.w * s, height: sh.h * s,
        color: sh.fill && sh.fill !== 'none' ? hex(sh.fill) : undefined,
        borderColor: sh.stroke && sh.stroke !== 'none' ? hex(sh.stroke) : undefined,
        borderWidth: sh.stroke && sh.stroke !== 'none' ? (sh.sw || 0.5) : 0 })
    } else if (sh.t === 'line') {
      pg.drawLine({ start: { x: X(sh.x1), y: Y(sh.y1) }, end: { x: X(sh.x2), y: Y(sh.y2) }, thickness: sh.sw || 0.5,
        color: hex(sh.stroke || '#000000'), dashArray: sh.dash ? sh.dash.map(d => d * s) : undefined })
    } else if (sh.t === 'circle') {
      pg.drawCircle({ x: X(sh.cx), y: Y(sh.cy), size: sh.r * s, borderColor: hex(sh.stroke || '#000000'), borderWidth: sh.sw || 0.4 })
    } else if (sh.t === 'text') {
      const str = clean(sh.s)
      let size = (TEXT_IN[sh.size] || 2) * (layout.textScale || 1) * s
      if (sh.fitW) { const w = font.widthOfTextAtSize(str, size); const maxW = sh.fitW * s; if (w > maxW) size = Math.max(3.2, size * maxW / w) }
      const w = font.widthOfTextAtSize(str, size)
      const color = hex(sh.color || '#000000')
      if (sh.bg && sh.rotate !== 90) pg.drawRectangle({ x: X(sh.x) - w / 2 - 1, y: Y(sh.y) - size * 0.55, width: w + 2, height: size * 1.1, color: hex(sh.bg) })
      if (sh.rotate === 90) {
        pg.drawText(str, { x: X(sh.x) + size * 0.35, y: Y(sh.y) - w / 2, size, font, color, rotate: degrees(90) })
      } else {
        const tx = sh.anchor === 'start' ? X(sh.x) : X(sh.x) - w / 2
        pg.drawText(str, { x: tx, y: Y(sh.y) - size * 0.35, size, font, color })
      }
    }
  }
}

const INK    = rgb(0.10, 0.10, 0.10)
const MUTED  = rgb(0.45, 0.45, 0.45)
const LINE   = rgb(0.75, 0.75, 0.72)
const BRAND  = rgb(0x4E / 255, 0x7A / 255, 0x5A / 255)   // MDSG green (darkened logo green for contrast)
const SHADE  = rgb(0.96, 0.96, 0.95)
const WARN   = rgb(0.64, 0.18, 0.18)

// pdf-lib standard fonts are WinAnsi only — swap the usual offenders, drop the rest
export function clean(s) {
  return String(s ?? '')
    .replace(/[×✕]/g, 'x').replace(/[—–]/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/…/g, '...').replace(/[•·]/g, '-').replace(/≈/g, '~')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '')
}

function fit(font, text, size, maxW) {
  let t = clean(text)
  if (font.widthOfTextAtSize(t, size) <= maxW) return t
  while (t.length > 1 && font.widthOfTextAtSize(t + '...', size) > maxW) t = t.slice(0, -1)
  return t + '...'
}

function cabsMismatch(drawnMap, items) {
  const sched = new Map()
  items.filter(isCabinetItem).forEach(i => { const k = String(i.sku).toUpperCase().replace(/\s+/g, ''); sched.set(k, (sched.get(k) || 0) + (Number(i.qty) || 0)) })
  const keys = new Set([...drawnMap.keys(), ...sched.keys()])
  for (const k of keys) if ((drawnMap.get(k) || 0) !== (sched.get(k) || 0)) return true
  return false
}

export async function buildPacketPdf(srcBytes, pageNumbers) {
  const src = await PDFDocument.load(srcBytes, { ignoreEncryption: true })
  const out = await PDFDocument.create()
  const idx = pageNumbers.map(n => n - 1).filter(i => i >= 0 && i < src.getPageCount())
  const copied = await out.copyPages(src, idx)
  copied.forEach(p => out.addPage(p))
  return await out.save()
}

/**
 * @param job        { name, address, gc }
 * @param elevations [{ id, label, room, sheet, page, applies_to, items, confirmed }]
 * @param matrix     [{ name, qty }]
 * @param counts     computeCounts(session) result (for the cover summary)
 * @param images     { [elevationId]: Uint8Array JPEG of the architect's crop }
 * @param opts       { size: 'tabloid'|'letter', cover: bool, preparedBy, title }
 */
export async function buildSubmittalPdf({ job, elevations, matrix, counts, images, opts = {} }) {
  const doc = await PDFDocument.create()
  doc.setTitle(clean(`${job?.name || 'Project'} - Cabinet Elevation Submittal`))
  doc.setProducer('MDSG OS Agent Portal')
  const font = await doc.embedFont(StandardFonts.Helvetica)
  let logo = null
  if (opts.logo) { try { logo = await doc.embedPng(opts.logo) } catch { logo = null } }
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  const [PW, PH] = opts.size === 'letter' ? [792, 612] : [1224, 792]
  const M = 24
  const TB = 64                                   // title block height
  const date = new Date().toLocaleDateString('en-US')
  const qtyOf = new Map((matrix || []).map(m => [normName(m.name), Number(m.qty) || 0]))
  const numbered = []                 // page numbers are stamped at the end, so overflow pages count too

  const text = (pg, s, x, y, size = 9, f = font, color = INK) => pg.drawText(clean(s), { x, y, size, font: f, color })

  function titleBlock(pg, heading, sub) {
    numbered.push(pg)
    const y0 = M, w = PW - 2 * M
    pg.drawRectangle({ x: M, y: y0, width: w, height: TB, borderColor: INK, borderWidth: 1 })
    const cols = [0.22, 0.38, 0.22, 0.18].map(f => f * w)
    let x = M
    cols.slice(0, -1).forEach(cw => { x += cw; pg.drawLine({ start: { x, y: y0 }, end: { x, y: y0 + TB }, thickness: 0.6, color: INK }) })
    // 1 — company
    let lx = M + 8
    if (logo) { pg.drawImage(logo, { x: M + 2, y: y0 + 2, width: TB - 4, height: TB - 4 }); lx = M + TB + 2 }
    const cw0 = cols[0] - (lx - M) - 6
    text(pg, 'MDSG CABINETS', lx, y0 + TB - 16, 11, bold, BRAND)
    text(pg, fit(font, 'Manufacturer Direct Sales Group', 7.5, cw0), lx, y0 + TB - 28, 7.5, font, MUTED)
    text(pg, fit(font, opts.preparedBy ? `Prepared by ${opts.preparedBy}` : 'Cabinet submittal', 8, cw0), lx, y0 + 12, 8, font, INK)
    // 2 — project
    let cx = M + cols[0] + 8
    text(pg, 'PROJECT', cx, y0 + TB - 13, 7, bold, MUTED)
    text(pg, fit(bold, job?.name || '', 12, cols[1] - 16), cx, y0 + TB - 30, 12, bold)
    if (job?.address) text(pg, fit(font, job.address, 8, cols[1] - 16), cx, y0 + 22, 8, font, MUTED)
    if (job?.gc) text(pg, fit(font, `GC: ${job.gc}`, 8, cols[1] - 16), cx, y0 + 10, 8, font, MUTED)
    // 3 — sheet heading
    cx = M + cols[0] + cols[1] + 8
    text(pg, opts.title || 'CABINET ELEVATION SUBMITTAL', cx, y0 + TB - 13, 7, bold, MUTED)
    text(pg, fit(bold, heading, 11, cols[2] - 16), cx, y0 + TB - 30, 11, bold)
    if (sub) text(pg, fit(font, sub, 8, cols[2] - 16), cx, y0 + 14, 8, font, MUTED)
    // 4 — date / page
    cx = M + cols[0] + cols[1] + cols[2] + 8
    text(pg, 'DATE', cx, y0 + TB - 13, 7, bold, MUTED)
    text(pg, date, cx, y0 + TB - 26, 9)
    text(pg, 'PAGE', cx, y0 + 22, 7, bold, MUTED)
    pg.__pageNoAt = { x: cx, y: y0 + 10 }
  }

  // simple table drawer; returns rows that did not fit
  function table(pg, { x, yTop, width, cols, rows, size = 8.5, rowH = 13, minY, header = true }) {
    let y = yTop
    if (header) {
      pg.drawRectangle({ x, y: y - rowH, width, height: rowH, color: SHADE })
      let cx = x
      cols.forEach(c => { text(pg, c.label, cx + 4, y - rowH + 4, size - 1, bold, MUTED); cx += c.w * width })
      y -= rowH
    }
    let i = 0
    for (; i < rows.length; i++) {
      if (y - rowH < minY) break
      const r = rows[i]
      if (r.section) {
        text(pg, r.section, x + 4, y - rowH + 4, size - 0.5, bold, BRAND)
      } else {
        let cx = x
        cols.forEach((c, ci) => {
          const v = r.cells[ci] ?? ''
          const f = r.bold ? bold : font
          const t = fit(f, v, size, c.w * width - 8)
          const tx = c.align === 'right' ? cx + c.w * width - 4 - f.widthOfTextAtSize(t, size) : cx + 4
          text(pg, t, tx, y - rowH + 4, size, f, r.color || INK)
          cx += c.w * width
        })
      }
      pg.drawLine({ start: { x, y: y - rowH }, end: { x: x + width, y: y - rowH }, thickness: 0.3, color: LINE })
      y -= rowH
    }
    return { rest: rows.slice(i), y }
  }

  // ── COVER ──
  let cover = null
  const startPageOf = new Map()
  if (opts.cover) {
    const pg = doc.addPage([PW, PH])
    titleBlock(pg, 'COVER / INDEX', `${elevations.length} elevations${(opts.plans || []).length ? ` + ${(opts.plans || []).length} plan views` : ''}`)
    const top = PH - M
    text(pg, 'CABINET ELEVATION SUBMITTAL', M, top - 26, 20, bold, BRAND)
    text(pg, fit(bold, job?.name || '', 14, PW - 2 * M), M, top - 46, 14, bold)
    const half = (PW - 3 * M) / 2
    const minY = M + TB + 12
    text(pg, 'UNIT TYPE SUMMARY', M, top - 76, 10, bold)
    const sumRows = (counts?.rows || []).map(r => ({ cells: [r.name + (r.is_amenity ? ' (amenity)' : ''), String(r.qty), String(r.cabsPerUnit), r.totalCabs.toLocaleString()], color: r.elevations.length ? INK : WARN }))
    sumRows.push({ cells: ['TOTAL', (counts?.grandUnits || 0).toLocaleString() + ' units', '', (counts?.grandCabs || 0).toLocaleString()], bold: true })
    table(pg, { x: M, yTop: top - 84, width: half, minY, rows: sumRows,
      cols: [{ label: 'UNIT TYPE', w: 0.4 }, { label: 'UNITS', w: 0.2, align: 'right' }, { label: 'CABS / UNIT', w: 0.2, align: 'right' }, { label: 'TOTAL CABS', w: 0.2, align: 'right' }] })
    text(pg, 'ELEVATION INDEX', 2 * M + half, top - 76, 10, bold)
    cover = { pg, x: 2 * M + half, yTop: top - 84, width: half, minY }   // filled in once page numbers are known
  }

  // ── PLAN VIEW PAGE (top-down kitchen per unit type) ──
  const plans = opts.plans || []
  const index = []                                   // { page, label, applies, sheet } in print order
  const drawPlanPage = (p) => {
    const pg = doc.addPage([PW, PH])
    index.push({ page: numbered.length + 1, label: `Plan view - ${p.typeName}`, applies: p.applies, sheet: p.sheet || '' })
    titleBlock(pg, `Unit ${p.typeName} - Plan View`, `Applies to: ${p.applies}`)
    const top = PH - M, bottom = M + TB + 10
    const sideW = Math.max(200, (PW - 2 * M) * 0.22)
    const dw = PW - 2 * M - sideW - 14
    pg.drawRectangle({ x: M, y: bottom, width: dw, height: top - bottom, borderColor: LINE, borderWidth: 0.8 })
    drawLayout(pg, p.layout, { x: M + 10, y: bottom + 16, w: dw - 20, h: top - bottom - 26 }, font)
    text(pg, 'Top-down plan view. Uppers shown at the wall, bases in front. Schematic - verify field dimensions.', M + 4, bottom + 3, 7, font, MUTED)
    const sx = PW - M - sideW
    pg.drawRectangle({ x: sx, y: top - 22, width: sideW, height: 22, color: BRAND })
    text(pg, 'PLAN VIEW', sx + 8, top - 15, 10, bold, rgb(1, 1, 1))
    let y = top - 40
    const kv = (k, v) => { text(pg, k, sx, y, 7.5, bold, MUTED); y -= 11; text(pg, fit(font, v, 8.5, sideW), sx, y, 8.5); y -= 15 }
    kv('UNIT TYPE', p.typeName)
    kv('APPLIES TO', p.applies)
    if (p.units) kv('UNITS (AS SHOWN)', p.units)
    if (p.reverseUnits) kv('REVERSE UNIT NUMBERS', p.reverseUnits)
    if (p.reverse) kv('REVERSE UNITS', `${p.reverse} - mirror image of this plan`)
    for (const w of p.layout.walls || []) kv(`${w.wall.toUpperCase()} WALL`, `${w.label || ''}  -  ${clean(String(w.len))}" run, ${w.cabinets} cabinets`)
    if (p.island) kv('ISLAND', p.island)
    y -= 4
    text(pg, 'LEGEND', sx, y, 7.5, bold, MUTED); y -= 12
    const sw = (fill, label, dash) => { pg.drawRectangle({ x: sx, y: y - 2, width: 16, height: 8, color: fill, borderColor: INK, borderWidth: 0.5, borderDashArray: dash }); text(pg, label, sx + 22, y - 1, 7.5); y -= 13 }
    sw(rgb(1, 1, 1), 'Upper cabinet (at wall)')
    sw(rgb(1, 0.992, 0.957), 'Base / tall cabinet')
    sw(rgb(0.914, 0.906, 0.965), 'Appliance')
    sw(rgb(0.929, 0.922, 0.902), 'Filler / panel')
    sw(rgb(0.72, 0.72, 0.72), 'Wall')
    y -= 6
    ;['Blue dims: inner row = bases, outer row = uppers.', 'Red dim: overall wall run.', 'All dims in inches, to face of wall.'].forEach(l => { text(pg, fit(font, l, 7, sideW), sx, y, 7, font, MUTED); y -= 10 })
  }
  const planBefore = new Map(plans.filter(p => p.beforeElevationId).map(p => [p.beforeElevationId, p]))

  // ── ONE PAGE PER ELEVATION ──
  for (const e of elevations) {
    if (planBefore.has(e.id)) drawPlanPage(planBefore.get(e.id))
    const pg = doc.addPage([PW, PH])
    index.push({ page: numbered.length + 1, label: e.label || 'Elevation', applies: (e.applies_to || []).join(', '), sheet: e.sheet || `p.${e.page}` })
    const applies = (e.applies_to || []).map(a => `${a} (${qtyOf.get(normName(a)) ?? '?'})`).join(', ')
    startPageOf.set(e.id, numbered.length + 1)
    titleBlock(pg, e.label || 'Elevation', `Arch. sheet ${e.sheet || '-'}  |  Applies to: ${applies || 'not assigned'}`)

    const top = PH - M, bottom = M + TB + 10
    const schedW = Math.max(250, (PW - 2 * M) * 0.32)
    const imgW = PW - 2 * M - schedW - 14, fullH = top - bottom

    // KEY PLAN band (top-down kitchen with this elevation's wall outlined in red) + unit numbers
    const kp = e._keyPlan
    const bandH = kp ? fullH * 0.4 : 0
    const imgH = fullH - bandH
    if (kp) {
      const by = bottom + imgH
      pg.drawRectangle({ x: M, y: by, width: imgW, height: bandH, borderColor: LINE, borderWidth: 0.8 })
      const kw = imgW * 0.5
      text(pg, 'KEY PLAN', M + 8, by + bandH - 14, 8, bold, BRAND)
      text(pg, fit(bold, `Unit ${kp.typeName}`, 11, imgW - kw - 20), M + 8, by + bandH - 30, 11, bold)
      let ty = by + bandH - 46
      const line = (label, val) => {
        if (!val) return
        text(pg, label, M + 8, ty, 7, bold, MUTED); ty -= 10
        const words = clean(val).split(' '); let cur = ''
        for (const w of words) {
          if (font.widthOfTextAtSize(cur + ' ' + w, 8) > imgW - kw - 20) { text(pg, cur, M + 8, ty, 8); ty -= 10; cur = w } else cur = cur ? cur + ' ' + w : w
          if (ty < by + 8) return
        }
        if (cur && ty >= by + 8) { text(pg, cur, M + 8, ty, 8); ty -= 13 }
      }
      line('WALL', kp.wall ? `${kp.wall} wall (outlined in red)` : '')
      line('UNITS (AS SHOWN)', kp.units)
      line(kp.reverseName ? `REVERSE UNITS (${kp.reverseName})` : 'REVERSE UNITS', kp.reverseUnits)
      drawLayout(pg, kp.layout, { x: M + imgW - kw, y: by + 6, w: kw - 8, h: bandH - 12 }, font)
    }

    // elevation art: clean drawing (from the AI's left-to-right runs) and/or the architect's crop
    pg.drawRectangle({ x: M, y: bottom, width: imgW, height: imgH, borderColor: LINE, borderWidth: 0.8 })
    const style = opts.elevStyle || 'drawn'
    const layout = style !== 'crop' && e.runs?.length ? layoutElevation(e.runs) : null
    const bytes = images?.[e.id]
    const drawCrop = async (bx, by, bw, bh) => {
      if (!bytes) { text(pg, 'Elevation image unavailable', bx + 12, by + bh / 2, 10, font, MUTED); return }
      const img = await doc.embedJpg(bytes)
      const s = Math.min((bw - 16) / img.width, (bh - 16) / img.height)
      const w = img.width * s, h = img.height * s
      pg.drawImage(img, { x: bx + (bw - w) / 2, y: by + (bh - h) / 2, width: w, height: h })
    }
    if (layout && style === 'both') {
      const split = imgH * 0.6
      drawLayout(pg, layout, { x: M + 10, y: bottom + imgH - split + 6, w: imgW - 20, h: split - 14 }, font)
      pg.drawLine({ start: { x: M, y: bottom + imgH - split }, end: { x: M + imgW, y: bottom + imgH - split }, thickness: 0.5, color: LINE })
      text(pg, "ARCHITECT'S ELEVATION (SOURCE)", M + 6, bottom + imgH - split - 10, 7, bold, MUTED)
      await drawCrop(M, bottom + 10, imgW, imgH - split - 14)
    } else if (layout) {
      drawLayout(pg, layout, { x: M + 12, y: bottom + 16, w: imgW - 24, h: imgH - 28 }, font)
    } else {
      await drawCrop(M, bottom, imgW, imgH)
    }
    const drawnMap = layout ? runsCabinetCount(e.runs) : null
    const mismatch = drawnMap && cabsMismatch(drawnMap, e.items || [])
    const note = layout
      ? `Drawn from architectural sheet ${e.sheet || ''} (plan page ${e.page}). Schematic - verify field dimensions.${mismatch ? '  NOTE: schedule was edited after reading; schedule governs.' : ''}`
      : `From architectural sheet ${e.sheet || ''} (plan page ${e.page}). For reference only - not to scale.`
    text(pg, fit(font, note, 7, imgW - 8), M + 4, bottom + 3, 7, font, mismatch ? WARN : MUTED)

    // schedule
    const sx = PW - M - schedW
    pg.drawRectangle({ x: sx, y: top - 22, width: schedW, height: 22, color: BRAND })
    text(pg, 'CABINET SCHEDULE', sx + 8, top - 15, 10, bold, rgb(1, 1, 1))
    const items = e.items || []
    const cabs = items.filter(isCabinetItem), other = items.filter(i => !isCabinetItem(i))
    const rows = []
    if (cabs.length) rows.push({ section: 'CABINETS' }, ...cabs.map(i => ({ cells: [String(i.qty), i.sku, i.desc || ''] })))
    if (other.length) rows.push({ section: 'FILLERS / PANELS / TRIM' }, ...other.map(i => ({ cells: [String(i.qty), i.sku, i.desc || ''] })))
    const t = elevationTotals(e)
    rows.push({ cells: [String(t.cabinets), 'TOTAL CABINETS', ''], bold: true })
    const cols = [{ label: 'QTY', w: 0.12, align: 'right' }, { label: 'SKU', w: 0.33 }, { label: 'DESCRIPTION', w: 0.55 }]
    let res = table(pg, { x: sx, yTop: top - 26, width: schedW, cols, rows, minY: bottom + 74 })
    // applies-to box under the schedule
    let y = Math.min(res.y - 10, bottom + 66)
    text(pg, 'APPLIES TO', sx, y, 7.5, bold, MUTED); y -= 11
    const lines = (e.applies_to || []).length ? e.applies_to.map(a => `${a}  -  ${qtyOf.get(normName(a)) ?? '?'} units`) : ['Not assigned to a unit type']
    lines.slice(0, 4).forEach(l => { text(pg, fit(font, l, 8, schedW), sx, y, 8); y -= 10 })
    if (lines.length > 4) text(pg, `+ ${lines.length - 4} more`, sx, y, 8, font, MUTED)
    if (!e.confirmed) text(pg, 'DRAFT - quantities not yet confirmed', sx, bottom + 2, 7.5, bold, WARN)

    // overflow → continuation page(s), schedule only
    while (res.rest.length) {
      const cp = doc.addPage([PW, PH])
      titleBlock(cp, `${e.label || 'Elevation'} (cont.)`, `Arch. sheet ${e.sheet || '-'}`)
      res = table(cp, { x: M, yTop: PH - M - 10, width: PW - 2 * M, cols, rows: res.rest, minY: M + TB + 12 })
    }
  }
  plans.filter(p => !p.beforeElevationId).forEach(drawPlanPage)
  if (cover) {
    const idxRows = index.map(r => ({ cells: [String(r.page), r.label, r.applies, r.sheet] }))
    table(cover.pg, { x: cover.x, yTop: cover.yTop, width: cover.width, minY: cover.minY, rows: idxRows,
      cols: [{ label: 'PG', w: 0.08 }, { label: 'ELEVATION', w: 0.37 }, { label: 'APPLIES TO', w: 0.37 }, { label: 'SHEET', w: 0.18 }] })
  }
  numbered.forEach((pg, i) => text(pg, `${i + 1} of ${numbered.length}`, pg.__pageNoAt.x, pg.__pageNoAt.y, 9))
  return await doc.save()
}
