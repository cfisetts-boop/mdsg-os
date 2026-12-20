// ── lib/portalPdf.js ─────────────────────────────────────────────────────────
// Agent Portal PDFs, built in the browser with pdf-lib (no server, no upload limit):
//   buildPacketPdf     → "Takeoff Packet": only the matrix / elevation / spec pages
//   buildSubmittalPdf  → cover + one page per elevation (architect's crop + schedule)

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import { isCabinetItem, elevationTotals, normName } from './portalCount'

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
    titleBlock(pg, 'COVER / INDEX', `${elevations.length} elevations`)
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

  // ── ONE PAGE PER ELEVATION ──
  for (const e of elevations) {
    const pg = doc.addPage([PW, PH])
    const applies = (e.applies_to || []).map(a => `${a} (${qtyOf.get(normName(a)) ?? '?'})`).join(', ')
    startPageOf.set(e.id, numbered.length + 1)
    titleBlock(pg, e.label || 'Elevation', `Arch. sheet ${e.sheet || '-'}  |  Applies to: ${applies || 'not assigned'}`)

    const top = PH - M, bottom = M + TB + 10
    const schedW = Math.max(250, (PW - 2 * M) * 0.32)
    const imgW = PW - 2 * M - schedW - 14, imgH = top - bottom

    // architect's elevation crop
    pg.drawRectangle({ x: M, y: bottom, width: imgW, height: imgH, borderColor: LINE, borderWidth: 0.8 })
    const bytes = images?.[e.id]
    if (bytes) {
      const img = await doc.embedJpg(bytes)
      const s = Math.min((imgW - 16) / img.width, (imgH - 16) / img.height)
      const w = img.width * s, h = img.height * s
      pg.drawImage(img, { x: M + (imgW - w) / 2, y: bottom + (imgH - h) / 2, width: w, height: h })
    } else {
      text(pg, 'Elevation image unavailable', M + 12, bottom + imgH / 2, 10, font, MUTED)
    }
    text(pg, fit(font, `From architectural sheet ${e.sheet || ''} (plan page ${e.page}). For reference only - not to scale.`, 7, imgW), M + 4, bottom + 3, 7, font, MUTED)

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
    rows.push({ cells: ['', 'Cabinets this elevation', String(t.cabinets)], bold: true })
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
  if (cover) {
    const idxRows = elevations.map(e => ({ cells: [String(startPageOf.get(e.id) || ''), e.label || 'Elevation', (e.applies_to || []).join(', '), e.sheet || `p.${e.page}`] }))
    table(cover.pg, { x: cover.x, yTop: cover.yTop, width: cover.width, minY: cover.minY, rows: idxRows,
      cols: [{ label: 'PG', w: 0.08 }, { label: 'ELEVATION', w: 0.37 }, { label: 'APPLIES TO', w: 0.37 }, { label: 'SHEET', w: 0.18 }] })
  }
  numbered.forEach((pg, i) => text(pg, `${i + 1} of ${numbered.length}`, pg.__pageNoAt.x, pg.__pageNoAt.y, 9))
  return await doc.save()
}
