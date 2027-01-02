// ── /api/portal/read ─────────────────────────────────────────────────────────
// Agent Portal AI reader. The browser does all PDF work (render, crop, tile),
// so this route only ever receives small JPEGs — no 4.5MB upload limit issues.
//
//   kind: 'classify'  → tag a batch of page thumbnails (Haiku, cheap + fast)
//   kind: 'matrix'    → read a unit / amenity matrix table (2 reads, compared)
//   kind: 'elevation' → read ONE cabinet elevation (2 reads, 3rd on disagreement,
//                       majority vote per SKU, disagreements flagged for review)

import Anthropic from '@anthropic-ai/sdk'
import { APPLIANCE_RE, FILLER_RE } from '@/lib/skuRules'
import { isValidLeedoSku } from '@/lib/leedoCatalog'

export const maxDuration = 180

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

// Strongest model first; falls back automatically if a model isn't on the account.
const READ_MODELS = (process.env.PORTAL_READ_MODEL ? [process.env.PORTAL_READ_MODEL] : [])
  .concat(['claude-opus-5-5', 'claude-opus-4-6', 'claude-opus-4-5'])
const CLASSIFY_MODELS = ['claude-haiku-4-5-20251001', 'claude-sonnet-4-5']

async function callModel(models, content, maxTokens) {
  let lastErr
  for (const model of models) {
    try {
      const res = await anthropic.messages.create({
        model, max_tokens: maxTokens,
        messages: [{ role: 'user', content }],
      })
      const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
      return { text, model }
    } catch (err) {
      lastErr = err
      const msg = String(err?.message || '')
      // Only fall through to the next model when THIS model isn't available
      if (err?.status === 404 || /model/i.test(msg) && /not.?found|invalid|does not exist/i.test(msg)) continue
      throw err
    }
  }
  throw lastErr
}

function parseJSON(raw, opener = '{') {
  const closer = opener === '{' ? '}' : ']'
  const cleaned = String(raw || '').replace(/```json|```/g, '')
  const s = cleaned.indexOf(opener), e = cleaned.lastIndexOf(closer)
  if (s === -1 || e === -1) return null
  try { return JSON.parse(cleaned.substring(s, e + 1)) } catch { return null }
}

const imgBlock = img => ({
  type: 'image',
  source: { type: 'base64', media_type: img.media_type || 'image/jpeg', data: img.data },
})

// ── SKU helpers ──────────────────────────────────────────────────────────────
function normSku(s) {
  return String(s || '').toUpperCase().replace(/\s+/g, '').replace(/×/g, 'X').replace(/[^A-Z0-9.\-X/]/g, '')
}
function categoryOf(sku, aiCategory) {
  const u = normSku(sku)
  if (aiCategory === 'gap' || u === 'GAP' || u === 'OPEN') return 'gap'
  if (aiCategory === 'appliance' || APPLIANCE_RE.test(u) || /^(FRIDGE|FRG|RNG|MIC|OTR|DW-|HOOD)/.test(u)) return 'appliance'
  if (FILLER_RE.test(u)) return 'filler'
  if (/^(CROWN|MOLD|LR|SCRIBE|VALANCE|LRM|CM)/.test(u)) return 'trim'
  if (aiCategory === 'filler' || aiCategory === 'panel' || aiCategory === 'trim') return aiCategory === 'trim' ? 'trim' : 'filler'
  return 'cabinet'
}

// ── CLASSIFY ─────────────────────────────────────────────────────────────────
const CLASSIFY_PROMPT = (pages) => `You are sorting pages of a multifamily architectural plan set for a CABINET takeoff.
You are given ${pages.length} page thumbnail(s), in this order: ${pages.map(p => 'page ' + p.n).join(', ')}.
Text pulled from each page's text layer (may be empty for scanned sets):
${pages.map(p => `--- page ${p.n} ---\n${(p.text || '').slice(0, 700)}`).join('\n')}

Tag EACH page with exactly one tag:
- "unit_matrix": a table of unit types / plan types with counts (unit mix, unit matrix, unit count by floor/building)
- "amenity_matrix": a table or schedule of amenity / common-area rooms (clubhouse, leasing, fitness, mail, coffee bar) that get casework
- "elevation": INTERIOR ELEVATIONS showing cabinets in front view (kitchen, bath vanity, laundry, amenity casework). Enlarged unit plan sheets that ALSO contain cabinet elevations count as "elevation".
- "unit_plan": enlarged unit floor plans WITHOUT cabinet elevations
- "spec": finish schedule, casework spec, material legend, door/hardware spec for cabinets
- "ignore": everything else (cover, code, site, structural, MEP, life safety, building elevations/exteriors, details, sections, roof)

Building EXTERIOR elevations are "ignore", not "elevation".
Also give the sheet number (e.g. "A4.10") and short sheet title if visible, and any unit type names shown (e.g. ["A1","A1-R","B2 TYPE A"]).

Return ONLY a JSON array, one object per page:
[{"n":12,"tag":"elevation","sheet":"A4.10","title":"Enlarged Unit Plans - A1","unit_types":["A1"],"confidence":"high"}]`

async function classify(body) {
  const pages = body.pages || []
  if (!pages.length) return { pages: [] }
  const content = []
  pages.forEach(p => {
    content.push({ type: 'text', text: `Page ${p.n}:` })
    content.push(imgBlock(p.image))
  })
  content.push({ type: 'text', text: CLASSIFY_PROMPT(pages) })
  const { text, model } = await callModel(CLASSIFY_MODELS, content, 2000)
  const arr = parseJSON(text, '[') || []
  const valid = new Set(['unit_matrix', 'amenity_matrix', 'elevation', 'unit_plan', 'spec', 'ignore'])
  return {
    model,
    pages: pages.map(p => {
      const hit = arr.find(a => Number(a.n) === Number(p.n)) || {}
      return {
        n: p.n,
        tag: valid.has(hit.tag) ? hit.tag : 'ignore',
        sheet: hit.sheet || null,
        title: hit.title || null,
        unit_types: Array.isArray(hit.unit_types) ? hit.unit_types : [],
        confidence: hit.confidence || 'low',
      }
    }),
  }
}

// ── MATRIX ───────────────────────────────────────────────────────────────────
const MATRIX_PROMPT = (isAmenity, hasTiles) => `You are reading ${isAmenity ? 'an AMENITY / common-area schedule' : 'a UNIT MATRIX (unit mix / unit count table)'} from a multifamily plan set.
${hasTiles ? 'The FIRST image is the whole table. The following images are zoomed-in pieces of that same table for reading small text — they overlap, so never add numbers from two zoom images together; use them only to read values.\n' : ''}
${isAmenity
    ? `List every amenity / common-area room that would get cabinets or casework (kitchens, coffee bars, mail rooms, leasing, fitness, restrooms with vanities, work rooms). Quantity = number of those rooms (usually 1).`
    : `List EVERY unit type and its TOTAL count across the whole project.
- If counts are broken out by floor or building, ADD them up across all floors/buildings for each type.
- Keep these as SEPARATE types exactly as named: mirrored/reverse ("-R", "REV"), ADA / Type A / UFAS / HC, and any suffix variants (A1, A1.1, A1-R).
- Use the unit type names exactly as printed.`}
If the table lists the actual UNIT NUMBERS for a type (e.g. 101, 124, 201 ...), return them in unit_numbers. Otherwise use [].
If the table prints a grand total, give it as printed_total. Otherwise null.

Return ONLY JSON:
{"units":[{"name":"A1","qty":24,"is_amenity":${isAmenity},"unit_numbers":["101","124","201"]}],"printed_total":${isAmenity ? 'null' : '340'},"notes":""}`

function normName(n) { return String(n || '').toUpperCase().replace(/\s+/g, ' ').trim() }

async function readMatrix(body) {
  const isAmenity = body.matrixKind === 'amenity'
  const images = body.images || []
  if (!images.length) throw new Error('No image sent')
  const content = [...images.map(imgBlock), { type: 'text', text: MATRIX_PROMPT(isAmenity, images.length > 1) }]
  const reads = await Promise.all([0, 1].map(() => callModel(READ_MODELS, content, 4000)))
  const parsed = reads.map(r => parseJSON(r.text) || { units: [] })
  const a = parsed[0], b = parsed[1]
  const mapB = new Map((b.units || []).map(u => [normName(u.name), Number(u.qty) || 0]))
  const names = new Set([...(a.units || []).map(u => normName(u.name)), ...mapB.keys()])
  const mapA = new Map((a.units || []).map(u => [normName(u.name), Number(u.qty) || 0]))
  const units = [...names].map(n => {
    const qa = mapA.get(n), qb = mapB.get(n)
    const agreed = qa !== undefined && qb !== undefined && qa === qb
    return {
      name: (a.units || []).find(u => normName(u.name) === n)?.name || (b.units || []).find(u => normName(u.name) === n)?.name || n,
      qty: qa ?? qb ?? 0,
      alt_qty: agreed ? null : (qa === undefined ? null : qb ?? null),
      is_amenity: isAmenity,
      unit_numbers: ((a.units || []).find(u => normName(u.name) === n)?.unit_numbers || (b.units || []).find(u => normName(u.name) === n)?.unit_numbers || []).map(String),
      status: agreed ? 'agreed' : 'review',
    }
  })
  return {
    model: reads[0].model,
    units,
    printed_total: a.printed_total ?? b.printed_total ?? null,
    notes: [a.notes, b.notes].filter(Boolean).join(' | '),
  }
}

// ── ELEVATION ────────────────────────────────────────────────────────────────
const ELEVATION_PROMPT = (ctx, hasTiles) => `You are an expert cabinet takeoff specialist for MDSG (multifamily cabinet distributor).
You are looking at ONE cabinet elevation (or one small group of elevations of the same room) cropped from an architectural plan sheet.
${ctx.label ? `User label for this crop: "${ctx.label}".` : ''}
${ctx.sheet ? `Sheet: ${ctx.sheet}.` : ''}
${hasTiles ? `The FIRST image is the whole elevation. The other images are overlapping ZOOMED pieces of the same elevation, left-to-right / top-to-bottom, for reading small dimensions and tags. NEVER count a cabinet twice because it appears in two zoom images — count from the whole elevation and use the zooms only to read sizes.` : ''}

TASK: list everything shown in FRONT VIEW, run by run, LEFT TO RIGHT, with its WIDTH in inches,
so the elevation can be redrawn to scale. Use two runs: "wall" (upper level) and "base" (floor level).
- Each run must cover the FULL elevation width from left to right. Appliances and open spaces take up width too:
  put them in the run as items (category "appliance" e.g. {"sku":"FRIDGE","width":36}, {"sku":"DW","width":24}, {"sku":"RANGE","width":30},
  an over-range microwave or hood hangs UNDER the wall cabinet above the range: list it in the WALL run immediately AFTER that wall cabinet,
  with the SAME width and "stacked": true — it takes NO extra width ({"sku":"OTR MICRO","width":30,"category":"appliance","stacked":true}),
  and empty wall / open space as {"sku":"GAP","width":N,"category":"gap"}.
- ORDER CHECK: the dimension string under the elevation lists the widths left to right (e.g. 24" | 33" | 24" | 30" | 15" | 33").
  Match each item to its dimension segment in that order. The sink base sits under the faucet / window; the dishwasher (24", no door
  pulls or toe kick, usually beside the sink) and a 24" base cabinet look alike — use the faucet, hinge lines and drawer lines to tell them apart.
- The wall run and base run should add up to the SAME overall length. If they don't, re-check before answering.
- Tall cabinets (pantry / utility UC, P, T) go in the BASE run; put a GAP of the same width in the wall run above them.
- Wall cabinets that are NOT top-aligned at 96" AFF (e.g. stacked to the ceiling over a range or fridge) get "top_aff".
- Fillers and base/return panels get their real width (e.g. 3, 1.5).

RULES
1. If the drawing prints cabinet tags / SKUs, copy them exactly.
2. Otherwise build the SKU from what you see and the dimension strings:
   W=Wall W[width][height] (W3030, W1536, W3612 over fridge) · WBC=Wall bridge · WO=Wall open
   B=Base B[w] (single door/drawer) · DB=Drawer base DB[w]-[drawer count] (DB18-3) · SB=Sink base SB[w]
   BB=Blind base · BMC=Base microwave · P or PT=Pantry/tall P[w][h]x[d] (P1884x24) · LT/LC=Linen
   VB=Vanity base VB[w] · VDB=Vanity drawer base VDB[w]-[drawers] · VSB=Vanity sink base VSB[w]
   UC=Utility/tall UC[w][h]X[d] (UC1596X24) · W[w][h]X24 = 24"-deep wall over fridge (W3624X24)
   ADA/accessible (lowered 32.5" or knee-space) cabinets: add -32.5 (B18-32.5) or note ADA in description.
   Standard widths: 9,12,15,18,21,24,27,30,33,36,39,42,45,48 — cabinet widths come in 3" INCREMENTS ONLY.
   NEVER invent an off-grid size: there is no W2830 or B28. A 28" opening = the next size DOWN plus a filler
   (27" cabinet + F1 filler). Wall heights: 12,15,18,24,30,36,42.
3. Count DRAWERS from the drawer fronts you can see (DB18-3 vs DB18-4).
4. Fillers / end panels go in the run with category "filler" (WF330 = wall filler 3x30, F3 / BF3 base filler, BRP1.5S = base return panel, BEP / REP end panels). Toe kick, scribe and crown: category "trim".
5. Appliances (range, DW, fridge, OTR microwave, hood) are NOT cabinets — category "appliance" in the runs (for spacing) and also list them in "appliances".
6. A cabinet drawn in SIDE view at the edge of this elevation (a return / corner seen from the side) belongs to the adjoining elevation. Do NOT put it in the runs; list it in "edge_returns".
7. Be honest: if a width or height is a guess, set confidence "low".

Return ONLY JSON:
{"label":"Unit A1 Kitchen","room":"kitchen","unit_types_shown":["A1"],
 "runs":[{"level":"wall","left_to_right":[{"sku":"W3624X24","width":36,"desc":"Wall 36x24 over fridge","category":"cabinet","confidence":"high"},{"sku":"W2442","width":24,"desc":"Wall 24x42","category":"cabinet","confidence":"high"},{"sku":"W3018","width":30,"desc":"Wall 30x18 over range","category":"cabinet","confidence":"high"},{"sku":"OTR MICRO","width":30,"category":"appliance","stacked":true},{"sku":"W1536","width":15,"desc":"Wall 15x36","category":"cabinet","confidence":"high"}]},
         {"level":"base","left_to_right":[{"sku":"FRIDGE","width":36,"category":"appliance"},{"sku":"BRP1.5S","width":1.5,"category":"filler"},{"sku":"DW","width":24,"category":"appliance"},{"sku":"SB33","width":33,"desc":"Sink base 33","category":"cabinet","confidence":"high"}]}],
 "appliances":["range 30","dishwasher"],"edge_returns":[],"notes":""}
room must be one of: kitchen, bath, laundry, amenity, other.
ROOM CHECK: if the drawing shows a toilet, tub, shower, mirror, medicine cabinet, towel bar or vanity (V-series sinks at 30-34" AFF), room is "bath" — even if the sheet title says KITCHEN. Range, fridge, dishwasher, OTR microwave or a kitchen sink base = "kitchen". Washer/dryer = "laundry". Use the elevation's own title (e.g. "BATH", "KITCHEN") when it is printed under the drawing.`

// Leedo cabinets come in 3" width increments only — snap anything off-grid
// down to the nearest real size and make up the difference with a filler.
const STD_WIDTHS = [9, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39, 42, 45, 48]
function snapToGrid(it, sku, cat) {
  if (cat !== 'cabinet') return null
  const w = Number(it.width)
  if (!w || w < 9 || w > 48 || STD_WIDTHS.includes(w)) return null
  const snapped = [...STD_WIDTHS].reverse().find(s => s <= w)
  if (!snapped) return null
  const diff = Math.round((w - snapped) * 100) / 100
  // rebuild the SKU: replace the width digits (the first number group starts with the width)
  const m = sku.match(/^([A-Z]+)(\d+)(.*)$/)
  let fixed = sku
  if (m && m[2].startsWith(String(w))) fixed = m[1] + String(snapped) + m[2].slice(String(w).length) + m[3]
  return { fixed, snapped, diff, original: sku }
}

function aggregate(read) {
  const map = new Map()
  for (const run of read?.runs || []) {
    for (const it of run.left_to_right || []) {
      let sku = normSku(it.sku)
      if (!sku) continue
      const cat = categoryOf(sku, it.category)
      if (cat === 'appliance' || cat === 'gap') continue
      let snapNote = null
      const snap = snapToGrid(it, sku, cat)
      if (snap) {
        sku = snap.fixed
        snapNote = `AUTO-CORRECTED from ${snap.original} — ${it.width}" is not a real Leedo size (3" increments); drawn as ${snap.snapped}" cab + ${snap.diff}" filler. VERIFY.`
        if (snap.diff >= 0.5) {
          const fk = 'F' + snap.diff
          const fcur = map.get(fk) || { sku: fk, qty: 0, desc: `filler (auto, from ${snap.original})`, category: 'filler', low: true, level: run.level }
          fcur.qty += 1
          map.set(fk, fcur)
        }
      }
      let catNote = null
      if (cat === 'cabinet' && !isValidLeedoSku(sku)) catNote = 'NOT IN LEEDO SPEC BOOK (11/13/25) — verify size or pick the nearest catalog SKU.'
      const cur = map.get(sku) || { sku, qty: 0, desc: snapNote || catNote || it.desc || '', category: cat, low: false, level: run.level }
      cur.qty += 1
      if (it.confidence === 'low' || snapNote || catNote) cur.low = true
      if (snapNote && !String(cur.desc).includes('AUTO-CORRECTED')) cur.desc = snapNote
      else if (catNote && !String(cur.desc).includes('SPEC BOOK')) cur.desc = catNote
      map.set(sku, cur)
    }
  }
  return map
}

function vote(maps) {
  const skus = new Set(maps.flatMap(m => [...m.keys()]))
  const items = []
  for (const sku of skus) {
    const qtys = maps.map(m => m.get(sku)?.qty || 0)
    const meta = maps.map(m => m.get(sku)).find(Boolean)
    const counts = {}
    qtys.forEach(q => { counts[q] = (counts[q] || 0) + 1 })
    const [bestQ, bestN] = Object.entries(counts).sort((x, y) => y[1] - x[1])[0]
    let qty = Number(bestN) >= 2 ? Number(bestQ) : [...qtys].sort((x, y) => x - y)[Math.floor(qtys.length / 2)]
    let status = qtys.every(q => q === qtys[0]) ? 'agreed' : Number(bestN) >= 2 ? 'majority' : 'review'
    if (meta?.low && status === 'agreed') status = 'check'
    if (qty === 0 && status !== 'review') continue          // majority says it isn't there
    items.push({ sku, qty, desc: meta?.desc || '', category: meta?.category || 'cabinet', level: meta?.level || '', status, reads: qtys })
  }
  const order = { wall: 0, tall: 1, base: 2, vanity: 3 }
  return items.sort((a, b) => (a.category === 'cabinet' ? 0 : 1) - (b.category === 'cabinet' ? 0 : 1)
    || (order[a.level] ?? 9) - (order[b.level] ?? 9) || a.sku.localeCompare(b.sku))
}

function sameCabinets(m1, m2) {
  const keys = new Set([...m1.keys(), ...m2.keys()])
  for (const k of keys) if ((m1.get(k)?.qty || 0) !== (m2.get(k)?.qty || 0)) return false
  return true
}

async function readElevation(body) {
  const images = body.images || []
  if (!images.length) throw new Error('No image sent')
  const ctx = body.context || {}
  const content = [...images.map(imgBlock), { type: 'text', text: ELEVATION_PROMPT(ctx, images.length > 1) }]
  const first = await Promise.all([0, 1].map(() => callModel(READ_MODELS, content, 6000)))
  const parsed = first.map(r => parseJSON(r.text)).filter(Boolean)
  if (!parsed.length) throw new Error('AI did not return readable JSON — try a tighter crop')
  let maps = parsed.map(aggregate)
  let readsUsed = parsed.length
  if (maps.length < 2 || !sameCabinets(maps[0], maps[1])) {
    const third = parseJSON((await callModel(READ_MODELS, content, 6000)).text)
    if (third) { parsed.push(third); maps.push(aggregate(third)); readsUsed++ }
  }
  const items = vote(maps)
  const voted = new Map(items.filter(i => i.category === 'cabinet').map(i => [i.sku, { qty: i.qty }]))
  const cabOnly = m => new Map([...m].filter(([, v]) => v.category === 'cabinet'))
  let best = maps.findIndex(m => sameCabinets(cabOnly(m), voted))
  if (best === -1) best = 0
  const runs = (parsed[best].runs || []).map(r => ({
    level: r.level === 'wall' ? 'wall' : 'base',
    left_to_right: (r.left_to_right || []).filter(it => it && it.sku).map(it => {
      const sku = normSku(it.sku) || 'GAP'
      return { sku, width: Number(it.width) || null, category: categoryOf(sku, it.category),
        ...(it.top_aff ? { top_aff: Number(it.top_aff) } : {}), ...(it.height ? { height: Number(it.height) } : {}), ...(it.stacked ? { stacked: true } : {}) }
    }),
  })).filter(r => r.left_to_right.length)
  const base = parsed[0]
  return {
    model: first[0].model,
    label: base.label || ctx.label || '',
    room: base.room || 'other',
    unit_types_shown: base.unit_types_shown || [],
    appliances: base.appliances || [],
    edge_returns: [...new Set(parsed.flatMap(p => p.edge_returns || []))],
    notes: [...new Set(parsed.map(p => p.notes).filter(Boolean))].join(' | '),
    reads_used: readsUsed,
    unanimous: items.every(i => i.status === 'agreed'),
    items,
    runs,
  }
}

// ── floor plan: which side of each marked box is the wall, and is the elevation mirrored? ──
const FLOOR_PROMPT = (boxes) => `This is part of an architect's FLOOR PLAN for one apartment unit. The user drew numbered colored boxes on it; each box marks where one cabinet elevation sits.

Boxes:
${boxes.map(b => `#${b.n}: "${b.label}" (${b.room})${b.island ? ' - user says this is an ISLAND/peninsula' : ''}
   base cabinets left-to-right as drawn in the elevation: ${b.base.join(', ') || '(none)'}
   wall cabinets left-to-right as drawn in the elevation: ${b.wall.join(', ') || '(none)'}`).join('\n')}

For EACH box answer, looking at the floor plan exactly as the image is oriented (top of image = "top"):
1. wall_side: which side of the box the WALL behind the cabinets is on: "top", "bottom", "left" or "right". If the cabinets stand free with no wall behind them (island / peninsula seating side), answer "island".
2. doors_face (islands only, else null): which way the cabinet doors face: "top", "bottom", "left" or "right".
3. reversed: the elevation is drawn as seen by a person standing in front of the cabinet doors, facing them. Compare the elevation's left-to-right order with the floor plan symbols (range burners, sink bowl, dishwasher, fridge, toilet, tub, lavatory bowl, end panels). If that person would see the order MIRRORED from the elevation, reversed=true; if it matches, false.
4. confidence: "high" or "low".

Return ONLY JSON: {"boxes":[{"n":1,"wall_side":"bottom","doors_face":null,"reversed":false,"confidence":"high","why":"short reason"}],"notes":""}`

async function readFloor({ images, boxes }) {
  const content = [
    ...images.map(im => ({ type: 'image', source: { type: 'base64', media_type: im.media_type || 'image/jpeg', data: im.data } })),
    { type: 'text', text: FLOOR_PROMPT(boxes || []) },
  ]
  const reads = (await Promise.all([0, 1].map(() => callModel(READ_MODELS, content, 2500)))).map(r => parseJSON(r.text)).filter(Boolean)
  if (!reads.length) throw new Error('The AI did not return a readable answer for the floor plan.')
  const [a, b] = reads
  const out = (a.boxes || []).map(x => {
    const y = (b?.boxes || []).find(z => z.n === x.n)
    const agree = !y || (y.wall_side === x.wall_side && !!y.reversed === !!x.reversed)
    return { ...x, reversed: !!x.reversed, status: agree && x.confidence !== 'low' ? 'agreed' : 'check' }
  })
  return { boxes: out, notes: [a.notes, b?.notes].filter(Boolean).join(' | ') }
}

// ── handler ──────────────────────────────────────────────────────────────────
export async function POST(request) {
  try {
    const body = await request.json()
    let result
    if (body.kind === 'classify') result = await classify(body)
    else if (body.kind === 'matrix') result = await readMatrix(body)
    else if (body.kind === 'elevation') result = await readElevation(body)
    else if (body.kind === 'floor') result = await readFloor(body)
    else return Response.json({ error: 'Unknown kind' }, { status: 400 })
    return Response.json({ success: true, ...result })
  } catch (err) {
    console.error('[portal/read]', err)
    return Response.json({ success: false, error: err.message || String(err) }, { status: 500 })
  }
}
