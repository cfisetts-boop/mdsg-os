import { createClient } from '@supabase/supabase-js'

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
)

const clean = (s) => String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()

// POST /api/inbound-mail?key=...
// Receives emails BCC'd to the OS mailbox (Resend inbound webhook, or the same
// SUBJECT:/FROM:/BODY: plain-text format Power Automate already sends to /api/inbound-rfq).
// Matches the email to a job by name; a single confident match files the email and its
// attachments straight into that job's Files. Anything else lands in the Unfiled Email
// queue on the Dashboard for one-click filing.
export async function POST(request) {
  try {
    const { searchParams } = new URL(request.url)
    if (!process.env.INBOUND_RFQ_KEY || searchParams.get('key') !== process.env.INBOUND_RFQ_KEY)
      return Response.json({ error: 'unauthorized' }, { status: 401 })

    let subject = '', from = '', bodyText = '', attachments = []
    const rawText = await request.text()
    try {
      const j = JSON.parse(rawText)
      const d = j.type === 'email.received' && j.data ? j.data : j   // Resend webhook or plain JSON
      subject = d.subject || ''
      from = typeof d.from === 'object' ? (d.from?.email || d.from?.address || JSON.stringify(d.from)) : (d.from || '')
      bodyText = d.text || d.body || String(d.html || '')
      const atts = Array.isArray(d.attachments) ? d.attachments : []
      for (const a of atts) {
        const b64 = a.content || a.content_b64 || a.data
        if (b64 && typeof b64 === 'string') attachments.push({ name: a.filename || a.name || 'attachment', b64, type: a.content_type || a.contentType || 'application/octet-stream' })
      }
      if (d.attachment_b64) attachments.push({ name: d.attachment_name || 'attachment.pdf', b64: d.attachment_b64, type: 'application/pdf' })
    } catch {
      const sm = rawText.match(/^SUBJECT:\s*(.*)$/m)
      const fm = rawText.match(/^FROM:\s*(.*)$/m)
      const bi = rawText.indexOf('BODY:')
      subject = sm ? sm[1].trim() : ''
      from = fm ? fm[1].trim() : ''
      bodyText = bi > -1 ? rawText.substring(bi + 5).trim() : rawText
    }
    bodyText = String(bodyText).replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
    if (!subject && !bodyText) return Response.json({ error: 'empty message' }, { status: 400 })

    // ── match to a job by name (subject first, then body) ──
    const { data: jobs } = await supabase.from('jobs').select('id, name').or('pending_review.is.null,pending_review.eq.false')
    const hayS = norm(subject), hayB = norm(bodyText)
    const hits = (jobs || []).filter(j => {
      const n = norm(j.name)
      return n.length >= 5 && (hayS.includes(n) || hayB.includes(n))
    })
    // prefer a subject-line match when the body matches several
    let match = hits.length === 1 ? hits[0] : null
    if (!match && hits.length > 1) {
      const subjHits = hits.filter(j => hayS.includes(norm(j.name)))
      if (subjHits.length === 1) match = subjHits[0]
    }

    const ts = Date.now()
    const emailTxt = `FROM: ${from}\r\nDATE: ${new Date().toISOString()}\r\nSUBJECT: ${subject}\r\n\r\n${bodyText}`
    const prefix = match ? `${match.id}` : `_unfiled/${ts}`
    const stored = []

    const put = async (path, bytes, contentType) => {
      const { error } = await supabase.storage.from('job-files').upload(path, bytes, { contentType, upsert: true })
      if (!error) stored.push(path)
      return !error
    }

    await put(`${prefix}/Email__${ts}_${clean(subject) || 'email'}.txt`, Buffer.from(emailTxt, 'utf8'), 'text/plain')
    for (const a of attachments.slice(0, 10)) {
      try { await put(`${prefix}/Email__${ts}_${clean(a.name)}`, Buffer.from(a.b64, 'base64'), a.type) } catch {}
    }

    if (match) {
      await supabase.from('activity_log').insert({ job_id: match.id, user_name: 'OS Mail', action: `📧 Email filed: ${subject.slice(0, 120)} (from ${from})` })
      return Response.json({ ok: true, filed_to: match.name, files: stored.length })
    }

    await supabase.from('inbound_mail').insert({
      subject: subject.slice(0, 300), from_addr: from.slice(0, 200), body: bodyText.slice(0, 4000),
      attachments: stored, status: 'new',
    })
    return Response.json({ ok: true, filed_to: null, queued: true, files: stored.length })
  } catch (e) {
    return Response.json({ error: String(e?.message || e) }, { status: 500 })
  }
}
