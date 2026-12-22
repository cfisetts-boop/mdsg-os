import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';
import { PDFDocument } from 'pdf-lib';

export const maxDuration = 300;

const client = new Anthropic();

const PROMPT = `You are analyzing a multifamily apartment construction plan set for a cabinet and countertop takeoff.

Classify EVERY single page in this PDF. Return ONLY a valid JSON array — no markdown, no explanation, no extra text.

Page type definitions:
- "elevation": cabinet elevation drawings showing cabinet door and drawer layout — THESE ARE THE MOST IMPORTANT PAGES
- "floor_plan": unit floor plan showing room layout and dimensions
- "unit_schedule": table listing unit types, quantities, and square footages
- "finish_schedule": finish, material, or specification schedules
- "amenity": common area plans — clubhouse, fitness center, leasing office, lobby, mail room, pool deck
- "site_plan": site layout or building location plan
- "detail": construction detail drawings
- "cover_sheet": title page, index page, or sheet list
- "other": mechanical, electrical, plumbing, structural, or anything not listed above

For each page return exactly these four fields:
- page: page number starting at 1
- type: one of the exact strings listed above
- label: short description, max 6 words (e.g. "Unit 1A kitchen elevation", "Unit count schedule", "Clubhouse floor plan")
- unit_type: for floor_plan and elevation pages only, the unit type shown such as "1A", "2B", "1A-ADA". For all other pages use null.

Return ONLY a JSON array like this, nothing else:
[{"page":1,"type":"cover_sheet","label":"Title sheet and index","unit_type":null},{"page":2,"type":"elevation","label":"Unit 1A kitchen elevation","unit_type":"1A"}]`;

async function classifyChunk(b64, chunkNote) {
  const response = await client.messages.create({
    model: 'claude-opus-4-6',
    max_tokens: 4096,
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b64 } },
        { type: 'text', text: (chunkNote ? chunkNote + '\n\n' : '') + PROMPT },
      ],
    }],
  });
  const rawText = response.content[0].text.trim();
  const jsonStart = rawText.indexOf('[');
  const jsonEnd = rawText.lastIndexOf(']');
  if (jsonStart === -1 || jsonEnd === -1) throw new Error('No JSON array in AI response: ' + rawText.substring(0, 300));
  return JSON.parse(rawText.substring(jsonStart, jsonEnd + 1));
}

export async function POST(request) {
  try {
    const { pdfBase64, storagePath } = await request.json();

    // Big plan sets are uploaded to storage by the browser (Vercel caps request
    // bodies at ~4.5MB) — the route pulls the bytes from storage instead.
    let pdfBytes;
    if (storagePath) {
      const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
      const { data: fileData, error: dlErr } = await supabase.storage.from('job-files').download(storagePath);
      if (dlErr || !fileData) return Response.json({ error: 'Could not read uploaded plan set from storage: ' + (dlErr?.message || 'empty') }, { status: 400 });
      pdfBytes = Buffer.from(await fileData.arrayBuffer());
    } else if (pdfBase64) {
      pdfBytes = Buffer.from(pdfBase64, 'base64');
    } else {
      return Response.json({ error: 'No PDF data received' }, { status: 400 });
    }

    console.log('Starting page classification...');

    // Claude reads at most ~100 PDF pages per call — chunk big sets and stitch
    // the page numbers back together.
    const CHUNK = 85;
    const srcDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    const totalPdfPages = srcDoc.getPageCount();
    let classification = [];
    if (totalPdfPages <= CHUNK) {
      classification = await classifyChunk(pdfBytes.toString('base64'), null);
    } else {
      for (let s = 0; s < totalPdfPages; s += CHUNK) {
        const count = Math.min(CHUNK, totalPdfPages - s);
        const nd = await PDFDocument.create();
        const pages = await nd.copyPages(srcDoc, Array.from({ length: count }, (_, i) => s + i));
        pages.forEach(p => nd.addPage(p));
        const bytes = await nd.save();
        const note = `NOTE: This PDF is pages ${s + 1}-${s + count} of a ${totalPdfPages}-page plan set, split for processing. Number the pages starting at 1 for THIS excerpt only.`;
        const part = await classifyChunk(Buffer.from(bytes).toString('base64'), note);
        for (const p of part) classification.push({ ...p, page: (Number(p.page) || 0) + s });
      }
    }

    // Count pages by type
    const summary = classification.reduce((acc, page) => {
      acc[page.type] = (acc[page.type] || 0) + 1;
      return acc;
    }, {});

    const unitTypesFound = [...new Set(
      classification.filter(p => p.unit_type !== null && p.unit_type !== undefined).map(p => p.unit_type)
    )].sort();

    const pagesByType = classification.reduce((acc, page) => {
      if (!acc[page.type]) acc[page.type] = [];
      acc[page.type].push(page.page);
      return acc;
    }, {});

    const pagesByUnitType = classification.reduce((acc, page) => {
      if (page.unit_type) {
        if (!acc[page.unit_type]) acc[page.unit_type] = [];
        acc[page.unit_type].push(page.page);
      }
      return acc;
    }, {});

    console.log('Classification complete. Summary:', summary);

    return Response.json({
      success: true,
      totalPages: classification.length,
      classification,
      summary,
      unitTypesFound,
      pagesByType,
      pagesByUnitType,
    });
  } catch (error) {
    console.error('Classification error:', error);
    return Response.json({ error: error.message }, { status: 500 });
  }
}
