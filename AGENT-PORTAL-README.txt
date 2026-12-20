MDSG OS - AGENT PORTAL  (Dec 16, 2026)
=====================================

WHAT'S IN THIS ZIP
  app/components/AgentPortal.js      NEW  - the whole portal screen (6 steps)
  app/api/portal/read/route.js       NEW  - AI reader (page tags, matrix, elevations w/ 2-3 reads + vote)
  lib/portalCount.js                 NEW  - count math (cabinets/unit x units)
  lib/portalPdf.js                   NEW  - Takeoff Packet PDF + Elevation Submittal PDF
  public/pdfjs/                      NEW  - PDF viewer (pdf.js 4.10.38) so big plan sets open in the browser
  database/agent_portal.sql          NEW  - table for saved takeoffs
  app/page.js                        CHANGED - adds "Agent Portal" to the left menu (4 small edits)

INSTALL (PowerShell)
  1. Unzip over the project:
       cd C:\Users\glenr\mdsg-os; Expand-Archive -Path "$HOME\Downloads\mdsg-os-agent-portal.zip" -DestinationPath . -Force
  2. Supabase -> SQL Editor -> New query -> paste database\agent_portal.sql -> Run.
     (Without this the portal still works, but saves only on that computer.)
  3. Test locally:
       cd C:\Users\glenr\mdsg-os; npm run dev
     Open http://localhost:3000 -> Agent Portal (left menu).
  4. Deploy:
       cd C:\Users\glenr\mdsg-os; git add -A; git commit -m "Agent Portal"; git push
     (or npx vercel --prod if that's how you deploy)

No new npm packages. No new environment variables.
Optional: set PORTAL_READ_MODEL in Vercel to force a specific Claude model.
Default tries claude-opus-5-5, then falls back to claude-opus-4-6 automatically.

HOW TO USE
  1 Setup      Pick the job, open the FULL plan set PDF (any size - it never uploads).
  2 Find Pages Scan & tag. Fix wrong tags with the dropdown.
               "Download Takeoff Packet PDF" = just matrix/spec/unit plan/elevation pages
               (send this to Richard instead of the whole set).
  3 Matrix     Draw a box tight around the unit matrix table -> Read as Unit Matrix.
               Check "Units in table" vs "Printed total". Red REVIEW = the 2 reads disagreed.
  4 Elevations Draw one box per elevation -> Read with AI (or draw them all, then
               "Read all unread"). Check the "Applies to" chips (mirrored -R units are
               auto-picked). Fix any REVIEW lines -> Confirm.
  5 Count      Total cabinets, warnings, SKU roll-up, CSV, "Save to Job cabinet list"
               (REPLACES the job's current cab list - it asks first).
  6 Submittals One page per elevation: the architect's elevation + cabinet schedule +
               unit types it applies to. Cover page with summary + index. Tabloid or Letter.

COST / TIME (rough)
  Page scan: ~1 cheap Haiku call per 6 pages.  Elevation: 2 Opus reads (3 if they disagree),
  ~20-60 sec. A 14-unit-type job with ~30 elevations is roughly 30-45 minutes of
  draw/check/confirm the first time.
