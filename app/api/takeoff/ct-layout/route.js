/**
 * POST /api/takeoff/ct-layout
 * Reads an ENLARGED UNIT PLAN (plus any kitchen / bath elevations) for ONE unit
 * type and returns the countertop PIECES the Countertop Layout PDF draws:
 *   perimeter pieces K1, K2… with L-returns and range/appliance openings,
 *   islands, vanities (with sink counts), other tops (laundry, desk).
 *
 * Two independent AI reads run in parallel. If their square footage or piece
 * counts disagree, the result comes back flagged for review instead of guessed.
 *
 * Body: multipart form — files (PDF page or images, ≤4), typeName
 */
import Anthropic from '@anthropic-ai/sdk'

export const maxDuration = 180

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
const MODELS = (process.env.CT_LAYOUT_MODEL ? [process.env.CT_LAYOUT_MODEL] : [])
  .concat(['claude-opus-5-5', 'claude-opus-4-7', 'claude-opus-4-6'])

async function callModel(content) {
  let lastErr
  for (const model of MODELS) {
    try {
      const res = await anthropic.messages.create({ model, max_tokens: 4000, messages: [{ role: 'user', content }] })
      return { text: res.content.filter(b => b.type === 'text').map(b => b.text).join('\n'), model }
    } catch (err) {
      lastErr = err
      const msg = String(err?.message || '')
      if (err?.status === 404 || (/model/i.test(msg) && /not.?found|invalid|does not exist/i.test(msg))) continue
      throw err
    }
  }
  throw lastErr
}

function parseJSON(raw) {
  const t = String(raw || '').replace(/```json|```/g, '')
  const s = t.indexOf('{'), e = t.lastIndexOf('}')
  if (s === -1 || e === -1) return null
  try { return JSON.parse(t.substring(s, e + 1)) } catch { return null }
}

const PROMPT = (typeName) => `You are a countertop estimator for MDSG (multifamily cabinets & countertops).
These drawings are for unit type "${typeName}": an enlarged unit floor plan (top-down) and possibly kitchen / bath elevations.
Lay out every COUNTERTOP PIECE for ONE unit, in inches, the way a fabricator's layout sheet would.

HOW TO MEASURE
- Use printed dimension strings first. Cabinet tags tell widths too (B18 = 18", SB36 = 36", DB15 = 15", VSB30 = 30").
- If you must scale from the plan, say so in "notes" and set confidence "low". Plans are usually 1/4" = 1'-0".
- Counter depth: kitchen perimeter 25" (2cm/3cm top over 24" cabinets) unless dimensioned. Vanities 22" unless dimensioned. Island depth from the plan.

KITCHEN PERIMETER (counters against walls)
- List pieces in order, left to right as you face the main kitchen wall.
- A counter that turns a corner with no seam is ONE piece with an L-return:
  length_in = the main leg (outside to outside), return_in = the full return leg measured to the outside corner (so it INCLUDES the 25" depth), return_side = "right" or "left".
- A range / cooktop / freestanding appliance between two counters is an OPENING, not countertop:
  put opening_after_in (e.g. 30) and opening_label ("RANGE") on the piece to its LEFT, and start a new piece after it.
- The fridge at the END of a run is not an opening — just end the piece there (mention it in note).
- The dishwasher sits UNDER the counter: the counter is continuous over it (do not split).
- Sinks: count sink cutouts on each piece (a double-bowl kitchen sink = 1 cutout).

ISLANDS / PENINSULAS (free-standing tops): length_in x depth_in, sinks, note (e.g. "seating overhang side").
VANITIES: one per bath. length_in x depth_in, sinks (double vanity = 2), splash true if a back splash is shown or typical. Note ADA / open-below / offset sink.
OTHER TOPS: laundry, desk, bar, built-in tops.
Do NOT include backsplash tile, window sills or shower curbs.

Return ONLY JSON:
{"unit_type":"${typeName}","sheet":"A-701",
 "perimeter":[{"id":"K1","length_in":31,"depth_in":25,"return_in":0,"return_side":"right","opening_after_in":30,"opening_label":"RANGE","sinks":0,"note":"fridge at left end"},
              {"id":"K2","length_in":74,"depth_in":25,"return_in":52.5,"return_side":"right","opening_after_in":0,"opening_label":"","sinks":0,"note":""}],
 "islands":[{"id":"I1","length_in":75,"depth_in":42,"sinks":1,"note":"double bowl U/M; seating side"}],
 "vanities":[{"id":"V1","label":"Master Bath Vanity","length_in":49.5,"depth_in":22,"sinks":1,"splash":true,"note":""}],
 "others":[],
 "confidence":"high","notes":""}`

const n = v => Math.max(0, Number(v) || 0)
function cleanRead(j) {
  if (!j) return null
  const piece = (p, def) => ({
    id: String(p.id || ''), label: String(p.label || ''),
    length_in: n(p.length_in), depth_in: n(p.depth_in) || def,
    return_in: n(p.return_in), return_side: p.return_side === 'left' ? 'left' : 'right',
    opening_after_in: n(p.opening_after_in), opening_label: String(p.opening_label || '').toUpperCase(),
    sinks: Math.round(n(p.sinks)), splash: p.splash !== false, note: String(p.note || ''),
  })
  return {
    sheet: j.sheet || '',
    perimeter: (j.perimeter || []).map(p => piece(p, 25)).filter(p => p.length_in > 0),
    islands: (j.islands || []).map(p => piece(p, 42)).filter(p => p.length_in > 0),
    vanities: (j.vanities || []).map(p => piece(p, 22)).filter(p => p.length_in > 0),
    others: (j.others || []).map(p => piece(p, 25)).filter(p => p.length_in > 0),
    confidence: j.confidence || 'low',
    notes: j.notes || '',
  }
}
function summary(r) {
  const area = p => p.length_in * p.depth_in + (p.return_in > p.depth_in ? (p.return_in - p.depth_in) * p.depth_in : 0)
  const sf = arr => arr.reduce((t, p) => t + area(p), 0) / 144
  return {
    kitchenSF: sf(r.perimeter) + sf(r.others), islandSF: sf(r.islands), vanitySF: sf(r.vanities),
    pieces: r.perimeter.length + r.islands.length + r.vanities.length + r.others.length,
    sinks: [...r.perimeter, ...r.islands, ...r.vanities, ...r.others].reduce((t, p) => t + p.sinks, 0),
  }
}
const close = (a, b, tol) => Math.abs(a - b) <= Math.max(tol, 0.05 * Math.max(a, b))

export async function POST(request) {
  try {
    const form = await request.formData()
    const files = form.getAll('files').slice(0, 4)
    const typeName = String(form.get('typeName') || 'Unit')
    if (!files.length) return Response.json({ success: false, error: 'No files uploaded' }, { status: 400 })

    const blocks = await Promise.all(files.map(async f => {
      const data = Buffer.from(await f.arrayBuffer()).toString('base64')
      const type = f.type || ''
      if (type === 'application/pdf' || /\.pdf$/i.test(f.name || '')) {
        return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
      }
      return { type: 'image', source: { type: 'base64', media_type: type.startsWith('image/') ? type : 'image/jpeg', data } }
    }))
    const content = [...blocks, { type: 'text', text: PROMPT(typeName) }]

    const reads = await Promise.all([callModel(content), callModel(content)])
    const parsed = reads.map(r => cleanRead(parseJSON(r.text))).filter(Boolean)
    if (!parsed.length) return Response.json({ success: false, error: 'AI did not return a readable layout. Try a clearer plan page.' }, { status: 422 })

    const a = parsed[0], b = parsed[1]
    let agree = false, diff = []
    if (b) {
      const sa = summary(a), sb = summary(b)
      if (!close(sa.kitchenSF, sb.kitchenSF, 1.5)) diff.push(`kitchen ${sa.kitchenSF.toFixed(1)} vs ${sb.kitchenSF.toFixed(1)} SF`)
      if (!close(sa.islandSF, sb.islandSF, 1.5)) diff.push(`island ${sa.islandSF.toFixed(1)} vs ${sb.islandSF.toFixed(1)} SF`)
      if (!close(sa.vanitySF, sb.vanitySF, 1)) diff.push(`vanity ${sa.vanitySF.toFixed(1)} vs ${sb.vanitySF.toFixed(1)} SF`)
      if (sa.sinks !== sb.sinks) diff.push(`sinks ${sa.sinks} vs ${sb.sinks}`)
      agree = diff.length === 0
    }
    // when they disagree, keep the read with more pieces found (less likely to have missed a top)
    const best = b && !agree && summary(b).pieces > summary(a).pieces ? b : a

    return Response.json({
      success: true, model: reads[0].model, unit_type: typeName,
      layout: best, agree, reads: parsed.length, review: agree ? [] : (b ? diff : ['only one read succeeded']),
      summary: summary(best),
    })
  } catch (err) {
    console.error('ct-layout error:', err)
    return Response.json({ success: false, error: err.message }, { status: 500 })
  }
}
