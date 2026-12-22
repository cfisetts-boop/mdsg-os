MDSG OS - v4 (Dec 20, 2026)
  - Agent Portal with clean Leedo-style drawn elevations (v2 - not installed yet on your machine)
  - Countertop Layout PDF (Capo-style per-unit drawings, MDSG branded)
  - NEW in v4: AI reads countertop pieces (returns, openings, island, vanities, sinks) from the unit plan
=====================================

WHAT'S IN THIS ZIP
  app/components/AgentPortal.js      NEW  - the whole portal screen (6 steps)
  app/api/portal/read/route.js       NEW  - AI reader (page tags, matrix, elevations w/ 2-3 reads + vote)
  lib/portalCount.js                 NEW  - count math (cabinets/unit x units)
  lib/portalPdf.js                   NEW  - Takeoff Packet PDF + Elevation Submittal PDF
  lib/elevationLayout.js             NEW  - draws each elevation to scale (cabinets, doors/drawers, SKUs, dims, AFF)
  public/pdfjs/                      NEW  - PDF viewer (pdf.js 4.10.38) so big plan sets open in the browser
  database/agent_portal.sql          NEW  - table for saved takeoffs
  app/components/CountertopCalc.js   CHANGED - layout fields on each run + Countertop Layout PDF button
  lib/ctLayout.js                    NEW  - countertop pieces, L-returns, openings, SF math
  lib/ctLayoutPdf.js                 NEW  - MDSG Countertop Layout PDF
  app/api/takeoff/ct-layout/route.js NEW  - AI countertop layout reader (2 reads, flags disagreements)
  (app/page.js is NOT in this zip - your copy already has the Agent Portal menu item)

INSTALL (PowerShell)
  1. Unzip over the project:
       cd C:\Users\glenr\mdsg-os; Expand-Archive -Path "$HOME\Downloads\mdsg-os-v4.zip" -DestinationPath . -Force
  2. Supabase -> SQL Editor -> New query -> open database\agent_portal.sql in Notepad,
     copy ALL of its text, paste it in the box -> Run. (Paste the SQL, not a web address.)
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
  6 Submittals One page per elevation: clean to-scale drawing (Leedo-style) + cabinet schedule +
               unit types it applies to. Cover page with summary + index. Letter or Tabloid.
               Style options: Clean drawing / Clean drawing + architect's crop / Architect's crop only.

COST / TIME (rough)
  Page scan: ~1 cheap Haiku call per 6 pages.  Elevation: 2 Opus reads (3 if they disagree),
  ~20-60 sec. A 14-unit-type job with ~30 elevations is roughly 30-45 minutes of
  draw/check/confirm the first time.

COUNTERTOP LAYOUT PDF
  Countertops -> Review & Edit: each run now has a green LAYOUT row:
    Piece (Perimeter / Island / Other), L-return" (+ left/right), Opening after" (e.g. 30 RANGE),
    Sinks (2 for a double vanity), 4" splash (vanities), note (e.g. ADA - open below).
    Arch. Sheet goes next to Unit Count.
  Generate Proposal screen -> "Countertop Layout PDF" box -> Download.
  Page 1 = summary table (Kitchen / Island / Vanity / Splash SF, sinks), slab estimate, open items.
  Then one drawing page per unit type.
  SF now counts L-returns, and double vanities count as 2 sink cutouts.

AI LAYOUT FROM UNIT PLAN (v4)
  Countertops -> Review & Edit -> open a unit type -> green "Read layout from unit plan".
  Upload the enlarged unit plan page (PDF page or screenshot, under 4 MB) plus kitchen/bath
  elevations if you have them (up to 4 files). About a minute.
  It fills K1/K2 (with L-returns and range openings), island, vanities, sink counts and the sheet #.
  Two AI reads run side by side. Green "2 AI reads agreed" = trust it more.
  Red "Check: ..." = the reads disagreed on that item - look at it before you send anything.
  It shows you old vs new SF before replacing any runs you already have.
