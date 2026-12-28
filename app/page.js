'use client'

import React, { useState, useEffect, useCallback, useRef } from 'react'
import { supabase } from '@/lib/supabase'
import TakeoffEngine from './components/TakeoffEngine'
import CountertopCalc from './components/CountertopCalc'
import { calculateHardware, getSection, isAppliance } from '@/lib/hardwareUtils'
import AgentPipeline from './components/AgentPipeline'
import AgentPortal from './components/AgentPortal'
import { buildCountertopLayoutPdf } from '@/lib/ctLayoutPdf'
import { computeCounts as portalCounts } from '@/lib/portalCount'


// Merge duplicate unit_type rows — same name (accent-normalized) collapses into one,
// preferring the row with a manufacturer price and the highest cabinet count.
function mergeUnitTypes(rows) {
  const norm = s => (s || '').trim().toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  const groups = {}
  ;[...rows].sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0)).forEach(ut => {
    const k = norm(ut.unit_type_name)
    if (!groups[k]) groups[k] = []
    groups[k].push(ut)
  })
  return Object.values(groups).map(g => {
    const priced   = g.find(r => (r.manufacturer_price || 0) > 0) || g[0]
    const maxQty   = Math.max(...g.map(r => r.unit_quantity || 1))
    const maxCabs  = Math.max(...g.map(r => r.cabinet_count || 0))
    const perUnit  = maxCabs > 0 && maxQty > 1 && maxCabs % maxQty === 0 && maxCabs / maxQty <= 60 ? maxCabs / maxQty : maxCabs
    const maxPrice = Math.max(...g.map(r => r.manufacturer_price || 0))
    return { ...priced, unit_quantity: maxQty, cabinet_count: perUnit, manufacturer_price: maxPrice }
  })
}

const STAGE_COLORS = {
  'RFQ':            { bg: '#EEEDFE', text: '#3C3489' },
  'Open Proposals': { bg: '#E6F1FB', text: '#0C447C' },
  'On Hold':        { bg: '#FAF3DA', text: '#7A6206' },
  'Awarded':        { bg: '#EAF3DE', text: '#3B6D11' },
  'Shop Drawings':  { bg: '#FAEEDA', text: '#633806' },
  'Ordered':        { bg: '#E6F1FB', text: '#0C447C' },
  'Delivered':      { bg: '#E1F5EE', text: '#085041' },
  'Closeout':       { bg: '#EAF3DE', text: '#27500A' },
  'Lost':           { bg: '#FCEBEB', text: '#A32D2D' },
  // Legacy stage names still render (existing jobs keep working until re-staged)
  'Bid':            { bg: '#EEEDFE', text: '#3C3489' },
  'Pricing':        { bg: '#E6F1FB', text: '#0C447C' },
  'Proposal Sent':  { bg: '#E6F1FB', text: '#0C447C' },
  'Active':         { bg: '#EEEDFE', text: '#3C3489' },
  'Rebid':          { bg: '#FAF3DA', text: '#7A6206' },
  'Installed':      { bg: '#EAF3DE', text: '#27500A' },
}

const SHIPMENT_STATUS_COLORS = {
  'Scheduled':  { bg: '#E6F1FB', text: '#0C447C' },
  'In Transit': { bg: '#FAEEDA', text: '#633806' },
  'Delivered':  { bg: '#EAF3DE', text: '#27500A' },
  'Delayed':    { bg: '#FCEBEB', text: '#A32D2D' },
}

const STAGES = ['RFQ', 'Open Proposals', 'On Hold', 'Awarded', 'Shop Drawings', 'Ordered', 'Delivered', 'Closeout', 'Lost']
const FRONT_STAGES = ['RFQ', 'Open Proposals', 'On Hold', 'Awarded']
const PRODUCTION_STAGES = ['Shop Drawings', 'Ordered', 'Delivered', 'Closeout']
const CARRIERS = ['UPS Freight', 'FedEx Freight', 'Old Dominion', 'XPO Logistics', 'Estes Express', 'R+L Carriers', 'Other']
const fmt = (n) => n ? '$' + Math.round(n).toLocaleString() : '—'
const LEAD_SOURCES = ['Jeff N.']   // industry partners — add names here as they sign on
const OWNER_EMAILS = { Cole: 'cole@mdsgcabinets.com', Pam: 'pam@mdsgcabinets.com', Vicki: 'vicki@mdsgcabinets.com', Blake: 'csr@mdsgcabinets.com', Tabetha: 'tabetha@mdsgcabinets.com' }
const calcCtClient = (v) => {
  if (!v || typeof v !== 'object') return null
  const n = (x) => Number(x) > 0 ? Number(x) : 0
  if (Array.isArray(v.rows)) {
    const rows = v.rows.map(r => ({ label: String(r.label || '').trim(), cost: n(r.cost), sell: n(r.sell) })).filter(r => r.sell > 0)
    if (!rows.length) return null
    const subtotal = rows.reduce((s, r) => s + r.sell, 0)
    const cost = rows.reduce((s, r) => s + r.cost, 0)
    const taxPct = n(v.taxRate), tax = subtotal * taxPct / 100, total = subtotal + tax
    return { rows, subtotal, taxPct, tax, total, cost, gm: total > 0 && cost > 0 ? 1 - cost / total : 0 }
  }
  const sf = n(v?.sf)
  const nm = (x) => { const m2 = n(x); if (!m2) return 1; return m2 >= 3 ? (m2 < 95 ? 1 / (1 - m2 / 100) : 1) : m2 }
  const row = (label, rate, mX) => { const r = n(rate); if (!r) return null; const base = sf > 0 ? sf * r : r; return { label, base, sell: base * nm(mX) } }
  const rows = [row('Materials', v.matRate, v.matMargin), row('Fabrication', v.fabRate, v.fabMargin), row('Template', v.tmplRate, v.tmplMargin), row('Installation', v.instRate, v.instMargin)].filter(Boolean)
  if (!rows.length) return null
  const subtotal = rows.reduce((s, r) => s + r.sell, 0)
  const tax = subtotal * n(v.taxRate) / 100
  const cost = rows.reduce((s, r) => s + r.base, 0)
  const total = subtotal + tax
  return { sf, rows, subtotal, tax, total, cost, gm: total > 0 ? 1 - cost / total : 0 }
}
const calcMasterClient = (v) => {
  const n = (x) => Number(x) > 0 ? Number(x) : 0
  const cc = n(v?.cabCost); if (!cc) return null
  const totalCost = cc - cc * n(v.discountPct) / 100
  const wm = totalCost * (n(v.marginMult) || 1)
  const tax = wm * n(v.taxRate) / 100
  const freight = n(v.trucks) * n(v.perTruck)
  const cabSell = wm + tax + freight
  const hwPre = n(v.hwPieces) * n(v.hwEach) * (n(v.hwMargin) || 1)
  const hwSell = hwPre + hwPre * n(v.taxRate) / 100
  const inst = n(v.installCabs) * n(v.installRate) + n(v.rtaQty) * n(v.rtaRate) + n(v.stagingQty) * n(v.stagingRate)
  const cost = totalCost + n(v.hwPieces) * n(v.hwEach) + freight + inst
  const total = cabSell + hwSell + inst
  return { totalCost, wm, tax, freight, cabSell, hwSell, inst, total, cost, gm: total > 0 ? (1 - cost / total) : 0 }
}
const fmtD = (d) => { if (!d) return '—'; const [y, m, dd] = String(d).split('T')[0].split('-'); return y && m && dd ? `${Number(m)}/${Number(dd)}/${y.substring(2)}` : d }
const fmtPct = (n) => n ? (n * 100).toFixed(1) + '%' : '—'

const emptyShipment = {
  load_number: 1, total_loads: 1, carrier: 'UPS Freight',
  tracking_number: '', floors_covered: '', cabinet_count: '',
  scheduled_date: '', delivery_contact: '', notes: '', status: 'Scheduled',
}

export default function Home() {
  const [allJobs, setAllJobs] = useState([])
  const [unfiledMail, setUnfiledMail] = useState([])
  const [cabPropNum, setCabPropNum] = useState('')
  const [ctPropNum, setCtPropNum] = useState('')
  const [psFields, setPsFields] = useState({ cost: '', freight: '', install: '', other: '', bid: '' })
  const [ctPs, setCtPs] = useState({ cost: '', freight: '', install: '', other: '', bid: '' })
  const [ctAltItems, setCtAltItems] = useState([])
  const [view, setView] = useState('dashboard')
  const [selectedJob, setSelectedJob] = useState(null)
  const [loading, setLoading] = useState(true)
  const [showNewJob, setShowNewJob] = useState(false)
  const [newJob, setNewJob] = useState({ name: '', gc_name: '', address: '', city: 'Denver', state: 'CO', owner: 'Cole', stage: 'Bid', manufacturer: 'TBD' })
  const [quoteUploading, setQuoteUploading] = useState(false)
  const [quoteResult, setQuoteResult] = useState(null)
  const [reminders, setReminders] = useState([])
  const [proposalSender, setProposalSender] = useState('Cole')
  const [proposalNotes, setProposalNotes] = useState('')
  const DEFAULT_CT_BID_SECTIONS = {
    includedInBid: 'Sales Tax  |  Delivery to Job Site  |  Sink cutouts per sink specifications',
    assembly: 'By Greenworks Renovations under separate contract — Contact: Anthony (Willy) Ramirez  |  619-718-1578  |  greenworksrenovationsllc@gmail.com',
    notIncluded: 'Installation — under separate contract with Greenworks Renovations\nPlumbing connections, faucets, undermount sink brackets\nTile backsplash installation or materials\nModel unit "Out of Phase" delivery',
    bottomNotes: 'Final price subject to approved shop drawings. All quantities are estimated — field measurements and approved shop drawings will prevail.',
    generalNotes: '- Installation:\n- Davis Bacon Wages are NOT Included\n- OCIP/CCIP Insurance NOT Included\n- Backing of any kind is NOT Included',
    thankYou: '**Thank you for the opportunity to submit our proposal.**\nUnit pricing will be honored for 90 days from the date of proposal.\nAll quantities are estimated, final field measurements and approved Shop Drawings will prevail.',
    signatureLabel: 'Customer Signature & Date',
  }
  const [ctSender,      setCtSender]      = useState('Cole')
  const [ctWastePct,    setCtWastePct]    = useState(10)
  const [ctMargin,      setCtMargin]      = useState(20)
  const [ctGross,       setCtGross]       = useState('')
  const [ctNotes,       setCtNotes]       = useState('')
  const [ctBidSections, setCtBidSections] = useState(DEFAULT_CT_BID_SECTIONS)
  const DEFAULT_BID_SECTIONS = {
    includedInBid: 'Sales Tax  |  Delivery to Job Site',
    assembly: 'By Greenworks Renovations under separate contract — Contact: Anthony (Willy) Ramirez  |  619-718-1578  |  greenworksrenovationsllc@gmail.com',
    notIncluded: 'Installation — under separate contract with Greenworks Renovations\nAttic stock, locks, labor, shims, screws, supports, grommets, castors, blocking or backing\nCrown molding, scribe or base shoe unless included in writing\nRecessed linen cabinets, desks, entry benches, floating shelves or undercabinet lighting unless included in writing\nModel unit "Out of Phase" delivery',
    bottomNotes: 'Final price subject to approved shop drawings. The first red-line revision is free — subsequent revisions subject to additional fees.',
    thankYou: '**Thank you for the opportunity to submit our proposal.**\nUnit pricing will be honored for 90 days from the date of proposal.\nAll quantities are estimated, final field measurements and approved Shop Drawings will prevail.\n**Any new or increased tariffs enacted after the proposal date are a pass-through cost to the customer.**\n**Once materials are delivered, the General Contractor is responsible for any and all damage.**',
    signatureLabel: 'Customer Signature & Date',
    aliases: '',
  }
  const [bidSections, setBidSections] = useState(DEFAULT_BID_SECTIONS)
  useEffect(() => {
    setBidSections(selectedJob?.proposal_sections ? { ...DEFAULT_BID_SECTIONS, ...selectedJob.proposal_sections } : DEFAULT_BID_SECTIONS)
    setProposalGross(selectedJob?.manufacturer_gross_cost > 0 ? String(selectedJob.manufacturer_gross_cost) : '')
    // One-time migration: make sure every existing SOW has the UNIT MATRIX section
    {
      let rows = Array.isArray(selectedJob?.scope_of_work) ? selectedJob.scope_of_work : null
      if (rows && !rows.some(r => r[0] === '— UNIT MATRIX —')) {
        const upd = [...rows]
        const inlineIdx = upd.findIndex(r => r[0] === 'UNIT MATRIX')
        if (inlineIdx >= 0) {
          // older inline row: give it a section header above, keep any typed value
          upd.splice(inlineIdx, 0, ['— UNIT MATRIX —', ''])
          upd[inlineIdx + 1] = ['UNITS', upd[inlineIdx + 1][1] || '', upd[inlineIdx + 1][2]]
        } else {
          // insert the section before — CABINETS — (or at the end if that header is gone)
          const cabIdx = upd.findIndex(r => r[0] === '— CABINETS —')
          const at = cabIdx >= 0 ? cabIdx : upd.length
          upd.splice(at, 0, ['— UNIT MATRIX —', ''], ['UNITS', ''], ['AMENITIES', ''])
        }
        rows = upd
        if (selectedJob?.id) supabase.from('jobs').update({ scope_of_work: upd }).eq('id', selectedJob.id).then(() => {})
      }
      setSowRows(rows)
    }
    setSowEditing(false)
    setPsFields({ cost: selectedJob?.ps_cost ?? '', freight: selectedJob?.ps_freight ?? '', install: selectedJob?.ps_install ?? '', other: selectedJob?.ps_other ?? '', bid: selectedJob?.ps_bid ?? '' })
    setCtPs({ cost: selectedJob?.ct_ps_cost ?? '', freight: selectedJob?.ct_ps_freight ?? '', install: selectedJob?.ct_ps_install ?? '', other: selectedJob?.ct_ps_other ?? '', bid: selectedJob?.ct_ps_bid ?? '' })
    setPaRows(Array.isArray(selectedJob?.post_award) ? selectedJob.post_award : null)
    setPaEditing(false)
    if (selectedJob?.id && selectedJob.activity_log === undefined) {
      Promise.all([
        supabase.from('activity_log').select('*').eq('job_id', selectedJob.id),
        supabase.from('reminders').select('*').eq('job_id', selectedJob.id),
      ]).then(([a, r]) => setSelectedJob(prev => prev && prev.id === selectedJob.id
        ? { ...prev, activity_log: a.data || [], reminders: r.data || [] } : prev))
    }
    setJobEmails([]); setJobEmailStatus({})
    setPriceLeedo(selectedJob?.price_leedo_cost || ''); setPriceRta(selectedJob?.price_rta_cost || '')
    setSellLeedo(selectedJob?.price_leedo || ''); setSellRta(selectedJob?.price_rta || '')
    setCtLocalSell(selectedJob?.ct_local_sell || ''); setCtImportSell(selectedJob?.ct_import_sell || '')
    setInstallLeedo(selectedJob?.price_leedo_install || ''); setInstallRta(selectedJob?.price_rta_install || '')
    setCtMaterialSpec(selectedJob?.ct_material_spec || ''); setCtColorSpec(selectedJob?.ct_color || ''); setCtAmenities(selectedJob?.ct_amenities || '')
    resetProposalDraftState(selectedJob)
    if (selectedJob?.proposal_draft) applyDraft(selectedJob.proposal_draft)
    setSowGW(!!selectedJob?.is_greenworks)
    setCtLocalInstall(selectedJob?.ct_local_install || ''); setCtImportMat(selectedJob?.ct_import_material || ''); setCtImportInstall(selectedJob?.ct_import_install || '')
    setCtGross(selectedJob?.ct_local_material ? String(selectedJob.ct_local_material) : '')
    if (selectedJob?.id) {
      supabase.from('email_events').select('*').eq('job_id', selectedJob.id).order('created_at', { ascending: false }).limit(60).then(({ data }) => {
        const evs = data || []
        setJobEmails(evs.filter(e => e.event === 'sent').slice(0, 12))
        const st = {}
        evs.forEach(e => { if (!e.email_id) return; st[e.email_id] = st[e.email_id] || {}; if (e.event === 'opened') st[e.email_id].opened = true; if (e.event === 'bounced') st[e.email_id].bounced = true })
        setJobEmailStatus(st)
      })
    }
    setSavedQuotes([])
    if (selectedJob?.id) fetch('/api/quotes?jobId=' + selectedJob.id).then(r=>r.json()).then(d=>{
      setSavedQuotes(d.quotes || [])
      const wq = (d.quotes || []).find(q => q.id === selectedJob.working_quote_id)
      if (wq) applyQuoteToProposal(wq)
    }).catch(()=>{})
    setProposalFreight(selectedJob?.freight_cost > 0 ? String(selectedJob.freight_cost) : '')
    setProposalMfrTax('')
    setJobFiles([])
    setCabList(null)
    if (selectedJob?.id) {
      setFilesLoading(true)
      fetch('/api/job-files?jobId=' + selectedJob.id)
        .then(r => r.json()).then(d => { setJobFiles(d.files || []); setFilesLoading(false) })
        .catch(() => setFilesLoading(false))
      setCabListLoading(true)
      fetch('/api/cab-list?jobId=' + selectedJob.id)
        .then(r => r.json()).then(d => {
          setCabList(d.cabList || null); setCabLoadedAt(d.updatedAt || null); setCabListLoading(false)
          const uts = d.cabList?.unit_types || []
          const pieces = uts.reduce((s,u)=>s+(u.skus||[]).reduce((x,r2)=>x+(Number(r2.hardware_count)||0)*(Number(r2.quantity_per_unit)||0),0)*(Number(u.unit_quantity)||1),0)
          if (pieces > 0) setHwPieces(String(pieces))
          const leedo = d.cabList?.leedo
          if (leedo?.freight > 0) setProposalFreight(String(leedo.freight))
          if (leedo?.grandTotal > 0 && leedo?.grossAmount > 0) {
            const t = Math.max(0, leedo.grandTotal - leedo.grossAmount - (leedo.freight || 0))
            if (t > 0) setProposalMfrTax(t.toFixed(2))
          }
        })
        .catch(() => setCabListLoading(false))
      setCabEditing(false); setCabDraft(null)
    }
  }, [selectedJob?.id])
  const [proposalMargin, setProposalMargin] = useState(20)
  const [proposalGross,  setProposalGross]  = useState('')
  const [proposalFreight, setProposalFreight] = useState('')
  const [proposalMfrTax,  setProposalMfrTax]  = useState('')
  const [applyDiscount,   setApplyDiscount]   = useState(true)
  const [hwPieces,        setHwPieces]        = useState('')
  const [hwRate,          setHwRate]          = useState('4.00')
  const [quoteCheck,      setQuoteCheck]      = useState(null)
  const [quoteChecking,   setQuoteChecking]   = useState(false)
  const [skuSuggest,      setSkuSuggest]      = useState([])
  const [productLine,     setProductLine]     = useState('framed')
  const [hideUnitPricing, setHideUnitPricing] = useState(false)
  const [totalOnly,       setTotalOnly]       = useState(false)
  const [brandAs,         setBrandAs]         = useState('mdsg')
  const [discountPct,     setDiscountPct]     = useState('')
  const [rfqImporting,    setRfqImporting]    = useState(false)
  const [specLib,         setSpecLib]         = useState([])
  const [libCategory,     setLibCategory]     = useState('')
  const [libFold,         setLibFold]         = useState({})
  const [libUploading,    setLibUploading]    = useState(false)
  const [libDragIdx,      setLibDragIdx]      = useState(null)
  const [litSelected,     setLitSelected]     = useState([])
  const EMPTY_MASTER_VARIANT = () => ({ cabCost:'', discountPct:4, marginMult:1.25, taxRate:0, trucks:'', perTruck:5000, hwPieces:'', hwEach:4, hwMargin:1.4, installCabs:'', installRate:56.25, rtaQty:'', rtaRate:25, stagingQty:'', stagingRate:10 })
  const MASTER_TABV0 = { cabCost:'', discountPct:4, marginMult:1.25, taxRate:0, trucks:'', perTruck:5000, hwPieces:'', hwEach:4, hwMargin:1.4, installCabs:'', installRate:56.25, rtaQty:'', rtaRate:25, stagingQty:'', stagingRate:10 }
  const INIT_MASTER = (tax = 0) => ({ leedo: { ...MASTER_TABV0, taxRate: tax }, rta: { ...MASTER_TABV0, taxRate: tax }, other: { ...MASTER_TABV0, taxRate: tax, blockTitle:'' }, other2: { ...MASTER_TABV0, taxRate: tax, blockTitle:'' } })
  const CT_TABV0 = (tax = 0) => ({ rows: [{ label:'Material', cost:'', sell:'' }, { label:'Fabrication', cost:'', sell:'' }, { label:'Installation', cost:'', sell:'' }], taxRate: tax, materialSpec:'', color:'', blockTitle:'' })
  const INIT_CT = (tax = 0) => ({ local: CT_TABV0(tax), import: CT_TABV0(tax), other: CT_TABV0(tax) })
  // legacy per-SF CT tabs (pre 12/15) are converted to cost/sell rows on load
  const ctLegacyToRows = (t) => {
    if (!t || typeof t !== 'object') return CT_TABV0()
    if (Array.isArray(t.rows)) return { ...CT_TABV0(), ...t, rows: t.rows.map(r => ({ label: r.label || '', cost: r.cost ?? '', sell: r.sell ?? '' })) }
    const n = (x) => Number(x) > 0 ? Number(x) : 0
    const nm = (m) => { const v = Number(m); if (!(v > 0)) return 1; return v >= 3 ? (v < 95 ? 1 / (1 - v / 100) : 1) : v }
    const sf = n(t.sf)
    const mk = (label, rate, marg) => { const base = sf > 0 ? sf * n(rate) : n(rate); if (!(base > 0)) return null; return { label, cost: Math.round(base), sell: Math.round(base * nm(marg)) } }
    const rows = [mk('Material', t.matRate, t.matMargin), mk('Fabrication', t.fabRate, t.fabMargin), mk('Template', t.tmplRate, t.tmplMargin), mk('Installation', t.instRate, t.instMargin)].filter(Boolean)
    return { rows: rows.length ? rows : CT_TABV0().rows, taxRate: t.taxRate ?? 0, materialSpec: t.materialSpec || '', color: t.color || '', blockTitle: t.blockTitle || '' }
  }
  const [masterCost,      setMasterCost]      = useState(INIT_MASTER())
  const [masterTab,       setMasterTab]       = useState('leedo')
  const [masterImporting, setMasterImporting] = useState(false)
  const [previewUrl,      setPreviewUrl]      = useState(null)
  const [previewKind,     setPreviewKind]     = useState('cab')
  const [previewLines,    setPreviewLines]    = useState([])
  const [previewFilter,   setPreviewFilter]   = useState('')
  const [fcHorizon,       setFcHorizon]       = useState('8w')
  const [cabTextOverrides, setCabTextOverrides] = useState({})
  const [cabGrid, setCabGrid] = useState(null)        // Excel-style proposal grid — once set, the PDF prints from it
  const [ctGrid, setCtGrid] = useState(null)
  const [gridKind, setGridKind] = useState(null)      // 'cab' | 'ct' — grid editor open
  const [gridHover, setGridHover] = useState(-1)
  const [ctTextOverrides,  setCtTextOverrides]  = useState({})
  const [breakoutInstall, setBreakoutInstall] = useState(false)
  const [includeRta,      setIncludeRta]      = useState(true)
  const [ctMaster,        setCtMaster]        = useState(INIT_CT())
  const [ctTab,           setCtTab]           = useState('local')
  const [reportOwner,     setReportOwner]     = useState('all')
  const [reportGc,        setReportGc]        = useState('all')
  const [priceLeedo,      setPriceLeedo]      = useState('')
  const [priceRta,        setPriceRta]        = useState('')
  const [ctLocalInstall,  setCtLocalInstall]  = useState('')
  const [ctImportMat,     setCtImportMat]     = useState('')
  const [ctImportInstall, setCtImportInstall] = useState('')
  const [ctMaterialSpec,  setCtMaterialSpec]  = useState('')
  const [ctColorSpec,     setCtColorSpec]     = useState('')
  const [ctAmenities,     setCtAmenities]     = useState('')
  const [sellLeedo,       setSellLeedo]       = useState('')
  const [sellRta,         setSellRta]         = useState('')
  const [ctLocalSell,     setCtLocalSell]     = useState('')
  const [ctImportSell,    setCtImportSell]    = useState('')
  const [installLeedo,    setInstallLeedo]    = useState('')
  const [installRta,      setInstallRta]      = useState('')
  const [sowGW,           setSowGW]           = useState(false)
  const [kanbanSort,      setKanbanSort]      = useState('date')
  const [kanbanOwner,     setKanbanOwner]     = useState('all')
  const [sowRows,         setSowRows]         = useState(null)
  const [sowEditing,      setSowEditing]      = useState(false)
  const [sowSaving,       setSowSaving]       = useState(false)
  const [authSession,     setAuthSession]     = useState(undefined)   // undefined=checking, null=logged out
  const [authProfile,     setAuthProfile]     = useState(null)
  const [loginEmail,      setLoginEmail]      = useState('')
  const [loginPw,         setLoginPw]         = useState('')
  const [loginErr,        setLoginErr]        = useState('')
  const [loginBusy,       setLoginBusy]       = useState(false)
  const [savedQuotes,      setSavedQuotes]      = useState([])
  const [propQuoteId,      setPropQuoteId]      = useState('')
  const [collapsed,        setCollapsed]        = useState(() => { try { return JSON.parse(localStorage.getItem('mdsg_collapsed') || '{}') } catch { return {} } })
  useEffect(() => { try { localStorage.setItem('mdsg_collapsed', JSON.stringify(collapsed)) } catch {} }, [collapsed])
  // Stage-aware card defaults: bidding stages open bid cards, post-award stages open delivery/money cards.
  // A user's own toggle (stored per browser) always wins over the default.
  const stageDefaults = (stage) => ['RFQ', 'Open Proposals', 'On Hold'].includes(stage || 'RFQ')
    ? { pa: true, trk: true, punch: true, fin: true, uq: true, lit: true }
    : { gp: true, ctp: true, uq: true, cab: true, ps: true, lit: true }
  const isCol = (k) => collapsed[k] !== undefined ? collapsed[k] : !!stageDefaults(selectedJob?.stage)[k]
  const tog = (k) => setCollapsed(c => ({ ...c, [k]: !(c[k] !== undefined ? c[k] : !!stageDefaults(selectedJob?.stage)[k]) }))
  const sowDragIdx = useRef(null)
  const [dashCollapsed, setDashCollapsed] = useState(() => { try { return JSON.parse(localStorage.getItem('mdsg_dash_collapsed') || '{}') } catch { return {} } })
  useEffect(() => { try { localStorage.setItem('mdsg_dash_collapsed', JSON.stringify(dashCollapsed)) } catch {} }, [dashCollapsed])
  const dtog = (k) => setDashCollapsed(c => ({ ...c, [k]: !c[k] }))
  const DChev = ({ k }) => <span style={{ fontSize:12, color:'#999', marginRight:6 }}>{dashCollapsed[k] ? '\u25b8' : '\u25be'}</span>
  const Chevron = ({ k }) => <button onClick={()=>tog(k)} style={{ background:'none', border:'none', cursor:'pointer', fontSize:13, color:'#999', padding:'0 6px 0 0' }}>{isCol(k) ? '▸' : '▾'}</button>
  const [paRows,          setPaRows]          = useState(null)
  const [paEditing,       setPaEditing]       = useState(false)
  const [paSaving,        setPaSaving]        = useState(false)
  const [emailOpen,       setEmailOpen]       = useState(false)
  const [emailTo,         setEmailTo]         = useState('')
  const [emailCc,         setEmailCc]         = useState('')
  const [emailSubject,    setEmailSubject]    = useState('')
  const [emailBody,       setEmailBody]       = useState('')
  const [emailSending,    setEmailSending]    = useState(false)
  const [emailResult,     setEmailResult]     = useState(null)
  const [emailAttachQuote, setEmailAttachQuote] = useState(true)
  const [emailFollowUp,   setEmailFollowUp]   = useState('')
  const [sigEditing,      setSigEditing]      = useState(false)
  const [sigDraft,        setSigDraft]        = useState('')
  const [jobEmails,       setJobEmails]       = useState([])
  const [jobEmailStatus,  setJobEmailStatus]  = useState({})
  const REP_QUICKPICKS = [
    ['Richard Knudson', 'rk@eclipsesalesgroup.com'],
    ['Lorine Dockstader', 'ld@eclipsesalesgroup.com'],
  ]
  const PA_TEMPLATE = [
    ['CONTRACT', 'Scope list review & schedule of deliveries'],
    ['CONTRACT', 'Review & negotiate contract changes'],
    ['CONTRACT', 'Receive contract from GC'],
    ['CONTRACT', 'Execute contract & return to GC for signature'],
    ['COI', 'Order COI from Erin at Pacific'],
    ['COI', 'Receive COI & forward to GC'],
    ['SUBMITTALS', 'Samples submitted — cabinets'],
    ['SUBMITTALS', 'Samples submitted — countertops'],
    ['SHOP DRAWINGS', 'Prepare shop drawings'],
    ['SHOP DRAWINGS', 'Send to GC for approval / red-line'],
    ['SHOP DRAWINGS', 'Red-line changes made & resubmitted (if needed)'],
    ['SHOP DRAWINGS', 'Shops APPROVED'],
    ['ORDER', 'Prepare order — double-check against approved shops'],
    ['ORDER', 'Send order to manufacturer'],
    ['ORDER', 'Receive acknowledgement — double-check against approved shops'],
    ['ORDER', 'Confirm order'],
    ['ORDER', 'Confirm delivery dates'],
    ['ORDER', 'Request deposits (imports: deposit w/ order + balance before delivery)'],
    ['DELIVERY', 'Communicate with GC and Willy (installer)'],
    ['DELIVERY', 'Call-ahead requested — Willy schedules crew'],
    ['DELIVERY', 'Follow up GC + Willy on delivery changes'],
    ['DELIVERY', 'Weekly GC check for delivery updates'],
    ['CLOSEOUT', 'Deliveries completed'],
    ['CLOSEOUT', 'Invoice / Textura for materials delivered'],
    ['CLOSEOUT', 'Willy punch complete — additional materials identified'],
    ['CLOSEOUT', 'Change order (if GC responsibility): prepared, executed, material ordered'],
  ]
  const sowTemplate = () => {
    const j = selectedJob || {}
    const kq = (k) => (j.unit_types || []).filter(u => (u.kind || 'unit') === k).reduce((s, u) => s + (Number(u.unit_quantity) || 1), 0)
    const nU = Number(j.units_override) > 0 ? Number(j.units_override) : (kq('unit') || j.total_residential_units || '')
    const nA = Number(j.amenities_override) > 0 ? Number(j.amenities_override) : (kq('amenity') || j.amenity_unit_count || '')
    return [
      ['— MDSG CONTACT —', ''],
      ['MDSG SALES CONTACT', authProfile?.name || j.owner || ''],
      ['TELEPHONE', ''],
      ['EMAIL', authProfile?.email || ''],
      ['— GENERAL CONTRACTOR —', ''],
      ['GENERAL CONTRACTOR', j.gc_name || ''],
      ['PROJECT ESTIMATOR', j.gc_contact || ''],
      ['TELEPHONE', j.gc_phone || ''],
      ['EMAIL', j.gc_email || ''],
      ['SITE CONTACT', ''], ['SITE TELEPHONE', ''], ['SITE EMAIL', ''],
      ['— PROJECT —', ''],
      ['NUMBER OF UNITS', nU],
      ['NUMBER OF AMENITIES', nA],
      ['SALES TAX %', j.tax_rate ?? ''],
      ['— UNIT MATRIX —', ''],
      ...(() => {
        // Fill the matrix from imported Leedo unit types so nobody retypes it
        const utRows = (k, label) => {
          const list = (j.unit_types || []).filter(u => (u.kind || 'unit') === k)
          const tot = list.reduce((s, u) => s + (Number(u.unit_quantity) || 1), 0)
          const head = [[label, list.length ? `${list.length} types · ${tot} total` : '']]
          return head.concat(list.map(u => [String(u.unit_type_name || '').toUpperCase(), `${Number(u.unit_quantity) || 1}${Number(u.cabinet_count) > 0 ? ` · ${u.cabinet_count} cabs/unit` : ''}`]))
        }
        return [...utRows('unit', 'UNITS'), ...utRows('bathroom', 'BATHROOMS').filter((r, i) => i > 0 || r[1]), ...utRows('amenity', 'AMENITIES')]
      })(),
      ['— CABINETS —', ''],
      ['DOOR STYLE', j.door_style || ''],
      ['COLOR', j.finish_color || ''],
      ['BOX CONSTRUCTION', j.cabinet_construction || j.box_construction || ''],
      ['INTERIOR COLOR', j.interior_color || ''],
      ['DRAWER BOX & GLIDE', j.drawer_box || ''],
      ['HINGES', j.hinge_type || ''],
      ['MANUFACTURER CONTACT', j.manufacturer || ''],
      ['ESTIMATED DELIVERY DATE', j.est_delivery || ''],
      ['NUMBER OF TRUCKLOADS', j.deliveries_count || j.num_deliveries || ''],
      ['— COUNTERTOPS: KITCHEN —', ''],
      ['MATERIAL (QUARTZ/GRANITE/SOLID SURFACE)', ''], ['2 OR 3 CM', ''], ['MANUFACTURER/SUPPLIER', ''], ['COLOR/FINISH', ''], ['EDGE FINISH', ''],
      ['— COUNTERTOPS: BATH —', ''],
      ['MATERIAL (QUARTZ/GRANITE/SOLID SURFACE)', ''], ['2 OR 3 CM', ''], ['MANUFACTURER/SUPPLIER', ''], ['COLOR/FINISH', ''], ['EDGE FINISH', ''],
      ['— COUNTERTOPS: AMENITIES —', '', 'off'],
      ['MATERIAL (QUARTZ/GRANITE/SOLID SURFACE)', ''], ['2 OR 3 CM', ''], ['MANUFACTURER/SUPPLIER', ''], ['COLOR/FINISH', ''], ['EDGE FINISH', ''],
      ['CT SUPPLIER/FABRICATOR CONTACT', ''],
      ['CT ESTIMATED DELIVERY DATE', ''],
      ['NUMBER OF CONTAINERS/DELIVERIES', ''],
      ['— SINKS —', '', 'off'],
      ['UNIT KITCHEN: MANUFACTURER/MODEL', ''], ['UNIT KITCHEN: UNDERMOUNT/DROP-IN', ''],
      ['UNIT BATHS: MANUFACTURER/MODEL', ''], ['UNIT BATHS: UNDERMOUNT/DROP-IN', ''],
      ['AMENITIES: MANUFACTURER/MODEL', ''], ['AMENITIES: UNDERMOUNT/DROP-IN', ''],
      ['— INSTALLATION —', ''],
      ['INSTALLATION (YES/NO)', ''],
      ['INSTALLER & CONTACT', 'Greenworks — Willy Ramirez · 619-718-1578'],
    ]
  }
  const DOOR_STYLES = {
    framed: ['CHANNING','COVINGTON','PERRYTON','ROSSER','CANYON','HARDIN','RIDGELAND','ALLIANCE 5-PC','ASHTON','AUSTIN','CONCORD SHAKER','PARKER','RIVERSIDE 5-PC','SLATON','FILLMORE','HARTFORD SHAKER','RADISSON','RAINIER','FOSTER','MIDWAY','SAVOY','TAYLOR','VANCOUVER','SHELBY','LUCINA','HUNTINGTON','SHELDON'],
    frameless: ['CHATEAU','COSTA','PRATO','RISANO','ALTO 5-PC','ASTRA','CAVA','PARC','SIENA','CORSO','FORTE','SORANO','TORANO','VITTORIA','LUCERNE'],
  }
  const DOOR_FINISHES = ['TruWhite','Arbor Grey','Graphite','Linen','Mid Grey','Midnight Navy','Onyx','Sagebrush','Ash','Caramel','Chestnut','Espresso','Harvest','Java','Natural','Oyster','Sable','Alabaster','Baritone','Charwood','Coastal Grey','Driftwood','Libretti','Linea Black','Pebblebrook','Sagestone','Sandy Alder','Steel Grey','Urban Walnut','Vintage Grey','White Satin','Wood Grain White','Morning Fog','Natural Elm','Weathered Oak','Light Teak','Texas Cypress','Midnight Teak','Glacier','Grey Cashmere','Harmony','Obsidian Ash','Timeless','White Tusk']
  const DRAWER_BOXES = {
    framed: ['PB Standard','PB Undermount w/Soft Close','PW Standard','PW Dovetail Standard','PW Dovetail w/Undermount Soft Close'],
    frameless: ['PB','PB Undermount Soft Close','Double Wall Metal Soft Close','PW Dovetail w/Undermount Soft Close'],
  }
  const FILE_CATEGORIES = ['RFQ', 'Floor Plans', 'Specifications', 'Finish Schedule', 'Unit Matrix', 'Supplier Quotes', 'Project Proposals', 'Contract OR P.O.', 'Certificate of Insurance', 'Shop Drawings', 'Material Submittals', 'Material Orders', 'Order Ack(s)', 'Delivery Schedule', 'Other']
  const [jobFiles,       setJobFiles]       = useState([])
  const [filesLoading,   setFilesLoading]   = useState(false)
  const [fileUploading,  setFileUploading]  = useState(false)
  const [fileCategory,   setFileCategory]   = useState('RFQ')
  const CAB_CATEGORIES = ['BASES', 'VANITIES', 'WALLS', 'TALLS', 'ACCESSORIES', 'HARDWARE ALLOWANCES']
  const normCat = (c) => (c === 'TRIM' || c === 'MOLDING' || !c) ? null : c
  const [cabList,        setCabList]        = useState(null)
  const [cabListLoading, setCabListLoading] = useState(false)
  const [cabSeeding,     setCabSeeding]     = useState(false)
  const [cabEditing,     setCabEditing]     = useState(false)
  const [cabDraft,       setCabDraft]       = useState(null)
  const [cabLoadedAt,    setCabLoadedAt]    = useState(null)
  const [cabSaving,      setCabSaving]      = useState(false)
  const [cabExporting,   setCabExporting]   = useState(false)
  const [cabCopyTarget,  setCabCopyTarget]  = useState('')
  const [jobSearch,      setJobSearch]      = useState('')
  const [ownerFilter,    setOwnerFilter]    = useState('All')
  const [gcFilter,       setGcFilter]       = useState('All')
  const [proposalSalesTax, setProposalSalesTax] = useState(9.15)
  const [proposalLoading, setProposalLoading] = useState(false)
  const [stageUpdating, setStageUpdating] = useState(false)
  const [showReminderForm, setShowReminderForm] = useState(false)
  const [newReminder, setNewReminder] = useState({ due_date: '', reminder_type: 'Bid Follow-up', message: '', assigned_to: 'Cole' })
  const [editingProposal, setEditingProposal] = useState(false)
  const [editFields, setEditFields] = useState({})
  const [editUnitTypes, setEditUnitTypes] = useState([])
  const [additionalLineItems, setAdditionalLineItems] = useState([])
  const [savingEdits, setSavingEdits] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deletingJob, setDeletingJob] = useState(false)

  // Countertop state
  const [ctSavedData,       setCtSavedData]       = useState(null)
  const [ctQuoteUploading,  setCtQuoteUploading]  = useState(false)
  const [ctQuoteResult,     setCtQuoteResult]     = useState(null)
  const [ctJumpJobId,       setCtJumpJobId]       = useState('')
  const [portalOpenReq,     setPortalOpenReq]     = useState(null)     // { jobId, sessionId, nonce } → opens the Agent Portal
  const [portalSessions,    setPortalSessions]    = useState(null)     // this job's saved Agent Portal takeoffs
  const [ctLayoutBusy,      setCtLayoutBusy]      = useState(false)
  const [ctMarkup,          setCtMarkup]          = useState(1.25)
  const [ctIncludeCabinets, setCtIncludeCabinets] = useState(true)
  const [ctGenerating,      setCtGenerating]      = useState(false)

  // Shipment state
  const [shipments, setShipments] = useState([])
  const [allActiveShipments, setAllActiveShipments] = useState([])
  const [showShipmentForm, setShowShipmentForm] = useState(false)
  const [newShipment, setNewShipment] = useState(emptyShipment)
  const [editingShipment, setEditingShipment] = useState(null)
  const [savingShipment, setSavingShipment] = useState(false)

  const loadJobs = useCallback(async () => {
    setLoading(true)
    const { data } = await supabase
      .from('jobs')
      .select('*, unit_types(*)')
      .order('created_at', { ascending: false })
    if (data) setAllJobs(data)
    try { const { data: im } = await supabase.from('inbound_mail').select('*').eq('status', 'new').order('created_at', { ascending: false }); setUnfiledMail(im || []) } catch {}
    setLoading(false)
  }, [])

  const loadReminders = useCallback(async () => {
    const res = await fetch('/api/reminders')
    const data = await res.json()
    if (Array.isArray(data)) setReminders(data)
  }, [])

  const loadAllActiveShipments = useCallback(async () => {
    const res = await fetch('/api/shipments')
    const data = await res.json()
    if (Array.isArray(data)) setAllActiveShipments(data)
  }, [])

  const loadJobShipments = useCallback(async (jobId) => {
    const res = await fetch(`/api/shipments?jobId=${jobId}`)
    const data = await res.json()
    if (Array.isArray(data)) setShipments(data)
  }, [])

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setAuthSession(data.session ?? null))
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setAuthSession(s ?? null))
    return () => sub.subscription.unsubscribe()
  }, [])

  // Single scoping point: accounts with scope 'own' (outside sales) only ever see their own jobs.
  const jobs = authProfile?.scope === 'own' ? allJobs.filter(j => j.owner === authProfile.name) : allJobs
  const visibleJobs = jobs
  // Outside sales reps: no pricing/proposal access. Legacy pricing cards retired 11/17/26 (data kept).
  const isOutsideSales = authProfile?.role === 'outside'
  const HIDE_LEGACY_PRICING = true

  useEffect(() => {
    if (!authSession?.user?.email) { setAuthProfile(null); return }
    supabase.from('user_profiles').select('*').eq('email', authSession.user.email).single()
      .then(({ data }) => setAuthProfile(data || { email: authSession.user.email, name: authSession.user.email.split('@')[0], role: 'sales' }))
  }, [authSession])

  const loadSpecLib = useCallback(async () => {
    const { data } = await supabase.from('spec_library').select('*').order('sort_order', { ascending: true, nullsFirst: false }).order('title')
    setSpecLib(data || [])
  }, [])
  useEffect(() => { if (authSession) { loadJobs(); loadReminders(); loadAllActiveShipments(); loadSpecLib() } }, [authSession, loadJobs, loadReminders, loadAllActiveShipments, loadSpecLib])
  useEffect(() => {
    if (!authSession) return
    const id = setInterval(() => { loadJobs() }, 60000)
    return () => clearInterval(id)
  }, [authSession, loadJobs])
  useEffect(() => {
    if (!selectedJob) return
    if (editingProposal || cabEditing || sowEditing || paEditing || emailOpen) return
    const fresh = jobs.find(j => j.id === selectedJob.id)
    if (!fresh) return
    const { activity_log, reminders: rem, ...bare } = selectedJob
    if (JSON.stringify(fresh) !== JSON.stringify(bare)) setSelectedJob({ ...fresh, activity_log, reminders: rem })
  }, [jobs])  // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (selectedJob) {
      setEditFields({
        name: selectedJob.name || '',
        door_style: selectedJob.door_style || '',
        drawer_box: selectedJob.drawer_box || '',
        cabinet_construction: selectedJob.cabinet_construction || '',
        interior_color: selectedJob.interior_color || '',
        shelf_thickness: selectedJob.shelf_thickness || '',
        hinge_type: selectedJob.hinge_type || '',
        finish_color: selectedJob.finish_color || '',
        box_construction: selectedJob.box_construction || '',
        hardware_allowance: selectedJob.hardware_allowance || 0,
        scope_notes: selectedJob.scope_notes || '',
        gc_name:      selectedJob.gc_name      || '',
        address:      selectedJob.address      || '',
        city:         selectedJob.city         || '',
        state:        selectedJob.state        || '',
        zip:          selectedJob.zip          || '',
        manufacturer: selectedJob.manufacturer || '',
        bid_due_date: selectedJob.bid_due_date || '',
        gc_contact:   selectedJob.gc_contact   || '',
        gc_phone:     selectedJob.gc_phone     || '',
        gc_email:     selectedJob.gc_email     || '',
        units_override:     selectedJob.units_override ?? '',
        amenities_override: selectedJob.amenities_override ?? '',
        est_delivery:       selectedJob.est_delivery || '',
        tax_rate:           selectedJob.tax_rate ?? '',
        deliveries_count:   selectedJob.deliveries_count || '',
        total_cabinets_override: selectedJob.total_cabinets_override ?? '',
      })
      setEditUnitTypes(mergeUnitTypes(selectedJob.unit_types || []))
      setAdditionalLineItems([])
      setCtAltItems([])
      setEditingProposal(false)
      setConfirmDelete(false)
      setCtSavedData(null)
      setCtQuoteResult(null)
      setPortalSessions(null)
      supabase.from('takeoff_portal_sessions').select('id,name,file_name,updated_at,created_by,data').eq('job_id', String(selectedJob.id)).order('updated_at', { ascending: false })
        .then(({ data, error }) => setPortalSessions(error ? [] : (data || []).map(s => {
          const k = portalCounts(s.data || {})
          return { id: s.id, name: s.name, file_name: s.file_name, updated_at: s.updated_at, created_by: s.created_by,
            elevations: (s.data?.elevations || []).length, confirmed: (s.data?.elevations || []).filter(e => e.confirmed).length,
            types: k.rows.length, units: k.grandUnits, cabinets: k.grandCabs, hasPlan: !!s.data?.planPath }
        })))
      setShipments([])
      setShowShipmentForm(false)
      loadJobShipments(selectedJob.id)
      supabase.from('activity_log')
        .select('action, created_at')
        .eq('job_id', selectedJob.id)
        .like('action', '__CT_TAKEOFF__:%')
        .order('created_at', { ascending: false })
        .limit(1)
        .then(({ data }) => {
          if (data?.[0]) {
            try { setCtSavedData(JSON.parse(data[0].action.replace('__CT_TAKEOFF__:', ''))) } catch(_) {}
          }
        })
    }
  }, [selectedJob?.id, loadJobShipments])

  const buildDraft = () => ({
    proposalSender, proposalNotes, proposalMargin, proposalGross, proposalFreight, proposalMfrTax,
    proposalSalesTax, applyDiscount, discountPct, hwPieces, hwRate, hideUnitPricing, totalOnly, brandAs,
    priceLeedo, sellLeedo, priceRta, sellRta, installLeedo, installRta, litSelected, bidSections,
    ctSender, ctWastePct, ctMargin, ctNotes, ctGross, ctLocalInstall, ctImportMat, ctImportInstall, cabPropNum, ctPropNum, additionalLineItems, ctAltItems, ctBidSections, cabTextOverrides, ctTextOverrides, cabGrid, ctGrid,
    ctMaterialSpec, ctColorSpec, ctAmenities, masterCost, masterTab, breakoutInstall, includeRta, ctMaster, ctTab,
  })
  function applyDraft(d) {
    if (!d || typeof d !== 'object') return
    const S = {
      proposalSender: setProposalSender, proposalNotes: setProposalNotes, proposalMargin: setProposalMargin,
      proposalGross: setProposalGross, proposalFreight: setProposalFreight, proposalMfrTax: setProposalMfrTax,
      proposalSalesTax: setProposalSalesTax, applyDiscount: setApplyDiscount, discountPct: setDiscountPct,
      hwPieces: setHwPieces, hwRate: setHwRate, hideUnitPricing: setHideUnitPricing, totalOnly: setTotalOnly,
      brandAs: setBrandAs, priceLeedo: setPriceLeedo, sellLeedo: setSellLeedo, priceRta: setPriceRta,
      sellRta: setSellRta, installLeedo: setInstallLeedo, installRta: setInstallRta, litSelected: setLitSelected,
      bidSections: setBidSections, ctSender: setCtSender, ctWastePct: setCtWastePct, ctMargin: setCtMargin, cabPropNum: setCabPropNum, ctPropNum: setCtPropNum, additionalLineItems: setAdditionalLineItems, ctAltItems: setCtAltItems, ctBidSections: setCtBidSections, cabTextOverrides: setCabTextOverrides, ctTextOverrides: setCtTextOverrides, cabGrid: setCabGrid, ctGrid: setCtGrid,
      ctNotes: setCtNotes, ctGross: setCtGross, ctLocalInstall: setCtLocalInstall, ctImportMat: setCtImportMat,
      ctImportInstall: setCtImportInstall, ctMaterialSpec: setCtMaterialSpec, ctColorSpec: setCtColorSpec,
      ctAmenities: setCtAmenities, masterCost: setMasterCost, masterTab: setMasterTab, breakoutInstall: setBreakoutInstall, includeRta: setIncludeRta, ctMaster: setCtMaster, ctTab: setCtTab,
    }
    for (const [k, setter] of Object.entries(S)) if (d[k] !== undefined && d[k] !== null) {
      if (k === 'ctMaster') setter({ local: ctLegacyToRows(d.ctMaster.local), import: ctLegacyToRows(d.ctMaster.import), other: ctLegacyToRows(d.ctMaster.other) })
      else if (k === 'masterCost') setter({ leedo: { ...MASTER_TABV0, ...(d.masterCost.leedo || {}) }, rta: { ...MASTER_TABV0, ...(d.masterCost.rta || {}) }, other: { ...MASTER_TABV0, blockTitle:'', ...(d.masterCost.other || {}) }, other2: { ...MASTER_TABV0, blockTitle:'', ...(d.masterCost.other2 || {}) } })
      else setter(d[k])
    }
  }

  // Fresh jobs start clean — nothing carries over from the last job you had open
  function resetProposalDraftState(j) {
    const jobTax = Number(j?.tax_rate) > 0 ? Number(j.tax_rate) : 0
    setProposalSender('Cole'); setProposalNotes(''); setProposalMargin(20); setProposalGross(''); setProposalFreight('')
    setProposalMfrTax(''); setApplyDiscount(true); setDiscountPct(''); setHwPieces(''); setHwRate('4.00')
    setHideUnitPricing(false); setTotalOnly(false); setBrandAs('mdsg'); setLitSelected([]); setCtSender('Cole'); setCtWastePct(10)
    setCtMargin(20); setCtNotes(''); setCabPropNum(''); setCtPropNum(''); setCtBidSections(DEFAULT_CT_BID_SECTIONS)
    setMasterCost(INIT_MASTER(jobTax)); setMasterTab('leedo'); setBreakoutInstall(false); setIncludeRta(true); setCtMaster(INIT_CT(jobTax)); setCtTab('local')
    setProposalSalesTax(jobTax > 0 ? jobTax : 9.15)
    setCabTextOverrides({}); setCtTextOverrides({}); setPreviewLines([])
    setCabGrid(null); setCtGrid(null); setGridKind(null)
  }
  // Autosave SOW + Post-Award edits while typing (debounced) — nothing is lost
  // if someone leaves the job mid-edit (team ask 10/28)
  useEffect(() => {
    if (!sowEditing || !selectedJob?.id || !Array.isArray(sowRows)) return
    const jobId = selectedJob.id, rows = sowRows
    const t = setTimeout(async () => {
      try { await supabase.from('jobs').update({ scope_of_work: rows }).eq('id', jobId) } catch {}
    }, 900)
    return () => clearTimeout(t)
  }, [sowRows])  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!paEditing || !selectedJob?.id || !Array.isArray(paRows)) return
    const jobId = selectedJob.id, rows = paRows
    const t = setTimeout(async () => {
      try { await supabase.from('jobs').update({ post_award: rows }).eq('id', jobId) } catch {}
    }, 900)
    return () => clearTimeout(t)
  }, [paRows])  // eslint-disable-line react-hooks/exhaustive-deps

  const draftReady = useRef(false)
  useEffect(() => {
    draftReady.current = false
    const t = setTimeout(() => { draftReady.current = true }, 1000)
    return () => clearTimeout(t)
  }, [selectedJob?.id])
  const draftBundle = JSON.stringify(selectedJob?.id ? buildDraft() : {})
  useEffect(() => {
    if (!selectedJob?.id || !draftReady.current) return
    const jobId = selectedJob.id
    const t = setTimeout(async () => {
      try { await supabase.from('jobs').update({ proposal_draft: JSON.parse(draftBundle) }).eq('id', jobId) } catch {}
    }, 1200)
    return () => clearTimeout(t)
  }, [draftBundle])  // eslint-disable-line react-hooks/exhaustive-deps

  async function saveProposalEdits(stay = false) {
    if (!selectedJob) return
    setSavingEdits(true)
    const { error: saveErr } = await supabase.from('jobs').update({
      name: editFields.name || selectedJob.name,
      door_style: editFields.door_style,
      drawer_box: editFields.drawer_box || null,
      cabinet_construction: editFields.cabinet_construction || null,
      interior_color: editFields.interior_color || null,
      shelf_thickness: editFields.shelf_thickness || null,
      hinge_type: editFields.hinge_type || null,
      finish_color: editFields.finish_color,
      box_construction: editFields.box_construction,
      hardware_allowance: Number(editFields.hardware_allowance) || 0,
      scope_notes: editFields.scope_notes,
      gc_name:      editFields.gc_name,
      address:      editFields.address,
      city:         editFields.city,
      state:        editFields.state,
      zip:          editFields.zip,
      manufacturer: editFields.manufacturer,
      units_override:     editFields.units_override !== '' && editFields.units_override != null ? Number(editFields.units_override) : null,
      amenities_override: editFields.amenities_override !== '' && editFields.amenities_override != null ? Number(editFields.amenities_override) : null,
      est_delivery:       editFields.est_delivery || null,
      tax_rate:           editFields.tax_rate === '' || editFields.tax_rate === null || editFields.tax_rate === undefined ? null : Number(editFields.tax_rate),
      deliveries_count:   editFields.deliveries_count || null,
      total_cabinets_override: editFields.total_cabinets_override !== '' && editFields.total_cabinets_override != null ? Number(editFields.total_cabinets_override) : null,
      bid_due_date: editFields.bid_due_date || null,
      gc_contact:   editFields.gc_contact,
      gc_phone:     editFields.gc_phone,
      gc_email:     editFields.gc_email,
    }).eq('id', selectedJob.id)
    if (saveErr) { alert('SAVE FAILED — nothing was stored: ' + saveErr.message + '\n\nTell Cole this exact message.'); setSavingEdits(false); return }
    for (const ut of editUnitTypes) {
      if (ut._del) { if (ut.id) await supabase.from('unit_types').delete().eq('id', ut.id); continue }
      if (ut._new) {
        if ((ut.unit_type_name || '').trim()) {
          const { data: ins } = await supabase.from('unit_types').insert({ job_id: selectedJob.id, unit_type_name: ut.unit_type_name.trim(), unit_quantity: Number(ut.unit_quantity) || 0, cabinet_count: ut.cabinet_count == null ? null : Number(ut.cabinet_count) }).select().single()
          if (ins) { ut.id = ins.id; delete ut._new }
        }
        continue
      }
      await supabase.from('unit_types').update({ unit_quantity: ut.unit_quantity, unit_type_name: ut.unit_type_name, cabinet_count: ut.cabinet_count == null ? null : Number(ut.cabinet_count) }).eq('id', ut.id)
    }
    setEditUnitTypes(p => p.filter(u => !u._del))
    await logActivity(selectedJob.id, 'Proposal details edited')
    const { data } = await supabase.from('jobs').select('*, unit_types(*), activity_log(*), reminders(*)').eq('id', selectedJob.id).single()
    if (data) setSelectedJob(data)
    setSavingEdits(false)
    if (!stay) { setEditingProposal(false); loadJobs() }
  }

  // Proposal Details autosave: while editing, any change is saved ~1.2s after you stop typing
  const pdSnapRef = useRef('')
  useEffect(() => { if (editingProposal) pdSnapRef.current = JSON.stringify({ f: editFields, u: editUnitTypes }) }, [editingProposal])  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!editingProposal) return
    const now = JSON.stringify({ f: editFields, u: editUnitTypes })
    if (now === pdSnapRef.current) return
    const t = setTimeout(() => { pdSnapRef.current = now; saveProposalEdits(true) }, 1200)
    return () => clearTimeout(t)
  }, [editFields, editUnitTypes])  // eslint-disable-line react-hooks/exhaustive-deps

  async function createShipment() {
    if (!selectedJob) return
    setSavingShipment(true)
    const res = await fetch('/api/shipments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create', job_id: selectedJob.id, user: 'Pam', ...newShipment }),
    })
    const result = await res.json()
    if (result.success) {
      setShowShipmentForm(false)
      setNewShipment(emptyShipment)
      loadJobShipments(selectedJob.id)
      loadAllActiveShipments()
      loadJobs()
    } else {
      alert('Error: ' + result.error)
    }
    setSavingShipment(false)
  }

  async function updateShipmentStatus(id, status, jobId) {
    await fetch('/api/shipments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'update', id, status, job_id: jobId, user: 'Pam' }),
    })
    loadJobShipments(selectedJob?.id || jobId)
    loadAllActiveShipments()
    loadJobs()
  }

  async function saveShipmentEdit() {
    if (!editingShipment) return
    setSavingShipment(true)
    await fetch('/api/shipments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'update', ...editingShipment, user: 'Pam' }),
    })
    setEditingShipment(null)
    loadJobShipments(selectedJob.id)
    loadAllActiveShipments()
    setSavingShipment(false)
  }

  async function deleteShipment(id) {
    if (!confirm('Delete this shipment record?')) return
    await fetch('/api/shipments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'delete', id }),
    })
    loadJobShipments(selectedJob.id)
    loadAllActiveShipments()
  }

  async function createJob() {
    if (!newJob.name) return alert('Job name is required')
    const { data, error } = await supabase.from('jobs').insert(newJob).select().single()
    if (error) return alert('Error: ' + error.message)
    await supabase.from('activity_log').insert({ job_id: data.id, user_name: newJob.owner, action: `Job created — ${newJob.name}` })
    setShowNewJob(false)
    setNewJob({ name: '', gc_name: '', address: '', city: 'Denver', state: 'CO', owner: 'Cole', stage: 'Bid', manufacturer: 'TBD' })
    loadJobs()
  }

  async function deleteJob() {
    if (!selectedJob) return
    setDeletingJob(true)
    await supabase.from('activity_log').delete().eq('job_id', selectedJob.id)
    await supabase.from('reminders').delete().eq('job_id', selectedJob.id)
    await supabase.from('cabinet_line_items').delete().eq('job_id', selectedJob.id)
    await supabase.from('unit_types').delete().eq('job_id', selectedJob.id)
    await supabase.from('shipments').delete().eq('job_id', selectedJob.id)
    await supabase.from('jobs').delete().eq('id', selectedJob.id)
    setDeletingJob(false)
    setConfirmDelete(false)
    setSelectedJob(null)
    setView('jobs')
    loadJobs()
  }

  async function handleQuoteUpload(e) {
    const file = e.target.files[0]
    if (!file || !file.name.endsWith('.pdf')) return alert('Please select a PDF file')
    if (!selectedJob) return alert('Select a job first')
    setQuoteUploading(true)
    setQuoteResult(null)
    const arrayBuffer = await file.arrayBuffer()
    const response = await fetch('/api/parse-quote', {
      method: 'POST',
      headers: { 'x-job-id': selectedJob.id, 'x-file-name': file.name, 'Content-Type': 'application/octet-stream' },
      body: arrayBuffer,
    })
    const result = await response.json()
    setQuoteUploading(false)
    if (result.success) {
      setQuoteResult(result)
      refreshSavedQuotes()
      loadJobs()
      const { data } = await supabase.from('jobs').select('*, unit_types(*), activity_log(*), reminders(*)').eq('id', selectedJob.id).single()
      if (data) setSelectedJob(data)
    } else {
      alert('Error parsing quote: ' + (result.error || 'Unknown error'))
    }
  }

  async function handleCtQuoteUpload(e) {
    const file = e.target.files[0]
    if (!file || !file.name.endsWith('.pdf')) return alert('Please select a PDF file')
    setCtQuoteUploading(true)
    const arrayBuffer = await file.arrayBuffer()
    const res = await fetch('/api/parse-countertop-quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'x-job-id': selectedJob?.id || '' },
      body: arrayBuffer,
    })
    const result = await res.json()
    setCtQuoteUploading(false)
    if (result.success) {
      setCtQuoteResult(result)
      loadJobs()
    } else {
      alert('Error parsing quote: ' + (result.error || 'Unknown error'))
    }
  }

  async function saveCabList(list, source) {
    await fetch('/api/cab-list', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId: selectedJob.id, cabList: list, source }) })
    setCabList(list)
  }

  async function seedCabListFromExcel(e) {
    const file = e.target.files?.[0]; if (!file) return
    setCabSeeding(true)
    try {
      const fd = new FormData()
      fd.append('files', file)
      const res = await fetch('/api/takeoff/excel', { method: 'POST', body: fd })
      const result = await res.json()
      if (result.success && result.data) {
        await saveCabList({ ...result.data, product_line: productLine }, 'seeded from Excel')
      } else {
        alert('Could not parse that file: ' + (result.error || 'unknown error'))
      }
    } catch (err) { alert('Seed failed: ' + err.message) }
    setCabSeeding(false); e.target.value = ''
  }

  async function importLeedoSummary(e) {
    const file = e.target.files?.[0]; if (!file) return
    setCabSeeding(true)
    try {
      const buf = await file.arrayBuffer()
      const res = await fetch('/api/parse-leedo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'x-job-id': selectedJob.id, 'x-file-name': file.name },
        body: buf,
      })
      const result = await res.json()
      if (result.success && result.cabList) {
        const v = result.cabList.verification || {}
        await saveCabList({ ...result.cabList, product_line: productLine }, 'Leedo summary import')
        refreshSavedQuotes()
        const msg = v.leedoUnits != null
          ? `Imported ${result.cabList.unit_types.length} unit types.\nLeedo summary says: ${v.leedoUnits} units / ${v.leedoCabinets} cabinets.\nParsed: ${v.parsedUnits} units / ${v.parsedCabs} total pieces (incl. accessories).${v.unitsMatch ? '\n✓ Unit counts match.' : '\n⚠ UNIT COUNT MISMATCH — review before sending for pricing.'}${v.quoteRecorded === false ? '\n⚠ Quote history NOT recorded — quote check will not see this import.' : v.quoteRecorded ? '\n✓ Recorded in quote history.' : ''}`
          : `Imported ${result.cabList.unit_types.length} unit types.`
        alert(msg)
      } else {
        alert('Leedo import failed: ' + (result.error || 'unknown error'))
      }
    } catch (err) { alert('Leedo import failed: ' + err.message) }
    setCabSeeding(false); e.target.value = ''
  }

  async function startBlankCabList() {
    await saveCabList({ project_name: selectedJob.name, product_line: productLine, unit_types: [], sheet_totals: null }, 'started blank')
  }

  async function fetchSkuSuggestions(q) {
    const line = (cabEditing ? cabDraft : cabList)?.product_line || 'framed'
    if (!q || q.length < 2) { setSkuSuggest([]); return }
    try {
      const r = await fetch(`/api/leedo-catalog?line=${line}&q=${encodeURIComponent(q)}`)
      const d = await r.json()
      setSkuSuggest(d.items || [])
    } catch { setSkuSuggest([]) }
  }

  function startCabEdit() {
    setCabDraft(JSON.parse(JSON.stringify(cabList)))  // deep copy
    setCabEditing(true)
  }
  function cabDraftUpdate(fn) {
    setCabDraft(d => { const n = JSON.parse(JSON.stringify(d)); fn(n); return n })
  }
  async function saveCabEdit() {
    setCabSaving(true)
    try {
      const res = await fetch('/api/cab-list', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: selectedJob.id, cabList: cabDraft, source: 'editor', baseUpdatedAt: cabLoadedAt }),
      })
      if (res.status === 409) {
        const d = await res.json()
        alert(d.message || 'Conflict — reload the job first.')
      } else if (res.ok) {
        setCabList(cabDraft); setCabEditing(false); setCabDraft(null)
        setCabLoadedAt(new Date().toISOString())
      } else {
        const d = await res.json(); alert('Save failed: ' + (d.error || 'unknown'))
      }
    } catch (err) { alert('Save failed: ' + err.message) }
    setCabSaving(false)
  }
  async function exportCabList() {
    if (!cabList) return
    setCabExporting(true)
    try {
      const base = { jobSpecs: { product_line: cabList?.product_line, door_style: selectedJob.door_style, finish_color: selectedJob.finish_color, drawer_box: selectedJob.drawer_box, cabinet_construction: selectedJob.cabinet_construction, box_construction: selectedJob.box_construction, interior_color: selectedJob.interior_color, shelf_thickness: selectedJob.shelf_thickness, hinge_type: selectedJob.hinge_type }, takeoffData: cabList, projectName: cabList.project_name || selectedJob.name, supplierName: cabList.specs?.cabinet_line || selectedJob.manufacturer || 'TBD', catalogRef: 'TBD', printDate: new Date().toLocaleDateString('en-US') }
      const safe = (cabList.project_name || selectedJob.name || 'Cabinet_Schedule').replace(/[^a-zA-Z0-9_-]/g, '_')
      const results = await Promise.all([['internal', 'Full_List'], ['manufacturer', 'Quote']].map(async ([mode, suffix]) => {
        const res = await fetch('/api/export/excel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...base, mode }) })
        if (!res.ok) throw new Error('Export failed (' + mode + ')')
        return [suffix, await res.blob()]
      }))
      for (const [suffix, blob] of results) {
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a'); a.href = url; a.download = safe + '_' + suffix + '.xlsx'; a.click(); URL.revokeObjectURL(url)
        await new Promise(r => setTimeout(r, 400))
      }
    } catch (err) { alert(err.message) }
    setCabExporting(false)
  }

  const savePs = async (f) => {
    if (!selectedJob?.id) return
    const nn = (x) => x === '' || x === null || x === undefined ? null : Number(x)
    const upd = { ps_cost: nn(f.cost), ps_freight: nn(f.freight), ps_install: nn(f.install), ps_other: nn(f.other), ps_bid: nn(f.bid) }
    const { error } = await supabase.from('jobs').update(upd).eq('id', selectedJob.id)
    if (error) alert('SAVE FAILED — nothing was stored: ' + error.message)
    else setSelectedJob(j => ({ ...j, ...upd }))
  }

  const saveCtPs = async (f) => {
    if (!selectedJob?.id) return
    const nn = (x) => x === '' || x === null || x === undefined ? null : Number(x)
    const upd = { ct_ps_cost: nn(f.cost), ct_ps_freight: nn(f.freight), ct_ps_install: nn(f.install), ct_ps_other: nn(f.other), ct_ps_bid: nn(f.bid) }
    const { error } = await supabase.from('jobs').update(upd).eq('id', selectedJob.id)
    if (error) alert('SAVE FAILED — nothing was stored: ' + error.message)
    else setSelectedJob(j => ({ ...j, ...upd }))
  }

  const logActivity = async (jobId, action) => {
    const user = authProfile?.name || 'MDSG'
    const recent = (selectedJob?.activity_log || []).filter(l => !String(l.action || '').startsWith('__')).sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0]
    if (recent && recent.action === action && recent.user_name === user && (Date.now() - new Date(recent.created_at)) < 3600000) return
    try { await supabase.from('activity_log').insert({ job_id: jobId, user_name: user, action }) } catch {}
  }

  async function saveSow(rows) {
    setSowSaving(true)
    await supabase.from('jobs').update({ scope_of_work: rows }).eq('id', selectedJob.id)
    setSelectedJob({ ...selectedJob, scope_of_work: rows })
    setSowRows(rows); setSowSaving(false); setSowEditing(false)
    await logActivity(selectedJob.id, 'Scope of Work updated')
  }

  async function handleCtQuoteUpload(e) {
    const file = e.target.files?.[0]
    if (!file) return
    setCtQuoteUploading(true); setCtQuoteResult(null)
    try {
      const fd = new FormData()
      fd.append('file', file)
      const res = await fetch('/api/parse-ct-quote', { method: 'POST', headers: { 'x-job-id': selectedJob.id }, body: fd })
      const d = await res.json()
      setCtQuoteResult(d.error ? { error: d.error } : d)
      if (!d.error) { refreshSavedQuotes(); if (d.total_amount > 0) setCtGross(String(d.total_amount)) }
    } catch (err) { setCtQuoteResult({ error: err.message }) }
    setCtQuoteUploading(false)
    e.target.value = ''
  }

  const mySig = () => authProfile?.signature || `${authProfile?.name || ''}\nMDSG Cabinets`
  function openEmailPanel(kind = 'quote') {
    setEmailAttachQuote(kind === 'quote')
    setEmailFollowUp('')
    if (kind === 'generic') {
      setEmailSubject(`${selectedJob.name} — `)
      setEmailBody(`Hi,\n\n\n\nThank you,\n${mySig()}`)
      setEmailResult(null); setEmailOpen(true)
      return
    }
    setEmailSubject(`${selectedJob.name} — Cabinet List for Pricing`)
    setEmailBody(`Hi,\n\nPlease find attached the cabinet list for ${selectedJob.name} for pricing.\n\nProduct line: ${cabList?.product_line || 'framed'}. Please include freight and lead time with your quote.\n\nThank you,\n${mySig()}`)
    setEmailResult(null); setEmailOpen(true)
  }

  async function sendQuoteEmail() {
    setEmailSending(true); setEmailResult(null)
    try {
      let b64 = null
      if (emailAttachQuote && cabList) {
      // Build the Quote export server-side, attach as base64
      const res = await fetch('/api/export/excel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobSpecs: { product_line: cabList?.product_line, door_style: selectedJob.door_style, finish_color: selectedJob.finish_color, drawer_box: selectedJob.drawer_box, cabinet_construction: selectedJob.cabinet_construction, box_construction: selectedJob.box_construction, interior_color: selectedJob.interior_color, shelf_thickness: selectedJob.shelf_thickness, hinge_type: selectedJob.hinge_type }, takeoffData: cabList, mode: 'manufacturer', projectName: selectedJob.name }),
      })
      if (!res.ok) throw new Error('Quote export failed')
      const blob = await res.blob()
      b64 = await new Promise((resolve, reject) => {
        const r = new FileReader()
        r.onload = () => resolve(r.result.split(',')[1])
        r.onerror = reject
        r.readAsDataURL(blob)
      })
      }
      const to = emailTo.split(/[,;]/).map(s => s.trim()).filter(Boolean)
      const cc = emailCc.split(/[,;]/).map(s => s.trim()).filter(Boolean)
      const me = (authProfile?.email || '').trim()
      if (me && ![...to, ...cc].some(x => x.toLowerCase() === me.toLowerCase())) cc.push(me)
      const resp = await fetch('/api/send-email', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId: selectedJob.id, to, cc,
          fromEmail: authProfile?.email, fromName: authProfile?.name,
          senderName: authProfile?.name,
          subject: emailSubject, body: emailBody,
          attachmentName: b64 ? `${selectedJob.name.replace(/[^a-zA-Z0-9]/g, '_')}_Quote.xlsx` : undefined,
          attachmentB64: b64 || undefined,
        }),
      })
      const d = await resp.json()
      setEmailResult(d.success ? { ok: true } : { error: d.error })
      if (d.success && emailFollowUp) {
        const nv = [...(selectedJob.tasks||[]), [`Follow up: ${emailSubject}`.substring(0, 120), authProfile?.name || 'Cole', emailFollowUp, false, null]]
        await supabase.from('jobs').update({ tasks: nv }).eq('id', selectedJob.id)
        setSelectedJob({ ...selectedJob, tasks: nv })
      }
    } catch (err) { setEmailResult({ error: err.message }) }
    setEmailSending(false)
  }

  async function savePa(rows) {
    setPaSaving(true)
    await supabase.from('jobs').update({ post_award: rows }).eq('id', selectedJob.id)
    setSelectedJob({ ...selectedJob, post_award: rows })
    setPaRows(rows); setPaSaving(false); setPaEditing(false)
  }
  function togglePaTask(i) {
    const rows = paRows.map((r, j) => j === i
      ? [r[0], r[1], !r[2], !r[2] ? new Date().toISOString().split('T')[0] : null]
      : r)
    setPaRows(rows); savePa(rows)
  }

  async function logContact(job, note) {
    const today = new Date().toISOString().split('T')[0]
    await supabase.from('jobs').update({ last_contacted_at: today }).eq('id', job.id)
    await supabase.from('activity_log').insert({ job_id: job.id, user_name: authProfile?.name || job.owner || 'MDSG', action: note && note.trim() ? `📝 ${note.trim()}` : 'Contact logged — GC follow-up' })
    loadJobs()
    if (selectedJob?.id === job.id) setSelectedJob({ ...selectedJob, last_contacted_at: today })
  }

  function applyQuoteToProposal(q) {
    if (!q) return
    setPropQuoteId(q.id)
    if (q.gross_amount > 0) setProposalGross(String(q.gross_amount))
    setProposalFreight(q.freight_amount > 0 ? String(q.freight_amount) : '')
    // Leedo rows: tax = grand − gross − freight; NexGen: tariff in tax_amount
    const tax = q.tax_amount > 0 ? q.tax_amount
      : (q.grand_total > 0 && q.gross_amount > 0 ? Math.max(0, Math.round((q.grand_total - q.gross_amount - (q.freight_amount || 0)) * 100) / 100) : 0)
    setProposalMfrTax(tax > 0 ? String(tax) : '')
  }

  function refreshSavedQuotes() {
    if (selectedJob?.id) fetch('/api/quotes?jobId=' + selectedJob.id).then(r=>r.json()).then(d=>setSavedQuotes(d.quotes || [])).catch(()=>{})
  }

  async function runQuoteCheck() {
    setQuoteChecking(true); setQuoteCheck(null)
    try {
      const r = await fetch('/api/quote-check?jobId=' + selectedJob.id)
      const d = await r.json()
      setQuoteCheck(d.error ? { error: d.error } : d)
    } catch (err) { setQuoteCheck({ error: err.message }) }
    setQuoteChecking(false)
  }

  async function copyCabListToJob() {
    if (!cabCopyTarget || !cabList) return
    const target = jobs.find(j => j.id === cabCopyTarget)
    if (!target) return
    // Warn if the target already has a list
    const check = await fetch('/api/cab-list?jobId=' + cabCopyTarget).then(r => r.json()).catch(() => ({}))
    if (check.cabList && !confirm(`${target.name} already has a cabinet list. Overwrite it?`)) return
    if (!check.cabList && !confirm(`Copy this cabinet list to ${target.name}?`)) return
    const copy = JSON.parse(JSON.stringify(cabList))
    copy.project_name = target.name
    const res = await fetch('/api/cab-list', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: cabCopyTarget, cabList: copy, source: `copied from ${selectedJob.name}` }),
    })
    if (res.ok) { alert(`Copied to ${target.name}`); setCabCopyTarget('') }
    else alert('Copy failed')
  }

  async function uploadJobFile(e) {
    const file = e.target.files?.[0]; if (!file) return
    setFileUploading(true)
    try {
      const clean = file.name.replace(/[^a-zA-Z0-9._-]/g, '_')
      const path = `${selectedJob.id}/${fileCategory}__${Date.now()}_${clean}`
      const { error } = await supabase.storage.from('job-files').upload(path, file)
      if (error) { alert('Upload failed: ' + error.message); setFileUploading(false); e.target.value = ''; return }
      const r = await fetch('/api/job-files?jobId=' + selectedJob.id)
      const d = await r.json(); setJobFiles(d.files || [])
    } catch {}
    setFileUploading(false); e.target.value = ''
  }
  async function downloadJobFile(path, name) {
    const r = await fetch('/api/job-files', { method: 'PUT', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ path }) })
    const d = await r.json()
    if (d.url) { const a = document.createElement('a'); a.href = d.url; a.target='_blank'; a.download = name; a.click() }
  }
  async function deleteJobFile(path) {
    if (!confirm('Delete this file?')) return
    await fetch('/api/job-files', { method: 'DELETE', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ jobId: selectedJob.id, path }) })
    setJobFiles(f => f.filter(x => x.path !== path))
  }
  // Countertop Layout PDF (per-unit drawings, MDSG branded) from this job's saved countertop takeoff
  async function generateCtLayoutPdf() {
    const uts = ctSavedData?.unitTypes || []
    if (!uts.length) return alert('No countertop takeoff saved on this job yet. Open Countertop Takeoff, build it, and click "Save to Job".')
    setCtLayoutBusy(true)
    try {
      let logo = null
      try { const lr = await fetch('/mdsg-logo.png'); if (lr.ok) logo = new Uint8Array(await lr.arrayBuffer()) } catch {}
      const bytes = await buildCountertopLayoutPdf({
        job: selectedJob, unitTypes: uts, logo,
        config: {
          material: ctMaterialSpec || ctQuoteResult?.material_type || 'Quartz',
          color: ctColorSpec || ctQuoteResult?.color || selectedJob.finish_color || '',
          thickness: ctSavedData?.layoutCfg?.thickness || '3CM', edge: ctSavedData?.layoutCfg?.edge || 'Eased Edge',
          preparedFor: selectedJob.gc_name || '', preparedBy: authProfile?.name || '',
          slabName: 'Jumbo slab', slabW: 130, slabH: 65, yieldPct: 80,
          ...(ctSavedData?.layoutCfg || {}),
        },
      })
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
      const a = document.createElement('a'); a.href = url
      a.download = `MDSG-Countertop-Layout-${(selectedJob.name || 'Project').replace(/[^a-z0-9]/gi, '-')}.pdf`
      document.body.appendChild(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 4000)
    } catch (err) { alert('Layout PDF error: ' + err.message) }
    setCtLayoutBusy(false)
  }

  async function generateCtProposal(previewMode = false, captureGrid = false) {
    if (!selectedJob) return
    if (!(Number(ctGross) > 0) && !(Number(ctImportMat) > 0) && !calcCtClient(ctMaster.local) && !calcCtClient(ctMaster.import)) return alert('Fill in the countertop worksheet first')
    setCtGenerating(true)
    try {
      const quoteTotal   = ctQuoteResult?.total_amount || 0
      const ctBidToGC    = quoteTotal * ctMarkup
      const unitTypesPayload = ctSavedData?.unitTypes || []
      const totalsPayload = {
        kSF:       ctSavedData?.kSF       || 0,
        vSF:       ctSavedData?.vSF       || 0,
        kLF:       ctSavedData?.kLF       || 0,
        vLF:       ctSavedData?.vLF       || 0,
        backLF:    ctSavedData?.backLF    || 0,
        sideSF:    ctSavedData?.sideSF    || 0,
        sidesLF:   ctSavedData?.sidesLF   || 0,
        cuts:      ctSavedData?.cuts      || 0,
        materialSF: (ctSavedData?.kSF||0) + (ctSavedData?.vSF||0) + (ctSavedData?.sideSF||0),
        totalLF:   (ctSavedData?.kLF||0) + (ctSavedData?.vLF||0),
      }
      const propConfig = {
        material:      ctMaterialSpec || ctQuoteResult?.material_type || '',
        color:         ctColorSpec || ctQuoteResult?.color || selectedJob.finish_color || '',
        amenities:     ctAmenities || '',
        units:         selectedJob.units_override ?? '',
        material_type: ctQuoteResult?.material_type || 'Countertop',
        fabricator:    ctQuoteResult?.fabricator    || '—',
        color:         ctQuoteResult?.color         || '',
        thickness:     '3CM',
        edge:          'Eased Edge',
        quote_total:   quoteTotal,
        markup:        ctMarkup,
        bid_to_gc:     ctBidToGC,
        include_cabinets: ctIncludeCabinets,
      }
const __ctPayload = { jobId: selectedJob.id, unitTypes: unitTypesPayload, totals: totalsPayload, wastePct: ctWastePct, propConfig, sender: ctSender, bidSections: ctBidSections, marginPct: Number(ctMargin), grossCostOverride: Number(ctGross) || 0, notes: ctNotes, hideUnitPricing, totalOnly, brandAs, ctLocalMaterial: Number(ctGross) || 0, ctLocalInstall: Number(ctLocalInstall) || 0, ctImportMaterial: Number(ctImportMat) || 0, ctImportInstall: Number(ctImportInstall) || 0, ctLocalSell: Number(ctLocalSell) || 0, ctImportSell: Number(ctImportSell) || 0, ctMaterialSpec, ctColor: ctColorSpec, ctAmenities, ctMaster, propNum: ctPropNum, additionalLineItems: ctAltItems, preview: !!previewMode }
      __ctPayload.textOverrides = ctTextOverrides
      __ctPayload.ctPricingSummary = { bid: Number(ctPs.bid) || 0, cost: (Number(ctPs.cost) || 0) + (Number(ctPs.freight) || 0) + (Number(ctPs.install) || 0) + (Number(ctPs.other) || 0) }
      if (captureGrid) {
        const rg = await fetch('/api/generate-countertop-proposal', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ ...__ctPayload, gridOnly: true, preview: true, gridRows: null }) })
        const jg = await rg.json()
        if (!rg.ok) throw new Error(jg.error || 'Failed')
        setCtGrid(Array.isArray(jg.rows) ? jg.rows : [])
        setGridKind('ct'); setCtGenerating(false); return
      }
      if (Array.isArray(ctGrid) && ctGrid.length) { __ctPayload.gridRows = ctGrid; __ctPayload.gridTotal = Number(ctPs.bid) || 0 }
      const res = await fetch('/api/generate-countertop-proposal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(__ctPayload),
      })
      if (!res.ok) { const e = await res.json(); throw new Error(e.error || 'Failed') }
      const blob = await res.blob()
      const url  = URL.createObjectURL(blob)
      if (previewMode) { setPreviewKind('ct'); setPreviewUrl(url); setCtGenerating(false)
        fetch('/api/generate-countertop-proposal', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ ...__ctPayload, linesOnly: true, preview: true }) }).then(r2=>r2.json()).then(j2=>setPreviewLines(Array.isArray(j2.lines) ? j2.lines : [])).catch(()=>{})
        return }
      const a    = document.createElement('a'); a.href = url
      a.download = `MDSG-CT-Proposal-${selectedJob.name.replace(/[^a-z0-9]/gi,'-')}.pdf`
      a.click(); URL.revokeObjectURL(url)
      loadJobs()
    } catch (err) { alert('Error: ' + err.message) }
    setCtGenerating(false)
  }

  async function generateProposal(previewMode = false, captureGrid = false) {
    if (!selectedJob) return
    setProposalLoading(true)
    try {
const __cabPayload = { jobId: selectedJob.id, sender: proposalSender, notes: proposalNotes, marginPct: Number(proposalMargin), grossCostOverride: Number(proposalGross) || 0, salesTaxPct: Number(proposalSalesTax), additionalLineItems, bidSections, freightPassThrough: proposalFreight !== '' ? Number(proposalFreight) : null, mfrTaxPassThrough: proposalMfrTax !== '' ? Number(proposalMfrTax) : null, applyDealerDiscount: applyDiscount, dealerDiscountPct: discountPct, costLeedo: priceLeedo !== '' ? Number(priceLeedo) : null, sellLeedo: sellLeedo !== '' ? Number(sellLeedo) : null, costRta: priceRta !== '' ? Number(priceRta) : null, sellRta: sellRta !== '' ? Number(sellRta) : null, installLeedo: installLeedo !== '' ? Number(installLeedo) : null, installRta: installRta !== '' ? Number(installRta) : null, literaturePaths: litSelected.map(id => (specLib.find(s => s.id === id) || {}).file_path).filter(Boolean), hideUnitPricing, totalOnly, brandAs, hwPieces: Number(hwPieces) || 0, hwRate: Number(hwRate) || 4, master: masterCost, preview: !!previewMode, breakoutInstall, includeRta, propNum: cabPropNum, pricingSummary: { bid: Number(psFields.bid) || 0, cost: (Number(psFields.cost) || 0) + (Number(psFields.freight) || 0) + (Number(psFields.install) || 0) + (Number(psFields.other) || 0) } }
      __cabPayload.textOverrides = cabTextOverrides
      if (captureGrid) {
        const rg = await fetch('/api/generate-proposal', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ ...__cabPayload, gridOnly: true, preview: true, gridRows: null }) })
        const jg = await rg.json()
        if (!rg.ok) throw new Error(jg.error || 'Failed')
        setCabGrid(Array.isArray(jg.rows) ? jg.rows : [])
        setGridKind('cab'); setProposalLoading(false); return
      }
      if (Array.isArray(cabGrid) && cabGrid.length) { __cabPayload.gridRows = cabGrid; __cabPayload.gridTotal = Number(psFields.bid) || 0 }
      const response = await fetch('/api/generate-proposal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(__cabPayload),
      })
      if (!response.ok) { const err = await response.json(); throw new Error(err.error || 'Failed') }
      // Persist the bid sections on the job so they reload next time (needs jobs.proposal_sections jsonb column)
      supabase.from('jobs').update({ proposal_sections: bidSections }).eq('id', selectedJob.id).then(() => {})
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      if (previewMode) { setPreviewKind('cab'); setPreviewUrl(url); setProposalLoading(false)
        fetch('/api/generate-proposal', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ ...__cabPayload, linesOnly: true, preview: true }) }).then(r2=>r2.json()).then(j2=>setPreviewLines(Array.isArray(j2.lines) ? j2.lines : [])).catch(()=>{})
        return }
      const a = document.createElement('a')
      a.href = url
      a.download = `MDSG-Proposal-${selectedJob.name.replace(/[^a-z0-9]/gi, '-')}.pdf`
      a.click()
      URL.revokeObjectURL(url)
      loadJobs()
      const { data } = await supabase.from('jobs').select('*, unit_types(*), activity_log(*), reminders(*)').eq('id', selectedJob.id).single()
      if (data) setSelectedJob(data)
    } catch (err) { alert('Error: ' + err.message) }
    setProposalLoading(false)
  }

  async function updateStage(newStage) {
    if (!selectedJob || stageUpdating) return
    setStageUpdating(true)
    const res = await fetch('/api/update-stage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: selectedJob.id, stage: newStage, user: 'Cole' }),
    })
    const result = await res.json()
    if (result.success) { setSelectedJob(prev => ({ ...prev, stage: newStage })); loadJobs(); loadReminders() }
    setStageUpdating(false)
  }

  async function completeReminder(id) {
    await fetch('/api/reminders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'complete', id }) })
    loadReminders()
  }

  async function createReminder() {
    if (!newReminder.due_date || !newReminder.message) return alert('Date and message required')
    await fetch('/api/reminders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'create', job_id: selectedJob?.id, ...newReminder }) })
    setShowReminderForm(false)
    setNewReminder({ due_date: '', reminder_type: 'Bid Follow-up', message: '', assigned_to: 'Cole' })
    loadReminders()
  }

  // Effective bid value: Monday TOTAL first, else derived from cost + margin
  // OS-generated proposal figures FIRST, Monday columns as fallback
  // Job value, most-trusted source first: hand-typed Pricing Summary bid → the bid stamped
  // by the last generated proposal → legacy bid_value → legacy cost/margin derivation.
  const effVal = (j) => ((Number(j.ps_bid) || 0) + (Number(j.ct_ps_bid) || 0) > 0 ? (Number(j.ps_bid) || 0) + (Number(j.ct_ps_bid) || 0)
    : Number(j.os_bid_value) > 0 ? Number(j.os_bid_value)
    : Number(j.bid_value) > 0 ? Number(j.bid_value)
    : (Number(j.manufacturer_gross_cost) > 0 && Number(j.gross_margin_pct) > 0 && Number(j.gross_margin_pct) < 95
        ? Number(j.manufacturer_gross_cost) / (1 - Number(j.gross_margin_pct) / 100) : 0))
  const psCostSum = (j) => (Number(j.ps_cost) || 0) + (Number(j.ps_freight) || 0) + (Number(j.ps_install) || 0) + (Number(j.ps_other) || 0) + (Number(j.ct_ps_cost) || 0) + (Number(j.ct_ps_freight) || 0) + (Number(j.ct_ps_install) || 0) + (Number(j.ct_ps_other) || 0)
  const effCost = (j) => (psCostSum(j) > 0 ? psCostSum(j) : Number(j.os_cost_value) > 0 ? Number(j.os_cost_value) : Number(j.manufacturer_gross_cost) || 0)
  const BID_STAGES      = ['RFQ', 'Open Proposals', 'On Hold', 'Bid', 'Pricing', 'Proposal Sent']
  const CONTRACT_STAGES = ['Awarded', 'Shop Drawings', 'Ordered', 'Delivered', 'Closeout']
  const pipelineValue = jobs.filter(j => BID_STAGES.includes(j.stage)).reduce((s, j) => s + effVal(j), 0)
  const activeBids = jobs.filter(j => BID_STAGES.includes(j.stage)).length
  const contractValue = jobs.filter(j => CONTRACT_STAGES.includes(j.stage)).reduce((s, j) => s + effVal(j), 0)
  const contractCount = jobs.filter(j => CONTRACT_STAGES.includes(j.stage)).length
  // Blended margin: $-weighted across jobs where both value and cost are known
  const marginJobs = jobs.filter(j => !['Lost'].includes(j.stage) && effVal(j) > 0 && effCost(j) > 0)
  const mSell = marginJobs.reduce((s, j) => s + effVal(j), 0)
  const mCost = marginJobs.reduce((s, j) => s + effCost(j), 0)
  const avgMargin = mSell > 0 ? Math.max(0, Math.min(1, (mSell - mCost) / mSell)) : 0
  const overdueReminders = reminders.filter(r => r.due_date <= new Date().toISOString().split('T')[0])
  // Bid follow-ups: bid-stage job, due date ≥7 days past, no contact since due date
  const todayISO = new Date().toISOString().split('T')[0]
  const daysPast = (d) => Math.floor((new Date(todayISO) - new Date(d)) / 86400000)
  // Milestones: 7-day, 1-month, 2-month past bid due; reappears at each unless contacted after that milestone
  const FOLLOWUP_MILESTONES = [[7, '7-day'], [30, '1-month'], [60, '2-month']]
  const visibleReminders = reminders.filter(r => !r.job_id || jobs.some(j => j.id === r.job_id))
  const customFollowUps = jobs.filter(j => j.next_followup_date && j.next_followup_date <= todayISO && !['Lost','Closeout'].includes(j.stage))
    .map(j => ({ ...j, __days: daysPast(j.next_followup_date), __milestone: 'scheduled' }))
  const followUps = jobs.map(j => {
    if (!['Open Proposals', 'Proposal Sent', 'On Hold'].includes(j.stage) || !j.bid_due_date) return null
    const days = daysPast(j.bid_due_date)
    let active = null
    for (const [ms, label] of FOLLOWUP_MILESTONES) {
      if (days < ms) break
      const msDate = new Date(new Date(j.bid_due_date).getTime() + ms * 86400000).toISOString().split('T')[0]
      if (!j.last_contacted_at || j.last_contacted_at < msDate) active = { ms, label, msDate }
    }
    return active ? { ...j, __days: days, __milestone: active.label } : null
  }).filter(Boolean)
    .concat(customFollowUps)
    .filter((j, i, arr) => arr.findIndex(x => x.id === j.id) === i)
    .sort((a, b) => b.__days - a.__days)
  const marginPricePreview = Number(proposalGross) > 0 && Number(proposalMargin) > 0 && Number(proposalMargin) < 95 ? '$' + Math.round(Number(proposalGross) / (1 - Number(proposalMargin) / 100)).toLocaleString() : null
  const inTransitCount = allActiveShipments.filter(s => s.status === 'In Transit').length
  const delayedCount = allActiveShipments.filter(s => s.status === 'Delayed').length

  async function doLogin(e) {
    e.preventDefault(); setLoginBusy(true); setLoginErr('')
    const { error } = await supabase.auth.signInWithPassword({ email: loginEmail.trim(), password: loginPw })
    if (error) setLoginErr(error.message)
    setLoginBusy(false)
  }

  if (authSession === undefined) {
    return <div style={{ minHeight:'100vh', display:'flex', alignItems:'center', justifyContent:'center', fontFamily:'-apple-system, sans-serif', color:'#888' }}>Loading…</div>
  }
  if (authSession === null) {
    return (
      <div style={{ minHeight:'100vh', display:'flex', alignItems:'center', justifyContent:'center', background:'#f5f5f3', fontFamily:'-apple-system, sans-serif' }}>
        <form onSubmit={doLogin} style={{ background:'#fff', borderRadius:14, padding:36, width:340, boxShadow:'0 4px 24px rgba(0,0,0,0.08)' }}>
          <div style={{ fontSize:22, fontWeight:600, color:'#3C3489', marginBottom:4 }}>MDSG OS</div>
          <div style={{ fontSize:12, color:'#888', marginBottom:22 }}>Sign in to continue</div>
          <label style={{ fontSize:11, color:'#888', fontWeight:600 }}>EMAIL</label>
          <input type="email" value={loginEmail} onChange={e2=>setLoginEmail(e2.target.value)} required style={{ width:'100%', padding:'10px 12px', border:'0.5px solid #ccc', borderRadius:8, fontSize:14, margin:'4px 0 14px', boxSizing:'border-box' }}/>
          <label style={{ fontSize:11, color:'#888', fontWeight:600 }}>PASSWORD</label>
          <input type="password" value={loginPw} onChange={e2=>setLoginPw(e2.target.value)} required style={{ width:'100%', padding:'10px 12px', border:'0.5px solid #ccc', borderRadius:8, fontSize:14, margin:'4px 0 18px', boxSizing:'border-box' }}/>
          {loginErr && <div style={{ fontSize:12, color:'#A32D2D', marginBottom:12 }}>{loginErr}</div>}
          <button type="submit" disabled={loginBusy} style={{ width:'100%', padding:'11px', background:'#3C3489', color:'#fff', border:'none', borderRadius:8, fontSize:14, fontWeight:500, cursor:'pointer' }}>{loginBusy ? 'Signing in…' : 'Sign In'}</button>
        </form>
      </div>
    )
  }

  const nav = (id, label) => (
    <div onClick={() => { setView(id); if (id !== 'job-detail') setSelectedJob(null) }}
      style={{ padding: '8px 16px', cursor: 'pointer', fontSize: 13,
        color: view === id ? '#1a1a1a' : '#666',
        background: view === id ? '#f5f5f3' : 'transparent',
        borderLeft: view === id ? '2px solid #3C3489' : '2px solid transparent',
        fontWeight: view === id ? 500 : 400 }}>
      {label}
    </div>
  )

  const inp = { width: '100%', padding: '7px 10px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 12, boxSizing: 'border-box' }
  const lbl = { fontSize: 10, color: '#888', display: 'block', marginBottom: 3, textTransform: 'uppercase', letterSpacing: 0.4 }
  const card = { background: '#fff', border: '0.5px solid #e5e5e0', borderRadius: 10, padding: 20, marginBottom: 16 }

  const ShipmentBadge = ({ status }) => {
    const c = SHIPMENT_STATUS_COLORS[status] || SHIPMENT_STATUS_COLORS['Scheduled']
    return <span style={{ background: c.bg, color: c.text, borderRadius: 10, padding: '2px 8px', fontSize: 10, fontWeight: 500 }}>{status}</span>
  }

  const StatusButtons = ({ shipment }) => (
    <div style={{ display: 'flex', gap: 4 }}>
      {['Scheduled', 'In Transit', 'Delivered', 'Delayed'].map(s => (
        <button key={s} onClick={() => updateShipmentStatus(shipment.id, s, shipment.job_id)}
          style={{ padding: '3px 8px', fontSize: 10, borderRadius: 6, cursor: 'pointer',
            background: shipment.status === s ? SHIPMENT_STATUS_COLORS[s].bg : '#f5f5f3',
            color: shipment.status === s ? SHIPMENT_STATUS_COLORS[s].text : '#888',
            border: shipment.status === s ? `1px solid ${SHIPMENT_STATUS_COLORS[s].text}` : '0.5px solid #ddd',
            fontWeight: shipment.status === s ? 600 : 400 }}>
          {s}
        </button>
      ))}
    </div>
  )

  return (
    <div style={{ display: 'flex', height: '100vh', fontFamily: 'system-ui, sans-serif', fontSize: 14, background: '#f5f5f3' }}>

      {/* Sidebar */}
      <div style={{ width: 200, background: '#fff', borderRight: '0.5px solid #e5e5e0', display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: 16, borderBottom: '0.5px solid #e5e5e0' }}>
          <div style={{ fontWeight: 600, fontSize: 13 }}>MDSG OS</div>
          <div style={{ fontSize: 11, color: '#888', marginTop: 2 }}>Manufacturer Direct Sales</div>
        </div>
        <div style={{ padding: '8px 0', flex: 1 }}>
          {authProfile && (
            <div style={{ padding: '6px 16px 10px', fontSize: 11, color: '#888', display:'flex', alignItems:'center', gap:8 }}>
              <span style={{ width:22, height:22, borderRadius:'50%', background:'#3C3489', color:'#fff', display:'inline-flex', alignItems:'center', justifyContent:'center', fontSize:11, fontWeight:600 }}>{(authProfile.name||'?')[0]}</span>
              <span style={{ flex:1 }}>{authProfile.name} · {authProfile.role}</span>
              <span onClick={() => supabase.auth.signOut()} style={{ cursor:'pointer', color:'#A32D2D' }}>Sign out</span>
            </div>
          )}
          {nav('dashboard', 'Dashboard')}
          {nav('jobs', 'Jobs')}
          {nav('contacts', 'Contractors')}
          {nav('reports', 'Reports')}
          {nav('financials', 'Financials')}
          {nav('library', 'Spec Library')}
          {!isOutsideSales && nav('agent-pipeline', '⚡ Agent Pipeline')}
          {!isOutsideSales && nav('agent-portal', '🧭 Agent Portal')}
          {!isOutsideSales && nav('countertops', '🪨 Countertop Takeoff')}
          {!isOutsideSales && nav('takeoff', 'Upload Mfr Quote')}
          {nav('shipments', `Shipments${inTransitCount > 0 ? ` (${inTransitCount})` : ''}`)}
          {nav('reminders', `Reminders${visibleReminders.length > 0 ? ` (${visibleReminders.length})` : ''}`)}
        </div>
        <div style={{ padding: '12px 16px', borderTop: '0.5px solid #e5e5e0' }}>
          <div style={{ fontWeight: 500, fontSize: 12 }}>Cole Isetts</div>
          <div style={{ color: '#888', fontSize: 11 }}>Sales · Aurora, CO</div>
        </div>
      </div>

      {/* Main */}
      <div style={{ flex: 1, overflow: 'auto', display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '12px 24px', background: '#fff', borderBottom: '0.5px solid #e5e5e0', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ fontWeight: 500, fontSize: 16 }}>
            {view === 'dashboard' && 'Dashboard'}
            {view === 'jobs' && 'Jobs'}
            {view === 'contacts' && 'Contractors'}
            {view === 'reports' && 'Reports'}
            {view === 'financials' && 'Financials'}
            {view === 'library' && 'Spec Library'}
            {view === 'takeoff' && 'Upload Manufacturer Quote'}
            {view === 'agent-pipeline' && '⚡ Agent Pipeline'}
            {view === 'agent-portal' && '🧭 Agent Portal'}
            {view === 'countertops' && '🪨 Countertop Takeoff'}
            {view === 'shipments' && 'Shipments'}
            {view === 'reminders' && 'Reminders'}
            {view === 'job-detail' && selectedJob?.name}
            {view === 'job-detail' && selectedJob && (selectedJob.tax_rate === null || selectedJob.tax_rate === undefined || selectedJob.tax_rate === '') && (
              <span title="Sales tax is required on every job — open Proposal Details and enter it, even if it's 0." style={{ marginLeft:10, fontSize:11, fontWeight:800, color:'#fff', background:'#A32D2D', borderRadius:10, padding:'2px 10px', verticalAlign:'middle' }}>! SALES TAX NOT SET</span>
            )}
          </div>
          <button onClick={() => setShowNewJob(true)} style={{ padding: '6px 14px', fontSize: 12, background: '#3C3489', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer' }}>+ New Job</button>
                <label style={{ padding: '6px 14px', fontSize: 12, background: '#1B5EA6', color: '#fff', borderRadius: 6, cursor: 'pointer', fontWeight: 500 }}>
                  {rfqImporting ? 'Reading RFQ…' : '⬆ Import RFQ (PDF)'}
                  <input type="file" accept=".pdf" style={{ display:'none' }} disabled={rfqImporting} onChange={async e=>{
                    const f = e.target.files?.[0]; if (!f) return
                    setRfqImporting(true)
                    try {
                      const res = await fetch('/api/parse-rfq', { method:'POST', headers:{ 'Content-Type':'application/octet-stream', 'x-file-name': f.name, 'x-user-name': authProfile?.name || '' }, body: f })
                      const d = await res.json()
                      if (d.error) alert('RFQ import failed: ' + d.error)
                      else { await loadJobs(); setSelectedJob(d.job); setView('job-detail') }
                    } catch (err) { alert(err.message) }
                    setRfqImporting(false); e.target.value = ''
                  }}/>
                </label>
        </div>

        <div style={{ padding: view === 'agent-pipeline' ? 0 : 24, flex: 1 }}>

          {/* DASHBOARD */}
          {view === 'dashboard' && (
            <div>
              {(overdueReminders.length > 0 || delayedCount > 0) && (
                <div style={{ background: '#FAEEDA', border: '0.5px solid #EF9F27', borderRadius: 8, padding: '10px 14px', marginBottom: 16, fontSize: 12, color: '#633806', display: 'flex', gap: 16 }}>
                  {overdueReminders.length > 0 && <span>⚑ {overdueReminders.length} reminder{overdueReminders.length > 1 ? 's' : ''} overdue — <span onClick={() => setView('reminders')} style={{ textDecoration: 'underline', cursor: 'pointer' }}>view</span></span>}
                  {delayedCount > 0 && <span>🚚 {delayedCount} shipment{delayedCount > 1 ? 's' : ''} delayed — <span onClick={() => setView('shipments')} style={{ textDecoration: 'underline', cursor: 'pointer' }}>view</span></span>}
                </div>
              )}
              {(() => {
                const mine = jobs.flatMap(j => (Array.isArray(j.tasks) ? j.tasks : []).map((t, i) => ({ j, t, i }))).filter(x => !x.t[3] && (x.t[1] === authProfile?.name || x.t[1] === 'Team'))
                if (!mine.length) return null
                return (
                  <div style={{ background:'#f0f6f1', border:'0.5px solid #c4dcc8', borderRadius:10, padding:14, marginBottom:12 }}>
                    <div onClick={()=>dtog('tasks')} style={{ fontSize:12, fontWeight:700, color:'#2D7A3A', marginBottom:6, cursor:'pointer' }}><DChev k="tasks"/>✔ My Tasks ({mine.length})</div>
                    {!dashCollapsed.tasks && mine.sort((a,b)=>String(a.t[2]||'9999').localeCompare(String(b.t[2]||'9999'))).map((x, k) => (
                      <div key={k} style={{ display:'flex', gap:10, alignItems:'center', padding:'4px 0', borderTop:'0.5px dotted #c4dcc8', fontSize:12 }}>
                        <input type="checkbox" onChange={async()=>{ const nv = (x.j.tasks||[]).map((tt,jj)=> jj===x.i ? [tt[0],tt[1],tt[2],true,new Date().toISOString().split('T')[0]] : tt); await supabase.from('jobs').update({ tasks: nv }).eq('id', x.j.id); loadJobs() }} style={{ width:15, height:15, cursor:'pointer' }}/>
                        <span style={{ flex:1 }}>{x.t[0]}</span>
                        <span onClick={()=>{ setSelectedJob(x.j); setView('job-detail') }} style={{ color:'#1B5EA6', cursor:'pointer', textDecoration:'underline' }}>{x.j.name}</span>
                        {x.t[2] && <span style={{ fontSize:11, color: x.t[2] < todayISO ? '#A32D2D' : '#888', fontWeight: x.t[2] < todayISO ? 700 : 400 }}>{fmtD(x.t[2])}</span>}
                      </div>
                    ))}
                  </div>
                )
              })()}
              {jobs.filter(j => j.pending_review).length > 0 && (
                <div style={{ background:'#fdf8ee', border:'0.5px solid #e8d9b0', borderRadius:10, padding:14, marginBottom:12 }}>
                  <div onClick={()=>dtog('rfq')} style={{ fontSize:12, fontWeight:700, color:'#8B6914', marginBottom:8, cursor:'pointer' }}><DChev k="rfq"/>📥 Inbound RFQs — awaiting review ({jobs.filter(j => j.pending_review).length})</div>
                  {!dashCollapsed.rfq && jobs.filter(j => j.pending_review).map(j => (
                    <div key={j.id} style={{ display:'flex', gap:10, alignItems:'center', padding:'6px 0', borderTop:'0.5px dotted #e8d9b0', fontSize:12 }}>
                      <span style={{ fontWeight:600, flex:1 }}>{j.name}</span>
                      <span style={{ color:'#888' }}>{j.gc_name || '—'}</span>
                      {j.bid_due_date && <span style={{ color:'#8B6914' }}>due {fmtD(j.bid_due_date)}</span>}
                      <button onClick={()=>{ setSelectedJob(j); setView('job-detail') }} style={{ padding:'3px 10px', fontSize:10, background:'#fff', border:'0.5px solid #ccc', borderRadius:5, cursor:'pointer' }}>Review</button>
                      <button onClick={async()=>{ await supabase.from('jobs').update({ pending_review: false, owner: authProfile?.name || null }).eq('id', j.id); await supabase.from('activity_log').insert({ job_id: j.id, user_name: authProfile?.name || 'MDSG', action: 'Inbound RFQ approved to pipeline' }); loadJobs() }} style={{ padding:'3px 10px', fontSize:10, background:'#2D7A3A', color:'#fff', border:'none', borderRadius:5, cursor:'pointer', fontWeight:600 }}>✓ Approve</button>
                      <button onClick={async()=>{ if(!confirm('Dismiss and delete this inbound RFQ?')) return; await supabase.from('jobs').delete().eq('id', j.id); loadJobs() }} style={{ padding:'3px 10px', fontSize:10, background:'#fff', color:'#A32D2D', border:'0.5px solid #A32D2D', borderRadius:5, cursor:'pointer' }}>✕ Dismiss</button>
                    </div>
                  ))}
                </div>
              )}
              {!isOutsideSales && unfiledMail.length > 0 && (
                <div style={{ background:'#f4f0fa', border:'0.5px solid #cfc2e8', borderRadius:10, padding:14, marginBottom:12 }}>
                  <div onClick={()=>dtog('um')} style={{ fontSize:12, fontWeight:700, color:'#5B3E96', marginBottom:6, cursor:'pointer' }}><DChev k="um"/>📧 Unfiled Email ({unfiledMail.length}) <span style={{ fontWeight:400, fontSize:10, color:'#8a7ab0' }}>— BCC'd to the OS but no job name matched; pick the job and file it</span></div>
                  {!dashCollapsed.um && unfiledMail.map(m => (
                    <div key={m.id} style={{ display:'flex', gap:10, alignItems:'center', padding:'5px 0', borderTop:'0.5px dotted #cfc2e8', fontSize:12 }}>
                      <span style={{ fontWeight:600, flex:1, minWidth:0, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{m.subject || '(no subject)'}</span>
                      <span style={{ color:'#888', fontSize:11 }}>{m.from_addr}</span>
                      <span style={{ color:'#aaa', fontSize:10 }}>{fmtD(m.created_at)}</span>
                      <select id={'um-' + m.id} defaultValue="" style={{ padding:'3px 6px', fontSize:11, border:'0.5px solid #ccc', borderRadius:5, maxWidth:200 }}>
                        <option value="">— pick job —</option>
                        {jobs.filter(j => !j.pending_review).map(j => <option key={j.id} value={j.id}>{j.name}</option>)}
                      </select>
                      <button onClick={async()=>{
                        const sel = document.getElementById('um-' + m.id); const jobId = sel?.value
                        if (!jobId) { alert('Pick a job first'); return }
                        try {
                          for (const p of (m.attachments || [])) { const base = String(p).split('/').pop(); await supabase.storage.from('job-files').move(p, `${jobId}/${base}`) }
                          await supabase.from('inbound_mail').update({ status: 'filed', job_id: jobId }).eq('id', m.id)
                          await supabase.from('activity_log').insert({ job_id: jobId, user_name: authProfile?.name || 'MDSG', action: `📧 Email filed: ${String(m.subject || '').slice(0, 120)}` })
                          setUnfiledMail(u => u.filter(x => x.id !== m.id))
                        } catch (e2) { alert('Filing failed: ' + (e2?.message || e2)) }
                      }} style={{ padding:'3px 12px', fontSize:11, fontWeight:600, background:'#5B3E96', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>File</button>
                      <button onClick={async()=>{ if (!confirm('Dismiss this email? Its files stay in storage but it leaves the queue.')) return; await supabase.from('inbound_mail').update({ status: 'dismissed' }).eq('id', m.id); setUnfiledMail(u => u.filter(x => x.id !== m.id)) }} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:12 }}>✕</button>
                    </div>
                  ))}
                </div>
              )}
              {(() => {
                const rfqs = jobs.filter(j => !j.is_test && !j.pending_review && j.stage === 'RFQ')
                  .sort((a, b) => String(a.bid_due_date || '9999').localeCompare(String(b.bid_due_date || '9999')))
                if (!rfqs.length) return null
                return (
                  <div style={{ background:'#eef3fa', border:'0.5px solid #b9cfe8', borderRadius:10, padding:14, marginBottom:12 }}>
                    <div onClick={()=>dtog('due')} style={{ fontSize:12, fontWeight:700, color:'#1B5EA6', marginBottom:6, cursor:'pointer' }}><DChev k="due"/>📌 RFQs — Bids Due ({rfqs.length})</div>
                    {!dashCollapsed.due && rfqs.map(j => (
                      <div key={j.id} style={{ display:'flex', gap:10, alignItems:'center', padding:'4px 0', borderTop:'0.5px dotted #b9cfe8', fontSize:12 }}>
                        <span style={{ width:120, fontWeight:800, fontSize:12.5, color: j.bid_due_date ? (j.bid_due_date < todayISO ? '#A32D2D' : j.bid_due_date <= new Date(Date.now()+3*86400000).toISOString().split('T')[0] ? '#B86E00' : '#1B5EA6') : '#aaa' }}>{j.bid_due_date ? 'DUE ' + fmtD(j.bid_due_date) : 'no due date'}</span>
                        {j.bid_due_date && j.bid_due_date < todayISO && <span style={{ fontSize:9, fontWeight:700, color:'#fff', background:'#A32D2D', borderRadius:10, padding:'1px 7px' }}>PAST DUE</span>}
                        <span onClick={()=>{ setSelectedJob(j); setView('job-detail') }} style={{ fontWeight:600, color:'#1B5EA6', cursor:'pointer', textDecoration:'underline' }}>{j.name}</span>
                        <span style={{ color:'#888' }}>{j.gc_name || ''}</span>
                        <span style={{ marginLeft:'auto', fontSize:11, color:'#888' }}>{j.owner || ''}</span>
                      </div>
                    ))}
                  </div>
                )
              })()}
              <div style={{ display:'flex', justifyContent:'flex-end', marginBottom:8 }}>
                <div style={{ display:'flex', gap:4, alignItems:'center' }}>
                  <span style={{ fontSize:11, color:'#888' }}>Owner:</span>
                  {['all', ...new Set(jobs.map(j=>j.owner).filter(Boolean))].map(o => (
                    <button key={o} onClick={()=>setKanbanOwner(o)} style={{ padding:'3px 10px', fontSize:11, borderRadius:6, cursor:'pointer', background:kanbanOwner===o?'#3C3489':'#f5f5f3', color:kanbanOwner===o?'#fff':'#555', border:'0.5px solid #ddd' }}>{o==='all'?'All':o}</button>
                  ))}
                  <span style={{ fontSize:11, color:'#888', marginLeft:12 }}>Sort columns:</span>
                  {[['date','By Date'],['az','A–Z']].map(([k,l]) => (
                    <button key={k} onClick={()=>setKanbanSort(k)} style={{ padding:'3px 10px', fontSize:11, borderRadius:6, cursor:'pointer', background:kanbanSort===k?'#3C3489':'#f5f5f3', color:kanbanSort===k?'#fff':'#555', border:'0.5px solid #ddd' }}>{l}</button>
                  ))}
                </div>
              </div>
              {followUps.length > 0 && (
                <div style={{ background: '#FDF8EC', border: '0.5px solid #e0c98a', borderRadius: 10, padding: 14, marginBottom: 16 }}>
                  <div onClick={()=>dtog('fu')} style={{ fontSize: 12, fontWeight: 600, color: '#8B6914', marginBottom: 8, cursor:'pointer' }}><DChev k="fu"/>⏰ Bid Follow-Ups Needed ({followUps.length})</div>
                  {!dashCollapsed.fu && followUps.map(j => (
                    <div key={j.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 0', borderTop: '0.5px dotted #e8dcc0', fontSize: 12 }}>
                      <span onClick={() => { setSelectedJob(j); setView('job-detail') }} style={{ fontWeight: 600, cursor: 'pointer', color: '#1B5EA6', flex: 1 }}>{j.name}</span>
                      <span style={{ color: '#888' }}>{j.owner || '—'}</span>
                      <span style={{ color: '#A32D2D', fontWeight: 500 }}>{j.__milestone} follow-up · {j.__days}d past bid</span>
                      <span style={{ color: '#aaa', fontSize: 11 }}>{j.last_contacted_at ? 'last contact ' + j.last_contacted_at : 'no contact logged'}</span>
                      <input id={'fu-note-' + j.id} placeholder="update…" onKeyDown={e => { if (e.key === 'Enter' && e.target.value.trim()) { logContact(j, e.target.value); e.target.value = '' } }} style={{ width: 170, padding: '3px 8px', border: '0.5px solid #ccc', borderRadius: 5, fontSize: 11 }}/>
                      <button onClick={() => { const el = document.getElementById('fu-note-' + j.id); logContact(j, el?.value); if (el) el.value = '' }} style={{ padding: '3px 10px', fontSize: 11, background: '#2D7A3A', color: '#fff', border: 'none', borderRadius: 5, cursor: 'pointer' }}>✓ Save</button>
                    </div>
                  ))}
                </div>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 12, marginBottom: 24 }}>
                {[
                  { label: 'Pipeline Value', value: fmt(pipelineValue), sub: `${activeBids} active bids` },
                  { label: 'Under Contract', value: fmt(contractValue), sub: `${contractCount} jobs awarded+` },
                  { label: 'Blended Margin', value: fmtPct(avgMargin), sub: `${marginJobs.length} priced jobs, $-weighted` },
                  { label: 'In Transit', value: inTransitCount, sub: 'loads on the way', alert: delayedCount > 0 },
                ].map(m => (
                  <div key={m.label} style={{ background: m.alert ? '#FAEEDA' : '#f5f5f3', borderRadius: 8, padding: 14 }}>
                    <div style={{ fontSize: 11, color: '#888', fontWeight: 500, textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>{m.label}</div>
                    <div style={{ fontSize: 22, fontWeight: 500, color: m.alert ? '#854F0B' : 'inherit' }}>{loading ? '—' : m.value}</div>
                    <div style={{ fontSize: 11, color: '#888', marginTop: 4 }}>{m.sub}</div>
                  </div>
                ))}
              </div>

              {allActiveShipments.length > 0 && (
                <div style={{ marginBottom: 20 }}>
                  <div style={{ marginBottom: 8, fontWeight: 500, fontSize: 13 }}>Active Shipments</div>
                  <div style={{ background: '#fff', border: '0.5px solid #e5e5e0', borderRadius: 10, overflow: 'hidden' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                      <thead><tr style={{ background: '#f5f5f3' }}>
                        {['Job', 'Load', 'Carrier', 'Expected', 'Floors / Units', 'Cabinets', 'Status'].map(h => (
                          <th key={h} style={{ padding: '8px 12px', textAlign: 'left', fontWeight: 500, color: '#888', borderBottom: '0.5px solid #e5e5e0', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4 }}>{h}</th>
                        ))}
                      </tr></thead>
                      <tbody>
                        {allActiveShipments.map(s => (
                          <tr key={s.id} style={{ borderBottom: '0.5px solid #f0f0ec', background: s.status === 'Delayed' ? '#FFF8F0' : '' }}
                            onClick={() => { const job = jobs.find(j => j.id === s.job_id); if (job) { setSelectedJob(job); setView('job-detail') } }}
                            onMouseEnter={e => e.currentTarget.style.cursor = 'pointer'}>
                            <td style={{ padding: '8px 12px', fontWeight: 500 }}>{s.jobs?.name || '—'}</td>
                            <td style={{ padding: '8px 12px', color: '#555' }}>Load {s.load_number} of {s.total_loads}</td>
                            <td style={{ padding: '8px 12px', color: '#555' }}>{s.carrier}</td>
                            <td style={{ padding: '8px 12px', color: s.status === 'Delayed' ? '#A32D2D' : '#555', fontWeight: s.status === 'Delayed' ? 500 : 400 }}>{s.scheduled_date || '—'}</td>
                            <td style={{ padding: '8px 12px', color: '#555' }}>{s.floors_covered || '—'}</td>
                            <td style={{ padding: '8px 12px', color: '#555' }}>{s.cabinet_count ? s.cabinet_count.toLocaleString() : '—'}</td>
                            <td style={{ padding: '8px 12px' }}><ShipmentBadge status={s.status} /></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div style={{ marginBottom: 8, fontWeight: 500, fontSize: 13 }}>Job Pipeline</div>
              <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
              <div style={{ flex: 1, display: 'grid', gridTemplateColumns: `repeat(${FRONT_STAGES.length},1fr)`, gap: 8, overflowX: 'auto' }}>
                {FRONT_STAGES.map(stage => (
                  <div key={stage} style={{ background: '#f5f5f3', borderRadius: 8, padding: 10, minHeight: 80 }}>
                    <div style={{ fontSize: 10, fontWeight: 500, color: '#888', textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 8, display: 'flex', justifyContent: 'space-between' }}>
                      {stage} <span style={{ background: '#fff', borderRadius: 10, padding: '1px 6px', fontSize: 10 }}>{jobs.filter(j => j.stage === stage).length}</span>
                      {(() => { const v = jobs.filter(j => j.stage === stage).reduce((s, j) => s + effVal(j), 0); return v > 0 ? <span style={{ fontSize: 10, fontWeight: 400, marginLeft: 6, opacity: 0.75 }}>{fmt(v)}</span> : null })()}
                    </div>
                    {jobs.filter(j => j.stage === stage && !j.pending_review && (kanbanOwner==='all' || j.owner===kanbanOwner)).sort((a, b) => {
                      if (kanbanSort === 'az') return (a.name || '').localeCompare(b.name || '')
                      const key = (j) => { const ds = [j.next_followup_date, j.bid_due_date].filter(Boolean); return ds.length ? ds.sort()[0] : '9999-12-31' }
                      const ka = key(a), kb = key(b)
                      return ka !== kb ? ka.localeCompare(kb) : (a.name || '').localeCompare(b.name || '')
                    }).map(job => (
                      <div key={job.id} onClick={() => { setSelectedJob(job); setView('job-detail') }}
                        style={{ background: '#fff', border: '0.5px solid #e5e5e0', borderRadius: 7, padding: 13, marginBottom: 8, cursor: 'pointer' }}>
                        <div style={{ fontWeight: 500, fontSize: 13.5 }}>{(job.priority==='hot') ? '🔥 ' : ''}{job.name}{job.priority==='high' && <span style={{ marginLeft:5, fontSize:9, background:'#e0a800', color:'#fff', padding:'1px 5px', borderRadius:6, fontWeight:700 }}>HIGH</span>}</div>
                        {(job.tasks || []).filter(t=>!t[3])[0] && (
                          <div style={{ fontSize: 10.5, color:'#2D7A3A', marginTop: 2 }}>✔ {(job.tasks || []).filter(t=>!t[3])[0][0].substring(0, 60)}{(job.tasks || []).filter(t=>!t[3]).length > 1 ? ` (+${(job.tasks || []).filter(t=>!t[3]).length - 1})` : ''}</div>
                        )}
                        {(job.bid_due_date || job.next_followup_date) && (
                          <div style={{ fontSize: 11, marginTop: 3, display:'flex', gap:8 }}>
                            {job.bid_due_date && <span style={{ color: job.bid_due_date < new Date().toISOString().split('T')[0] ? '#A32D2D' : '#888' }}>📅 {fmtD(job.bid_due_date)}</span>}
                            {job.next_followup_date && <span style={{ color:'#8B6914' }}>⏰ {fmtD(job.next_followup_date)}</span>}
                          </div>
                        )}
                        <div style={{ fontSize: 11, color: '#888' }}>{job.gc_name || '—'}</div>
                        <div style={{ fontSize: 12, fontWeight: 500, color: '#3C3489', marginTop: 4 }}>{fmt(job.bid_value)}</div>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
              <div style={{ width: 230, flexShrink: 0 }}>
                <div style={{ background: '#f0eff9', borderRadius: 8, padding: 12 }}>
                  <div style={{ fontSize: 10, fontWeight: 700, color: '#3C3489', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 8 }}>Production — Post Award</div>
                  {PRODUCTION_STAGES.map(ps => {
                    const rows = jobs.filter(j => j.stage === ps && !j.pending_review && (kanbanOwner==='all' || j.owner===kanbanOwner))
                    return (
                      <div key={ps} style={{ marginBottom: 10 }}>
                        <div style={{ fontSize: 10, fontWeight: 600, color: '#888', textTransform: 'uppercase', letterSpacing: 0.4, display: 'flex', justifyContent: 'space-between' }}>
                          <span>{ps}</span><span>{rows.length}{(() => { const v = rows.reduce((s, j) => s + effVal(j), 0); return v > 0 ? ' · ' + fmt(v) : '' })()}</span>
                        </div>
                        {rows.map(job => (
                          <div key={job.id} onClick={() => { setSelectedJob(job); setView('job-detail') }} style={{ background: '#fff', borderRadius: 6, padding: '6px 9px', marginTop: 4, cursor: 'pointer', fontSize: 11.5, fontWeight: 500 }}>
                            {(job.priority==='hot') ? '🔥 ' : ''}{job.name}
                            {job.est_delivery && <div style={{ fontSize: 9.5, color: '#888', fontWeight: 400 }}>ETA {fmtD(job.est_delivery)}</div>}
                          </div>
                        ))}
                        {rows.length === 0 && <div style={{ fontSize: 10, color: '#bbb', marginTop: 3 }}>—</div>}
                      </div>
                    )
                  })}
                </div>
              </div>

              </div>

              {jobs.filter(j => j.stage === 'Lost').length > 0 && (
                <div style={{ marginTop: 16 }}>
                  <div style={{ marginBottom: 8, fontWeight: 500, fontSize: 13, color: '#A32D2D', display: 'flex', alignItems: 'center', gap: 8 }}>
                    Jobs Lost
                    <span style={{ background: '#FCEBEB', color: '#A32D2D', borderRadius: 10, padding: '1px 8px', fontSize: 11, fontWeight: 500 }}>
                      {jobs.filter(j => j.stage === 'Lost').length}
                    </span>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {jobs.filter(j => j.stage === 'Lost').map(job => (
                      <div key={job.id} onClick={() => { setSelectedJob(job); setView('job-detail') }}
                        style={{ background: '#FCEBEB', border: '0.5px solid #E8BABA', borderRadius: 8, padding: '8px 14px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 12 }}>
                        <div>
                          <div style={{ fontWeight: 500, fontSize: 12, color: '#A32D2D' }}>{job.name}</div>
                          <div style={{ fontSize: 11, color: '#C06060' }}>{job.gc_name || '—'}</div>
                        </div>
                        {job.bid_value > 0 && <div style={{ fontSize: 12, color: '#A32D2D', fontWeight: 500 }}>{fmt(job.bid_value)}</div>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* JOBS LIST */}
          {view === 'jobs' && (() => {
            const owners = ['All', ...[...new Set(jobs.map(j => j.owner).filter(Boolean))].sort()]
            const gcs = ['All', ...[...new Set(jobs.map(j => (j.gc_name || '').trim()).filter(Boolean))].sort()]
            const q = jobSearch.trim().toLowerCase()
            const filteredJobs = jobs.filter(j =>
              (ownerFilter === 'All' || j.owner === ownerFilter) &&
              (gcFilter === 'All' || (j.gc_name || '').trim() === gcFilter) &&
              (!q || [j.name, j.gc_name, j.manufacturer, j.address, j.city, j.stage].some(v => (v || '').toLowerCase().includes(q)))
            )
            return (
            <div>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 12, flexWrap: 'wrap' }}>
                <input
                  value={jobSearch}
                  onChange={e => setJobSearch(e.target.value)}
                  placeholder="🔍 Search jobs — name, GC, manufacturer, city..."
                  style={{ flex: 1, minWidth: 240, padding: '9px 14px', border: '0.5px solid #ccc', borderRadius: 8, fontSize: 13 }}
                />
                <div style={{ display: 'flex', gap: 4 }}>
                  {owners.map(o => (
                    <button key={o} onClick={() => setOwnerFilter(o)}
                      style={{ padding: '6px 14px', fontSize: 12, borderRadius: 8, cursor: 'pointer', fontWeight: 500,
                        background: ownerFilter === o ? '#3C3489' : '#f5f5f3',
                        color: ownerFilter === o ? '#fff' : '#555',
                        border: '0.5px solid ' + (ownerFilter === o ? '#3C3489' : '#ddd') }}>
                      {o}{o !== 'All' ? ` (${jobs.filter(j => j.owner === o).length})` : ''}
                    </button>
                  ))}
                </div>
                <select value={gcFilter} onChange={e => setGcFilter(e.target.value)} style={{ padding: '7px 10px', fontSize: 12, border: '0.5px solid #ccc', borderRadius: 8, maxWidth: 200 }}>
                  {gcs.map(g => <option key={g} value={g}>{g === 'All' ? 'All GCs' : g}</option>)}
                </select>
                <span style={{ fontSize: 11, color: '#888' }}>{filteredJobs.length} of {jobs.length}</span>
              </div>
            <div style={{ background: '#fff', border: '0.5px solid #e5e5e0', borderRadius: 10, overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <thead><tr style={{ background: '#f5f5f3' }}>
                  {['Project', 'GC', 'GW', 'Stage', 'Manufacturer', 'Cabinets', 'Bid Value', 'Margin', 'Owner'].map(h => (
                    <th key={h} style={{ padding: '10px 14px', textAlign: 'left', fontWeight: 500, color: '#888', borderBottom: '0.5px solid #e5e5e0', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4 }}>{h}</th>
                  ))}
                </tr></thead>
                <tbody>
                  {loading ? <tr><td colSpan={9} style={{ padding: 24, textAlign: 'center', color: '#888' }}>Loading...</td></tr>
                  : filteredJobs.map(job => {
                    const c = STAGE_COLORS[job.stage] || STAGE_COLORS['Bid']
                    return (
                      <tr key={job.id} onClick={() => { setSelectedJob(job); setView('job-detail') }}
                        style={{ cursor: 'pointer', borderBottom: '0.5px solid #f0f0ec' }}
                        onMouseEnter={e => e.currentTarget.style.background = '#fafaf8'}
                        onMouseLeave={e => e.currentTarget.style.background = ''}>
                        <td style={{ padding: '10px 14px', fontWeight: 500 }}>{job.name}</td>
                        <td style={{ padding: '10px 14px', color: '#555' }}>{job.gc_name || '—'}</td>
                        <td style={{ padding: '10px 14px', whiteSpace:'nowrap' }}>{job.is_greenworks ? <span style={{ background:'#e3efe5', color:'#2D7A3A', borderRadius:10, padding:'2px 8px', fontSize:10, fontWeight:700 }}>🌿 GW</span> : ''}{job.lead_source ? <span style={{ background:'#fdf8ee', color:'#8B6914', borderRadius:10, padding:'2px 8px', fontSize:10, fontWeight:700, marginLeft: job.is_greenworks ? 4 : 0 }}>🤝 {job.lead_source}</span> : ''}</td>
                        <td style={{ padding: '10px 14px' }}><span style={{ background: c.bg, color: c.text, borderRadius: 10, padding: '2px 8px', fontSize: 10, fontWeight: 500 }}>{job.stage}</span></td>
                        <td style={{ padding: '10px 14px', color: '#555' }}>{job.manufacturer}</td>
                        <td style={{ padding: '10px 14px', color: '#555' }}>{job.total_cabinet_count || '—'}</td>
                        <td style={{ padding: '10px 14px', fontWeight: 500 }}>{fmt(job.bid_value)}</td>
                        <td style={{ padding: '10px 14px', color: (job.gross_margin_pct || 0) >= 0.25 ? '#3B6D11' : '#854F0B', fontWeight: 500 }}>{fmtPct(job.gross_margin_pct)}</td>
                        <td style={{ padding: '10px 14px', color: '#555' }}>{job.owner}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          
            </div>
            )
          })()}

          {/* JOB DETAIL */}
          {view === 'job-detail' && selectedJob && (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
                <div onClick={() => { setView('jobs'); setConfirmDelete(false) }} style={{ fontSize: 12, color: '#888', cursor: 'pointer' }}>← <span style={{ color: '#3C3489' }}>Jobs</span> / {selectedJob.name}</div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  {confirmDelete ? (
                    <>
                      <span style={{ fontSize: 11, color: '#A32D2D' }}>Delete "{selectedJob.name}" and all its data?</span>
                      <button onClick={deleteJob} disabled={deletingJob} style={{ padding: '4px 12px', fontSize: 11, background: '#A32D2D', color: '#fff', border: 'none', borderRadius: 6, cursor: deletingJob ? 'default' : 'pointer', fontWeight: 600 }}>{deletingJob ? 'Deleting...' : 'Yes, Delete'}</button>
                      <button onClick={() => setConfirmDelete(false)} style={{ padding: '4px 10px', fontSize: 11, background: '#f5f5f3', border: '0.5px solid #ccc', borderRadius: 6, cursor: 'pointer' }}>Cancel</button>
                    </>
                  ) : (
                    <button onClick={() => setConfirmDelete(true)} style={{ padding: '4px 10px', fontSize: 11, background: '#FCEBEB', color: '#A32D2D', border: '0.5px solid #E8BABA', borderRadius: 6, cursor: 'pointer' }}>Delete Job</button>
                  )}
                </div>
              </div>

              <div style={{ ...card, marginBottom: 16, padding: 16 }}>
                <div style={{ fontSize: 12, fontWeight: 500, marginBottom: 10 }}>Pipeline Stage</div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <div style={{ display:'flex', gap:6, alignItems:'center', flex:1, minWidth:280 }}>
                    <input id="job-update-note" placeholder={`Type an update — saves to this job's activity${selectedJob.last_contacted_at ? ` (last contact: ${selectedJob.last_contacted_at})` : ''}`} onKeyDown={e => { if (e.key === 'Enter') { const el = e.target; if (el.value.trim()) { logContact(selectedJob, el.value); el.value = '' } } }} style={{ flex:1, padding:'6px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12 }}/>
                    <button onClick={() => { const el = document.getElementById('job-update-note'); logContact(selectedJob, el?.value); if (el) el.value = '' }} style={{ padding: '6px 12px', fontSize: 11, borderRadius: 6, cursor: 'pointer', background: '#2D7A3A', color: '#fff', border: 'none', fontWeight: 500 }}>✓ Save update</button>
                  </div>
                  {STAGES.map(stage => {
                    const c = STAGE_COLORS[stage]; const isCurrent = selectedJob.stage === stage
                    return <button key={stage} onClick={() => updateStage(stage)} disabled={stageUpdating}
                      style={{ padding: '6px 12px', fontSize: 11, borderRadius: 6, cursor: 'pointer', fontWeight: isCurrent ? 600 : 400,
                        background: isCurrent ? c.bg : '#f5f5f3', color: isCurrent ? c.text : '#888',
                        border: isCurrent ? `1.5px solid ${c.text}` : '0.5px solid #ddd' }}>{stage}</button>
                  })}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
                <div>
                  <div style={card}>
                    <div style={{ fontWeight: 500, marginBottom: 16 }}>{selectedJob.name}</div>
                    {[['General Contractor', selectedJob.gc_name], ['Address', [selectedJob.address, selectedJob.city, selectedJob.state, selectedJob.zip].filter(Boolean).join(', ')], ['Manufacturer', selectedJob.manufacturer], ['Quote #', selectedJob.manufacturer_quote_number], ['Total Units', selectedJob.total_residential_units], ['Total Cabinets', selectedJob.total_cabinets_override ?? (selectedJob.cab_list?.sheet_totals?.cabinets || (selectedJob.cab_list?.unit_types || []).reduce((s, u) => s + (u.skus || []).reduce((x, r) => x + (Number(r.quantity_per_unit) || 0), 0) * (Number(u.unit_quantity) || 1), 0) || selectedJob.total_cabinet_count)], ['Bid Due', fmtD(selectedJob.bid_due_date)], ['Owner', '__OWNER_SELECT__'], ['Lead Source', '__LEAD_SELECT__']].filter(([label, v]) => v || label === 'Owner' || label === 'Lead Source').map(([label, value]) => (
                      <div key={label} style={{ marginBottom: 10 }}>
                        <div style={lbl}>{label}</div>
                        {value === '__LEAD_SELECT__' ? (
                          <select value={LEAD_SOURCES.includes(selectedJob.lead_source) || !selectedJob.lead_source ? (selectedJob.lead_source || '') : '__other'} onChange={async e=>{ let v = e.target.value || null; if (v === '__other') { v = prompt('Lead source name:', selectedJob.lead_source || '') ; if (v === null) return; v = v.trim() || null } const { error } = await supabase.from('jobs').update({ lead_source: v }).eq('id', selectedJob.id); if (error) { alert('Could not save lead source: ' + error.message); return } setSelectedJob({ ...selectedJob, lead_source: v }); loadJobs(); await supabase.from('activity_log').insert({ job_id: selectedJob.id, user_name: authProfile?.name || 'MDSG', action: v ? `Lead source set — ${v}` : 'Lead source cleared' }) }} style={{ fontSize: 13, padding:'3px 8px', border:'0.5px solid #ccc', borderRadius:6, background: selectedJob.lead_source ? '#fdf8ee' : '#fff', fontWeight: selectedJob.lead_source ? 600 : 400 }}>
                            <option value="">— direct / none —</option>
                            {LEAD_SOURCES.map(s => <option key={s}>{s}</option>)}
                            {selectedJob.lead_source && !LEAD_SOURCES.includes(selectedJob.lead_source) && <option value={selectedJob.lead_source}>{selectedJob.lead_source}</option>}
                            <option value="__other">Other…</option>
                          </select>
                        ) : value === '__OWNER_SELECT__' ? (
                          <select value={selectedJob.owner || ''} onChange={async e=>{ const v = e.target.value || null; const res = await fetch('/api/assign-owner', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ jobId: selectedJob.id, owner: v, user: authProfile?.name || 'MDSG' }) }); const d = await res.json(); if (d.error) { alert('Owner change failed: ' + d.error); return } setSelectedJob({ ...selectedJob, owner: v }); loadJobs(); if (v && v !== authProfile?.name && OWNER_EMAILS[v]) { fetch('/api/send-email', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ jobId: selectedJob.id, to: [OWNER_EMAILS[v]], fromEmail: authProfile?.email, fromName: authProfile?.name, senderName: authProfile?.name, subject: `Job assigned to you: ${selectedJob.name}`, body: `${selectedJob.name} has been assigned to you by ${authProfile?.name || 'MDSG'}.\n\nGC: ${selectedJob.gc_name || '—'}\nStage: ${selectedJob.stage}\nBid due: ${selectedJob.bid_due_date || '—'}\n\nOpen the OS: https://mdsg-os.vercel.app` }) }).catch(()=>{}) } }} style={{ fontSize: 13, padding:'3px 8px', border:'0.5px solid #ccc', borderRadius:6, background:'#fff' }}>
                            <option value="">— unassigned —</option>
                            {['Cole','Pam','Vicki','Blake','Tabetha'].map(o => <option key={o}>{o}</option>)}
                          </select>
                        ) : (
                          <div style={{ fontSize: 13 }}>{value}</div>
                        )}
                      </div>
                    ))}
                  </div>

                  <div style={card}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
                      <div style={{ fontWeight: 500 }}><Chevron k="pd"/>Proposal Details</div>
                      {!editingProposal
                        ? <div style={{ display:'flex', gap:6 }}><button onClick={async()=>{ if(!confirm('Duplicate this job as a new RFQ? Copies GC info, specs, cab list, and scope — not quotes or history.')) return; const src = selectedJob; const copyFields = ['gc_name','gc_contact','gc_email','gc_phone','address','city','state','zip','manufacturer','door_style','finish_color','cabinet_construction','box_construction','drawer_box','interior_color','shelf_thickness','hinge_type','notes','owner','cab_list','scope_of_work','dealer_discount_pct']; const ins = { name: src.name + ' (Copy)', stage: 'RFQ' }; copyFields.forEach(k => { if (src[k] !== undefined && src[k] !== null) ins[k] = src[k] }); const { data: nj, error } = await supabase.from('jobs').insert(ins).select().single(); if (error) { alert(error.message); return } await supabase.from('activity_log').insert({ job_id: nj.id, user_name: authProfile?.name || 'MDSG', action: 'Duplicated from ' + src.name }); await loadJobs(); setSelectedJob(nj) }} style={{ fontSize: 11, padding: '4px 12px', background: '#f5f5f3', border: '0.5px solid #ccc', borderRadius: 6, cursor: 'pointer' }}>⧉ Duplicate</button><button onClick={() => setEditingProposal(true)} style={{ fontSize: 11, padding: '4px 12px', background: '#f5f5f3', border: '0.5px solid #ccc', borderRadius: 6, cursor: 'pointer' }}>Edit</button></div>
                        : <div style={{ display: 'flex', gap: 6 }}>
                            <button onClick={saveProposalEdits} disabled={savingEdits} style={{ fontSize: 11, padding: '4px 12px', background: '#3C3489', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer' }}>{savingEdits ? 'Saving...' : 'Save'}</button>
                            <button onClick={() => setEditingProposal(false)} style={{ fontSize: 11, padding: '4px 12px', background: '#f5f5f3', border: '0.5px solid #ccc', borderRadius: 6, cursor: 'pointer' }}>Cancel</button>
                          </div>
                      }
                    </div>
                    {!isCol('pd') && (<>
                    {!editingProposal ? (
                      <div>
                        {[['Door Style', selectedJob.door_style], ['Finish / Color', selectedJob.finish_color], ['Drawer Box', selectedJob.drawer_box], ['Construction', selectedJob.cabinet_construction], ['Interior', selectedJob.interior_color], ['Shelf', selectedJob.shelf_thickness], ['Hinge', selectedJob.hinge_type], ['Box Construction', selectedJob.box_construction], ['Hardware Allowance', selectedJob.hardware_allowance ? fmt(selectedJob.hardware_allowance) : null], ['Scope Notes', selectedJob.scope_notes]].filter(([, v]) => v).map(([label, value]) => (
                          <div key={label} style={{ marginBottom: 10 }}>
                            <div style={lbl}>{label}</div>
                            <div style={{ fontSize: 13 }}>{value}</div>
                          </div>
                        ))}
                        {editUnitTypes.length > 0 && (
                          <div style={{ marginTop: 10 }}>
                            <div style={lbl}>Unit Types</div>
                            {editUnitTypes.map((ut,i) => (
                              <div key={ut.id||i} style={{ display: 'flex', justifyContent: 'space-between', padding: '5px 0', fontSize: 12, borderBottom: '0.5px solid #f5f5f3' }}>
                                <span>{ut.unit_type_name}</span>
                                <span style={{ color: '#888' }}>{ut.unit_quantity} unit{ut.unit_quantity!==1?'s':''} · {ut.cabinet_count} cab{ut.cabinet_count!==1?'s':''}{ut.manufacturer_price>0?' · $'+ut.manufacturer_price.toLocaleString():''}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div>
                        <div style={{ fontSize:11, color:'#888', fontWeight:600, textTransform:'uppercase', letterSpacing:0.4, marginBottom:8 }}>Job Info</div>
                        <div style={{ marginBottom: 10 }}>
                          <label style={lbl}>Job Name</label>
                          <input value={editFields.name} onChange={e => setEditFields(pv => ({ ...pv, name: e.target.value }))} style={{ ...inp, fontWeight: 600 }} />
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
                          <div><label style={lbl}>General Contractor</label><input value={editFields.gc_name} onChange={e => setEditFields(p => ({ ...p, gc_name: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>Manufacturer</label><input value={editFields.manufacturer} onChange={e => setEditFields(p => ({ ...p, manufacturer: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>Address</label><input value={editFields.address} onChange={e => setEditFields(p => ({ ...p, address: e.target.value }))} style={inp} /></div>
                          <div style={{ display:'flex', gap:6 }}>
                            <div style={{ flex:2 }}><label style={lbl}>City</label><input value={editFields.city} onChange={e => setEditFields(p => ({ ...p, city: e.target.value }))} style={inp} /></div>
                            <div style={{ flex:1 }}><label style={lbl}>State</label><input value={editFields.state} onChange={e => setEditFields(p => ({ ...p, state: e.target.value }))} style={inp} /></div>
                            <div style={{ flex:1 }}><label style={lbl}>Zip</label><input value={editFields.zip} onChange={e => setEditFields(p => ({ ...p, zip: e.target.value }))} style={inp} /></div>
                          </div>
                          <div><label style={lbl}>GC Contact</label><input value={editFields.gc_contact} onChange={e => setEditFields(p => ({ ...p, gc_contact: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>GC Phone</label><input value={editFields.gc_phone} onChange={e => setEditFields(p => ({ ...p, gc_phone: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>GC Email</label><input value={editFields.gc_email} onChange={e => setEditFields(p => ({ ...p, gc_email: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>Bid Due Date</label><input type="date" value={editFields.bid_due_date} onChange={e => setEditFields(p => ({ ...p, bid_due_date: e.target.value }))} style={inp} /></div>
                        </div>
                        <div style={{ fontSize:11, color:'#888', fontWeight:600, textTransform:'uppercase', letterSpacing:0.4, marginBottom:8, marginTop:4 }}>Cabinet Specs</div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 12 }}>
                          <div><label style={lbl}>Door Style</label>
                            <input list="door-style-options" value={editFields.door_style} placeholder="pick or type any door style" onChange={e => setEditFields(pv => ({ ...pv, door_style: e.target.value }))} style={inp} />
                            <datalist id="door-style-options">
                              {(DOOR_STYLES[cabList?.product_line || 'framed'] || []).map(d => <option key={d} value={d} />)}
                            </datalist></div>
                          <div><label style={lbl}>Drawer Box &amp; Glide</label>
                            <select value={editFields.drawer_box} onChange={e => setEditFields(pv => ({ ...pv, drawer_box: e.target.value }))} style={inp}>
                              <option value="">— select —</option>
                              {(DRAWER_BOXES[cabList?.product_line || 'framed'] || []).map(d => <option key={d} value={d}>{d}</option>)}
                            </select></div>
                          <div><label style={lbl}>Cabinet Construction</label>
                            <select value={editFields.cabinet_construction} onChange={e => setEditFields(pv => ({ ...pv, cabinet_construction: e.target.value }))} style={inp}>
                              <option value="">— select —</option><option>Framed-Particle Board</option><option>Framed-Plywood</option><option>Frameless-Particle Board</option><option>Frameless-Plywood</option>
                            </select></div>
                          <div><label style={lbl}>Interior Color</label><input value={editFields.interior_color} placeholder="White" onChange={e => setEditFields(pv => ({ ...pv, interior_color: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>Shelf Thickness</label><input value={editFields.shelf_thickness} placeholder={'3/4"'} onChange={e => setEditFields(pv => ({ ...pv, shelf_thickness: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>No. of Units (proposal)</label><input type="number" value={editFields.units_override ?? ''} placeholder="auto" onChange={e => setEditFields(pv => ({ ...pv, units_override: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>No. of Amenities (proposal)</label><input type="number" value={editFields.amenities_override ?? ''} placeholder="auto" onChange={e => setEditFields(pv => ({ ...pv, amenities_override: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>Est. Delivery</label><input type="date" value={editFields.est_delivery ?? ''} onChange={e => setEditFields(pv => ({ ...pv, est_delivery: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>Sales Tax % (job-wide) {(editFields.tax_rate === '' || editFields.tax_rate === null || editFields.tax_rate === undefined) && <span style={{ color:'#A32D2D', fontWeight:800 }}>! REQUIRED — enter 0 if tax-free</span>}</label><input type="number" step="0.01" value={editFields.tax_rate ?? ''} onChange={e => setEditFields(pv => ({ ...pv, tax_rate: e.target.value }))} placeholder="e.g. 9.15" style={(editFields.tax_rate === '' || editFields.tax_rate === null || editFields.tax_rate === undefined) ? { ...inp, border:'1.5px solid #A32D2D', background:'#FDF2F2' } : inp} /></div>
                          <div><label style={lbl}>No. of Deliveries</label><input value={editFields.deliveries_count ?? ''} placeholder="e.g. 4 loads" onChange={e => setEditFields(pv => ({ ...pv, deliveries_count: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>Total Cabinets (proposal)</label><input type="number" value={editFields.total_cabinets_override ?? ''} placeholder="auto from cab list" onChange={e => setEditFields(pv => ({ ...pv, total_cabinets_override: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>Door Hinge Type</label>
                            <select value={editFields.hinge_type} onChange={e => setEditFields(pv => ({ ...pv, hinge_type: e.target.value }))} style={inp}>
                              <option value="">— select —</option><option>Euro 6 Way</option><option>Soft-Close</option>
                            </select></div>
                          <div><label style={lbl}>Finish / Color</label><input list="door-finish-options" value={editFields.finish_color} onChange={e => setEditFields(pv => ({ ...pv, finish_color: e.target.value }))} style={inp} />
                            <datalist id="door-finish-options">{DOOR_FINISHES.map(f => <option key={f} value={f} />)}</datalist></div>
                        </div>
                        <div style={{ marginBottom: 14 }}><label style={lbl}>Scope Notes</label><textarea value={editFields.scope_notes} onChange={e => setEditFields(p => ({ ...p, scope_notes: e.target.value }))} style={{ ...inp, height: 56, resize: 'vertical' }} /></div>
                        <div style={{ marginBottom: 14 }}>
                          <label style={lbl}>Unit Type Quantities (name · units · cabs per unit — all editable)</label>
                          <div style={{ background: '#f9f9f9', borderRadius: 6, padding: 10 }}>
                            {editUnitTypes.filter(ut => !ut._del).map((ut) => { const i = editUnitTypes.indexOf(ut); return (
                              <div key={ut.id || ut._key} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                                <input value={ut.unit_type_name || ''} placeholder="Unit type (e.g. B1a)"
                                  onChange={e => { const u = [...editUnitTypes]; u[i] = { ...ut, unit_type_name: e.target.value }; setEditUnitTypes(u) }}
                                  style={{ flex: 1, padding: '4px 8px', border: '0.5px solid #ccc', borderRadius: 4, fontSize: 12, fontWeight: 600 }} />
                                <label style={{ fontSize: 10, color: '#888' }}>Units:</label>
                                <input type="number" min="0" value={ut.unit_quantity}
                                  onChange={e => { const u = [...editUnitTypes]; u[i] = { ...ut, unit_quantity: Number(e.target.value) }; setEditUnitTypes(u) }}
                                  style={{ width: 60, padding: '4px 6px', border: '0.5px solid #ccc', borderRadius: 4, fontSize: 12 }} />
                                <label style={{ fontSize: 10, color: '#888' }}>Cabs/unit:</label>
                                <input type="number" min="0" value={ut.cabinet_count ?? ''}
                                  onChange={e => { const u = [...editUnitTypes]; u[i] = { ...ut, cabinet_count: e.target.value === '' ? null : Number(e.target.value) }; setEditUnitTypes(u) }}
                                  style={{ width: 60, padding: '4px 6px', border: '0.5px solid #ccc', borderRadius: 4, fontSize: 12 }} />
                                <button onClick={() => { const u = [...editUnitTypes]; if (ut._new) u.splice(i, 1); else u[i] = { ...ut, _del: true }; setEditUnitTypes(u) }}
                                  title="Remove this unit type" style={{ padding: '3px 8px', background: '#FCEBEB', color: '#A32D2D', border: 'none', borderRadius: 5, cursor: 'pointer', fontSize: 11, fontWeight: 700 }}>✕</button>
                              </div>
                            )})}
                            <button onClick={() => setEditUnitTypes(p => [...p, { _new: true, _key: Date.now(), unit_type_name: '', unit_quantity: 0, cabinet_count: null }])}
                              style={{ fontSize: 11, padding: '4px 10px', background: '#fff', border: '1px dashed #2D7A3A', color: '#2D7A3A', borderRadius: 6, cursor: 'pointer', fontWeight: 700 }}>+ Add Unit Type</button>
                            <div style={{ fontSize: 10, color: '#888', marginTop: 6 }}>Unit types live here — NOT in Additional Line Items below (those print as $ lines on the proposal).</div>
                          </div>
                        </div>
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                            <label style={lbl}>Additional Line Items</label>
                            <button onClick={() => setAdditionalLineItems(p => [...p, { description: '', amount: 0 }])} style={{ fontSize: 10, padding: '3px 8px', background: 'transparent', border: '0.5px solid #ccc', borderRadius: 6, cursor: 'pointer' }}>+ Add</button>
                          </div>
                          {additionalLineItems.length === 0 && <div style={{ fontSize: 11, color: '#aaa' }}>No additional items</div>}
                          {additionalLineItems.map((item, i) => (
                            <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 6, alignItems: 'center' }}>
                              <input placeholder="Description" value={item.description} onChange={e => { const u = [...additionalLineItems]; u[i] = { ...item, description: e.target.value }; setAdditionalLineItems(u) }} style={{ flex: 1, padding: '6px 8px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 12 }} />
                              <input type="number" placeholder="$" value={item.amount} onChange={e => { const u = [...additionalLineItems]; u[i] = { ...item, amount: Number(e.target.value) }; setAdditionalLineItems(u) }} style={{ width: 80, padding: '6px 8px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 12 }} />
                              <button onClick={() => setAdditionalLineItems(p => p.filter((_, j) => j !== i))} style={{ padding: '4px 8px', background: '#FCEBEB', color: '#A32D2D', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 11 }}>✕</button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </>)}
                    </div>

                  

                  {!isOutsideSales && (
<div style={card}>
                    <div style={{ fontWeight: 500, marginBottom: 16 }}><Chevron k="ps"/>Pricing Summary</div>
                    {!isCol('ps') && (<>
                    <div style={{ fontSize: 10.5, color: '#888', marginBottom: 10 }}>Manual entry — nothing auto-fills these. Saves when you leave a box. If the Master Cost Worksheet below is empty, Bid to GC prints as the proposal total.</div>
                    {[['Cost', 'cost'], ['Freight', 'freight'], ['Installation', 'install'], ['Other', 'other']].map(([label, k]) => (
                      <div key={k} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '4px 0', fontSize: 13, borderBottom: '0.5px solid #f0f0ec' }}>
                        <span style={{ color: '#555' }}>{label}</span>
                        <input type="number" step="0.01" value={psFields[k]} onChange={e => setPsFields(f => ({ ...f, [k]: e.target.value }))} onBlur={() => savePs(psFields)} placeholder="—" style={{ width: 130, padding: '4px 8px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 13, textAlign: 'right' }}/>
                      </div>
                    ))}
                    {(() => { const tc = (Number(psFields.cost) || 0) + (Number(psFields.freight) || 0) + (Number(psFields.install) || 0) + (Number(psFields.other) || 0); return (
                      <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: 12, color: '#888' }}>
                        <span>Total Cost</span><span style={{ fontWeight: 600 }}>{fmt(tc)}</span>
                      </div>
                    )})()}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 0 0', fontSize: 15, fontWeight: 500 }}>
                      <span>Bid to GC</span>
                      <input type="number" step="0.01" value={psFields.bid} onChange={e => setPsFields(f => ({ ...f, bid: e.target.value }))} onBlur={() => savePs(psFields)} placeholder="—" style={{ width: 150, padding: '5px 8px', border: '1px solid #3C3489', borderRadius: 6, fontSize: 14, fontWeight: 700, color: '#3C3489', textAlign: 'right' }}/>
                    </div>
                    {(() => { const tc = (Number(psFields.cost) || 0) + (Number(psFields.freight) || 0) + (Number(psFields.install) || 0) + (Number(psFields.other) || 0); const b = Number(psFields.bid) || 0; if (!(b > 0)) return null; const gm = tc > 0 ? 1 - tc / b : null; return (
                      <div style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0', fontSize: 12 }}>
                        <span style={{ color: '#888' }}>Gross Margin</span>
                        <span style={{ color: gm !== null && gm >= 0.25 ? '#3B6D11' : '#854F0B', fontWeight: 500 }}>{gm === null ? '—' : (gm * 100).toFixed(1) + '%'}</span>
                      </div>
                    )})()}
                  </>)}
                    </div>
)}


                  {!HIDE_LEGACY_PRICING && (
<div style={card}>
                    <div style={{ fontWeight: 500, marginBottom: 12 }}><Chevron k="uq"/>Manual Pricing (legacy) — Upload Manufacturer Quote PDF</div>
                    {!isCol('uq') && (<>
                    <label style={{ display: 'block', border: '1.5px dashed #ccc', borderRadius: 8, padding: 20, textAlign: 'center', cursor: 'pointer', background: '#fafaf8' }}>
                      <div style={{ color: '#555', fontSize: 13 }}>{quoteUploading ? 'Parsing with AI...' : 'Click to upload PDF quote'}</div>
                      <div style={{ color: '#999', fontSize: 11, marginTop: 4 }}>Leedo · Skyline · SMART · Ukon</div>
                      <input type="file" accept=".pdf,.xlsx,.xls,.xlsm" onChange={handleQuoteUpload} style={{ display: 'none' }} disabled={quoteUploading} />
                    </label>
                    {quoteResult && (
                      <div style={{ marginTop: 12, padding: 12, background: '#EAF3DE', borderRadius: 8, fontSize: 12 }}>
                        <div style={{ fontWeight: 500, color: '#3B6D11', marginBottom: 4 }}>Parsed successfully</div>
                        <div>Manufacturer: {quoteResult.summary.manufacturer} · Unit types: {quoteResult.summary.unit_type_count} · Cabinets: {quoteResult.summary.total_cabinets?.toLocaleString()}</div>
                        <div style={{ fontWeight: 500 }}>Grand total: {fmt(quoteResult.summary.grand_total)}</div>
                        {quoteResult.quote_recorded === false && <div style={{ color:'#A32D2D', fontWeight:600, marginTop:4 }}>⚠ Quote history NOT saved: {quoteResult.quote_record_error}</div>}
                        {quoteResult.quote_recorded === true && <div style={{ color:'#2D7A3A', marginTop:4 }}>✓ Saved to quote history</div>}
                      </div>
                    )}
                    <div style={{ marginTop: 10 }}>
                      <button onClick={runQuoteCheck} disabled={quoteChecking} style={{ padding:'6px 14px', fontSize:12, background:'#8B4513', color:'#fff', border:'none', borderRadius:6, cursor:'pointer', fontWeight:500 }}>{quoteChecking ? 'Checking...' : '⚖ Check Quote vs Cabinet List'}</button>
                      <span style={{ fontSize:11, color:'#999', marginLeft:8 }}>Compares the latest uploaded quote against this job's cabinet list</span>
                    </div>
                    {savedQuotes.length > 0 && (
                      <div style={{ marginTop: 12, borderTop: '0.5px solid #eee', paddingTop: 10 }}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: '#888', textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 6 }}>Saved Quotes ({savedQuotes.length})</div>
                        {savedQuotes.map(q => (
                          <div key={q.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '5px 0', borderTop: '0.5px dotted #eee', fontSize: 12 }}>
                            <span style={{ fontWeight: 600, width: 130 }}>{q.manufacturer}{q.quote_type === 'countertops' ? ' (CT)' : ''}</span>
                            <span style={{ flex: 1, color: '#888', fontSize: 11 }}>{q.file_name || '—'}</span>
                            <span style={{ fontWeight: 600 }}>{q.grand_total > 0 ? '$' + Number(q.grand_total).toLocaleString(undefined,{maximumFractionDigits:0}) : '—'}</span>
                            <span style={{ color: '#aaa', fontSize: 11 }}>{new Date(q.created_at).toLocaleDateString()}</span>
                            {q.quote_type !== 'countertops' && (<>
                            <button title="Use as Leedo cost in Pricing Lines" onClick={()=>{ setPriceLeedo(String(q.grand_total || q.gross_amount || '')); alert('Set as Leedo COST — markup applies at generate') }} style={{ padding:'2px 7px', fontSize:9, background:'#f0eff9', color:'#3C3489', border:'0.5px solid #3C3489', borderRadius:5, cursor:'pointer', fontWeight:600 }}>→Leedo$</button>
                            <button title="Use as Imported RTA cost in Pricing Lines" onClick={()=>{ setPriceRta(String(q.grand_total || q.gross_amount || '')); alert('Set as RTA COST — markup applies at generate') }} style={{ padding:'2px 7px', fontSize:9, background:'#fdf8ee', color:'#8B6914', border:'0.5px solid #8B6914', borderRadius:5, cursor:'pointer', fontWeight:600 }}>→RTA$</button>
                            </>)}
                            <button title="Edit quote amounts" onClick={async()=>{
                              const g = prompt('Gross amount ($):', q.gross_amount || ''); if (g === null) return
                              let body
                              if (q.quote_type !== 'countertops') {
                                const f = prompt('Freight ($):', q.freight_amount || 0); if (f === null) return
                                const t = prompt('Tax / tariff ($):', q.tax_amount || 0); if (t === null) return
                                body = { id: q.id, jobId: selectedJob.id, gross_amount: Number(g)||0, freight_amount: Number(f)||0, tax_amount: Number(t)||0, grand_total: (Number(g)||0)+(Number(f)||0)+(Number(t)||0) }
                              } else {
                                const gr = prompt('Grand total ($) — same as gross if no tax:', q.grand_total || g); if (gr === null) return
                                body = { id: q.id, jobId: selectedJob.id, gross_amount: Number(g)||0, grand_total: Number(gr)||Number(g)||0 }
                              }
                              const res = await fetch('/api/quotes', { method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) })
                              const d = await res.json(); if (d.error) alert(d.error); else { refreshSavedQuotes(); if (propQuoteId === q.id) applyQuoteToProposal({ ...q, ...body }) }
                            }} style={{ background:'none', border:'none', cursor:'pointer', color:'#888', fontSize:12 }}>✎</button>
                            {q.quote_type !== 'countertops' && (
                              <button title="Set as working quote" onClick={async()=>{ await supabase.from('jobs').update({ working_quote_id: q.id }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, working_quote_id: q.id }); applyQuoteToProposal(q) }} style={{ background:'none', border:'none', cursor:'pointer', fontSize:14, color: selectedJob.working_quote_id===q.id ? '#e0a800' : '#ccc' }}>★</button>
                            )}
                            {q.quote_type !== 'countertops'
                              ? <button onClick={()=>applyQuoteToProposal(q)} style={{ padding:'3px 10px', fontSize:10, background: propQuoteId===q.id ? '#2D7A3A' : '#fff', color: propQuoteId===q.id ? '#fff' : '#2D7A3A', border:'0.5px solid #2D7A3A', borderRadius:5, cursor:'pointer', fontWeight:500 }}>{propQuoteId===q.id ? '✓ In Proposal' : '→ Proposal'}</button>
                              : <button onClick={()=>setCtGross(String(q.gross_amount || q.grand_total || ''))} style={{ padding:'3px 10px', fontSize:10, background:'#fff', color:'#8B6914', border:'0.5px solid #8B6914', borderRadius:5, cursor:'pointer', fontWeight:500 }}>→ CT Pricing</button>}
                            <button onClick={async()=>{ if(!confirm('Delete this saved quote from history?')) return; await fetch('/api/quotes', { method:'DELETE', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ id: q.id, jobId: selectedJob.id }) }); refreshSavedQuotes() }} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:13 }}>🗑</button>
                          </div>
                        ))}
                      </div>
                    )}
                    {quoteCheck && (
                          <div style={{ marginBottom:10, border:'0.5px solid ' + (quoteCheck.error ? '#ddd' : quoteCheck.clean ? '#4caf50' : '#e0a800'), borderRadius:8, padding:'10px 12px', background: quoteCheck.error ? '#fafaf8' : quoteCheck.clean ? '#f0f9f0' : '#fdf8ec' }}>
                            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
                              <div style={{ fontSize:12, fontWeight:600, color: quoteCheck.error ? '#888' : quoteCheck.clean ? '#2D7A3A' : '#8B6914' }}>
                                {quoteCheck.error ? quoteCheck.error : (quoteCheck.clean ? '✓ ' : '⚠ ') + quoteCheck.summary}
                              </div>
                              <button onClick={()=>setQuoteCheck(null)} style={{ background:'none', border:'none', cursor:'pointer', color:'#bbb', fontSize:13 }}>✕</button>
                            </div>
                            {!quoteCheck.error && quoteCheck.issues?.length > 0 && (
                              <div style={{ maxHeight:180, overflowY:'auto', marginTop:8 }}>
                                {quoteCheck.issues.map((iss, ix) => (
                                  <div key={ix} style={{ fontSize:11, padding:'3px 0', borderTop:'0.5px dotted #eee', color: iss.level==='unit' ? '#A32D2D' : '#8B6914' }}>
                                    <strong>{iss.unit}</strong>{iss.sku ? ' · ' + iss.sku : ''} — {iss.detail}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                  </>)}
                    </div>
)}


                  {!isOutsideSales && (
<div style={card}>
                    <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom: 14 }}>
                      <div style={{ fontWeight: 500 }}><Chevron k="gp"/>Generate Proposal PDF</div>
                      {selectedJob.proposal_status === 'sent' && <span style={{ fontSize:10, fontWeight:700, background:'#2D7A3A', color:'#fff', padding:'2px 8px', borderRadius:10 }}>SENT {fmtD(selectedJob.proposal_sent_at)}</span>}
                      {selectedJob.proposal_status === 'final' && <span style={{ fontSize:10, fontWeight:700, background:'#e0a800', color:'#fff', padding:'2px 8px', borderRadius:10 }}>FINAL</span>}
                      <div style={{ marginLeft:'auto', display:'flex', gap:6 }}>
                        <button onClick={async()=>{ const st = selectedJob.proposal_status === 'draft' ? 'final' : 'draft'; const upd2 = { proposal_status: st }; await supabase.from('jobs').update(upd2).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, ...upd2 }); await supabase.from('activity_log').insert({ job_id: selectedJob.id, user_name: authProfile?.name || 'MDSG', action: 'Proposal ' + (st==='final' ? 'marked FINAL' : 'FINAL removed') }) }} style={{ padding:'4px 12px', fontSize:11, background: selectedJob.proposal_status !== 'draft' ? '#e0a800' : '#f5f5f3', color: selectedJob.proposal_status !== 'draft' ? '#fff' : '#555', border:'0.5px solid #ddd', borderRadius:6, cursor:'pointer', fontWeight:600 }}>★ FINAL</button>
                        <button onClick={async()=>{ const st = selectedJob.proposal_status === 'sent' ? 'final' : 'sent'; const upd2 = { proposal_status: st, proposal_sent_at: st==='sent' ? new Date().toISOString().split('T')[0] : null }; await supabase.from('jobs').update(upd2).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, ...upd2 }); await supabase.from('activity_log').insert({ job_id: selectedJob.id, user_name: authProfile?.name || 'MDSG', action: 'Proposal ' + (st==='sent' ? 'marked SENT' : 'SENT removed') }) }} style={{ padding:'4px 12px', fontSize:11, background: selectedJob.proposal_status === 'sent' ? '#2D7A3A' : '#f5f5f3', color: selectedJob.proposal_status === 'sent' ? '#fff' : '#555', border:'0.5px solid #ddd', borderRadius:6, cursor:'pointer', fontWeight:600 }}>✉ SENT</button>
                      </div>
                    </div>
                    {!isCol('gp') && (<>
                    <div style={{ marginBottom: 14 }}>
                      {savedQuotes.filter(q => q.quote_type !== 'countertops').length > 0 && (
                        <div style={{ marginBottom: 10 }}>
                          <label style={lbl}>Price From Saved Quote</label>
                          <div style={{ display:'flex', gap:6, flexWrap:'wrap' }}>
                            {savedQuotes.filter(q => q.quote_type !== 'countertops').map(q => (
                              <button key={q.id} onClick={()=>{ setMasterCost(mc => ({ ...mc, [masterTab]: { ...mc[masterTab], cabCost: String(q.gross_amount || q.grand_total || '') } })); alert(`Quote gross set as ${masterTab.toUpperCase()} Cabinet Cost`) }} style={{ padding:'5px 12px', fontSize:11, borderRadius:6, cursor:'pointer', background: propQuoteId===q.id ? '#3C3489' : '#f5f5f3', color: propQuoteId===q.id ? '#fff' : '#555', border:'0.5px solid #ddd' }}>
                                {propQuoteId===q.id ? '✓ ' : ''}{q.manufacturer} · ${Number(q.gross_amount||0).toLocaleString(undefined,{maximumFractionDigits:0})} · {new Date(q.created_at).toLocaleDateString()}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                    {/* ══ MASTER COST WORKSHEET ══════════════════════════ */}
                      <div style={{ border:'1px solid #c9c3e8', borderRadius:10, padding:12, marginBottom:12, background:'#fbfaff' }}>
                        <div style={{ display:'flex', alignItems:'center', gap:8, marginBottom:10, flexWrap:'wrap' }}>
                          <span style={{ fontSize:12, fontWeight:700, color:'#3C3489' }}>MASTER COST WORKSHEET</span>
                          {['leedo','rta','other','other2'].map(tb => (
                            <button key={tb} onClick={()=>setMasterTab(tb)} style={{ padding:'4px 16px', fontSize:11, fontWeight:700, borderRadius:6, cursor:'pointer', border:'0.5px solid ' + (masterTab===tb ? '#3C3489' : '#ddd'), background: masterTab===tb ? '#3C3489' : '#fff', color: masterTab===tb ? '#fff' : '#555' }}>{tb==='leedo' ? 'LEEDO' : tb==='rta' ? 'IMPORTED RTA' : (masterCost[tb]?.blockTitle || (tb==='other' ? 'OTHER 1' : 'OTHER 2')).toUpperCase().slice(0, 18)}</button>
                          ))}
                          {masterTab !== 'leedo' && <button title="Copies every LEEDO field (cabinets, hardware, install) into this tab so you only change what differs" onClick={()=>{ if (!confirm('Copy all LEEDO worksheet numbers into this tab? Anything typed here is replaced.')) return; setMasterCost(mc => ({ ...mc, [masterTab]: { ...(mc.leedo || {}), blockTitle: mc[masterTab]?.blockTitle || '' } })) }} style={{ padding:'4px 10px', fontSize:10, fontWeight:600, borderRadius:6, cursor:'pointer', border:'0.5px dashed #3C3489', background:'#fff', color:'#3C3489' }}>⧉ Copy from LEEDO</button>}
                          <label style={{ marginLeft:'auto', padding:'4px 12px', fontSize:11, background:'#2D7A3A', color:'#fff', borderRadius:6, cursor: masterImporting ? 'wait' : 'pointer', fontWeight:600 }}>
                            {masterImporting ? 'Reading…' : '⬆ Seed from Master Excel'}
                            <input type="file" accept=".xlsx,.xlsm" style={{ display:'none' }} disabled={masterImporting} onChange={async e=>{
                              const f = e.target.files?.[0]; if (!f) return
                              setMasterImporting(true)
                              try {
                                const res = await fetch('/api/parse-master', { method:'POST', headers:{ 'Content-Type':'application/octet-stream' }, body: f })
                                const d = await res.json()
                                if (d.error) alert('Could not read worksheet: ' + d.error)
                                else { setMasterCost(mc => ({ ...mc, [masterTab]: { ...mc[masterTab], ...Object.fromEntries(Object.entries(d.parsed).filter(([,v2]) => v2 !== null)) } })); alert(`Master sheet loaded into ${masterTab.toUpperCase()} (${d.sheet})`) }
                              } catch (err) { alert(err.message) }
                              setMasterImporting(false); e.target.value = ''
                            }}/>
                          </label>
                        </div>
                        {(() => {
                          const v = masterCost[masterTab] || {}
                          const set = (k) => (e) => setMasterCost(mc => ({ ...mc, [masterTab]: { ...mc[masterTab], [k]: e.target.value } }))
                          // hardware allowance flows from LEEDO to every option left blank
                          const hwFBc = (tab, t) => tab !== 'leedo' && t && !(Number(t.hwPieces) > 0) && Number(masterCost.leedo?.hwPieces) > 0
                            ? { ...t, hwPieces: masterCost.leedo.hwPieces, hwEach: masterCost.leedo.hwEach, hwMargin: masterCost.leedo.hwMargin } : t
                          const C = calcMasterClient(hwFBc(masterTab, v))
                          const hwInherited = masterTab !== 'leedo' && !(Number(v.hwPieces) > 0) && Number(masterCost.leedo?.hwPieces) > 0
                          const otherTitle = ['other', 'other2'].includes(masterTab) ? (
                            <div style={{ marginBottom: 8 }}><label style={{ fontSize:10, color:'#888', fontWeight:600, display:'block', marginBottom:2 }}>Block Title (prints as this option's band on the proposal)</label>
                              <input value={v.blockTitle || ''} placeholder="ALTERNATE OPTION" onChange={set('blockTitle')} style={{ width:260, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12 }}/></div>
                          ) : null
                          const inM = { width:92, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12 }
                          const lblM = { fontSize:10, color:'#888', fontWeight:600, display:'block', marginBottom:2 }
                          const outM = (x) => <span style={{ fontSize:11.5, color:'#2D7A3A', fontWeight:700 }}>{x != null ? fmt(Math.round(x)) : '—'}</span>
                          return (<>
                            {otherTitle}
                            <div style={{ fontSize:10, fontWeight:700, color:'#3C3489', letterSpacing:0.5, marginBottom:4 }}>CABINETS</div>
                            <div style={{ display:'flex', gap:10, flexWrap:'wrap', alignItems:'flex-end', marginBottom:6 }}>
                              <div><label style={lblM}>Cabinet Cost $</label><input type="number" min="0" value={v.cabCost} onChange={set('cabCost')} style={{ ...inM, width:110 }}/></div>
                              <div><label style={lblM}>Discount %</label><input type="number" step="0.5" min="0" value={v.discountPct} onChange={set('discountPct')} style={{ ...inM, width:70 }}/></div>
                              <div><label style={lblM}>Margin (×)</label><input type="number" step="0.01" min="1" value={v.marginMult} onChange={set('marginMult')} style={{ ...inM, width:70 }}/></div>
                              <div><label style={lblM}>Sales Tax %</label><input type="number" step="0.01" min="0" value={v.taxRate} onChange={set('taxRate')} style={{ ...inM, width:70 }}/></div>
                              <div><label style={lblM}>Trucks</label><input type="number" min="0" value={v.trucks} onChange={set('trucks')} style={{ ...inM, width:60 }}/></div>
                              <div><label style={lblM}>$/Truck</label><input type="number" min="0" value={v.perTruck} onChange={set('perTruck')} style={{ ...inM, width:80 }}/></div>
                            </div>
                            {C && <div style={{ fontSize:11, color:'#666', marginBottom:8 }}>Net cost {outM(C.totalCost)} → w/ margin {outM(C.wm)}{C.tax > 0 ? <> + tax {outM(C.tax)}</> : null}{C.freight > 0 ? <> + freight {outM(C.freight)}</> : null} = <b>CABINETS SELL {outM(C.cabSell)}</b> · GM {(C.wm > 0 ? ((1 - C.totalCost / C.wm) * 100).toFixed(1) : 0)}%</div>}
                            <div style={{ fontSize:10, fontWeight:700, color:'#3C3489', letterSpacing:0.5, marginBottom:4 }}>HARDWARE{hwInherited ? <span style={{ fontWeight:400, color:'#2D7A3A', letterSpacing:0 }}>  — using LEEDO's hardware allowance (fill these to override)</span> : null}</div>
                            <div style={{ display:'flex', gap:10, flexWrap:'wrap', alignItems:'flex-end', marginBottom:6 }}>
                              <div><label style={lblM}>Total Pieces</label><input type="number" min="0" value={v.hwPieces} onChange={set('hwPieces')} style={{ ...inM, width:80 }}/></div>
                              <div><label style={lblM}>$/Piece</label><input type="number" step="0.25" min="0" value={v.hwEach} onChange={set('hwEach')} style={{ ...inM, width:70 }}/></div>
                              <div><label style={lblM}>Margin (×)</label><input type="number" step="0.01" min="1" value={v.hwMargin} onChange={set('hwMargin')} style={{ ...inM, width:70 }}/></div>
                              {C && C.hwSell > 0 && <div style={{ paddingBottom:5 }}>= <b>HARDWARE SELL {outM(C.hwSell)}</b></div>}
                            </div>
                            <div style={{ fontSize:10, fontWeight:700, color:'#3C3489', letterSpacing:0.5, marginBottom:4 }}>INSTALLATION</div>
                            <div style={{ display:'flex', gap:10, flexWrap:'wrap', alignItems:'flex-end', marginBottom:6 }}>
                              <div><label style={lblM}>No. Cabinets</label><input type="number" min="0" value={v.installCabs} onChange={set('installCabs')} style={{ ...inM, width:80 }}/></div>
                              <div><label style={lblM}>$/Cab</label><input type="number" step="0.25" min="0" value={v.installRate} onChange={set('installRate')} style={{ ...inM, width:70 }}/></div>
                              <div><label style={lblM}>RTA Assembly #</label><input type="number" min="0" value={v.rtaQty} onChange={set('rtaQty')} style={{ ...inM, width:80 }}/></div>
                              <div><label style={lblM}>$/Each</label><input type="number" step="0.25" min="0" value={v.rtaRate} onChange={set('rtaRate')} style={{ ...inM, width:60 }}/></div>
                              <div><label style={lblM}>Unload/Stage #</label><input type="number" min="0" value={v.stagingQty} onChange={set('stagingQty')} style={{ ...inM, width:80 }}/></div>
                              <div><label style={lblM}>$/Each</label><input type="number" step="0.25" min="0" value={v.stagingRate} onChange={set('stagingRate')} style={{ ...inM, width:60 }}/></div>
                              {C && C.inst > 0 && <div style={{ paddingBottom:5 }}>= <b>INSTALL {outM(C.inst)}</b></div>}
                            </div>
                            <div style={{ display:'flex', gap:14, alignItems:'center', background:'#3C3489', borderRadius:8, padding:'8px 12px', marginTop:4 }}>
                              <span style={{ fontSize:11, fontWeight:700, color:'#fff' }}>{masterTab==='leedo' ? 'LEEDO' : masterTab==='rta' ? 'RTA' : (v.blockTitle || (masterTab==='other' ? 'OTHER 1' : 'OTHER 2')).toUpperCase()} GRAND TOTAL</span>
                              <span style={{ fontSize:16, fontWeight:800, color:'#fff' }}>{C ? fmt(Math.round(C.total)) : '—'}</span>
                              {C && <span style={{ fontSize:10, color:'#c9c3e8' }}>cost {fmt(Math.round(C.cost))} · overall GM {(C.gm * 100).toFixed(1)}%</span>}
                              {(() => { const others = ['leedo','rta','other','other2'].filter(t2 => t2 !== masterTab).map(t2 => { const o = calcMasterClient(hwFBc(t2, masterCost[t2])); return o ? `${t2.toUpperCase()}: ${fmt(Math.round(o.total))}` : null }).filter(Boolean); return <span style={{ marginLeft:'auto', fontSize:10, color:'#c9c3e8' }}>{others.length ? others.join(' · ') + ' — all filled options print' : 'other options empty — single-price proposal'}</span> })()}
                            </div>
                            <div style={{ fontSize:10, color:'#999', marginTop:4 }}>Worksheet autosaves with the job. Leave Cabinet Cost blank on both tabs to fall back to the old pricing inputs.</div>
                          </>)
                        })()}
                      </div>

                      <div style={{ margin:'10px 0', border:'0.5px solid #ddd', borderRadius:8, padding:10 }}>
                        <div style={{ display:'flex', alignItems:'center', gap:8, marginBottom:6 }}>
                          <span style={{ fontSize:11, fontWeight:700, color:'#3C3489' }}>ALTERNATES / OPTIONS (cabinet proposal)</span>
                          <span style={{ fontSize:10, color:'#999' }}>price base lowest — these print as a separate band · negative $ = deduct</span>
                          <button onClick={() => setAdditionalLineItems(p => [...p, { description: '', amount: 0 }])} style={{ marginLeft:'auto', fontSize:10, padding:'3px 10px', background:'#f0eff9', border:'0.5px solid #3C3489', color:'#3C3489', borderRadius:6, cursor:'pointer', fontWeight:600 }}>+ Add alternate</button>
                        </div>
                        {additionalLineItems.length === 0 && <div style={{ fontSize:10.5, color:'#bbb' }}>None — base price only</div>}
                        {additionalLineItems.map((item, i) => (
                          <div key={i} style={{ display:'flex', gap:6, marginBottom:4 }}>
                            <input placeholder="e.g. ALT 1 — Under-cabinet lighting at all units" value={item.description} onChange={e => setAdditionalLineItems(p => p.map((x, j) => j === i ? { ...x, description: e.target.value } : x))} style={{ flex:1, padding:'5px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12 }}/>
                            <input type="number" placeholder="$ (− = deduct)" value={item.amount || ''} onChange={e => setAdditionalLineItems(p => p.map((x, j) => j === i ? { ...x, amount: Number(e.target.value) } : x))} style={{ width:110, padding:'5px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12, textAlign:'right' }}/>
                            <button onClick={() => setAdditionalLineItems(p => p.filter((_, j) => j !== i))} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:13 }}>✕</button>
                          </div>
                        ))}
                      </div>
                      {specLib.length > 0 && (
                        <div style={{ margin:'8px 0' }}>
                          <div onClick={()=>setCollapsed(pv=>({ ...pv, lit: !pv.lit }))} style={{ fontSize:11, fontWeight:600, color:'#3C3489', marginBottom:4, cursor:'pointer', userSelect:'none' }}>{isCol('lit') ? '▸' : '▾'} Attach Spec Literature <span style={{ fontWeight:400, color:'#999' }}>({specLib.length} sheets · matches to this job's specs in green{litSelected.length ? ` · ${litSelected.length} selected` : ''})</span></div>
                          {!isCol('lit') && (() => {
                            const catOf = (r) => (r.category || '').trim() || 'Uncategorized'
                            const cats = [...new Set(specLib.map(catOf))].sort((a, b) => a === 'Uncategorized' ? 1 : b === 'Uncategorized' ? -1 : a.localeCompare(b))
                            return cats.map(cat => (
                            <div key={cat} style={{ marginBottom:6 }}>
                            {cats.length > 1 && <div style={{ fontSize:9.5, fontWeight:700, color:'#8a86b8', margin:'3px 0' }}>📁 {cat.toUpperCase()}</div>}
                            <div style={{ display:'flex', flexWrap:'wrap', gap:4 }}>
                            {specLib.filter(r => catOf(r) === cat).map(r => {
                              const specText = [selectedJob.door_style, selectedJob.cabinet_construction, selectedJob.box_construction, selectedJob.drawer_box].filter(Boolean).join(' ').toLowerCase()
                              const tagList = (r.tags || '').split(',').map(t => t.trim().toLowerCase()).filter(t => t.length > 2)
                              const specFrameless = /frameless/.test(specText), specFramed = !specFrameless && /\bframed\b/.test(specText)
                              const STOPW = ['particle','board','plywood','standard','overlay','panel','soft','close','full','euro']
                              const match = tagList.some(t => {
                                const tFrameless = /frameless/.test(t), tFramed = !tFrameless && /\bframed\b/.test(t)
                                if ((tFramed && specFrameless) || (tFrameless && specFramed)) return false
                                return specText.includes(t) || t.split(/[\s/-]+/).some(w => w.length > 3 && !STOPW.includes(w) && specText.includes(w))
                              })
                              const on = litSelected.includes(r.id)
                              return (
                                <label key={r.id} title={on && ((/frameless/.test((r.tags||'').toLowerCase()) && specFramed) || (/\bframed\b/.test((r.tags||'').toLowerCase()) && specFrameless)) ? 'Selected, but this sheet does not match this job\'s construction' : undefined} style={{ display:'flex', alignItems:'center', gap:4, fontSize:11, padding:'3px 8px', borderRadius:6, cursor:'pointer', border: (on && ((/frameless/.test((r.tags||'').toLowerCase()) && specFramed) || (/\bframed\b/.test((r.tags||'').toLowerCase()) && specFrameless))) ? '1.5px solid #A32D2D' : '0.5px solid ' + (on ? '#3C3489' : '#e0e0e0'), background: on ? '#f0eff9' : '#fff', color: match ? '#2D7A3A' : '#555', fontWeight: match ? 700 : 400 }}>
                                  <input type="checkbox" checked={on} onChange={()=>setLitSelected(pv => on ? pv.filter(x => x !== r.id) : [...pv, r.id])} style={{ width:12, height:12 }}/>
                                  {r.title.length > 38 ? r.title.substring(0, 38) + '…' : r.title}
                                </label>
                              )
                            })}
                            </div>
                            </div>
                            ))
                          })()}
                        </div>
                      )}
                      <label style={{ display:'flex', alignItems:'center', gap:8, marginBottom:12, cursor:'pointer', fontSize:12, color:'#555' }}>
                        <input type="checkbox" checked={breakoutInstall} onChange={e=>setBreakoutInstall(e.target.checked)} style={{ width:15, height:15, cursor:'pointer' }}/>
                        Break out installation — cabinet supply and installation get separate totals on the proposal
                      </label>
                      {calcMasterClient(masterCost.rta) && (
                        <label style={{ display:'flex', alignItems:'center', gap:8, marginBottom:12, cursor:'pointer', fontSize:12, color: includeRta ? '#8B6914' : '#555', fontWeight: includeRta ? 600 : 400 }}>
                          <input type="checkbox" checked={includeRta} onChange={e=>setIncludeRta(e.target.checked)} style={{ width:15, height:15, cursor:'pointer' }}/>
                          Print Imported RTA block on this proposal (RTA tab has pricing — uncheck to keep it internal)
                        </label>
                      )}
                      <label style={{ display:'flex', alignItems:'center', gap:8, marginBottom:12, cursor:'pointer', fontSize:12, color:'#555' }}>
                        <input type="checkbox" checked={totalOnly} onChange={e=>setTotalOnly(e.target.checked)} style={{ width:15, height:15, cursor:'pointer' }}/>
                        Grand total only — hide Base/Freight/Tax/Hardware lines, show one TOTAL
                      </label>
                      <label style={{ display:'flex', alignItems:'center', gap:8, marginBottom:12, cursor:'pointer', fontSize:12, color:'#555' }}>
                        <input type="checkbox" checked={brandAs==='greenworks'} onChange={e=>setBrandAs(e.target.checked?'greenworks':'mdsg')} style={{ width:15, height:15, cursor:'pointer' }}/>
                        Bid under Greenworks umbrella (turnkey from Willy — no MDSG branding)
                      </label>
                    <div style={{ marginBottom: 12 }}>
                      <label style={lbl}>Sender</label>
                      <div style={{ marginBottom: 10 }}>
                        <label style={{ fontSize: 11, color: '#555', display: 'block', marginBottom: 3 }}>PROPOSAL #</label>
                        <input value={cabPropNum} onChange={e => setCabPropNum(e.target.value)} placeholder="e.g. 2026-041" style={{ width: 160, padding: '7px 10px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 13 }}/>
                      </div>
                      <select value={proposalSender} onChange={e => setProposalSender(e.target.value)} style={{ width: '100%', padding: '8px 10px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 13 }}>
                        <option>Cole</option><option>Pam</option><option>Blake</option>
                      </select>
                    </div>
                    <details style={{ border:'1px solid #3C3489', borderRadius:8, padding:'8px 12px', marginBottom:12, background:'#fbfbff' }}>
                      <summary style={{ cursor:'pointer', fontSize:12, fontWeight:700, color:'#3C3489' }}>✎ EDIT PROPOSAL TEXT — every section that prints on the PDF lives here</summary>
                      <div style={{ marginTop:10 }}>
                    {[
                      ['includedInBid', 'Included in Bid', 40],
                      ['assembly', 'Assembly, Staging & Installation', 48],
                      ['notIncluded', 'Not Included in Bid (one bullet per line)', 90],
                      ['bottomNotes', 'Proposal Notes (bottom of PDF)', 48],
                      ['thankYou', 'Thank-you / terms footer (one line each — wrap a line in ** for bold)', 70],
                      ['signatureLabel', 'Signature line label', 24],
                      ['aliases', 'Unit Name Aliases — merge quote names into takeoff names (QUOTE NAME=TAKEOFF NAME, one per line, e.g. UNIT B=UNIT X-B)', 40],
                    ].map(([key, label, h]) => (
                      <div key={key} style={{ marginBottom: 12 }}>
                        <label style={lbl}>{label}</label>
                        <textarea value={bidSections[key]} onChange={e => setBidSections(p => ({ ...p, [key]: e.target.value }))} style={{ width: '100%', padding: '8px 10px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 11.5, height: h, resize: 'vertical', fontFamily: 'inherit' }} />
                      </div>
                    ))}
                    <button onClick={() => setBidSections(DEFAULT_BID_SECTIONS)} style={{ marginBottom: 14, padding: '4px 10px', fontSize: 11, borderRadius: 6, cursor: 'pointer', background: '#f5f5f3', color: '#555', border: '0.5px solid #ddd' }}>↺ Reset bid sections to defaults</button>
                      </div>
                    </details>

                    <div style={{ marginBottom: 16 }}>
                      <label style={lbl}>Notes (optional)</label>
                      <textarea value={proposalNotes} onChange={e => setProposalNotes(e.target.value)} placeholder="Any additional notes..." style={{ width: '100%', padding: '8px 10px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 12, height: 60, resize: 'vertical' }} />
                    </div>
                    <div style={{ marginBottom: 12 }}>
                      <div style={{ display:'flex', alignItems:'center', gap:8, marginBottom:6 }}>
                        <span style={{ fontSize:11, fontWeight:600, color:'#888', textTransform:'uppercase', letterSpacing:0.4 }}>Saved Proposal Sets</span>
                        <button onClick={async()=>{ const nm = prompt('Name this proposal set (e.g. CD Set, Permit Set, Addendum 1):'); if(!nm || !nm.trim()) return; const entry = [nm.trim(), new Date().toISOString().split('T')[0], Number(selectedJob.os_bid_value)||0, selectedJob.proposal_status||'draft', authProfile?.name||'', buildDraft(), 'cab']; const sets = [...(selectedJob.proposal_sets||[]), entry]; await supabase.from('jobs').update({ proposal_sets: sets }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, proposal_sets: sets }) }} style={{ padding:'3px 10px', fontSize:10, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>💾 Save Current as Set</button>
                      </div>
                      {(selectedJob.proposal_sets||[]).map((ps, i) => [ps, i]).filter(([ps]) => ps[6] !== 'ct').map(([ps, i]) => (
                        <div key={i} style={{ display:'flex', gap:10, alignItems:'center', fontSize:11.5, padding:'3px 0', borderTop:'0.5px dotted #eee' }}>
                          <span style={{ fontWeight:600, width:160 }}>{ps[0]}</span>
                          <span style={{ color:'#888' }}>{fmtD(ps[1])}</span>
                          <span style={{ fontWeight:600 }}>{ps[2] > 0 ? '$' + Number(ps[2]).toLocaleString(undefined,{maximumFractionDigits:0}) : '—'}</span>
                          <span style={{ fontSize:9, fontWeight:700, color: ps[3]==='sent' ? '#2D7A3A' : ps[3]==='final' ? '#e0a800' : '#999', textTransform:'uppercase' }}>{ps[3]}</span>
                          <span style={{ color:'#aaa', fontSize:10 }}>{ps[4]}</span>
                          {ps[5] && <button onClick={()=>{ applyDraft(ps[5]); alert(`Loaded "${ps[0]}" — all proposal settings restored. Generate to reproduce it.`) }} style={{ padding:'2px 10px', fontSize:10, background:'#3C3489', color:'#fff', border:'none', borderRadius:5, cursor:'pointer', fontWeight:600 }}>↺ Load</button>}
                          <button onClick={async()=>{ if(!confirm('Remove this saved set?')) return; const sets = (selectedJob.proposal_sets||[]).filter((_,j)=>j!==i); await supabase.from('jobs').update({ proposal_sets: sets }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, proposal_sets: sets }) }} style={{ marginLeft:'auto', background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:12 }}>✕</button>
                        </div>
                      ))}
                    </div>
                    {Array.isArray(cabGrid) && cabGrid.length > 0 && <div style={{ fontSize:11, color:'#2D7A3A', fontWeight:700, margin:'8px 0 2px' }}>⊞ GRID MODE — this proposal prints from your edited grid, not the worksheets</div>}
                    <div style={{ margin:'6px 0' }}>
                      <button onClick={()=>{ if (Array.isArray(cabGrid) && cabGrid.length) setGridKind('cab'); else generateProposal(false, true) }} disabled={proposalLoading} style={{ padding:'7px 14px', background:'#fff', color:'#2D7A3A', border:'1.5px solid #2D7A3A', borderRadius:8, cursor:'pointer', fontSize:12, fontWeight:700 }}>⊞ {Array.isArray(cabGrid) && cabGrid.length ? 'Edit Proposal Grid' : 'Edit as Grid (Excel-style)'}</button>
                    </div>
                    <div style={{ display:'flex', gap:8 }}>
                      <button onClick={()=>generateProposal(true)} disabled={proposalLoading} style={{ flex:1, padding: 10, background: '#fff', color: '#3C3489', border: '1.5px solid #3C3489', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
                        {proposalLoading ? '…' : '👁 Preview'}
                      </button>
                      <button onClick={()=>generateProposal(false)} disabled={proposalLoading} style={{ flex: 2, padding: 10, background: proposalLoading ? '#888' : '#3C3489', color: '#fff', border: 'none', borderRadius: 6, cursor: proposalLoading ? 'default' : 'pointer', fontSize: 13, fontWeight: 500 }}>
                      {proposalLoading ? 'Generating PDF...' : 'Generate & Download Proposal PDF'}
                    </button>
                    </div>
                    {previewUrl && (
                      <div style={{ position:'fixed', inset:0, background:'rgba(20,20,30,0.75)', zIndex:300, display:'flex', flexDirection:'column', padding:24 }} onClick={()=>{ URL.revokeObjectURL(previewUrl); setPreviewUrl(null) }}>
                        <div style={{ display:'flex', gap:10, marginBottom:10, justifyContent:'center' }} onClick={e=>e.stopPropagation()}>
                          <button onClick={()=>{ URL.revokeObjectURL(previewUrl); setPreviewUrl(null) }} style={{ padding:'8px 20px', fontSize:13, background:'#fff', border:'none', borderRadius:8, cursor:'pointer', fontWeight:600 }}>✕ Close Preview</button>
                          <button onClick={()=>{ const old2 = previewUrl; URL.revokeObjectURL(old2); if (previewKind === 'ct') generateCtProposal(true); else generateProposal(true) }} style={{ padding:'8px 20px', fontSize:13, background:'#3C3489', color:'#fff', border:'none', borderRadius:8, cursor:'pointer', fontWeight:700 }}>↻ Update Preview</button>
                          <button onClick={()=>{ URL.revokeObjectURL(previewUrl); setPreviewUrl(null); if (previewKind === 'ct') { if (Array.isArray(ctGrid) && ctGrid.length) setGridKind('ct'); else generateCtProposal(false, true) } else { if (Array.isArray(cabGrid) && cabGrid.length) setGridKind('cab'); else generateProposal(false, true) } }} style={{ padding:'8px 20px', fontSize:13, background:'#2D7A3A', color:'#fff', border:'none', borderRadius:8, cursor:'pointer', fontWeight:700 }}>⊞ Edit This Document</button>
                          <button onClick={()=>{ URL.revokeObjectURL(previewUrl); setPreviewUrl(null); if (previewKind === 'ct') generateCtProposal(false); else generateProposal(false) }} style={{ padding:'8px 20px', fontSize:13, background:'#2D7A3A', color:'#fff', border:'none', borderRadius:8, cursor:'pointer', fontWeight:700 }}>✓ Looks Good — Generate & Download</button>
                        </div>
                        <div style={{ display:'flex', gap:12, flex:1, minHeight:0 }} onClick={e=>e.stopPropagation()}>
                          <iframe title="Proposal preview" src={previewUrl} style={{ flex:1, border:'none', borderRadius:10, background:'#fff' }}/>
                          <div style={{ width:380, background:'#fff', borderRadius:10, padding:'12px 14px', overflowY:'auto', display:'flex', flexDirection:'column' }}>
                            <div style={{ fontSize:12, fontWeight:700, color:'#3C3489', marginBottom:2 }}>✎ Edit any line on this PDF</div>
                            <div style={{ fontSize:10, color:'#999', marginBottom:8 }}>Every line below is on the sheet. Change the text, hit ↻ Update Preview. Edits save with the job. Identical lines (like repeated dashes) change together.</div>
                            <input value={previewFilter} onChange={e=>setPreviewFilter(e.target.value)} placeholder="🔍 Find a line…" style={{ padding:'6px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12, marginBottom:8 }}/>
                            {(() => {
                              const ov = previewKind === 'ct' ? ctTextOverrides : cabTextOverrides
                              const setOv = previewKind === 'ct' ? setCtTextOverrides : setCabTextOverrides
                              const q = previewFilter.trim().toLowerCase()
                              const list = previewLines.filter(ln => !q || String(ln).toLowerCase().includes(q) || String(ov[ln] || '').toLowerCase().includes(q)).slice(0, 300)
                              return (<>
                                <div style={{ flex:1, overflowY:'auto', marginBottom:8 }}>
                                  {previewLines.length === 0 && <div style={{ fontSize:11, color:'#bbb' }}>Loading lines…</div>}
                                  {list.map((ln, i) => {
                                    const edited = Object.prototype.hasOwnProperty.call(ov, ln)
                                    return (
                                      <div key={i} style={{ display:'flex', gap:4, alignItems:'center', marginBottom:3 }}>
                                        <input value={edited ? ov[ln] : ln} onChange={e=>{ const val = e.target.value; setOv(p => { const n2 = { ...p }; if (val === ln) delete n2[ln]; else n2[ln] = val; return n2 }) }} style={{ flex:1, padding:'4px 8px', border: edited ? '1.5px solid #3C3489' : '0.5px solid #e0e0e0', borderRadius:5, fontSize:11, background: edited ? '#f6f4ff' : '#fff' }}/>
                                        {edited && <button title="Back to original" onClick={()=>setOv(p => { const n2 = { ...p }; delete n2[ln]; return n2 })} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:12 }}>↺</button>}
                                      </div>
                                    )
                                  })}
                                </div>
                                {Object.keys(ov).length > 0 && <button onClick={()=>{ if (confirm('Remove all ' + Object.keys(ov).length + ' text edits on this proposal?')) setOv({}) }} style={{ padding:'5px 0', fontSize:11, background:'#fff', border:'0.5px solid #A32D2D', color:'#A32D2D', borderRadius:6, cursor:'pointer', marginBottom:6 }}>Clear all {Object.keys(ov).length} edit(s)</button>}
                              </>)
                            })()}
                            <button onClick={()=>{ if (previewKind === 'ct') generateCtProposal(true); else generateProposal(true) }} style={{ width:'100%', padding:'9px 0', fontSize:12, fontWeight:700, background:'#3C3489', color:'#fff', border:'none', borderRadius:8, cursor:'pointer' }}>↻ Update Preview</button>
                          </div>
                        </div>
                      </div>
                    )}
                  </>)}
                    </div>
)}

                </div>

                <div>
                  

                  

                  <div style={card}>
                    <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:6 }}>
                      <div style={{ fontWeight:500 }}><Chevron k="tsk"/>Tasks & Reminders{Array.isArray(selectedJob.tasks) && selectedJob.tasks.filter(t=>!t[3]).length > 0 && <span style={{ fontSize:11, color:'#888', fontWeight:400, marginLeft:8 }}>{selectedJob.tasks.filter(t=>!t[3]).length} open</span>}</div>
                    </div>
                    {!isCol('tsk') && (<>
                    {(selectedJob.tasks || []).map((t, i) => (
                      <div key={i} style={{ display:'flex', gap:8, alignItems:'center', padding:'2px 0', fontSize:12 }}>
                        <input type="checkbox" checked={!!t[3]} onChange={async()=>{ const nv = (selectedJob.tasks||[]).map((x,j)=> j===i ? [x[0],x[1],x[2],!x[3], !x[3] ? new Date().toISOString().split('T')[0] : null] : x); await supabase.from('jobs').update({ tasks: nv }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, tasks: nv }); loadJobs() }} style={{ width:15, height:15, cursor:'pointer' }}/>
                        <span style={{ flex:1, textDecoration: t[3] ? 'line-through' : 'none', color: t[3] ? '#999' : '#1a1a1a' }}>{t[0]}</span>
                        <span style={{ fontSize:10, fontWeight:600, color:'#3C3489', background:'#f0eff9', padding:'1px 8px', borderRadius:8 }}>{t[1] || '—'}</span>
                        {t[2] && <span style={{ fontSize:10, color: !t[3] && t[2] < todayISO ? '#A32D2D' : '#aaa' }}>{fmtD(t[2])}</span>}
                        <button onClick={async()=>{ const nv = (selectedJob.tasks||[]).filter((_,j)=>j!==i); await supabase.from('jobs').update({ tasks: nv }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, tasks: nv }); loadJobs() }} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D' }}>✕</button>
                      </div>
                    ))}
                    <div style={{ display:'flex', gap:6, marginTop:6 }}>
                      <input id="task-text" placeholder="Task…" style={{ flex:1, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                      <select id="task-who" defaultValue={authProfile?.name || ''} style={{ padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}>
                        {['Cole','Pam','Vicki','Blake','Tabetha','Team'].map(o => <option key={o}>{o}</option>)}
                      </select>
                      <input id="task-due" type="date" style={{ padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                      <button onClick={async()=>{ const tx = document.getElementById('task-text'), w = document.getElementById('task-who'), d = document.getElementById('task-due'); if(!tx.value.trim()) return; const taskText = tx.value.trim(), who = w.value, due = d.value || null; const nv = [...(selectedJob.tasks||[]), [taskText, who, due, false, null]]; await supabase.from('jobs').update({ tasks: nv }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, tasks: nv }); loadJobs(); tx.value=''; d.value='';
                        const recipients = who === 'Team' ? Object.entries(OWNER_EMAILS).filter(([n]) => n !== authProfile?.name).map(([, em]) => em) : (who !== authProfile?.name && OWNER_EMAILS[who] ? [OWNER_EMAILS[who]] : [])
                        if (recipients.length) fetch('/api/send-email', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ jobId: selectedJob.id, to: recipients, fromEmail: authProfile?.email, fromName: authProfile?.name, senderName: authProfile?.name, subject: `New task${who === 'Team' ? ' (Team)' : ''}: ${taskText.substring(0, 80)} — ${selectedJob.name}`, body: `${authProfile?.name || 'MDSG'} assigned ${who === 'Team' ? 'the team' : 'you'} a task on ${selectedJob.name}:\n\n${taskText}${due ? '\nDue: ' + due : ''}\n\nGC: ${selectedJob.gc_name || '—'} · Stage: ${selectedJob.stage}\n\nOpen the OS: https://mdsg-os.vercel.app` }) }).catch(()=>{}) }} style={{ padding:'4px 12px', fontSize:11, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>+ Assign</button>
                    </div>
                    </>)}
                  
                    {!isCol('tsk') && (<div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                    <div style={{ fontSize:10, fontWeight:700, color:'#3C3489', letterSpacing:0.5, marginTop:10 }}>REMINDERS</div>
                      <button onClick={() => setShowReminderForm(true)} style={{ fontSize: 11, padding: '4px 10px', background: 'transparent', border: '0.5px solid #ccc', borderRadius: 6, cursor: 'pointer' }}>+ Add</button>
                    </div>
                    {true && (<>
                    {showReminderForm && (
                      <div style={{ background: '#f5f5f3', borderRadius: 8, padding: 12, marginBottom: 12 }}>
                        <input type="date" value={newReminder.due_date} onChange={e => setNewReminder(p => ({ ...p, due_date: e.target.value }))} style={{ width: '100%', padding: '6px 8px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 12, marginBottom: 8 }} />
                        <select value={newReminder.reminder_type} onChange={e => setNewReminder(p => ({ ...p, reminder_type: e.target.value }))} style={{ width: '100%', padding: '6px 8px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 12, marginBottom: 8 }}>
                          <option>Bid Follow-up</option><option>Bid Deadline</option><option>Delivery Check</option><option>Payment</option><option>General</option>
                        </select>
                        <input placeholder="Message..." value={newReminder.message} onChange={e => setNewReminder(p => ({ ...p, message: e.target.value }))} style={{ width: '100%', padding: '6px 8px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 12, marginBottom: 8 }} />
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button onClick={createReminder} style={{ flex: 1, padding: '6px', background: '#3C3489', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12 }}>Save</button>
                          <button onClick={() => setShowReminderForm(false)} style={{ flex: 1, padding: '6px', background: '#f5f5f3', border: '0.5px solid #ccc', borderRadius: 6, cursor: 'pointer', fontSize: 12 }}>Cancel</button>
                        </div>
                      </div>
                    )}
                    {(selectedJob.reminders || []).filter(r => !r.completed).map(r => (
                      <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0', fontSize: 12, borderBottom: '0.5px solid #f0f0ec' }}>
                        <div><div>{r.message}</div><div style={{ color: '#888', fontSize: 11 }}>{r.due_date} · {r.reminder_type}</div></div>
                        <button onClick={() => completeReminder(r.id)} style={{ fontSize: 10, padding: '3px 8px', background: '#EAF3DE', color: '#3B6D11', border: 'none', borderRadius: 6, cursor: 'pointer' }}>Done</button>
                      </div>
                    ))}
                    {(selectedJob.reminders || []).filter(r => !r.completed).length === 0 && !showReminderForm && <div style={{ color: '#888', fontSize: 12 }}>No open reminders</div>}
                  </>)}
                    </div>)}
                  </div>

                  <div style={card}>
                    <div style={{ display:'flex', alignItems:'center', gap:10 }}>
                      <div style={{ fontWeight:500 }}><Chevron k="em"/>Email</div>
                      <button onClick={()=>openEmailPanel('generic')} style={{ padding:'4px 14px', fontSize:11, background:'#1B5EA6', color:'#fff', border:'none', borderRadius:6, cursor:'pointer', fontWeight:500 }}>✉ New Email</button>
                      {jobEmails.length > 0 && <span style={{ fontSize:11, color:'#888' }}>{jobEmails.length} sent from this job</span>}
                    </div>
                    {!isCol('em') && (<>
                    {emailOpen && (
                      <div style={{ border:'0.5px solid #b9cbe0', background:'#f4f8fc', borderRadius:8, padding:14, marginBottom:12 }}>
                        <div style={{ display:'flex', justifyContent:'space-between', marginBottom:8 }}>
                          <div style={{ fontSize:12, fontWeight:600, color:'#1B5EA6' }}>Email — sends from {authProfile?.email} · logs to Activity <button onClick={()=>{ setSigDraft(authProfile?.signature || mySig()); setSigEditing(v=>!v) }} style={{ marginLeft:8, padding:'2px 8px', fontSize:10, background:'#f5f5f3', border:'0.5px solid #ddd', borderRadius:5, cursor:'pointer', fontWeight:400 }}>✎ signature</button></div>
                      {sigEditing && (
                        <div style={{ margin:'8px 0' }}>
                          <textarea value={sigDraft} onChange={e=>setSigDraft(e.target.value)} rows={9} style={{ width:'100%', padding:8, border:'0.5px solid #ccc', borderRadius:6, fontSize:11, fontFamily:'inherit' }}/>
                          <div style={{ display:'flex', gap:6, marginTop:4 }}>
                            <button onClick={async()=>{ await supabase.from('user_profiles').update({ signature: sigDraft }).eq('email', authProfile.email); setAuthProfile({ ...authProfile, signature: sigDraft }); setSigEditing(false) }} style={{ padding:'4px 12px', fontSize:11, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>Save Signature</button>
                            <button onClick={()=>setSigEditing(false)} style={{ padding:'4px 12px', fontSize:11, background:'#f5f5f3', border:'0.5px solid #ddd', borderRadius:6, cursor:'pointer' }}>Cancel</button>
                          </div>
                          <div style={{ fontSize:10, color:'#999', marginTop:2 }}>Paste your Outlook signature text here — it appends to every email you send from the OS.</div>
                        </div>
                      )}
                          <button onClick={()=>setEmailOpen(false)} style={{ background:'none', border:'none', cursor:'pointer', color:'#bbb' }}>✕</button>
                        </div>
                        <div style={{ display:'flex', gap:6, marginBottom:6, alignItems:'center' }}>
                          <label style={{ fontSize:11, color:'#888', width:52 }}>To:</label>
                          <input value={emailTo} onChange={e=>setEmailTo(e.target.value)} placeholder="email, email" style={{ flex:1, padding:'6px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12 }}/>
                          {REP_QUICKPICKS.filter(r=>r[1]).map(r => (
                            <button key={r[0]} onClick={()=>setEmailTo(t=>t ? t + ', ' + r[1] : r[1])} style={{ padding:'3px 8px', fontSize:10, background:'#fff', border:'0.5px solid #b9cbe0', borderRadius:5, cursor:'pointer', color:'#1B5EA6' }}>{r[0].split(' ')[0]}</button>
                          ))}
                        </div>
                        <div style={{ display:'flex', gap:6, marginBottom:6, alignItems:'center' }}>
                          <label style={{ fontSize:11, color:'#888', width:52 }}>Cc:</label>
                          <input value={emailCc} onChange={e=>setEmailCc(e.target.value)} placeholder="optional" style={{ flex:1, padding:'6px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12 }}/>
                        </div>
                        <div style={{ display:'flex', gap:6, marginBottom:6, alignItems:'center' }}>
                          <label style={{ fontSize:11, color:'#888', width:52 }}>Subject:</label>
                          <input value={emailSubject} onChange={e=>setEmailSubject(e.target.value)} style={{ flex:1, padding:'6px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12 }}/>
                        </div>
                        <textarea value={emailBody} onChange={e=>setEmailBody(e.target.value)} rows={5} style={{ width:'100%', padding:'8px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12, boxSizing:'border-box', marginBottom:8, fontFamily:'inherit' }}/>
                        <div style={{ display:'flex', gap:10, alignItems:'center' }}>
                          <button onClick={sendQuoteEmail} disabled={emailSending || !emailTo.trim()} style={{ padding:'7px 16px', fontSize:12, background:'#1B5EA6', color:'#fff', border:'none', borderRadius:6, cursor:'pointer', fontWeight:500 }}>{emailSending ? 'Sending…' : (emailAttachQuote ? 'Send with Quote attached' : 'Send')}</button>
                          <label style={{ display:'flex', alignItems:'center', gap:5, fontSize:11, color:'#555', cursor:'pointer' }}><input type="checkbox" checked={emailAttachQuote} onChange={e=>setEmailAttachQuote(e.target.checked)} disabled={!cabList} style={{ width:13, height:13 }}/>Attach Quote xlsx</label>
                          <label style={{ display:'flex', alignItems:'center', gap:5, fontSize:11, color:'#555' }}>Follow-up:<input type="date" value={emailFollowUp} onChange={e=>setEmailFollowUp(e.target.value)} style={{ padding:'3px 6px', border:'0.5px solid #ccc', borderRadius:5, fontSize:11 }}/></label>
                          {emailResult?.ok && <span style={{ fontSize:12, color:'#2D7A3A', fontWeight:600 }}>✓ Sent & logged</span>}
                          {emailResult?.error && <span style={{ fontSize:12, color:'#A32D2D' }}>✗ {emailResult.error}</span>}
                        </div>
                      </div>
                    )}
                    {jobEmails.length > 0 && (
                      <div style={{ marginTop:10 }}>
                        {jobEmails.map(ev => {
                          const opened = jobEmailStatus[ev.email_id] || {}
                          return (
                            <div key={ev.id} style={{ display:'flex', gap:8, alignItems:'center', padding:'4px 0', borderTop:'0.5px dotted #eee', fontSize:11.5 }}>
                              <span style={{ color:'#888', width:58 }}>{fmtD(ev.created_at)}</span>
                              <span style={{ flex:1, fontWeight:500 }}>{ev.subject}</span>
                              <span style={{ color:'#999', maxWidth:180, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{ev.recipients}</span>
                              {opened.opened && <span style={{ fontSize:10, color:'#2D7A3A', fontWeight:700 }}>📬 opened</span>}
                              {opened.bounced && <span style={{ fontSize:10, color:'#A32D2D', fontWeight:700 }}>⚠ bounced</span>}
                              <button onClick={()=>{ setEmailAttachQuote(false); setEmailFollowUp(''); setEmailTo(ev.recipients || ''); setEmailSubject(ev.subject || ''); setEmailBody(ev.body || ''); setEmailResult(null); setEmailOpen(true) }} style={{ padding:'2px 10px', fontSize:10, background:'#f5f5f3', border:'0.5px solid #ddd', borderRadius:5, cursor:'pointer' }}>↺ Reuse</button>
                            </div>
                          )
                        })}
                      </div>
                    )}
                    </>)}
                  </div>

                  {/* ── Agent Portal takeoffs for this job ───────────────────────── */}
                  {!isOutsideSales && (
                  <div style={card}>
                    <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom: isCol('ap') ? 0 : 10 }}>
                      <div style={{ fontWeight:500 }}><Chevron k="ap"/>🧭 Agent Portal Takeoffs</div>
                      <button onClick={() => { setPortalOpenReq({ jobId: selectedJob.id, sessionId: null, nonce: Date.now() }); setView('agent-portal') }} style={{ padding:'4px 12px', fontSize:11, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer', fontWeight:500 }}>+ New takeoff</button>
                    </div>
                    {!isCol('ap') && (<>
                      {portalSessions === null && <div style={{ fontSize:12, color:'#888' }}>Loading…</div>}
                      {portalSessions && !portalSessions.length && <div style={{ fontSize:12, color:'#888' }}>No Agent Portal takeoff for this job yet. Click + New takeoff to upload the plan set.</div>}
                      {(portalSessions || []).map(s => (
                        <div key={s.id} style={{ display:'flex', alignItems:'center', gap:12, padding:'8px 0', borderTop:'0.5px solid #eee', fontSize:12 }}>
                          <div style={{ flex:1, minWidth:0 }}>
                            <div style={{ fontWeight:600 }}>{s.name || 'Takeoff'}</div>
                            <div style={{ fontSize:11, color:'#888' }}>
                              {s.types} unit types · {s.units} units · <b style={{ color:'#222' }}>{(s.cabinets || 0).toLocaleString()} cabinets</b> · {s.confirmed}/{s.elevations} elevations confirmed
                              {s.hasPlan ? ' · plan set saved' : ''} · updated {new Date(s.updated_at).toLocaleDateString()}{s.created_by ? ` by ${s.created_by}` : ''}
                            </div>
                          </div>
                          <button onClick={() => { setPortalOpenReq({ jobId: selectedJob.id, sessionId: s.id, nonce: Date.now() }); setView('agent-portal') }} style={{ padding:'5px 12px', fontSize:11, background:'#fff', color:'#3C3489', border:'1px solid #3C3489', borderRadius:6, cursor:'pointer', fontWeight:600, whiteSpace:'nowrap' }}>Open in Agent Portal →</button>
                        </div>
                      ))}
                    </>)}
                  </div>
                  )}

                                    {/* ── Cab List ───────────────────────────────────────── */}
                  {!HIDE_LEGACY_PRICING && (
<div style={card}>
                    <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:12 }}>
                      <div style={{ fontWeight:500 }}><Chevron k="cab"/>Cabinet List</div>
                      {cabList && !cabEditing && (
                        <div style={{ display:'flex', gap:6, alignItems:'center', flexWrap:'wrap' }}>
                          {['framed','frameless'].map(pl => (
                            <button key={pl} onClick={async()=>{ const upd2 = { ...cabList, product_line: pl }; await saveCabList(upd2, 'product line → ' + pl) }} style={{ padding:'4px 10px', fontSize:11, borderRadius:6, cursor:'pointer', textTransform:'capitalize', background:(cabList.product_line||'framed')===pl?'#3C3489':'#f5f5f3', color:(cabList.product_line||'framed')===pl?'#fff':'#888', border:'0.5px solid #ddd' }}>{pl}</button>
                          ))}
                          <button onClick={exportCabList} disabled={cabExporting} style={{ padding:'4px 12px', fontSize:11, background:'#2D7A3A', color:'#fff', border:'none', borderRadius:6, cursor:'pointer', fontWeight:500 }}>{cabExporting ? 'Exporting...' : '⬇ Export (2 files)'}</button>
                          <button onClick={startCabEdit} style={{ padding:'4px 12px', fontSize:11, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer', fontWeight:500 }}>✎ Edit</button>
                          <label style={{ padding:'4px 12px', fontSize:11, background:'#f5f5f3', color:'#555', border:'0.5px solid #ddd', borderRadius:6, cursor:'pointer' }}>
                            {cabSeeding ? 'Importing...' : 'Re-import'}
                            <input type="file" accept=".xlsx,.xlsm" onChange={seedCabListFromExcel} style={{ display:'none' }} disabled={cabSeeding}/>
                          </label>
                          <label style={{ padding:'4px 12px', fontSize:11, background:'#f5f5f3', color:'#1B5EA6', border:'0.5px solid #ddd', borderRadius:6, cursor:'pointer' }}>
                            Leedo PDF
                            <input type="file" accept=".pdf" onChange={importLeedoSummary} style={{ display:'none' }} disabled={cabSeeding}/>
                          </label>
                          <select value={cabCopyTarget} onChange={e=>setCabCopyTarget(e.target.value)} style={{ padding:'4px 8px', fontSize:11, border:'0.5px solid #ddd', borderRadius:6, maxWidth:150 }}>
                            <option value="">Copy to job...</option>
                            {jobs.filter(j => j.id !== selectedJob.id).map(j => <option key={j.id} value={j.id}>{j.name}</option>)}
                          </select>
                          {cabCopyTarget && <button onClick={copyCabListToJob} style={{ padding:'4px 12px', fontSize:11, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer', fontWeight:500 }}>Copy</button>}
                          <button onClick={openEmailPanel} style={{ padding:'4px 12px', fontSize:11, background:'#1B5EA6', color:'#fff', border:'none', borderRadius:6, cursor:'pointer', fontWeight:500 }}>✉ Email Quote</button>
                          <button onClick={async()=>{ if(!confirm('Clear the entire cabinet list for this job? This cannot be undone.')) return; await fetch('/api/cab-list', { method:'DELETE', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ jobId: selectedJob.id }) }); setCabList(null); setQuoteCheck(null) }} style={{ padding:'4px 12px', fontSize:11, background:'#fff', color:'#A32D2D', border:'0.5px solid #e0b4b4', borderRadius:6, cursor:'pointer', marginLeft:'auto' }}>Clear List</button>
                        </div>
                      )}
                      {cabEditing && (
                      <datalist id="leedo-sku-suggest">
                        {skuSuggest.map(it => <option key={it.sku} value={it.sku}>{it.description || ''}</option>)}
                      </datalist>
                    )}

                    {cabList && cabEditing && (
                        <div style={{ display:'flex', gap:6, alignItems:'center' }}>
                          {['framed','frameless'].map(pl => (
                            <button key={pl} onClick={()=>cabDraftUpdate(n=>{ n.product_line = pl })} style={{ padding:'4px 10px', fontSize:11, borderRadius:6, cursor:'pointer', textTransform:'capitalize', background:(cabDraft?.product_line||'framed')===pl?'#3C3489':'#f5f5f3', color:(cabDraft?.product_line||'framed')===pl?'#fff':'#888', border:'0.5px solid #ddd' }}>{pl}</button>
                          ))}
                          <button onClick={saveCabEdit} disabled={cabSaving} style={{ padding:'4px 14px', fontSize:11, background:'#2D7A3A', color:'#fff', border:'none', borderRadius:6, cursor:'pointer', fontWeight:600 }}>{cabSaving ? 'Saving...' : '✓ Save'}</button>
                          <button onClick={() => { setCabEditing(false); setCabDraft(null) }} style={{ padding:'4px 12px', fontSize:11, background:'#f5f5f3', color:'#555', border:'0.5px solid #ddd', borderRadius:6, cursor:'pointer' }}>Cancel</button>
                        </div>
                      )}
                    </div>
                    {cabListLoading && <div style={{ fontSize:11, color:'#888' }}>Loading...</div>}
                    {!cabListLoading && !cabList && (
                      <div style={{ display:'flex', gap:10, alignItems:'center' }}>
                        <label style={{ padding:'8px 16px', fontSize:12, background:'#3C3489', color:'#fff', borderRadius:6, cursor:'pointer', fontWeight:500 }}>
                          {cabSeeding ? 'Importing...' : '⬆ Seed from Excel'}
                          <input type="file" accept=".xlsx,.xlsm" onChange={seedCabListFromExcel} style={{ display:'none' }} disabled={cabSeeding}/>
                        </label>
                        <span style={{ fontSize:11, color:'#888' }}>Product line:</span>
                        {['framed','frameless'].map(pl => (
                          <button key={pl} onClick={()=>setProductLine(pl)} style={{ padding:'6px 12px', fontSize:12, borderRadius:6, cursor:'pointer', textTransform:'capitalize', background:productLine===pl?'#3C3489':'#f5f5f3', color:productLine===pl?'#fff':'#555', border:'0.5px solid #ddd' }}>{pl}</button>
                        ))}
                        <label style={{ padding:'8px 16px', fontSize:12, background:'#1B5EA6', color:'#fff', borderRadius:6, cursor:'pointer', fontWeight:500 }}>
                          {cabSeeding ? 'Importing...' : '⬆ Import Leedo Summary (PDF)'}
                          <input type="file" accept=".pdf" onChange={importLeedoSummary} style={{ display:'none' }} disabled={cabSeeding}/>
                        </label>
                        <button onClick={startBlankCabList} style={{ padding:'8px 16px', fontSize:12, background:'#f5f5f3', color:'#555', border:'0.5px solid #ddd', borderRadius:6, cursor:'pointer' }}>Start Blank</button>
                        <span style={{ fontSize:11, color:'#bbb' }}>The editable cabinet list for this job lives here</span>
                      </div>
                    )}
                    {!cabListLoading && cabList && (() => {
                      const L = cabEditing ? cabDraft : cabList
                      const upd = cabDraftUpdate
                      return (
                      <div>
                        <div style={{ fontSize:11, color:'#888', marginBottom:10 }}>
                          {(() => {
                            const uts = L.unit_types || []
                            const totalUnits = uts.reduce((s,u)=>s+(Number(u.unit_quantity)||1),0)
                            const allPieces  = uts.reduce((s,u)=>s+([...(u.skus||[]),...(u.fillers||[])].reduce((x,r)=>x+(Number(r.quantity_per_unit)||0),0))*(Number(u.unit_quantity)||1),0)
                            const computedCabs = uts.reduce((s,u)=>s+(u.skus||[]).reduce((x,r)=>x+(Number(r.quantity_per_unit)||0),0)*(Number(u.unit_quantity)||1),0)
                            const trueCabs   = (cabEditing || L.sheet_totals?.cabinets == null) ? computedCabs : L.sheet_totals.cabinets
                            const extras     = Math.max(0, allPieces - trueCabs)
                            const kindCount = (k) => uts.filter(u => (u.kind || 'unit') === k).reduce((s,u)=>s+(Number(u.unit_quantity)||1),0)
                            const kindCabs  = (k) => uts.filter(u => (u.kind || 'unit') === k).reduce((s,u)=>s+(u.skus||[]).reduce((x,r)=>x+(Number(r.quantity_per_unit)||0),0)*(Number(u.unit_quantity)||1),0)
                            const nU = kindCount('unit'), nB = kindCount('bathroom'), nA = kindCount('amenity')
                            const kindStr = (nB > 0 || nA > 0)
                              ? `${nU} units (${kindCabs('unit').toLocaleString()} cabs)${nB > 0 ? ` · ${nB} bathrooms (${kindCabs('bathroom').toLocaleString()} cabs)` : ''}${nA > 0 ? ` · ${nA} amenities (${kindCabs('amenity').toLocaleString()} cabs)` : ''} · ${totalUnits} total areas`
                              : `${totalUnits} total units`
                            return `${uts.length} unit types · ${kindStr} · ${trueCabs.toLocaleString()} cabinets${extras > 0 ? ` · ${extras.toLocaleString()} additional pieces` : ''}`
                          })()}
                          {L.sheet_totals?.totalSF ? ` · ${L.sheet_totals.totalSF.toFixed(2)} SF countertop` : ''}
                          {L.product_line && <span style={{ color:'#3C3489', fontWeight:600, textTransform:'capitalize' }}> · {L.product_line}</span>}
                          {cabEditing && <span style={{ color:'#B8860B', fontWeight:600 }}> — EDITING</span>}
                        </div>
                        <div style={{ display: isCol('cab') ? 'none' : 'block', maxHeight:480, overflowY:'auto', border:'0.5px solid #eee', borderRadius:8 }}>
                          {(L.unit_types || []).map((ut, ui) => (
                            <div key={ui} style={{ borderBottom:'0.5px solid #eee' }}>
                              <div style={{ display:'flex', alignItems:'center', gap:8, padding:'8px 12px', background:'#EEEDFE', fontSize:12, fontWeight:600, position:'sticky', top:0, zIndex:1 }}>
                                {cabEditing ? (
                                  <>
                                    <input value={ut.unit_type_name} onChange={e=>upd(n=>{n.unit_types[ui].unit_type_name=e.target.value})} style={{ flex:1, padding:'3px 8px', border:'0.5px solid #ccc', borderRadius:4, fontSize:12, fontWeight:600 }}/>
                                    {['unit','bathroom','amenity'].map(k => (
                                      <button key={k} onClick={()=>upd(n=>{n.unit_types[ui].kind=k})}
                                        style={{ padding:'2px 8px', fontSize:10, borderRadius:5, cursor:'pointer', textTransform:'capitalize',
                                          background:(ut.kind||'unit')===k?'#3C3489':'#fff', color:(ut.kind||'unit')===k?'#fff':'#888',
                                          border:'0.5px solid '+((ut.kind||'unit')===k?'#3C3489':'#ccc') }}>{k}</button>
                                    ))}
                                    <label style={{ fontSize:10, color:'#888' }}>Qty:</label>
                                    <input type="number" min="1" value={ut.unit_quantity} onChange={e=>upd(n=>{n.unit_types[ui].unit_quantity=Number(e.target.value)||1})} style={{ width:56, padding:'3px 6px', border:'0.5px solid #ccc', borderRadius:4, fontSize:12 }}/>
                                    <button title="Duplicate unit" onClick={()=>upd(n=>{ const cp=JSON.parse(JSON.stringify(n.unit_types[ui])); cp.unit_type_name=cp.unit_type_name+' COPY'; n.unit_types.splice(ui+1,0,cp) })} style={{ background:'none', border:'none', cursor:'pointer', color:'#3C3489', fontSize:13 }}>⧉</button>
                                    <button onClick={()=>{ if(confirm(`Delete unit ${ut.unit_type_name}?`)) upd(n=>{n.unit_types.splice(ui,1)}) }} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:14 }}>✕</button>
                                  </>
                                ) : (
                                  <>
                                    <span style={{ flex:1 }}>{ut.unit_type_name}</span>
                                    <span style={{ color:'#3C3489' }}>{ut.unit_quantity} unit{ut.unit_quantity!==1?'s':''} · {(ut.skus||[]).reduce((s,r)=>s+(Number(r.quantity_per_unit)||0),0)} cabs/unit{typeof ut.excelSubtotalSF==='number' ? ` · ${ut.excelSubtotalSF.toFixed(2)} SF` : ''}</span>
                                  </>
                                )}
                              </div>
                              {[...CAB_CATEGORIES, ...[...new Set([...(ut.skus||[]),...(ut.fillers||[])].map(r=>r.category).filter(cat=>cat&&!CAB_CATEGORIES.includes(cat)))]].map(cat => {
                                const skuRows = (ut.skus||[]).map((r,i)=>({...r,__f:false,__i:i})).filter(r=>((r.category==='TRIM'||r.category==='MOLDING')?'ACCESSORIES':(r.category||'BASES'))===cat)
                                const filRows = (ut.fillers||[]).map((r,i)=>({...r,__f:true,__i:i})).filter(r=>((r.category==='TRIM'||r.category==='MOLDING')?'ACCESSORIES':(r.category||'ACCESSORIES'))===cat)
                                const rows = [...skuRows, ...filRows]
                                if (!rows.length && !cabEditing) return null
                                return (
                                  <div key={cat}>
                                    <div style={{ display:'flex', justifyContent:'space-between', padding:'3px 12px', fontSize:10, color:'#888', fontWeight:600, letterSpacing:0.4, background:'#fafaf8' }}>
                                      {cat}
                                      {cabEditing && <button onClick={()=>upd(n=>{n.unit_types[ui].skus.push({ sku:'', quantity_per_unit:1, category:cat, hardware_count:0, location:'kitchen', hinge_side:'L/R', description:'', notes:'' })})} style={{ background:'none', border:'none', cursor:'pointer', color:'#3C3489', fontSize:10, fontWeight:600 }}>+ row</button>}
                                    </div>
                                    {rows.map((r) => (
                                      <div key={(r.__f?'f':'s')+r.__i} style={{ display:'flex', gap:10, alignItems:'center', padding:'3px 12px', fontSize:12, borderTop:'0.5px dotted #f0f0ec' }}>
                                        {cabEditing ? (
                                          <>
                                            <input type="number" min="0" value={r.quantity_per_unit} onChange={e=>upd(n=>{ const t=r.__f?n.unit_types[ui].fillers:n.unit_types[ui].skus; t[r.__i].quantity_per_unit=Number(e.target.value)||0 })} style={{ width:48, padding:'2px 6px', border:'0.5px solid #ccc', borderRadius:4, fontSize:12, textAlign:'right' }}/>
                                            <input list="leedo-sku-suggest" value={r.sku} onChange={e=>{ const s=e.target.value.toUpperCase(); fetchSkuSuggestions(s); upd(n=>{ const t=r.__f?n.unit_types[ui].fillers:n.unit_types[ui].skus; t[r.__i].sku=s; if(!r.__f){ const hw=calculateHardware(s); t[r.__i].hardware_count=hw.hardware ?? 0 } }) }} style={{ flex:1, padding:'2px 8px', border:'0.5px solid ' + (r.sku && !r.__f && isAppliance(r.sku) ? '#e0a800' : '#ccc'), borderRadius:4, fontSize:12, fontWeight:500 }}/>
                                            {!r.__f && r.sku && (
                                              <span style={{ fontSize:10, color: isAppliance(r.sku) ? '#B8860B' : '#bbb', whiteSpace:'nowrap' }}>
                                                {isAppliance(r.sku) ? 'appliance — excluded' : `${getSection(r.sku)} · HW ${calculateHardware(r.sku).hardware ?? '?'}`}
                                              </span>
                                            )}
                                            <button onClick={()=>upd(n=>{ const t=r.__f?n.unit_types[ui].fillers:n.unit_types[ui].skus; t.splice(r.__i,1) })} style={{ background:'none', border:'none', cursor:'pointer', color:'#ccc', fontSize:12 }}>✕</button>
                                          </>
                                        ) : (
                                          <>
                                            <span style={{ width:28, textAlign:'right', color:'#888' }}>{r.quantity_per_unit}</span>
                                            <span style={{ fontWeight:500, color:r.__f?'#888':'#222' }}>{r.sku}</span>
                                            {!r.__f && r.hardware_count > 0 && <span style={{ marginLeft:'auto', fontSize:10, color:'#bbb' }}>HW {r.hardware_count}</span>}
                                          </>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )
                              })}
                            </div>
                          ))}
                          {cabEditing && (
                            <div style={{ padding:10 }}>
                              <button onClick={()=>upd(n=>{ if(!n.unit_types) n.unit_types=[]; n.unit_types.push({ unit_type_name:'NEW UNIT', unit_quantity:1, skus:[], fillers:[], is_ada:false, countertop_sf:0, excelSubtotalSF:null, excelSubtotalHW:null }) })} style={{ width:'100%', padding:8, fontSize:12, background:'#f5f5f3', border:'1px dashed #ccc', borderRadius:6, cursor:'pointer', color:'#3C3489', fontWeight:500 }}>+ Add Unit Type</button>
                            </div>
                          )}
                          {(L.unit_types || []).length === 0 && !cabEditing && (
                            <div style={{ padding:16, textAlign:'center' }}>
                              <button onClick={()=>{ const d = JSON.parse(JSON.stringify(cabList)); d.product_line = d.product_line || productLine; d.unit_types = [{ unit_type_name:'UNIT A', unit_quantity:1, kind:'unit', skus:[], fillers:[], is_ada:false, countertop_sf:0, excelSubtotalSF:null, excelSubtotalHW:null }]; setCabDraft(d); setCabEditing(true) }} style={{ padding:'10px 20px', fontSize:13, background:'#3C3489', color:'#fff', border:'none', borderRadius:8, cursor:'pointer', fontWeight:500 }}>+ Start Building — Add First Unit</button>
                            </div>
                          )}
                        </div>
                      </div>
                      )
                    })()}
                  </div>
)}


                                    {/* ── Scope of Work ──────────────────────────────────── */}
                  <div style={card}>
                    <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:10 }}>
                      <div style={{ fontWeight: 500 }}><Chevron k="sow"/>Scope of Work</div>
                      <div style={{ display:'flex', gap:6 }}>
                        {!sowRows && !sowEditing && <button onClick={()=>{ setSowRows(sowTemplate()); setSowEditing(true) }} style={{ padding:'4px 12px', fontSize:11, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>+ Start from Template</button>}
                        {sowRows && !sowEditing && <button onClick={()=>setSowGW(v=>!v)} style={{ padding:'4px 12px', fontSize:11, background: sowGW ? '#2D7A3A' : '#f5f5f3', color: sowGW ? '#fff' : '#555', border:'0.5px solid ' + (sowGW ? '#2D7A3A' : '#ddd'), borderRadius:6, cursor:'pointer', fontWeight: sowGW ? 700 : 400 }}>{sowGW ? '🌿 Greenworks branding ON' : 'MDSG branding'}</button>}
                        {sowRows && !sowEditing && <button onClick={async()=>{ const res = await fetch('/api/generate-sow', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ jobId: selectedJob.id, brandAs: sowGW ? 'greenworks' : 'mdsg' }) }); if(res.ok){ const b = await res.blob(); const u = URL.createObjectURL(b); const a = document.createElement('a'); a.href=u; a.download=`${selectedJob.name.replace(/[^a-zA-Z0-9_-]/g,'_')}_Scope_of_Work.pdf`; a.click(); URL.revokeObjectURL(u) } else { const d = await res.json(); alert(d.error || 'SOW PDF failed') } }} style={{ padding:'4px 12px', fontSize:11, background:'#1B5EA6', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>🖨 Print / Share PDF</button>}
                        {sowRows && !sowEditing && <button onClick={()=>{ const fresh = sowTemplate(); const merged = sowRows.map(r => r[0] === 'PROJECT MANAGER' ? ['PROJECT ESTIMATOR', r[1], r[2]] : r).map((r, i) => { const f = fresh[i] && fresh[i][0] === r[0] ? fresh[i] : fresh.find(ff => ff[0] === r[0] && ff[1]); return (f && f[1]) ? [r[0], f[1], r[2]] : r }); fresh.forEach((fr, fi) => { if (!merged.some(r => r[0] === fr[0])) merged.splice(Math.min(fi, merged.length), 0, fr) }); setSowRows(merged); saveSow(merged); alert('Job data pulled — spec fields updated from Proposal Details.') }} title="Overwrite spec fields with current job data" style={{ padding:'4px 12px', fontSize:11, background:'#f5f5f3', border:'0.5px solid #ddd', borderRadius:6, cursor:'pointer' }}>↻ Pull Job Data</button>}
                        {sowRows && !sowEditing && <button onClick={async()=>{
                          const val = (label) => { const r = sowRows.find(x => x[0] === label); return r && String(r[1] || '').trim() ? String(r[1]).trim() : null }
                          const upd = {}
                          const mapTo = { 'DOOR STYLE':'door_style', 'COLOR':'finish_color', 'BOX CONSTRUCTION':'cabinet_construction', 'INTERIOR COLOR':'interior_color', 'DRAWER BOX & GLIDE':'drawer_box', 'HINGES':'hinge_type' }
                          for (const [label, col] of Object.entries(mapTo)) { const x = val(label); if (x !== null) upd[col] = x }
                          const nU = Number(val('NUMBER OF UNITS')); if (nU > 0) upd.units_override = nU
                          const nA = Number(val('NUMBER OF AMENITIES')); if (nA > 0) upd.amenities_override = nA
                          const nT = Number(val('NUMBER OF TRUCKLOADS')); if (nT > 0) upd.deliveries_count = nT
                          const nX = Number(val('SALES TAX %')); if (nX > 0) upd.tax_rate = nX
                          if (!Object.keys(upd).length) { alert('Nothing to push — fill the SOW spec fields first.'); return }
                          const { error } = await supabase.from('jobs').update(upd).eq('id', selectedJob.id)
                          if (error) { alert('PUSH FAILED: ' + error.message); return }
                          setSelectedJob(j => ({ ...j, ...upd })); loadJobs()
                          alert('Pushed to Proposal Details: ' + Object.keys(upd).length + ' field(s). SOW is the source — Details now match.')
                        }} title="SOW-first workflow: writes the SOW's spec answers into Proposal Details so you never retype them" style={{ padding:'4px 12px', fontSize:11, background:'#eef6ee', border:'0.5px solid #2D7A3A', color:'#2D7A3A', borderRadius:6, cursor:'pointer', fontWeight:600 }}>⇪ Push Specs to Proposal Details</button>}
                        {sowRows && !sowEditing && <button onClick={()=>setSowEditing(true)} style={{ padding:'4px 12px', fontSize:11, background:'#f5f5f3', border:'0.5px solid #ddd', borderRadius:6, cursor:'pointer' }}>✎ Edit</button>}
                        {sowEditing && <button onClick={()=>saveSow(sowRows.filter(r=>String(r[0]).trim() || String(r[1]||'').trim()))} disabled={sowSaving} style={{ padding:'4px 12px', fontSize:11, background:'#2D7A3A', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>{sowSaving?'Saving...':'✓ Done'}</button>}
                      </div>
                    </div>
                    {!isCol('sow') && !sowRows && !sowEditing && <div style={{ fontSize:12, color:'#bbb' }}>No scope documented yet — start from the template and adapt per project.</div>}
                    {!isCol('sow') && sowRows && (() => {
                      const hid = []; let curOff = false
                      sowRows.forEach(r => { const h = String(r[0]).startsWith('— '); if (h) curOff = r[2] === 'off'; hid.push(!h && curOff) })
                      return (
                      <div>
                        {sowRows.map((r, i) => (!sowEditing && hid[i]) ? null : (
                          <div key={i}
                            onDragOver={sowEditing ? (e)=>e.preventDefault() : undefined}
                            onDrop={sowEditing ? (e)=>{ e.preventDefault(); const from = sowDragIdx.current; sowDragIdx.current = null; if (from === null || from === undefined || from === i) return; setSowRows(rs=>{ const c = [...rs]; const [m] = c.splice(from, 1); c.splice(i, 0, m); return c }) } : undefined}
                            style={{ display:'flex', gap:8, alignItems:'center', padding:'3px 0', borderTop: i>0 ? '0.5px dotted #eee' : 'none', opacity: sowEditing && hid[i] ? 0.45 : 1 }}>
                            {sowEditing ? (
                              <>
                                <span draggable onDragStart={(e)=>{ sowDragIdx.current = i; e.dataTransfer.effectAllowed = 'move' }} title="Drag to reorder — drop on any row, in any section" style={{ cursor:'grab', color:'#bbb', fontSize:13, padding:'0 4px', userSelect:'none' }}>⠿</span>
                                <input value={r[0]} onChange={e=>setSowRows(rs=>rs.map((x,j)=>j===i?[e.target.value,x[1],x[2]]:x))} style={{ width:240, padding:'3px 8px', border:'0.5px solid #ccc', borderRadius:4, fontSize:12, fontWeight:600 }}/>
                                <input value={r[1]} onChange={e=>setSowRows(rs=>rs.map((x,j)=>j===i?[x[0],e.target.value,x[2]]:x))} style={{ flex:1, padding:'3px 8px', border:'0.5px solid #ccc', borderRadius:4, fontSize:12 }}/>
                                <button title="Insert line below (e.g. another unit-matrix line)" onClick={()=>setSowRows(rs=>{ const c=[...rs]; c.splice(i+1, 0, ['','']); return c })} style={{ background:'none', border:'none', cursor:'pointer', color:'#2D7A3A', fontSize:14, fontWeight:700 }}>+</button>
                                <button onClick={()=>setSowRows(rs=>rs.filter((_,j)=>j!==i))} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:13 }}>✕</button>
                              </>
                            ) : r[0].startsWith('— ') ? (
                              <span onClick={()=>{ const nv = sowRows.map((x,j)=> j===i ? [x[0], x[1], x[2]==='off' ? '' : 'off'] : x); setSowRows(nv); saveSow(nv) }} title="Click to include / exclude this section from the printed SOW" style={{ flex:1, fontSize:11, fontWeight:700, color: r[2]==='off' ? '#999' : '#3C3489', letterSpacing:0.5, background: r[2]==='off' ? '#f5f5f3' : '#f0eff9', padding:'3px 8px', borderRadius:4, cursor:'pointer' }}>{(r[2]==='off' ? '▸ ' : '▾ ') + r[0].replace(/—/g,'').trim()}{r[2]==='off' ? <span style={{ fontWeight:400, textTransform:'none' }}>  — hidden from printed SOW, click to include</span> : null}</span>
                            ) : (
                              <>
                                <span style={{ width:260, fontSize:12, fontWeight:600, color:'#555' }}>{r[0]}</span>
                                <span style={{ flex:1, fontSize:12, color: r[1] ? '#1a1a1a' : '#ccc' }}>{r[1] || '—'}</span>
                              </>
                            )}
                          </div>
                        ))}
                        {sowEditing && <button onClick={()=>setSowRows(rs=>[...rs, ['','']])} style={{ marginTop:8, padding:'4px 12px', fontSize:11, background:'#f5f5f3', border:'0.5px dashed #bbb', borderRadius:6, cursor:'pointer', color:'#555' }}>+ Add Row</button>}
                      </div>
                      )
                    })()}
                  </div>

                                    {/* ── Job Files ──────────────────────────────────────── */}
                  <div style={card}>
                    <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:12 }}>
                      <div style={{ fontWeight:500 }}>Job Files</div>
                      <div style={{ display:'flex', gap:6, alignItems:'center' }}>
                        <select value={fileCategory} onChange={e=>setFileCategory(e.target.value)} style={{ ...inp, width:130, padding:'4px 8px', fontSize:11 }}>
                          {FILE_CATEGORIES.map(cat=><option key={cat}>{cat}</option>)}
                        </select>
                        <label style={{ padding:'4px 12px', fontSize:11, background:'#3C3489', color:'#fff', borderRadius:6, cursor:fileUploading?'wait':'pointer', fontWeight:500 }}>
                          {fileUploading ? 'Uploading...' : '+ Upload'}
                          <input type="file" accept=".pdf,.doc,.docx,.xls,.xlsx,.xlsm,.png,.jpg,.jpeg,.csv,.zip,.txt,.eml,.msg,.dwg" onChange={uploadJobFile} style={{ display:'none' }} disabled={fileUploading}/>
                        </label>
                        <button onClick={async()=>{ const label = prompt('Link name (e.g. Quote From Eclipse, Plans — OneDrive):'); if(!label || !label.trim()) return; let url = prompt('Paste the link (SharePoint / OneDrive / Drive / any URL):'); if(!url || !url.trim()) return; url = url.trim(); if(!/^https?:\/\//i.test(url)) url = 'https://' + url; const links = [...(selectedJob.file_links||[]), [label.trim(), url, authProfile?.name||'', new Date().toISOString().split('T')[0]]]; const { error } = await supabase.from('jobs').update({ file_links: links }).eq('id', selectedJob.id); if (error) { alert('Could not save link: ' + error.message); return } setSelectedJob({ ...selectedJob, file_links: links }); await supabase.from('activity_log').insert({ job_id: selectedJob.id, user_name: authProfile?.name||'MDSG', action: `File link added — ${label.trim()}` }) }} style={{ padding:'4px 12px', fontSize:11, background:'#1B5EA6', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>🔗 Add Link</button>
                      </div>
                    </div>
                    {filesLoading && <div style={{ fontSize:11, color:'#888' }}>Loading...</div>}
                    {!filesLoading && jobFiles.length === 0 && <div style={{ fontSize:11, color:'#bbb', padding:'6px 0' }}>No files yet — upload drawings, contracts, quotes, change orders</div>}
{(selectedJob.file_links||[]).length > 0 && (
                      <div style={{ marginBottom:8 }}>
                        <div style={{ fontSize:10, fontWeight:700, color:'#1B5EA6', letterSpacing:0.5, marginBottom:2 }}>LINKED FILES</div>
                        {(selectedJob.file_links||[]).map((lk, i) => (
                          <div key={i} style={{ display:'flex', gap:8, alignItems:'center', padding:'3px 0', borderTop:'0.5px dotted #eee', fontSize:12 }}>
                            <a href={lk[1]} target="_blank" rel="noreferrer" style={{ color:'#1B5EA6', fontWeight:600, textDecoration:'underline', flex:1, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>🔗 {lk[0]}</a>
                            <span style={{ fontSize:10, color:'#999' }}>{lk[2]}{lk[3] ? ' · ' + fmtD(lk[3]) : ''}</span>
                            <button onClick={()=>{ navigator.clipboard?.writeText(lk[1]); alert('Link copied') }} title="Copy link" style={{ padding:'2px 8px', fontSize:10, background:'#f5f5f3', border:'0.5px solid #ddd', borderRadius:5, cursor:'pointer' }}>⧉ Copy</button>
                            <button onClick={async()=>{ if(!confirm(`Remove link "${lk[0]}"? (The file itself is untouched.)`)) return; const links = (selectedJob.file_links||[]).filter((_,j)=>j!==i); await supabase.from('jobs').update({ file_links: links }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, file_links: links }) }} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D' }}>✕</button>
                          </div>
                        ))}
                      </div>
                    )}
                    
                                        {FILE_CATEGORIES.map(cat => {
                      const catFiles = jobFiles.filter(f => f.category === cat)
                      if (!catFiles.length) return null
                      return (
                        <div key={cat} style={{ marginBottom:10 }}>
                          <div style={{ fontSize:10, color:'#888', fontWeight:600, textTransform:'uppercase', letterSpacing:0.4, marginBottom:4 }}>{cat}</div>
                          {catFiles.map(f => {
                            const parts = f.name.split('__')
                            const label = parts.length >= 3 ? parts.slice(2).join('__') : f.name
                            const sizeLabel = f.size > 0 ? (f.size > 1048576 ? (f.size/1048576).toFixed(1)+'MB' : Math.round(f.size/1024)+'KB') : ''
                            const dateLabel = f.created_at ? new Date(f.created_at).toLocaleDateString() : ''
                            const ext2 = label.split('.').pop().toLowerCase(); const icon = ext2==='pdf'?'📄':['doc','docx'].includes(ext2)?'📝':['xls','xlsx','csv'].includes(ext2)?'📊':['jpg','jpeg','png'].includes(ext2)?'🖼️':'📎'
                            return (
                              <div key={f.path} style={{ display:'flex', alignItems:'center', gap:8, padding:'5px 8px', borderRadius:6, background:'#f9f9f9', marginBottom:3 }}>
                                <span style={{ fontSize:13 }}>{icon}</span>
                                <button onClick={()=>downloadJobFile(f.path, label)} style={{ flex:1, textAlign:'left', background:'none', border:'none', cursor:'pointer', fontSize:11, color:'#3C3489', padding:0, fontWeight:500 }}>{label}</button>
                                {sizeLabel && <span style={{ fontSize:10, color:'#bbb' }}>{sizeLabel}{dateLabel ? ' · ' + dateLabel : ''}</span>}
                                <button onClick={()=>deleteJobFile(f.path)} style={{ background:'none', border:'none', cursor:'pointer', color:'#ccc', fontSize:13, lineHeight:1, padding:'0 2px' }}>✕</button>
                              </div>
                            )
                          })}
                        </div>
                      )
                    })}
                  </div>

                  <div style={card}>
                    <div style={{ display:'flex', alignItems:'center', gap:12, flexWrap:'wrap' }}>
                      <div style={{ fontWeight:500 }}><Chevron k="trk"/>ORDER TRACKING</div>
                      <div style={{ display:'flex', gap:4, alignItems:'center' }}>
                        <span style={{ fontSize:11, color:'#888' }}>Priority:</span>
                        {['low','normal','high','hot'].map(pr => (
                          <button key={pr} onClick={async()=>{ await supabase.from('jobs').update({ priority: pr }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, priority: pr }); loadJobs() }} style={{ padding:'3px 10px', fontSize:10, borderRadius:10, cursor:'pointer', textTransform:'capitalize', fontWeight:600, background:(selectedJob.priority||'normal')===pr ? ({ low:'#8a8a8a', normal:'#1B5EA6', high:'#e0a800', hot:'#A32D2D' })[pr] : '#f5f5f3', color:(selectedJob.priority||'normal')===pr ? '#fff' : '#888', border:'none' }}>{pr === 'hot' ? '🔥 hot' : pr}</button>
                        ))}
                      </div>
                      <label style={{ display:'flex', alignItems:'center', gap:4, fontSize:10, color: selectedJob.is_greenworks ? '#2D7A3A' : '#bbb', cursor:'pointer', fontWeight: selectedJob.is_greenworks ? 700 : 400 }}>
                        <input type="checkbox" checked={!!selectedJob.is_greenworks} onChange={async e=>{ const v = e.target.checked; await supabase.from('jobs').update({ is_greenworks: v }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, is_greenworks: v }); loadJobs() }} style={{ width:13, height:13 }}/>🌿 Greenworks job
                      </label>
                      <label style={{ display:'flex', alignItems:'center', gap:4, fontSize:10, color: selectedJob.is_test ? '#8B6914' : '#bbb', cursor:'pointer' }}>
                        <input type="checkbox" checked={!!selectedJob.is_test} onChange={async e=>{ const v = e.target.checked; await supabase.from('jobs').update({ is_test: v }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, is_test: v }); loadJobs() }} style={{ width:13, height:13 }}/>🧪 Test job
                      </label>
                      <div style={{ display:'flex', gap:6, alignItems:'center' }}>
                        <span style={{ fontSize:11, color:'#888' }}>Next follow-up:</span>
                        <input type="date" value={selectedJob.next_followup_date || ''} onChange={async e=>{ const v = e.target.value || null; await supabase.from('jobs').update({ next_followup_date: v }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, next_followup_date: v }); loadJobs() }} style={{ padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                      </div>
                      <div style={{ display:'flex', gap:6, alignItems:'center' }}>
                        <span style={{ fontSize:11, color:'#888' }}>Ship:</span>
                        <input type="date" value={selectedJob.ship_date || ''} onChange={async e=>{ const v = e.target.value || null; await supabase.from('jobs').update({ ship_date: v }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, ship_date: v }) }} style={{ padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                        <span style={{ fontSize:11, color:'#888' }}>Delivery:</span>
                        <input type="date" value={selectedJob.est_delivery || ''} onChange={async e=>{ const v = e.target.value || null; await supabase.from('jobs').update({ est_delivery: v }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, est_delivery: v }); loadJobs() }} style={{ padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                        <label style={{ display:'flex', alignItems:'center', gap:5, fontSize:11, color: selectedJob.notify_delivery ? '#2D7A3A' : '#888', cursor:'pointer', fontWeight: selectedJob.notify_delivery ? 600 : 400 }}>
                          <input type="checkbox" checked={!!selectedJob.notify_delivery} onChange={async e=>{ const v = e.target.checked; if (v && !selectedJob.est_delivery) { alert('Set a delivery date first'); return } if (v && !selectedJob.gc_email) { if(!confirm('No GC email on this job — notices will go to Willy only. Continue?')) return } await supabase.from('jobs').update({ notify_delivery: v }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, notify_delivery: v }); await supabase.from('activity_log').insert({ job_id: selectedJob.id, user_name: authProfile?.name || 'MDSG', action: v ? 'Auto delivery notices ON (GC + Willy, weekly + 2-day)' : 'Auto delivery notices OFF' }) }} style={{ width:14, height:14, cursor:'pointer' }}/>
                          📣 Auto-notify GC + Willy
                        </label>
                      </div>
                    </div>
                    {!isCol('trk') && (<>
                    <div style={{ marginTop:10 }}>
                      <div style={{ fontSize:11, color:'#888', fontWeight:600, marginBottom:4 }}>KEY DATES</div>
                      {(selectedJob.key_dates || []).map((kd, i) => (
                        <div key={i} style={{ display:'flex', gap:8, alignItems:'center', padding:'2px 0', fontSize:12 }}>
                          <span style={{ width:220, fontWeight:600, color:'#555' }}>{kd[0]}</span>
                          <span>{fmtD(kd[1])}</span>
                          <button onClick={async()=>{ const kds = (selectedJob.key_dates||[]).filter((_,j)=>j!==i); await supabase.from('jobs').update({ key_dates: kds }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, key_dates: kds }) }} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:12 }}>✕</button>
                        </div>
                      ))}
                      <div style={{ display:'flex', gap:6, marginTop:6 }}>
                        <input id="kd-label" placeholder="Label (e.g. Samples due, Walk-through)" style={{ flex:1, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                        <input id="kd-date" type="date" style={{ padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                        <button onClick={async()=>{ const l = document.getElementById('kd-label'); const d = document.getElementById('kd-date'); if(!l.value.trim()) return; const kds = [...(selectedJob.key_dates||[]), [l.value.trim(), d.value || '']]; await supabase.from('jobs').update({ key_dates: kds }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, key_dates: kds }); l.value=''; d.value='' }} style={{ padding:'4px 12px', fontSize:11, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>+ Add</button>
                      </div>
                    </div>
                  </>)}
                    
                    {!isCol('trk') && (<div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
                    <div style={{ display:'flex', alignItems:'center', gap:8, marginTop:10 }}><span style={{ fontSize:10, fontWeight:700, color:'#3C3489', letterSpacing:0.5 }}>SHIPMENTS</span></div>
                      <button onClick={() => setShowShipmentForm(true)} style={{ fontSize: 11, padding: '4px 12px', background: '#3C3489', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer' }}>+ Add Load</button>
                    </div>
                    {true && (<>
                    {showShipmentForm && (
                      <div style={{ background: '#f5f5f3', borderRadius: 8, padding: 14, marginBottom: 14 }}>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 8 }}>
                          <div><label style={lbl}>Load #</label><input type="number" min="1" value={newShipment.load_number} onChange={e => setNewShipment(p => ({ ...p, load_number: Number(e.target.value) }))} style={inp} /></div>
                          <div><label style={lbl}>Total Loads</label><input type="number" min="1" value={newShipment.total_loads} onChange={e => setNewShipment(p => ({ ...p, total_loads: Number(e.target.value) }))} style={inp} /></div>
                        </div>
                        <div style={{ marginBottom: 8 }}><label style={lbl}>Carrier</label><select value={newShipment.carrier} onChange={e => setNewShipment(p => ({ ...p, carrier: e.target.value }))} style={inp}>{CARRIERS.map(c => <option key={c}>{c}</option>)}</select></div>
                        <div style={{ marginBottom: 8 }}><label style={lbl}>Tracking Number</label><input value={newShipment.tracking_number} onChange={e => setNewShipment(p => ({ ...p, tracking_number: e.target.value }))} style={inp} /></div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 8 }}>
                          <div><label style={lbl}>Expected Delivery</label><input type="date" value={newShipment.scheduled_date} onChange={e => setNewShipment(p => ({ ...p, scheduled_date: e.target.value }))} style={inp} /></div>
                          <div><label style={lbl}>Cabinets in Load</label><input type="number" value={newShipment.cabinet_count} onChange={e => setNewShipment(p => ({ ...p, cabinet_count: e.target.value }))} style={inp} /></div>
                        </div>
                        <div style={{ marginBottom: 8 }}><label style={lbl}>Floors / Units Covered</label><input value={newShipment.floors_covered} onChange={e => setNewShipment(p => ({ ...p, floors_covered: e.target.value }))} style={inp} /></div>
                        <div style={{ marginBottom: 8 }}><label style={lbl}>Site Contact</label><input value={newShipment.delivery_contact} onChange={e => setNewShipment(p => ({ ...p, delivery_contact: e.target.value }))} style={inp} /></div>
                        <div style={{ marginBottom: 12 }}><label style={lbl}>Notes</label><input value={newShipment.notes} onChange={e => setNewShipment(p => ({ ...p, notes: e.target.value }))} style={inp} /></div>
                        <div style={{ display: 'flex', gap: 8 }}>
                          <button onClick={createShipment} disabled={savingShipment} style={{ flex: 1, padding: '7px', background: '#3C3489', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12 }}>{savingShipment ? 'Saving...' : 'Add Shipment'}</button>
                          <button onClick={() => { setShowShipmentForm(false); setNewShipment(emptyShipment) }} style={{ flex: 1, padding: '7px', background: '#f5f5f3', border: '0.5px solid #ccc', borderRadius: 6, cursor: 'pointer', fontSize: 12 }}>Cancel</button>
                        </div>
                      </div>
                    )}
                    {shipments.length === 0 && !showShipmentForm && <div style={{ color: '#888', fontSize: 12 }}>No shipments yet</div>}
                    {shipments.map(s => (
                      <div key={s.id} style={{ border: '0.5px solid #e5e5e0', borderRadius: 8, padding: 12, marginBottom: 10, background: s.status === 'Delayed' ? '#FFF8F0' : '#fff' }}>
                        {editingShipment?.id === s.id ? (
                          <div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 8 }}>
                              <div><label style={lbl}>Tracking #</label><input value={editingShipment.tracking_number || ''} onChange={e => setEditingShipment(p => ({ ...p, tracking_number: e.target.value }))} style={inp} /></div>
                              <div><label style={lbl}>Expected Date</label><input type="date" value={editingShipment.scheduled_date || ''} onChange={e => setEditingShipment(p => ({ ...p, scheduled_date: e.target.value }))} style={inp} /></div>
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 8 }}>
                              <div><label style={lbl}>Floors / Units</label><input value={editingShipment.floors_covered || ''} onChange={e => setEditingShipment(p => ({ ...p, floors_covered: e.target.value }))} style={inp} /></div>
                              <div><label style={lbl}>Cabinets</label><input type="number" value={editingShipment.cabinet_count || ''} onChange={e => setEditingShipment(p => ({ ...p, cabinet_count: e.target.value }))} style={inp} /></div>
                            </div>
                            <div style={{ marginBottom: 10 }}><label style={lbl}>Notes</label><input value={editingShipment.notes || ''} onChange={e => setEditingShipment(p => ({ ...p, notes: e.target.value }))} style={inp} /></div>
                            <div style={{ display: 'flex', gap: 6 }}>
                              <button onClick={saveShipmentEdit} disabled={savingShipment} style={{ flex: 1, padding: '6px', background: '#3C3489', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 11 }}>Save</button>
                              <button onClick={() => setEditingShipment(null)} style={{ flex: 1, padding: '6px', background: '#f5f5f3', border: '0.5px solid #ccc', borderRadius: 6, cursor: 'pointer', fontSize: 11 }}>Cancel</button>
                            </div>
                          </div>
                        ) : (
                          <div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 8 }}>
                              <div>
                                <div style={{ fontWeight: 500, fontSize: 13 }}>Load {s.load_number} of {s.total_loads}</div>
                                <div style={{ fontSize: 11, color: '#888', marginTop: 2 }}>{s.carrier}{s.tracking_number ? ` · ${s.tracking_number}` : ''}</div>
                              </div>
                              <ShipmentBadge status={s.status} />
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, fontSize: 12, marginBottom: 10 }}>
                              {s.scheduled_date && <div><span style={{ color: '#888' }}>Expected: </span>{s.scheduled_date}</div>}
                              {s.cabinet_count && <div><span style={{ color: '#888' }}>Cabinets: </span>{Number(s.cabinet_count).toLocaleString()}</div>}
                              {s.floors_covered && <div style={{ gridColumn: '1/-1' }}><span style={{ color: '#888' }}>Floors/Units: </span>{s.floors_covered}</div>}
                              {s.notes && <div style={{ gridColumn: '1/-1', color: '#888', fontStyle: 'italic' }}>{s.notes}</div>}
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <StatusButtons shipment={s} />
                              <div style={{ display: 'flex', gap: 6 }}>
                                <button onClick={() => setEditingShipment({ ...s })} style={{ fontSize: 10, padding: '3px 8px', background: '#f5f5f3', border: '0.5px solid #ccc', borderRadius: 6, cursor: 'pointer' }}>Edit</button>
                                <button onClick={() => deleteShipment(s.id)} style={{ fontSize: 10, padding: '3px 8px', background: '#FCEBEB', color: '#A32D2D', border: 'none', borderRadius: 6, cursor: 'pointer' }}>Remove</button>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </>)}
                    </div>)}
                  </div>

                                    {['Awarded','Shop Drawings','Ordered','Delivered','Closeout'].includes(selectedJob.stage) && (
                  <div style={card}>
                    <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:10 }}>
                      <div style={{ fontWeight: 500 }}><Chevron k="pa"/>Post-Award Checklist{paRows && <span style={{ fontSize:11, color:'#888', fontWeight:400, marginLeft:8 }}>{paRows.filter(r=>r[2]).length}/{paRows.length} done</span>}</div>
                      <div style={{ display:'flex', gap:6 }}>
                        {!paRows && <button onClick={()=>{ const t = PA_TEMPLATE.map(r=>[r[0],r[1],false,null]); setPaRows(t); savePa(t) }} style={{ padding:'4px 12px', fontSize:11, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>+ Start Checklist</button>}
                        {paRows && !paEditing && <button onClick={()=>setPaEditing(true)} style={{ padding:'4px 12px', fontSize:11, background:'#f5f5f3', border:'0.5px solid #ddd', borderRadius:6, cursor:'pointer' }}>✎ Edit Tasks</button>}
                        {paEditing && <button onClick={()=>savePa(paRows.filter(r=>r[1].trim()))} disabled={paSaving} style={{ padding:'4px 12px', fontSize:11, background:'#2D7A3A', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>{paSaving?'Saving...':'✓ Done Editing'}</button>}
                      </div>
                    </div>
                    {!isCol('pa') && paRows && (() => {
                      let lastPhase = null
                      return paRows.map((r, i) => {
                        const showPhase = r[0] !== lastPhase; lastPhase = r[0]
                        return (
                          <div key={i}>
                            {showPhase && <div style={{ fontSize:10, fontWeight:700, color:'#3C3489', letterSpacing:0.5, margin:'8px 0 2px' }}>{r[0]}</div>}
                            <div style={{ display:'flex', gap:8, alignItems:'center', padding:'2px 0' }}>
                              {paEditing ? (
                                <>
                                  <input value={r[0]} onChange={e=>setPaRows(rs=>rs.map((x,j)=>j===i?[e.target.value.toUpperCase(),x[1],x[2],x[3]]:x))} style={{ width:120, padding:'2px 6px', border:'0.5px solid #ccc', borderRadius:4, fontSize:11 }}/>
                                  <input value={r[1]} onChange={e=>setPaRows(rs=>rs.map((x,j)=>j===i?[x[0],e.target.value,x[2],x[3]]:x))} style={{ flex:1, padding:'2px 6px', border:'0.5px solid #ccc', borderRadius:4, fontSize:12 }}/>
                                  <button onClick={()=>setPaRows(rs=>rs.filter((_,j)=>j!==i))} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D' }}>✕</button>
                                </>
                              ) : (
                                <>
                                  <input type="checkbox" checked={!!r[2]} onChange={()=>togglePaTask(i)} style={{ width:15, height:15, cursor:'pointer' }}/>
                                  <span style={{ flex:1, fontSize:12, color: r[2] ? '#999' : '#1a1a1a', textDecoration: r[2] ? 'line-through' : 'none' }}>{r[1]}</span>
                                  {r[3] && <span style={{ fontSize:10, color:'#aaa' }}>{r[3]}</span>}
                                </>
                              )}
                            </div>
                          </div>
                        )
                      })
                    })()}
                    {!isCol('pa') && paEditing && <button onClick={()=>setPaRows(rs=>[...rs, ['PHASE','',false,null]])} style={{ marginTop:8, padding:'4px 12px', fontSize:11, background:'#f5f5f3', border:'0.5px dashed #bbb', borderRadius:6, cursor:'pointer', color:'#555' }}>+ Add Task</button>}
                  </div>
                  )}

                                    {['Awarded','Shop Drawings','Ordered','Delivered','Closeout'].includes(selectedJob.stage) && (
                  <div style={card}>
                    {(() => {
                      const inv = selectedJob.invoices || []
                      const cos = selectedJob.change_orders || []
                      const contract = effVal(selectedJob)
                      const coApproved = cos.filter(c => c[3] === 'approved').reduce((s, c) => s + (Number(c[2]) || 0), 0)
                      const revised = contract + coApproved
                      const __today = new Date().toISOString().split('T')[0]
                      const billed = inv.filter(i => !i[1] || i[1] <= __today).reduce((s, i) => s + (Number(i[2]) || 0), 0)
                      const paid = inv.filter(i => i[3] === 'paid' && (!i[1] || i[1] <= __today)).reduce((s, i) => s + (Number(i[2]) || 0), 0)
                      const saveFin = async (patch) => { await supabase.from('jobs').update(patch).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, ...patch }) }
                      return (
                        <div>
                          <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:8 }}>
                            <div style={{ fontWeight:500 }}><Chevron k="fin"/>Billing & Change Orders</div>
                            <span style={{ fontSize:11, color:'#888' }}>Contract {fmt(contract)}{coApproved > 0 ? ` + COs ${fmt(coApproved)} = ${fmt(revised)}` : ''} · Billed {fmt(billed)} · Paid {fmt(paid)}{billed - paid > 0 ? ` · AR ${fmt(billed - paid)}` : ''}</span>
                          </div>
                          {!isCol('fin') && (<>
                          <label style={{ display:'flex', alignItems:'center', gap:6, fontSize:11, color:'#555', marginBottom:6, cursor:'pointer' }}>
                            <input type="checkbox" checked={!!selectedJob.verbal_award} onChange={e=>saveFin({ verbal_award: e.target.checked })} style={{ width:13, height:13 }}/>
                            Verbal award — include this job in the cash forecast before the stage flips to Awarded
                          </label>
                          <div style={{ fontSize:10, fontWeight:700, color:'#3C3489', letterSpacing:0.5, margin:'6px 0 2px' }}>INVOICES / PAY APPS (AR) <span style={{ fontWeight:400, color:'#999', letterSpacing:0 }}>— COST is what the job cost you for that billing; GM computes per invoice</span></div>
                          {inv.map((r, i) => {
                            const gmI = Number(r[2]) > 0 && Number(r[6]) > 0 ? (1 - Number(r[6]) / Number(r[2])) * 100 : null
                            return (
                            <div key={i} style={{ display:'flex', gap:8, alignItems:'center', padding:'2px 0', fontSize:12 }}>
                              <span style={{ width:90, fontWeight:600 }}>{r[0]}</span>
                              <span style={{ width:66, color:'#888' }}>{fmtD(r[1])}</span>
                              <span style={{ width:86, fontSize:11, color: r[3]!=='paid' && r[4] && r[4] < todayISO ? '#A32D2D' : '#999', fontWeight: r[3]!=='paid' && r[4] && r[4] < todayISO ? 700 : 400 }}>{r[4] ? 'due ' + fmtD(r[4]) : ''}</span>
                              <span style={{ width:86, fontWeight:600 }}>{fmt(Number(r[2])||0)}</span>
                              <input type="number" placeholder="cost $" defaultValue={r[6] ?? ''} onBlur={e=>{ const val = e.target.value === '' ? '' : Number(e.target.value); if (val !== (r[6] ?? '')) saveFin({ invoices: inv.map((x,j)=> j===i ? [x[0],x[1],x[2],x[3],x[4]||'',x[5]||'',val] : x) }) }} style={{ width:84, padding:'3px 6px', border:'0.5px solid #ddd', borderRadius:5, fontSize:11, textAlign:'right' }}/>
                              <span style={{ width:66, fontSize:10, fontWeight:600, color: gmI !== null ? (gmI < 15 ? '#A32D2D' : '#2D7A3A') : '#ccc' }}>{gmI !== null ? 'GM ' + gmI.toFixed(1) + '%' : ''}</span>
                              <button onClick={()=>{ const nv = inv.map((x,j)=> j===i ? [x[0],x[1],x[2], x[3]==='paid'?'unpaid':'paid', x[4]||'', x[3]==='paid' ? '' : new Date().toISOString().split('T')[0], x[6] ?? ''] : x); saveFin({ invoices: nv }) }} style={{ padding:'2px 10px', fontSize:10, borderRadius:10, border:'none', cursor:'pointer', fontWeight:600, background: r[3]==='paid' ? '#2D7A3A' : '#f0d9a8', color: r[3]==='paid' ? '#fff' : '#7a5c00' }}>{r[3]==='paid' ? '✓ PAID' : 'UNPAID'}</button>
                              {r[3]==='paid' && r[5] ? <span style={{ fontSize:10, color:'#2D7A3A' }}>{fmtD(r[5])}</span> : null}
                              <button onClick={()=>{ if(!confirm('Remove invoice?')) return; saveFin({ invoices: inv.filter((_,j)=>j!==i) }) }} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D' }}>✕</button>
                            </div>
                          )})}
                          {(() => { const tA = inv.reduce((s,r)=>s+(Number(r[2])||0),0), tC = inv.reduce((s,r)=>s+(Number(r[6])||0),0); if (!(tA > 0)) return null; return (
                            <div style={{ fontSize:11, color:'#555', margin:'2px 0 4px' }}>Job invoiced: <b>{fmt(tA)}</b>{tC > 0 ? <> · cost <b>{fmt(tC)}</b> · <span style={{ color:(1-tC/tA)*100 < 15 ? '#A32D2D' : '#2D7A3A', fontWeight:700 }}>GM {((1-tC/tA)*100).toFixed(1)}%</span></> : ' · no costs entered yet'}</div>
                          )})()}
                          <div style={{ display:'flex', gap:6, margin:'4px 0 10px', flexWrap:'wrap' }}>
                            <input id="inv-num" placeholder="Inv/App #" style={{ width:90, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                            <input id="inv-date" type="date" title="Invoice date" style={{ padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                            <input id="inv-amt" type="number" placeholder="billed $" style={{ width:90, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                            <input id="inv-cost" type="number" placeholder="cost $" style={{ width:84, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                            <input id="inv-due" type="date" title="Due date (blank = net 30)" style={{ padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                            <button onClick={()=>{ const n = document.getElementById('inv-num'), d = document.getElementById('inv-date'), a = document.getElementById('inv-amt'), c = document.getElementById('inv-cost'), du = document.getElementById('inv-due'); if(!n.value.trim() || !(Number(a.value)>0)) return; const sent = d.value || new Date().toISOString().split('T')[0]; const due = du.value || new Date(new Date(sent).getTime()+30*86400000).toISOString().split('T')[0]; saveFin({ invoices: [...inv, [n.value.trim(), sent, Number(a.value), 'unpaid', due, '', c.value === '' ? '' : Number(c.value)]] }); n.value=''; d.value=''; a.value=''; c.value=''; du.value='' }} style={{ padding:'4px 12px', fontSize:11, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>+ Invoice</button>
                          </div>
                          <div style={{ fontSize:10, fontWeight:700, color:'#3C3489', letterSpacing:0.5, margin:'6px 0 2px' }}>PAYABLES (AP) <span style={{ fontWeight:400, color:'#999', letterSpacing:0 }}>— what MDSG owes on this job (manufacturer, fabricator, installer)</span></div>
                          {(selectedJob.payables || []).map((p2, i) => (
                            <div key={i} style={{ display:'flex', gap:8, alignItems:'center', padding:'2px 0', fontSize:12 }}>
                              <span style={{ width:160, fontWeight:600 }}>{p2.vendor}</span>
                              <span style={{ width:86, fontSize:11, color: !p2.paid && p2.due && p2.due < todayISO ? '#A32D2D' : '#999', fontWeight: !p2.paid && p2.due && p2.due < todayISO ? 700 : 400 }}>{p2.due ? 'due ' + fmtD(p2.due) : ''}</span>
                              <span style={{ width:86, fontWeight:600 }}>{fmt(Number(p2.amount)||0)}</span>
                              <button onClick={()=>saveFin({ payables: (selectedJob.payables || []).map((x,j)=> j===i ? { ...x, paid: !x.paid, paidDate: x.paid ? '' : new Date().toISOString().split('T')[0] } : x) })} style={{ padding:'2px 10px', fontSize:10, borderRadius:10, border:'none', cursor:'pointer', fontWeight:600, background: p2.paid ? '#2D7A3A' : '#f0d9a8', color: p2.paid ? '#fff' : '#7a5c00' }}>{p2.paid ? '✓ PAID' : 'OWED'}</button>
                              {p2.paid && p2.paidDate ? <span style={{ fontSize:10, color:'#2D7A3A' }}>{fmtD(p2.paidDate)}</span> : null}
                              <button onClick={()=>{ if(!confirm('Remove payable?')) return; saveFin({ payables: (selectedJob.payables || []).filter((_,j)=>j!==i) }) }} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D' }}>✕</button>
                            </div>
                          ))}
                          <div style={{ display:'flex', gap:6, margin:'4px 0 10px', flexWrap:'wrap' }}>
                            <input id="ap-vendor" placeholder="Vendor (Leedo, fabricator…)" style={{ width:170, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                            <input id="ap-amt" type="number" placeholder="$" style={{ width:90, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                            <input id="ap-due" type="date" title="Due date" style={{ padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                            <button onClick={()=>{ const v2 = document.getElementById('ap-vendor'), a2 = document.getElementById('ap-amt'), d2 = document.getElementById('ap-due'); if(!v2.value.trim() || !(Number(a2.value)>0)) return; saveFin({ payables: [...(selectedJob.payables || []), { vendor: v2.value.trim(), amount: Number(a2.value), due: d2.value || '', paid: false, paidDate: '' }] }); v2.value=''; a2.value=''; d2.value='' }} style={{ padding:'4px 12px', fontSize:11, background:'#8B6914', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>+ Payable</button>
                          </div>
                          <div style={{ fontSize:10, fontWeight:700, color:'#3C3489', letterSpacing:0.5, margin:'6px 0 2px' }}>CHANGE ORDERS</div>
                          {cos.map((r, i) => (
                            <div key={i} style={{ display:'flex', gap:8, alignItems:'center', padding:'2px 0', fontSize:12 }}>
                              <span style={{ width:60, fontWeight:600 }}>{r[0]}</span>
                              <span style={{ flex:1, color:'#555' }}>{r[1]}</span>
                              <span style={{ width:90, fontWeight:600 }}>{fmt(Number(r[2])||0)}</span>
                              <button onClick={()=>{ const nv = cos.map((x,j)=> j===i ? [x[0],x[1],x[2], x[3]==='approved'?'pending':'approved', x[4]] : x); saveFin({ change_orders: nv }) }} style={{ padding:'2px 10px', fontSize:10, borderRadius:10, border:'none', cursor:'pointer', fontWeight:600, background: r[3]==='approved' ? '#2D7A3A' : '#f0d9a8', color: r[3]==='approved' ? '#fff' : '#7a5c00' }}>{r[3]==='approved' ? '✓ APPROVED' : 'PENDING'}</button>
                              <button onClick={()=>{ if(!confirm('Remove change order?')) return; saveFin({ change_orders: cos.filter((_,j)=>j!==i) }) }} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D' }}>✕</button>
                            </div>
                          ))}
                          <div style={{ display:'flex', gap:6, marginTop:4 }}>
                            <input id="co-num" placeholder="CO #" style={{ width:60, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                            <input id="co-desc" placeholder="Description" style={{ flex:1, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                            <input id="co-amt" type="number" placeholder="$ (± ok)" style={{ width:100, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11 }}/>
                            <button onClick={()=>{ const n = document.getElementById('co-num'), ds = document.getElementById('co-desc'), a = document.getElementById('co-amt'); if(!n.value.trim() || !a.value) return; saveFin({ change_orders: [...cos, [n.value.trim(), ds.value.trim(), Number(a.value), 'pending', new Date().toISOString().split('T')[0]]] }); n.value=''; ds.value=''; a.value='' }} style={{ padding:'4px 12px', fontSize:11, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>+ CO</button>
                          </div>
                          </>)}
                        </div>
                      )
                    })()}
                  </div>
                  )}

                                    {['Ordered','Delivered','Closeout'].includes(selectedJob.stage) && (
                  <div style={card}>
                    <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:10 }}>
                      <div style={{ fontWeight:500 }}><Chevron k="punch"/>Punch List{Array.isArray(selectedJob.punch_list) && selectedJob.punch_list.length > 0 && <span style={{ fontSize:11, color:'#888', fontWeight:400, marginLeft:8 }}>{selectedJob.punch_list.filter(i=>i[1]).length}/{selectedJob.punch_list.length} done</span>}</div>
                      <button onClick={async()=>{
                        let tok = selectedJob.share_token
                        if (!tok) {
                          tok = (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g,'')
                          await supabase.from('jobs').update({ share_token: tok }).eq('id', selectedJob.id)
                          setSelectedJob({ ...selectedJob, share_token: tok })
                        }
                        const url = window.location.origin + '/punch/' + tok
                        try { await navigator.clipboard.writeText(url); alert('Share link copied!\n\n' + url + '\n\nAnyone with this link can view and check off punch items for this job — send it to Willy or the GC super.') } catch { prompt('Copy this link:', url) }
                      }} style={{ marginLeft:'auto', padding:'4px 12px', fontSize:11, background:'#1B5EA6', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>🔗 Share Link</button>
                    </div>
                    {!isCol('punch') && (
                      <div>
                        {(selectedJob.punch_list || []).map((it, i) => (
                          <div key={i} style={{ display:'flex', gap:8, alignItems:'center', padding:'3px 0', fontSize:12 }}>
                            <input type="checkbox" checked={!!it[1]} onChange={async()=>{ const items = (selectedJob.punch_list||[]).map((x,j)=> j===i ? [x[0], !x[1], !x[1] ? new Date().toISOString().split('T')[0] : null, !x[1] ? (authProfile?.name||'') : ''] : x); await supabase.from('jobs').update({ punch_list: items }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, punch_list: items }) }} style={{ width:15, height:15, cursor:'pointer' }}/>
                            <span style={{ flex:1, textDecoration: it[1] ? 'line-through' : 'none', color: it[1] ? '#999' : '#1a1a1a' }}>{it[0]}</span>
                            {it[2] && <span style={{ fontSize:10, color:'#aaa' }}>{it[3] ? it[3] + ' · ' : ''}{it[2]}</span>}
                            <button onClick={async()=>{ const items = (selectedJob.punch_list||[]).filter((_,j)=>j!==i); await supabase.from('jobs').update({ punch_list: items }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, punch_list: items }) }} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D' }}>✕</button>
                          </div>
                        ))}
                        <div style={{ display:'flex', gap:6, marginTop:8 }}>
                          <input id="punch-new" placeholder="Add punch item…" style={{ flex:1, padding:'5px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12 }}/>
                          <button onClick={async()=>{ const el = document.getElementById('punch-new'); if(!el.value.trim()) return; const items = [...(selectedJob.punch_list||[]), [el.value.trim(), false, null, '']]; await supabase.from('jobs').update({ punch_list: items }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, punch_list: items }); el.value='' }} style={{ padding:'5px 14px', fontSize:11, background:'#3C3489', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>+ Add</button>
                        </div>
                      </div>
                    )}
                  </div>
                  )}

                                    {/* ── Countertop Proposal Configuration ─────────────────────── */}
                  {!isOutsideSales && (
<div style={{ ...card, borderColor: '#2D7A3A', marginBottom: 16 }}>
                    <div style={{ fontWeight: 500, fontSize: 14, marginBottom: 14 }}><Chevron k="ctp"/>Generate Countertop Proposal</div>
                    {!isCol('ctp') && (<>
                    <div style={{ margin:'0 0 14px', padding:'10px 12px', background:'#fbf9f4', border:'0.5px solid #e5ddc8', borderRadius:8 }}>
                      <label style={{ padding:'5px 12px', fontSize:11, background:'#8B6914', color:'#fff', borderRadius:6, cursor:'pointer', fontWeight:500 }}>
                        {ctQuoteUploading ? 'Parsing…' : '⬆ Upload CT Quote (Excel or PDF)'}
                        <input type="file" accept=".xlsx,.xls,.pdf" onChange={handleCtQuoteUpload} style={{ display:'none' }} disabled={ctQuoteUploading}/>
                      </label>
                      {ctQuoteResult?.summary && (
                        <div style={{ marginTop:10, fontSize:12 }}>
                          <div style={{ fontWeight:600, color:'#3B6D11' }}>✓ Parsed{ctQuoteResult.fabricator ? ' — ' + ctQuoteResult.fabricator : ''}{ctQuoteResult.summary.unitTypeCount > 0 ? ` — ${ctQuoteResult.summary.unitTypeCount} unit types · ${ctQuoteResult.summary.totalSets.toLocaleString()} sets` : ''}{ctQuoteResult.summary.totalSqft > 0 ? ` · ${ctQuoteResult.summary.totalSqft.toLocaleString()} sqft` : ''}{ctQuoteResult.summary.isOptions ? ` · ${ctQuoteResult.summary.materials.length} material OPTIONS` : ''}</div>
                          {ctQuoteResult.summary.materials.map(m2 => (
                            <div key={m2.code} style={{ display:'flex', alignItems:'center', gap:8, fontSize:11, color:'#555', paddingTop:3 }}>
                              <span style={{ flex:1 }}>{m2.code}: {m2.items} items · ${m2.total.toLocaleString()}{m2.sqft ? ` · ${m2.sqft.toLocaleString()} sqft` : ''}</span>
                              <button onClick={()=>setCtGross(String(m2.total))} style={{ padding:'2px 10px', fontSize:10, background: String(ctGross)===String(m2.total) ? '#2D7A3A' : '#fff', color: String(ctGross)===String(m2.total) ? '#fff' : '#2D7A3A', border:'0.5px solid #2D7A3A', borderRadius:5, cursor:'pointer' }}>{String(ctGross)===String(m2.total) ? '✓ Using' : 'Use for pricing'}</button>
                            </div>
                          ))}
                          {!ctQuoteResult.summary.isOptions && <div style={{ fontWeight:600, marginTop:4 }}>Grand total: ${ctQuoteResult.summary.grandTotal.toLocaleString()}</div>}
                          {ctQuoteResult.summary.isOptions && <div style={{ fontSize:11, color:'#8B6914', marginTop:4 }}>Options are alternatives — pick one above for pricing (not summed)</div>}
                          {ctQuoteResult.recorded ? <div style={{ color:'#2D7A3A', marginTop:2 }}>✓ Saved to quote history</div> : <div style={{ color:'#A32D2D', marginTop:2 }}>⚠ Quote history NOT saved</div>}
                        </div>
                      )}
                      {ctQuoteResult?.error && <div style={{ marginTop:8, fontSize:12, color:'#A32D2D' }}>✗ {ctQuoteResult.error}</div>}
                    </div>
                    <div style={{ marginBottom: 12 }}>
                      <label style={lbl}>Sender</label>
                      <div style={{ marginBottom: 10 }}>
                        <label style={{ fontSize: 11, color: '#555', display: 'block', marginBottom: 3 }}>PROPOSAL #</label>
                        <input value={ctPropNum} onChange={e => setCtPropNum(e.target.value)} placeholder="e.g. 2026-041-CT" style={{ width: 160, padding: '7px 10px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 13 }}/>
                      </div>
                      <select value={ctSender} onChange={e=>setCtSender(e.target.value)} style={{ ...inp, width: 180, marginBottom: 12 }}>
                        <option value="Cole">Cole Isetts — Sales Representative</option>
                        <option value="Pam">Pamela Isetts — President</option>
                        <option value="Blake">Blake Isetts — Project Manager</option>
                        <option value="Vicki">Vicki</option>
                        <option value="Tabetha">Tabetha</option>
                        <option value="MDSG">MDSG Team</option>
                        <option value="Greenworks">Greenworks Team</option>
                      </select>
{/* ══ COUNTERTOP PRICING SUMMARY (manual) ══════════ */}
                      <div style={{ border:'0.5px solid #ddd', borderRadius:10, padding:12, marginBottom:12 }}>
                        <div style={{ fontSize:12, fontWeight:700, color:'#8B6914', marginBottom:4 }}>COUNTERTOP PRICING SUMMARY</div>
                        <div style={{ fontSize:10.5, color:'#888', marginBottom:8 }}>Fill this out by hand — it's the countertop side of the job's value. Saves when you leave a box. If the worksheet below is empty, Sell to GC prints as the CT proposal total.</div>
                        <div style={{ display:'flex', gap:10, flexWrap:'wrap', alignItems:'flex-end' }}>
                          {[['Cost','cost'],['Freight','freight'],['Installation','install'],['Other','other'],['Sell to GC','bid']].map(([label, k]) => (
                            <div key={k}><label style={{ fontSize:10, color: k==='bid' ? '#3C3489' : '#888', fontWeight:600, display:'block', marginBottom:2 }}>{label}</label>
                              <input type="number" step="0.01" value={ctPs[k]} onChange={e=>setCtPs(f => ({ ...f, [k]: e.target.value }))} onBlur={()=>saveCtPs(ctPs)} placeholder="—" style={{ width: k==='bid' ? 130 : 105, padding:'5px 8px', border: k==='bid' ? '1px solid #3C3489' : '0.5px solid #ccc', borderRadius:6, fontSize:12, fontWeight: k==='bid' ? 700 : 400, textAlign:'right' }}/></div>
                          ))}
                          {(() => { const tc = (Number(ctPs.cost)||0)+(Number(ctPs.freight)||0)+(Number(ctPs.install)||0)+(Number(ctPs.other)||0); const b2 = Number(ctPs.bid)||0; if (!(tc > 0) && !(b2 > 0)) return null; const gm = b2 > 0 && tc > 0 ? (1 - tc/b2)*100 : null; return <span style={{ fontSize:11, color:'#555', paddingBottom:7 }}>cost {fmt(tc)}{gm !== null ? <> · <b style={{ color: gm < 15 ? '#A32D2D' : '#2D7A3A' }}>GM {gm.toFixed(1)}%</b></> : ''}</span> })()}
                        </div>
                      </div>
{/* ══ CT MASTER WORKSHEET ══════════════════════════ */}
                      <div style={{ border:'1px solid #e4d7b0', borderRadius:10, padding:12, marginBottom:12, background:'#fffdf6' }}>
                        <div style={{ display:'flex', alignItems:'center', gap:8, marginBottom:10, flexWrap:'wrap' }}>
                          <span style={{ fontSize:12, fontWeight:700, color:'#8B6914' }}>COUNTERTOP COST WORKSHEET</span>
                          {['local','import','other'].map(tb => (
                            <button key={tb} onClick={()=>setCtTab(tb)} style={{ padding:'4px 16px', fontSize:11, fontWeight:700, borderRadius:6, cursor:'pointer', border:'0.5px solid ' + (ctTab===tb ? '#8B6914' : '#ddd'), background: ctTab===tb ? '#8B6914' : '#fff', color: ctTab===tb ? '#fff' : '#555' }}>{tb==='local' ? 'LOCAL FABRICATOR' : tb==='import' ? 'IMPORT' : 'OTHER'}</button>
                          ))}
                        </div>
                        {(() => {
                          const v = ctMaster[ctTab] || { rows: [] }
                          const setT = (k) => (e) => setCtMaster(mc => ({ ...mc, [ctTab]: { ...mc[ctTab], [k]: e.target.value } }))
                          const setRow = (i, k, val) => setCtMaster(mc => { const t = mc[ctTab] || { rows: [] }; return { ...mc, [ctTab]: { ...t, rows: (t.rows || []).map((r, j) => j === i ? { ...r, [k]: val } : r) } } })
                          const C = calcCtClient(v)
                          const inC = { width:110, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12, textAlign:'right' }
                          const lblC = { fontSize:10, color:'#888', fontWeight:600, display:'block', marginBottom:2 }
                          return (<>
                            <div style={{ display:'flex', gap:10, alignItems:'flex-end', marginBottom:8, flexWrap:'wrap' }}>
                              {ctTab === 'other' && <div><label style={lblC}>Block Title</label><input value={v.blockTitle || ''} placeholder="ALTERNATE OPTION" onChange={setT('blockTitle')} style={{ ...inC, width:150, textAlign:'left' }}/></div>}
                              <div><label style={lblC}>Material Spec (this option)</label><input value={v.materialSpec || ''} placeholder="e.g. 3CM QUARTZ" onChange={setT('materialSpec')} style={{ ...inC, width:160, textAlign:'left' }}/></div>
                              <div><label style={lblC}>Color (this option)</label><input value={v.color || ''} placeholder="e.g. Carrara Roma" onChange={setT('color')} style={{ ...inC, width:140, textAlign:'left' }}/></div>
                              <div><label style={lblC}>Sales Tax %</label><input type="number" step="0.01" min="0" value={v.taxRate ?? 0} onChange={setT('taxRate')} style={{ ...inC, width:70 }}/></div>
                            </div>
                            <div style={{ display:'flex', gap:8, fontSize:9.5, fontWeight:700, color:'#8B6914', marginBottom:3 }}>
                              <span style={{ flex:1 }}>LINE (name it whatever the quote says)</span>
                              <span style={{ width:110, textAlign:'right' }}>COST $ (lump)</span>
                              <span style={{ width:110, textAlign:'right' }}>SELL $ (lump)</span>
                              <span style={{ width:92 }}></span>
                            </div>
                            {(v.rows || []).map((r, i) => {
                              const gm = Number(r.sell) > 0 && Number(r.cost) > 0 ? (1 - Number(r.cost) / Number(r.sell)) * 100 : null
                              return (
                                <div key={i} style={{ display:'flex', gap:8, alignItems:'center', marginBottom:4 }}>
                                  <input value={r.label} placeholder="e.g. Material — 3CM Quartz" onChange={e=>setRow(i, 'label', e.target.value)} style={{ flex:1, padding:'4px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12, fontWeight:600 }}/>
                                  <input type="number" step="0.01" min="0" value={r.cost} placeholder="fabricator $" onChange={e=>setRow(i, 'cost', e.target.value)} style={inC}/>
                                  <input type="number" step="0.01" min="0" value={r.sell} placeholder="our price $" onChange={e=>setRow(i, 'sell', e.target.value)} style={inC}/>
                                  <span style={{ width:66, fontSize:10, color: gm !== null && gm < 15 ? '#A32D2D' : '#2D7A3A', fontWeight:600 }}>{gm !== null ? 'GM ' + gm.toFixed(1) + '%' : ''}</span>
                                  <button onClick={()=>setCtMaster(mc => ({ ...mc, [ctTab]: { ...mc[ctTab], rows: mc[ctTab].rows.filter((_, j) => j !== i) } }))} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:13, width:18 }}>✕</button>
                                </div>
                              )
                            })}
                            <button onClick={()=>setCtMaster(mc => ({ ...mc, [ctTab]: { ...mc[ctTab], rows: [...(mc[ctTab].rows || []), { label:'', cost:'', sell:'' }] } }))} style={{ padding:'3px 12px', fontSize:10.5, fontWeight:600, background:'#fff', border:'0.5px dashed #8B6914', color:'#8B6914', borderRadius:6, cursor:'pointer', marginBottom:8 }}>+ Add line</button>
                            <div style={{ display:'flex', gap:14, alignItems:'center', background:'#8B6914', borderRadius:8, padding:'8px 12px', marginTop:4 }}>
                              <span style={{ fontSize:11, fontWeight:700, color:'#fff' }}>{ctTab==='local' ? 'LOCAL' : ctTab==='import' ? 'IMPORT' : (v.blockTitle || 'OTHER').toUpperCase()} TOTAL</span>
                              <span style={{ fontSize:16, fontWeight:800, color:'#fff' }}>{C ? fmt(Math.round(C.total)) : '—'}</span>
                              {C && C.tax > 0 && <span style={{ fontSize:10, color:'#f0e3bd' }}>incl. tax {fmt(Math.round(C.tax))}</span>}
                              {C && C.cost > 0 && <span style={{ fontSize:10, color:'#f0e3bd' }}>cost {fmt(Math.round(C.cost))} · GM {(C.gm*100).toFixed(1)}%</span>}
                              {(() => { const others = ['local','import','other'].filter(t2 => t2 !== ctTab).map(t2 => { const o = calcCtClient(ctMaster[t2]); return o ? `${t2.toUpperCase()}: ${fmt(Math.round(o.total))}` : null }).filter(Boolean); return <span style={{ marginLeft:'auto', fontSize:10, color:'#f0e3bd' }}>{others.length ? others.join(' · ') + ' — all filled options print' : 'other options empty'}</span> })()}
                            </div>
                          </>)
                        })()}
                      </div>
                      <div style={{ display:'flex', gap:10, flexWrap:'wrap', marginBottom:10 }}>
                        <span style={{ fontSize:10.5, color:'#999', alignSelf:'flex-end', paddingBottom:4 }}>Material spec &amp; color now live on each worksheet tab above — each option prints its own.</span>
                        <label style={{ fontSize:11, color:'#555' }}>Amenities (comma sep)<br/>
                          <input value={ctAmenities} placeholder="type amenities — e.g. Amenity Kitchen, Laundry (10)" onChange={e=>setCtAmenities(e.target.value)} style={{ ...inp, width:220 }}/></label>
                      </div>
                      <div style={{ display:'flex', gap:16, flexWrap:'wrap', marginBottom:10 }}>
                        <label style={{ display:'flex', alignItems:'center', gap:6, cursor:'pointer', fontSize:12, color:'#555' }}>
                          <input type="checkbox" checked={totalOnly} onChange={e=>setTotalOnly(e.target.checked)} style={{ width:14, height:14 }}/> Grand total only
                        </label>
                        <label style={{ display:'flex', alignItems:'center', gap:6, cursor:'pointer', fontSize:12, color:'#555' }}>
                          <input type="checkbox" checked={brandAs==='greenworks'} onChange={e=>setBrandAs(e.target.checked?'greenworks':'mdsg')} style={{ width:14, height:14 }}/> Greenworks umbrella
                        </label>
                      </div>

                      <div style={{ margin:'10px 0', border:'0.5px solid #ddd', borderRadius:8, padding:10 }}>
                        <div style={{ display:'flex', alignItems:'center', gap:8, marginBottom:6 }}>
                          <span style={{ fontSize:11, fontWeight:700, color:'#3C3489' }}>ALTERNATES / OPTIONS (countertop proposal)</span>
                          <span style={{ fontSize:10, color:'#999' }}>price base lowest — these print as a separate band · negative $ = deduct</span>
                          <button onClick={() => setCtAltItems(p => [...p, { description: '', amount: 0 }])} style={{ marginLeft:'auto', fontSize:10, padding:'3px 10px', background:'#f0eff9', border:'0.5px solid #3C3489', color:'#3C3489', borderRadius:6, cursor:'pointer', fontWeight:600 }}>+ Add alternate</button>
                        </div>
                        {ctAltItems.length === 0 && <div style={{ fontSize:10.5, color:'#bbb' }}>None — base price only</div>}
                        {ctAltItems.map((item, i) => (
                          <div key={i} style={{ display:'flex', gap:6, marginBottom:4 }}>
                            <input placeholder="e.g. ALT 1 — Under-cabinet lighting at all units" value={item.description} onChange={e => setCtAltItems(p => p.map((x, j) => j === i ? { ...x, description: e.target.value } : x))} style={{ flex:1, padding:'5px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12 }}/>
                            <input type="number" placeholder="$ (− = deduct)" value={item.amount || ''} onChange={e => setCtAltItems(p => p.map((x, j) => j === i ? { ...x, amount: Number(e.target.value) } : x))} style={{ width:110, padding:'5px 8px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12, textAlign:'right' }}/>
                            <button onClick={() => setCtAltItems(p => p.filter((_, j) => j !== i))} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:13 }}>✕</button>
                          </div>
                        ))}
                      </div>
                      <label style={lbl}>Notes (appears on proposal)</label>
                      <textarea value={ctNotes} onChange={e=>setCtNotes(e.target.value)} style={{ width:'100%', padding:'7px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11, height:52, resize:'vertical', fontFamily:'inherit', marginBottom:4 }}/>
                    </div>
                    <details style={{ border:'1px solid #3C3489', borderRadius:8, padding:'8px 12px', marginBottom:12, background:'#fbfbff' }}>
                      <summary style={{ cursor:'pointer', fontSize:12, fontWeight:700, color:'#3C3489' }}>✎ EDIT PROPOSAL TEXT — every section that prints on the PDF lives here</summary>
                      <div style={{ marginTop:10 }}>
                    {[
                      ['includedInBid', 'Included in Bid', 38],
                      ['assembly', 'Assembly, Staging & Installation', 44],
                      ['notIncluded', 'Not Included in Bid (one bullet per line)', 80],
                      ['bottomNotes', 'Proposal Notes', 44],
                      ['generalNotes', 'General Notes (one per line)', 60],
                      ['thankYou', 'Thank-you / terms footer (one line each — wrap a line in ** for bold)', 56],
                      ['signatureLabel', 'Signature line label', 24],
                    ].map(([key, label, h]) => (
                      <div key={key} style={{ marginBottom: 10 }}>
                        <label style={lbl}>{label}</label>
                        <textarea value={ctBidSections[key]} onChange={e=>setCtBidSections(p=>({...p,[key]:e.target.value}))} style={{ width:'100%', padding:'7px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:11, height:h, resize:'vertical', fontFamily:'inherit' }}/>
                      </div>
                    ))}
                    <button onClick={()=>setCtBidSections(DEFAULT_CT_BID_SECTIONS)} style={{ marginBottom:10, padding:'3px 10px', fontSize:11, borderRadius:6, cursor:'pointer', background:'#f5f5f3', color:'#555', border:'0.5px solid #ddd' }}>↺ Reset to defaults</button>
                      </div>
                    </details>

                      {Array.isArray(ctGrid) && ctGrid.length > 0 && <div style={{ fontSize:11, color:'#2D7A3A', fontWeight:700, margin:'8px 0 2px' }}>⊞ GRID MODE — this proposal prints from your edited grid, not the worksheet</div>}
                      <div style={{ margin:'6px 0' }}>
                        <button onClick={()=>{ if (Array.isArray(ctGrid) && ctGrid.length) setGridKind('ct'); else generateCtProposal(false, true) }} disabled={ctGenerating} style={{ padding:'7px 14px', background:'#fff', color:'#2D7A3A', border:'1.5px solid #2D7A3A', borderRadius:8, cursor:'pointer', fontSize:12, fontWeight:700 }}>⊞ {Array.isArray(ctGrid) && ctGrid.length ? 'Edit Proposal Grid' : 'Edit as Grid (Excel-style)'}</button>
                      </div>
                      <div style={{ display:'flex', gap:8 }}>
                      <button onClick={()=>generateCtProposal(true)} disabled={ctGenerating} style={{ flex:1, padding: 10, marginTop: 12, background: '#fff', color: '#8B6914', border: '1.5px solid #8B6914', borderRadius: 8, cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>
                        {ctGenerating ? '…' : '👁 Preview'}
                      </button>
                      <button onClick={()=>generateCtProposal(false)} disabled={ctGenerating} style={{ flex: 2, padding: 10, marginTop: 12, background: ctGenerating ? '#888' : '#3C3489', color: '#fff', border: 'none', borderRadius: 6, cursor: ctGenerating ? 'default' : 'pointer', fontSize: 13, fontWeight: 500 }}>
                        {ctGenerating ? 'Generating…' : '⬇ Generate Countertop Proposal PDF'}
                      </button>
                    </div>

                      {/* Countertop Layout PDF — per-unit drawings from the saved countertop takeoff */}
                      <div style={{ marginTop: 10, padding: '8px 12px', background: '#F4F8F5', border: '0.5px solid #7FA387', borderRadius: 8, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        {(ctSavedData?.unitTypes || []).length > 0 ? (<>
                          <button onClick={generateCtLayoutPdf} disabled={ctLayoutBusy} style={{ padding: '8px 14px', background: ctLayoutBusy ? '#888' : '#4E7A5A', color: '#fff', border: 'none', borderRadius: 6, cursor: ctLayoutBusy ? 'default' : 'pointer', fontSize: 12, fontWeight: 600 }}>
                            {ctLayoutBusy ? 'Building…' : '⬇ Countertop Layout PDF'}
                          </button>
                          <span style={{ fontSize: 11, color: '#4E7A5A' }}>Per-unit drawings from this job&apos;s countertop takeoff ({ctSavedData.unitTypes.length} unit types)</span>
                        </>) : (
                          <span style={{ fontSize: 11, color: '#555' }}>No countertop takeoff saved on this job yet.</span>
                        )}
                        <button onClick={() => { setCtJumpJobId(selectedJob.id); setView('countertops') }} style={{ marginLeft: 'auto', padding: '6px 12px', background: '#fff', color: '#4E7A5A', border: '1px solid #4E7A5A', borderRadius: 6, cursor: 'pointer', fontSize: 11, fontWeight: 600 }}>
                          🪨 Open Countertop Takeoff
                        </button>
                      </div>

                      {/* CT proposal sets */}
                      <div style={{ display:'flex', alignItems:'center', gap:8, marginTop:12 }}>
                        <span style={{ fontSize:10, fontWeight:700, color:'#8B6914', letterSpacing:0.5 }}>SAVED CT SETS</span>
                        <button onClick={async()=>{ const nm = prompt('Name this countertop set (e.g. Quartz Option, Granite Alt):'); if(!nm || !nm.trim()) return; const ctVal = (Number(ctGross)||0) + (Number(ctLocalInstall)||0) || (Number(ctImportMat)||0) + (Number(ctImportInstall)||0); const entry = [nm.trim(), new Date().toISOString().split('T')[0], ctVal, 'draft', authProfile?.name||'', buildDraft(), 'ct']; const sets = [...(selectedJob.proposal_sets||[]), entry]; await supabase.from('jobs').update({ proposal_sets: sets }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, proposal_sets: sets }); await supabase.from('activity_log').insert({ job_id: selectedJob.id, user_name: authProfile?.name || 'MDSG', action: `CT proposal set saved — "${nm.trim()}"` }) }} style={{ padding:'3px 10px', fontSize:10, background:'#8B6914', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>💾 Save Current as Set</button>
                      </div>
                      {(selectedJob.proposal_sets||[]).map((ps, i) => [ps, i]).filter(([ps]) => ps[6] === 'ct').map(([ps, i]) => (
                        <div key={i} style={{ display:'flex', gap:8, alignItems:'center', padding:'3px 0', borderTop:'0.5px dotted #eee', fontSize:11.5 }}>
                          <span style={{ fontWeight:600 }}>{ps[0]}</span>
                          <span style={{ color:'#888' }}>{fmtD(ps[1])}</span>
                          <span style={{ fontWeight:600 }}>{fmt(Number(ps[2])||0)}</span>
                          <span style={{ color:'#999' }}>{ps[4]}</span>
                          {ps[5] && <button onClick={()=>{ applyDraft(ps[5]); alert(`Loaded "${ps[0]}" — CT settings restored. Generate to reproduce it.`) }} style={{ padding:'2px 10px', fontSize:10, background:'#8B6914', color:'#fff', border:'none', borderRadius:5, cursor:'pointer', fontWeight:600 }}>↺ Load</button>}
                          <button onClick={async()=>{ if(!confirm('Remove this saved CT set?')) return; const sets = (selectedJob.proposal_sets||[]).filter((_,j)=>j!==i); await supabase.from('jobs').update({ proposal_sets: sets }).eq('id', selectedJob.id); setSelectedJob({ ...selectedJob, proposal_sets: sets }) }} style={{ marginLeft:'auto', background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:12 }}>✕</button>
                        </div>
                      ))}
                  </>)}
                    </div>
)}


                  {gridKind && (() => {
                    const gRows = gridKind === 'cab' ? (cabGrid || []) : (ctGrid || [])
                    const setG = gridKind === 'cab' ? setCabGrid : setCtGrid
                    const up = (i, patch) => setG(gRows.map((r, k) => k === i ? { ...r, ...patch } : r))
                    const ins = (i) => setG([...gRows.slice(0, i + 1), { l: '', r: '', s: 'text' }, ...gRows.slice(i + 1)])
                    const del = (i) => setG(gRows.filter((_, k) => k !== i))
                    const mv = (i, d) => { const k = i + d; if (k < 0 || k >= gRows.length) return; const c = gRows.slice(); const t2 = c[i]; c[i] = c[k]; c[k] = t2; setG(c) }
                    const bsty = { padding:'2px 7px', fontSize:11, border:'0.5px solid #ccc', borderRadius:5, cursor:'pointer', background:'#fff' }
                    return (
                      <div style={{ position:'fixed', inset:0, background:'rgba(20,20,30,0.75)', zIndex:320, display:'flex', alignItems:'center', justifyContent:'center', padding:18 }}>
                        <div style={{ background:'#fff', borderRadius:12, width:'min(1020px, 96vw)', maxHeight:'92vh', display:'flex', flexDirection:'column', padding:16 }}>
                          <div style={{ display:'flex', alignItems:'center', gap:8, marginBottom:8, flexWrap:'wrap' }}>
                            <div style={{ fontWeight:700, fontSize:14 }}>⊞ {gridKind === 'cab' ? 'Cabinet' : 'Countertop'} Proposal Grid</div>
                            <span style={{ fontSize:10.5, color:'#888' }}>Every row prints on the PDF in this order. BAND = green section header · RIGHT column = the price box. Saves automatically.</span>
                            <div style={{ marginLeft:'auto', display:'flex', gap:6, flexWrap:'wrap' }}>
                              <button onClick={()=>{ setGridKind(null); if (gridKind === 'cab') generateProposal(true); else generateCtProposal(true) }} style={{ ...bsty, background:'#3C3489', color:'#fff', border:'none', fontWeight:700, padding:'5px 12px' }}>👁 Preview PDF</button>
                              <button onClick={()=>{ if (confirm('Rebuild the grid from the worksheets? ALL your edited/added rows will be replaced with freshly generated ones.')) { if (gridKind === 'cab') generateProposal(false, true); else generateCtProposal(false, true) } }} style={bsty}>↻ Rebuild from worksheets</button>
                              <button onClick={()=>{ if (confirm('Leave grid mode? The proposal goes back to printing straight from the worksheets. Your grid rows are discarded.')) { setG(null); setGridKind(null) } }} style={{ ...bsty, color:'#A32D2D' }}>Back to auto</button>
                              <button onClick={()=>setGridKind(null)} style={{ ...bsty, fontWeight:700 }}>✕ Close</button>
                            </div>
                          </div>
                          <div style={{ overflowY:'auto', flex:1, background:'#DDDDD8', padding:'16px 8px', borderRadius:8 }}>
                            <div style={{ width:780, maxWidth:'100%', margin:'0 auto', background:'#fff', boxShadow:'0 2px 16px rgba(0,0,0,0.3)', padding:'22px 26px 26px', border:'1.5px solid #000' }}>
                              <div style={{ textAlign:'center', fontWeight:800, fontSize:14, background:'#8FAE8C', border:'1px solid #000', padding:'4px 0' }}>MANUFACTURER DIRECT SALES GROUP, LLC</div>
                              <div style={{ fontSize:9.5, color:'#999', textAlign:'center', padding:'4px 0 8px' }}>— header block (proposal #, contact, customer, logo) prints automatically — the body below is yours: click any line and type —</div>
                              {gRows.map((r, i) => {
                                const isBand = r.s === 'band'
                                const cellIn = { border:'none', outline:'none', background:'transparent', width:'100%', fontSize: isBand ? 11 : 10.5, fontWeight: r.s !== 'text' ? 700 : 400, fontFamily:'Helvetica, Arial, sans-serif', padding:'2px 4px' }
                                return (
                                  <div key={i} onMouseEnter={()=>setGridHover(i)} onMouseLeave={()=>setGridHover(-1)} style={{ position:'relative', display:'flex', background: isBand ? '#8FAE8C' : '#fff', border:'0.75px solid #000', borderTop: i === 0 ? '0.75px solid #000' : 'none' }}>
                                    <input value={r.l || ''} onChange={e=>up(i, { l: e.target.value })} placeholder={isBand ? 'SECTION HEADER' : ''} style={{ ...cellIn, flex:1 }}/>
                                    <input value={r.r || ''} onChange={e=>up(i, { r: e.target.value })} placeholder="" title="Right price column — leave blank for none" style={{ ...cellIn, width:92, textAlign:'right', borderLeft:'0.75px solid #000', fontWeight:700 }}/>
                                    {gridHover === i && (
                                      <div style={{ position:'absolute', right:96, top:-11, display:'flex', gap:3, background:'#fff', border:'0.5px solid #bbb', borderRadius:6, padding:'2px 5px', boxShadow:'0 2px 8px rgba(0,0,0,0.25)', zIndex:5, alignItems:'center' }}>
                                        <select value={r.s || 'text'} onChange={e=>up(i, { s: e.target.value })} style={{ fontSize:9.5, border:'0.5px solid #ddd', borderRadius:4 }}>
                                          <option value="band">BAND</option><option value="bold">BOLD</option><option value="text">TEXT</option>
                                        </select>
                                        <button title="Move up" onClick={()=>mv(i, -1)} style={{ border:'none', background:'none', cursor:'pointer', fontSize:11 }}>↑</button>
                                        <button title="Move down" onClick={()=>mv(i, 1)} style={{ border:'none', background:'none', cursor:'pointer', fontSize:11 }}>↓</button>
                                        <button title="Insert row below" onClick={()=>ins(i)} style={{ border:'none', background:'none', cursor:'pointer', fontSize:11, color:'#2D7A3A', fontWeight:800 }}>＋</button>
                                        <button title="Delete this line" onClick={()=>del(i)} style={{ border:'none', background:'none', cursor:'pointer', fontSize:11, color:'#A32D2D', fontWeight:800 }}>✕</button>
                                      </div>
                                    )}
                                  </div>
                                )
                              })}
                              <button onClick={()=>setG([...gRows, { l: '', r: '', s: 'text' }])} style={{ marginTop:8, padding:'3px 12px', fontSize:11, border:'1px dashed #2D7A3A', borderRadius:6, cursor:'pointer', background:'#fff', color:'#2D7A3A', fontWeight:700 }}>＋ Add line at end</button>
                              <div style={{ fontSize:9.5, color:'#999', textAlign:'center', paddingTop:10 }}>— thank-you, signature & footer print automatically below —</div>
                            </div>
                          </div>
                        </div>
                      </div>
                    )
                  })()}
                  <div style={card}>
                    <div style={{ fontWeight: 500, marginBottom: 12 }}><Chevron k="log"/>Activity Log</div>
                    {!isCol('log') && (selectedJob.activity_log || []).filter(l => !String(l.action || '').startsWith('__')).sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 12).map(log => (
                      <div key={log.id} style={{ paddingBottom: 10, marginBottom: 10, borderBottom: '0.5px solid #f0f0ec', fontSize: 12 }}>
                        <div>{log.action}</div>
                        <div style={{ color: '#888', fontSize: 11, marginTop: 2, display:'flex', alignItems:'center' }}>{log.user_name} · {new Date(log.created_at).toLocaleDateString()}
                          <button onClick={async()=>{ if(!confirm('Remove this log entry?')) return; await supabase.from('activity_log').delete().eq('id', log.id); setSelectedJob({ ...selectedJob, activity_log: (selectedJob.activity_log||[]).filter(l=>l.id!==log.id) }) }} style={{ marginLeft:'auto', background:'none', border:'none', cursor:'pointer', color:'#ccc', fontSize:11 }}>✕</button>
                        </div>
                      </div>
                    ))}
                    {(selectedJob.activity_log || []).filter(l => !String(l.action || '').startsWith('__')).length === 0 && <div style={{ color: '#888', fontSize: 12 }}>No activity yet</div>}
                  </div>

                  

                  















                  

                  

                  



                  

                  
                </div>
              </div>
            </div>
          )}

          {/* SPEC LIBRARY VIEW */}
          {view === 'library' && (
            <div>
              <div style={card}>
                <div style={{ fontWeight:500, marginBottom:6 }}>Spec Literature Library</div>
                <div style={{ fontSize:12, color:'#888', marginBottom:10 }}>Upload manufacturer literature PDFs once, tag them with the specs they cover (door styles, Framed/Frameless, drawer box types). When generating a proposal, sheets matching that job's specs highlight automatically for attachment.</div>
                <div style={{ display:'flex', gap:10, alignItems:'center' }}>
                <input list="lib-cats" value={libCategory} onChange={e=>setLibCategory(e.target.value)} placeholder="Folder (e.g. Countertops)" style={{ padding:'6px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12, width:200 }}/>
                <datalist id="lib-cats">{[...new Set(specLib.map(r => (r.category || '').trim()).filter(Boolean))].map(c => <option key={c} value={c}/>)}</datalist>
                <label style={{ padding:'6px 14px', fontSize:12, background:'#3C3489', color:'#fff', borderRadius:6, cursor:'pointer', fontWeight:500 }}>
                  {libUploading ? 'Uploading…' : '⬆ Upload Literature PDF(s)'}
                  <input type="file" accept=".pdf" multiple style={{ display:'none' }} disabled={libUploading} onChange={async e=>{
                    const files = Array.from(e.target.files || []); if (!files.length) return
                    setLibUploading(true)
                    for (const f of files) {
                      const clean = f.name.replace(/[^a-zA-Z0-9._-]/g, '_')
                      const path = `_speclib/${Date.now()}_${clean}`
                      const { error } = await supabase.storage.from('job-files').upload(path, f)
                      if (error) { alert(`${f.name}: ${error.message}`); continue }
                      await supabase.from('spec_library').insert({ title: f.name.replace(/\.pdf$/i, '').replace(/_/g, ' '), file_path: path, tags: '', category: libCategory.trim() || null })
                    }
                    await loadSpecLib(); setLibUploading(false); e.target.value = ''
                  }}/>
                </label>
                <span style={{ fontSize:10.5, color:'#999' }}>everything in this upload lands in that folder — leave blank for Uncategorized</span>
                </div>
              </div>
              <div style={card}>
                {(() => {
                  const catOf = (r) => (r.category || '').trim() || 'Uncategorized'
                  const cats = [...new Set(specLib.map(catOf))].sort((a, b) => a === 'Uncategorized' ? 1 : b === 'Uncategorized' ? -1 : a.localeCompare(b))
                  return cats.map(cat => (
                    <div key={cat} style={{ marginBottom: 8 }}>
                      <div onClick={()=>setLibFold(f => ({ ...f, [cat]: !f[cat] }))} style={{ fontSize:11, fontWeight:700, color:'#3C3489', background:'#f0eff9', borderRadius:6, padding:'5px 10px', cursor:'pointer', userSelect:'none' }}>{libFold[cat] ? '▸' : '▾'} 📁 {cat} ({specLib.filter(r => catOf(r) === cat).length})</div>
                      {!libFold[cat] && specLib.map((r, ri) => catOf(r) !== cat ? null : (
                  <div key={r.id} draggable
                    onDragStart={()=>setLibDragIdx(ri)}
                    onDragOver={e=>e.preventDefault()}
                    onDrop={async e=>{ e.preventDefault(); if (libDragIdx === null || libDragIdx === ri) return; if (catOf(specLib[libDragIdx]) !== cat) { setLibDragIdx(null); return } const arr = [...specLib]; const [moved] = arr.splice(libDragIdx, 1); arr.splice(ri, 0, moved); setSpecLib(arr); setLibDragIdx(null); await Promise.all(arr.map((row, i2) => supabase.from('spec_library').update({ sort_order: i2 + 1 }).eq('id', row.id))) }}
                    onDragEnd={()=>setLibDragIdx(null)}
                    style={{ display:'flex', gap:8, alignItems:'center', padding:'5px 0', borderTop:'0.5px dotted #eee', fontSize:12, background: libDragIdx === ri ? '#f0eff9' : 'transparent', cursor:'grab' }}>
                    <span style={{ color:'#bbb', fontSize:13, cursor:'grab', userSelect:'none' }}>☰</span>
                    <input defaultValue={r.title} onBlur={async e=>{ if (e.target.value !== r.title) { await supabase.from('spec_library').update({ title: e.target.value }).eq('id', r.id); loadSpecLib() } }} style={{ flex:1, padding:'4px 8px', border:'0.5px solid #e5e5e5', borderRadius:5, fontSize:12, fontWeight:600 }}/>
                    <input defaultValue={r.tags} placeholder="tags: Shaker, Framed, dovetail…" onBlur={async e=>{ if (e.target.value !== r.tags) { await supabase.from('spec_library').update({ tags: e.target.value }).eq('id', r.id); loadSpecLib() } }} style={{ flex:1.4, padding:'4px 8px', border:'0.5px solid #e5e5e5', borderRadius:5, fontSize:11, color:'#3C3489' }}/>
                    <button onClick={async()=>{ const { data } = await supabase.storage.from('job-files').createSignedUrl(r.file_path, 300); if (data?.signedUrl) window.open(data.signedUrl, '_blank') }} style={{ padding:'3px 10px', fontSize:10, background:'#f5f5f3', border:'0.5px solid #ddd', borderRadius:5, cursor:'pointer' }}>View</button>
                    <input list="lib-cats" defaultValue={r.category || ''} placeholder="folder" onBlur={async e=>{ if (e.target.value !== (r.category || '')) { await supabase.from('spec_library').update({ category: e.target.value.trim() || null }).eq('id', r.id); loadSpecLib() } }} style={{ width:110, padding:'4px 8px', border:'0.5px solid #e5e5e5', borderRadius:5, fontSize:11, color:'#8B6914' }}/>
                    <button onClick={async()=>{ if(!confirm(`Delete "${r.title}" from the library?`)) return; await supabase.storage.from('job-files').remove([r.file_path]); await supabase.from('spec_library').delete().eq('id', r.id); loadSpecLib() }} style={{ background:'none', border:'none', cursor:'pointer', color:'#A32D2D', fontSize:13 }}>✕</button>
                  </div>
                      ))}
                    </div>
                  ))
                })()}
                {specLib.length === 0 && <div style={{ fontSize:12, color:'#999' }}>Nothing yet — upload the Leedo literature PDFs to start.</div>}
              </div>
            </div>
          )}

          {/* FINANCIALS VIEW */}
          {view === 'financials' && (() => {
            const rows = jobs.filter(j => !j.is_test && ['Awarded','Shop Drawings','Ordered','Delivered','Closeout'].includes(j.stage)).map(j => {
              const inv = j.invoices || [], cos = j.change_orders || []
              const contract = effVal(j)
              const coA = cos.filter(c => c[3]==='approved').reduce((s,c)=>s+(Number(c[2])||0),0)
              const coP = cos.filter(c => c[3]==='pending').reduce((s,c)=>s+(Number(c[2])||0),0)
              const revised = contract + coA
              // An invoice only counts as BILLED once its sent date arrives; future-dated rows are a billing schedule and stay in Left to Bill
              const sentInv = inv.filter(i => !i[1] || i[1] <= todayISO)
              const dueOf = (i) => i[4] || (i[1] ? new Date(new Date(i[1]).getTime() + 30*86400000).toISOString().split('T')[0] : null)
              const billed = sentInv.reduce((s,i)=>s+(Number(i[2])||0),0)
              const paid = sentInv.filter(i=>i[3]==='paid').reduce((s,i)=>s+(Number(i[2])||0),0)
              // AR Outstanding = billed, unpaid AND past its due date (not-yet-due sits in the Current bucket)
              const ar = sentInv.filter(i => i[3] !== 'paid' && (!dueOf(i) || dueOf(i) <= todayISO)).reduce((s,i)=>s+(Number(i[2])||0),0)
              return { j, contract, coA, coP, revised, billed, paid, ar, toBill: revised-billed }
            }).sort((a,b)=>b.revised-a.revised)
            const T = (k) => rows.reduce((s,r)=>s+r[k],0)
            return (
              <div>
                <div style={{ display:'grid', gridTemplateColumns:'repeat(5,1fr)', gap:10, marginBottom:14 }}>
                  {[['Under Contract (revised)', T('revised'), '#3C3489'], ['Billed to Date', T('billed'), '#1B5EA6'], ['Collected', T('paid'), '#2D7A3A'], ['AR Outstanding', T('ar'), T('ar') > 0 ? '#A32D2D' : '#2D7A3A'], ['Left to Bill (backlog)', T('toBill'), '#8B6914']].map(([l, v, c2]) => (
                    <div key={l} style={{ ...card, marginBottom:0, textAlign:'center' }}>
                      <div style={{ fontSize:10, color:'#888', fontWeight:600, textTransform:'uppercase', letterSpacing:0.3 }}>{l}</div>
                      <div style={{ fontSize:19, fontWeight:700, color:c2, marginTop:4 }}>{fmt(v)}</div>
                    </div>
                  ))}
                </div>
                {T('coP') > 0 && <div style={{ fontSize:12, color:'#8B6914', marginBottom:10 }}>⏳ {fmt(T('coP'))} in pending change orders (not counted until approved)</div>}
                {(() => {
                  const openInv = rows.flatMap(r => (r.j.invoices || []).map((i, idx) => ({ i, idx })).filter(x => x.i[3] !== 'paid').map(({ i, idx }) => {
                    const due = i[4] || (i[1] ? new Date(new Date(i[1]).getTime() + 30*86400000).toISOString().split('T')[0] : null)
                    const od = due && due < todayISO ? daysPast(due) : 0
                    return { j: r.j, idx, num: i[0], date: i[1], amt: Number(i[2]) || 0, cost: i[6] ?? '', due, od, sched: !!(i[1] && i[1] > todayISO) }
                  })).sort((a, b) => b.od - a.od || String(a.due || '').localeCompare(String(b.due || '')))
                  const mNow = todayISO.substring(0, 7)
                  const paidMo = rows.flatMap(r => r.j.invoices || []).filter(i => i[3] === 'paid' && String(i[5] || '').substring(0, 7) === mNow).reduce((s, i) => s + (Number(i[2]) || 0), 0)
                  const buckets = [['Current', 0, 0], ['1–30 Past Due', 1, 30], ['31–60 Past Due', 31, 60], ['61+ Past Due', 61, 999999]].map(([l, lo, hi]) => [l, openInv.filter(x => !x.sched && x.od >= lo && x.od <= hi).reduce((s, x) => s + x.amt, 0)])
                  return (<>
                    <div style={{ display:'grid', gridTemplateColumns:'repeat(7,1fr)', gap:10, marginBottom:14 }}>
                      {(() => {
                        const apAll = rows.flatMap(r2 => (r2.j.payables || []).filter(p2 => !p2.paid).map(p2 => ({ amt: Number(p2.amount) || 0 })))
                        const apOut = apAll.reduce((s2, x2) => s2 + x2.amt, 0)
                        const allInv = rows.flatMap(r2 => (r2.j.invoices || []).filter(i2 => !i2[1] || i2[1] <= todayISO))
                        const bS = allInv.reduce((s2, i2) => s2 + (Number(i2[2]) || 0), 0)
                        const cS = allInv.reduce((s2, i2) => s2 + (Number(i2[6]) || 0), 0)
                        return [['AP Owed', apOut, apOut > 0 ? '#A32D2D' : '#ccc'], ['True GM (billed)', bS > 0 && cS > 0 ? ((1 - cS / bS) * 100).toFixed(1) + '%' : '—', '#2D7A3A']].map(([l, v, c2]) => (
                          <div key={l} style={{ ...card, marginBottom:0, textAlign:'center', padding:10 }}>
                            <div style={{ fontSize:9, color:'#888', fontWeight:600, textTransform:'uppercase', letterSpacing:0.3 }}>{l}</div>
                            <div style={{ fontSize:15, fontWeight:700, color:c2, marginTop:3 }}>{typeof v === 'number' ? fmt(v) : v}</div>
                          </div>
                        ))
                      })()}
                      {[...buckets.map(([l, v], bi) => [l, v, bi === 0 ? '#2D7A3A' : bi === 1 ? '#8B6914' : '#A32D2D']), ['Collected This Month', paidMo, '#2D7A3A']].map(([l, v, c2]) => (
                        <div key={l} style={{ ...card, marginBottom:0, textAlign:'center', padding:10 }}>
                          <div style={{ fontSize:9, color:'#888', fontWeight:600, textTransform:'uppercase', letterSpacing:0.3 }}>{l}</div>
                          <div style={{ fontSize:15, fontWeight:700, color: v > 0 ? c2 : '#ccc', marginTop:3 }}>{fmt(v)}</div>
                        </div>
                      ))}
                    </div>
                    {openInv.length > 0 && (
                      <div style={card}>
                        <div style={{ fontWeight:500, marginBottom:8 }}>Open Invoices — Chase List <span style={{ fontSize:10, color:'#999', fontWeight:400 }}>(no due date entered = net 30 from invoice date)</span></div>
                        {(() => {
                          const groups = []
                          openInv.forEach(x => { let g = groups.find(g2 => g2.j.id === x.j.id); if (!g) { g = { j: x.j, items: [] }; groups.push(g) } g.items.push(x) })
                          groups.forEach(g => { g.total = g.items.reduce((s, x) => s + x.amt, 0); g.maxOd = Math.max(...g.items.map(x => x.od)) })
                          groups.sort((a, b) => b.maxOd - a.maxOd || b.total - a.total)
                          return groups.map(g => (
                            <div key={g.j.id} style={{ marginBottom:14 }}>
                              <div style={{ display:'flex', alignItems:'center', gap:8, padding:'5px 8px', background:'#F4F4F8', borderRadius:7, marginBottom:5 }}>
                                <span onClick={()=>{ setSelectedJob(g.j); setView('job-detail') }} style={{ fontWeight:700, fontSize:12.5, cursor:'pointer', color:'#1B5EA6' }}>{g.j.name}</span>
                                <span style={{ fontSize:11, color:'#888' }}>{g.items.length} open · {fmt(g.total)}</span>
                                {g.maxOd > 0 && <span style={{ fontSize:9.5, fontWeight:700, color:'#fff', background:'#A32D2D', borderRadius:10, padding:'1px 7px' }}>{g.maxOd}d OVERDUE</span>}
                              </div>
                              <div style={{ display:'grid', gridTemplateColumns:'1fr 0.9fr 0.9fr 1fr 1fr 0.8fr 1fr', gap:6, fontSize:12, paddingLeft:8 }}>
                                {['INV / APP #', 'SENT', 'DUE', 'AMOUNT', 'COST $', 'GM', 'STATUS'].map(h => <div key={h} style={{ fontWeight:600, color:'#888', fontSize:10 }}>{h}</div>)}
                                {g.items.map((x, i) => {
                                  const gmX = x.amt > 0 && Number(x.cost) > 0 ? (1 - Number(x.cost) / x.amt) * 100 : null
                                  return (
                                  <React.Fragment key={i}>
                                    <div style={{ fontWeight:600 }}>{x.num}</div>
                                    <div style={{ color:'#888' }}>{fmtD(x.date)}</div>
                                    <div style={{ color: x.od > 0 ? '#A32D2D' : '#555', fontWeight: x.od > 0 ? 700 : 400 }}>{fmtD(x.due)}</div>
                                    <div style={{ fontWeight:600 }}>{fmt(x.amt)}</div>
                                    <div><input type="number" placeholder="cost $" defaultValue={x.cost} onBlur={async e=>{ const val = e.target.value === '' ? '' : Number(e.target.value); if (val === x.cost) return; const nv = (x.j.invoices || []).map((r2, k) => k === x.idx ? [r2[0], r2[1], r2[2], r2[3], r2[4] || '', r2[5] || '', val] : r2); const { error } = await supabase.from('jobs').update({ invoices: nv }).eq('id', x.j.id); if (error) alert('SAVE FAILED: ' + error.message); else loadJobs() }} style={{ width:'100%', maxWidth:90, padding:'2px 6px', border:'0.5px solid #ddd', borderRadius:5, fontSize:11, textAlign:'right' }}/></div>
                                    <div style={{ fontSize:10.5, fontWeight:600, color: gmX !== null ? (gmX < 15 ? '#A32D2D' : '#2D7A3A') : '#ccc' }}>{gmX !== null ? gmX.toFixed(1) + '%' : '—'}</div>
                                    <div>{x.sched ? <span style={{ fontSize:10, fontWeight:600, color:'#888', background:'#EEE', borderRadius:10, padding:'2px 8px' }}>SCHEDULED {fmtD(x.date)}</span> : x.od > 0 ? <span style={{ fontSize:10, fontWeight:700, color:'#fff', background:'#A32D2D', borderRadius:10, padding:'2px 8px' }}>{x.od}d OVERDUE</span> : <span style={{ fontSize:10, fontWeight:600, color:'#2D7A3A' }}>current</span>}</div>
                                  </React.Fragment>
                                )})}
                              </div>
                            </div>
                          ))
                        })()}
                      </div>
                    )}
                    {(() => {
                      const ap = rows.flatMap(r2 => (r2.j.payables || []).filter(p2 => !p2.paid).map(p2 => ({ j: r2.j, vendor: p2.vendor, amt: Number(p2.amount) || 0, due: p2.due || null }))).sort((a2, b2) => String(a2.due || '9999').localeCompare(String(b2.due || '9999')))
                      const start = new Date(todayISO)
                      const months = { '3m': 3, '6m': 6, '9m': 9, '12m': 12 }[fcHorizon] || 0
                      const nB = months > 0 ? months : 8
                      const bucketOf = (d2) => { if (!d2) return nB
                        if (months > 0) { const dd = new Date(d2); const mi = (dd.getFullYear() - start.getFullYear()) * 12 + dd.getMonth() - start.getMonth(); return mi < 0 ? 0 : Math.min(nB, mi) }
                        const diff = Math.floor((new Date(d2) - start) / 86400000); return diff < 0 ? 0 : Math.min(nB, Math.floor(diff / 7)) }
                      const wk = bucketOf
                      const inflow = Array(nB + 1).fill(0), outflow = Array(nB + 1).fill(0)
                      openInv.forEach(x2 => { inflow[wk(x2.due)] += x2.amt })
                      ap.forEach(x2 => { outflow[wk(x2.due)] += x2.amt })
                      const backlog = jobs.filter(j2 => !j2.pending_review && (CONTRACT_STAGES.includes(j2.stage) || j2.verbal_award)).map(j2 => ({ j: j2, remain: Math.max(0, effVal(j2) - (j2.invoices || []).reduce((s2, i2) => s2 + (Number(i2[2]) || 0), 0)) })).filter(x2 => x2.remain > 0).sort((a2, b2) => b2.remain - a2.remain)
                      const backlogSum = backlog.reduce((s2, x2) => s2 + x2.remain, 0)
                      const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
                      const wkLabel = (i2) => { if (i2 === nB) return 'Later / no date'
                        if (months > 0) { const d2 = new Date(start.getFullYear(), start.getMonth() + i2, 1); return `${MON[d2.getMonth()]} ${d2.getFullYear()}` }
                        const d2 = new Date(start.getTime() + i2 * 7 * 86400000); return `Wk of ${d2.getMonth() + 1}/${d2.getDate()}` }
                      let run = 0
                      const rows9 = Array.from({ length: nB + 1 }, (_, i2) => { const net = inflow[i2] - outflow[i2]; run += net; return { label: wkLabel(i2), inn: inflow[i2], out: outflow[i2], net, run } })
                      const dlCsv = () => {
                        const L = ['Period,AR Due In,AP Due Out,Net,Running']
                        rows9.forEach(r2 => L.push(`"${r2.label}",${r2.inn.toFixed(2)},${r2.out.toFixed(2)},${r2.net.toFixed(2)},${r2.run.toFixed(2)}`))
                        L.push(''); L.push('Unbilled backlog (won + verbal awards),Remaining to bill')
                        backlog.forEach(x2 => L.push(`"${x2.j.name}${x2.j.verbal_award && !CONTRACT_STAGES.includes(x2.j.stage) ? ' (verbal)' : ''}",${x2.remain.toFixed(2)}`))
                        L.push(`TOTAL BACKLOG,${backlogSum.toFixed(2)}`)
                        const b2 = new Blob([L.join('\n')], { type: 'text/csv' }); const u2 = URL.createObjectURL(b2)
                        const a2 = document.createElement('a'); a2.href = u2; a2.download = `MDSG-cash-forecast-${todayISO}.csv`; a2.click(); URL.revokeObjectURL(u2)
                      }
                      return (<>
                        <div style={card}>
                          <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:8 }}>
                            <div style={{ fontWeight:500 }}>Cash Forecast</div>
                            <select value={fcHorizon} onChange={e=>setFcHorizon(e.target.value)} style={{ padding:'3px 8px', fontSize:11, border:'0.5px solid #ccc', borderRadius:6 }}>
                              <option value="8w">8 weeks</option><option value="3m">3 months</option><option value="6m">6 months</option><option value="9m">9 months</option><option value="12m">12 months</option>
                            </select>
                            <span style={{ fontSize:10, color:'#999' }}>AR in from invoice due dates · AP out from payable due dates · overdue lands in the first bucket</span>
                            <button onClick={dlCsv} style={{ marginLeft:'auto', padding:'4px 12px', fontSize:11, fontWeight:600, background:'#2D7A3A', color:'#fff', border:'none', borderRadius:6, cursor:'pointer' }}>⬇ Download for Excel</button>
                          </div>
                          <div style={{ display:'grid', gridTemplateColumns:'1.2fr repeat(4,1fr)', gap:6, fontSize:12 }}>
                            {['PERIOD', 'AR DUE IN', 'AP DUE OUT', 'NET', 'RUNNING'].map(h2 => <div key={h2} style={{ fontWeight:600, color:'#888', fontSize:10 }}>{h2}</div>)}
                            {rows9.map((r2, i2) => (
                              <React.Fragment key={i2}>
                                <div style={{ fontWeight:600 }}>{r2.label}</div>
                                <div style={{ color:'#2D7A3A' }}>{r2.inn ? fmt(r2.inn) : '—'}</div>
                                <div style={{ color:'#A32D2D' }}>{r2.out ? fmt(r2.out) : '—'}</div>
                                <div style={{ fontWeight:600, color: r2.net < 0 ? '#A32D2D' : '#2D7A3A' }}>{r2.net ? fmt(r2.net) : '—'}</div>
                                <div style={{ fontWeight:700, color: r2.run < 0 ? '#A32D2D' : '#1a1a1a' }}>{fmt(r2.run)}</div>
                              </React.Fragment>
                            ))}
                          </div>
                          {backlog.length > 0 && (
                            <div style={{ marginTop:10, paddingTop:8, borderTop:'0.5px solid #eee' }}>
                              <div style={{ fontSize:11, fontWeight:600, color:'#3C3489', marginBottom:4 }}>Unbilled backlog — won + verbal awards, not yet invoiced: {fmt(backlogSum)}</div>
                              {backlog.slice(0, 12).map((x2, i2) => (
                                <div key={i2} style={{ display:'flex', gap:10, fontSize:11.5, padding:'2px 0' }}>
                                  <span onClick={()=>{ setSelectedJob(x2.j); setView('job-detail') }} style={{ color:'#1B5EA6', cursor:'pointer', fontWeight:600 }}>{x2.j.name}</span>
                                  {x2.j.verbal_award && !CONTRACT_STAGES.includes(x2.j.stage) && <span style={{ fontSize:9, fontWeight:700, color:'#7a5c00', background:'#f0d9a8', borderRadius:8, padding:'1px 7px' }}>VERBAL</span>}
                                  <span style={{ marginLeft:'auto', fontWeight:600 }}>{fmt(x2.remain)}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                        {ap.length > 0 && (
                          <div style={card}>
                            <div style={{ fontWeight:500, marginBottom:8 }}>Accounts Payable — who we owe</div>
                            <div style={{ display:'grid', gridTemplateColumns:'2fr 1.5fr 1fr 1fr', gap:6, fontSize:12 }}>
                              {['JOB', 'VENDOR', 'DUE', 'AMOUNT'].map(h2 => <div key={h2} style={{ fontWeight:600, color:'#888', fontSize:10 }}>{h2}</div>)}
                              {ap.map((x2, i2) => (
                                <React.Fragment key={i2}>
                                  <div onClick={()=>{ setSelectedJob(x2.j); setView('job-detail') }} style={{ fontWeight:600, cursor:'pointer', color:'#1B5EA6' }}>{x2.j.name}</div>
                                  <div>{x2.vendor}</div>
                                  <div style={{ color: x2.due && x2.due < todayISO ? '#A32D2D' : '#555', fontWeight: x2.due && x2.due < todayISO ? 700 : 400 }}>{x2.due ? fmtD(x2.due) : '—'}</div>
                                  <div style={{ fontWeight:600 }}>{fmt(x2.amt)}</div>
                                </React.Fragment>
                              ))}
                            </div>
                          </div>
                        )}
                      </>)
                    })()}
                  </>)
                })()}
                <div style={card}>
                  <div style={{ display:'grid', gridTemplateColumns:'2fr 1fr 1fr 1fr 1fr 1fr 1fr', gap:6, fontSize:12 }}>
                    {['JOB','CONTRACT','+COs','BILLED','PAID','AR','TO BILL'].map(h => <div key={h} style={{ fontWeight:600, color:'#888', fontSize:10 }}>{h}</div>)}
                    {rows.map(r => (
                      <React.Fragment key={r.j.id}>
                        <div onClick={()=>{ setSelectedJob(r.j); setView('job-detail') }} style={{ fontWeight:600, cursor:'pointer', color:'#1B5EA6' }}>{r.j.name}{r.j.lead_source ? <span style={{ fontSize:9, color:'#8B6914', fontWeight:700, marginLeft:6 }}>🤝 {r.j.lead_source}</span> : ''}</div>
                        <div>{fmt(r.contract)}{r.billed > r.contract + r.coA + 0.5 && (
                          <span title="Billed more than the recorded contract — the contract number is stale. Open the job and put the real contract value in the Pricing Summary (Bid to GC + countertop Sell to GC)." style={{ marginLeft:6, fontSize:9, fontWeight:700, color:'#fff', background:'#A32D2D', borderRadius:8, padding:'1px 6px', cursor:'help' }}>⚠ STALE</span>
                        )}</div>
                        <div style={{ color: r.coA > 0 ? '#2D7A3A' : '#bbb' }}>{r.coA !== 0 ? fmt(r.coA) : '—'}</div>
                        <div>{fmt(r.billed)}</div>
                        <div style={{ color:'#2D7A3A' }}>{fmt(r.paid)}</div>
                        <div style={{ color: r.ar > 0 ? '#A32D2D' : '#bbb', fontWeight: r.ar > 0 ? 700 : 400 }}>{r.ar > 0 ? fmt(r.ar) : '—'}</div>
                        <div style={{ color:'#8B6914' }}>{r.toBill > 0 ? fmt(r.toBill) : '—'}</div>
                      </React.Fragment>
                    ))}
                  </div>
                  {rows.length === 0 && <div style={{ fontSize:12, color:'#999' }}>No jobs under contract yet — awarded jobs appear here with their billing.</div>}
                </div>
              </div>
            )
          })()}

          {/* REPORTS VIEW */}
          {view === 'reports' && (() => {
            const jobsR = jobs.filter(j => !j.is_test && (reportOwner === 'all' || j.owner === reportOwner) && (reportGc === 'all' || j.gc_name === reportGc))
            const OPEN_ST = ['RFQ', 'Open Proposals', 'On Hold']
            const WON_ST  = ['Awarded', 'Shop Drawings', 'Ordered', 'Delivered', 'Closeout']
            const monthKey = (d) => d ? String(d).substring(0, 7) : null
            const months = []
            for (let i = 5; i >= 0; i--) { const d = new Date(); d.setMonth(d.getMonth() - i); months.push(d.toISOString().substring(0, 7)) }
            const byMonth = months.map(m => ({
              m,
              won:  jobsR.filter(j => WON_ST.includes(j.stage) && monthKey(j.awarded_at) === m),
              bids: jobsR.filter(j => monthKey(j.bid_due_date) === m),
            }))
            const maxBar = Math.max(1, ...byMonth.map(x => Math.max(x.won.reduce((s,j)=>s+effVal(j),0), x.bids.reduce((s,j)=>s+effVal(j),0))))
            const owners = [...new Set(jobsR.map(j => j.owner).filter(Boolean))]
            const ownerRows = owners.map(o => {
              const js = jobsR.filter(j => j.owner === o)
              const won = js.filter(j => WON_ST.includes(j.stage)), lost = js.filter(j => j.stage === 'Lost')
              return { o, open: js.filter(j => OPEN_ST.includes(j.stage)), won, lost,
                openVal: js.filter(j => OPEN_ST.includes(j.stage)).reduce((s,j)=>s+effVal(j),0),
                wonVal: won.reduce((s,j)=>s+effVal(j),0),
                wr: (won.length+lost.length) > 0 ? Math.round(100*won.length/(won.length+lost.length)) : null }
            }).sort((a,b)=>b.wonVal-a.wonVal)
            const marginRows = jobsR.filter(j => Number(j.os_margin_pct) > 0 && !['Lost'].includes(j.stage))
              .sort((a,b)=>Number(b.os_bid_value||0)-Number(a.os_bid_value||0)).slice(0, 12)
            const aging = jobsR.filter(j => OPEN_ST.includes(j.stage) && j.bid_due_date && j.bid_due_date < todayISO)
              .map(j => ({ ...j, __d: daysPast(j.bid_due_date) })).sort((a,b)=>b.__d-a.__d).slice(0, 10)
            const emailStats = null
            return (
              <div>
                <div style={{ display:'flex', gap:8, marginBottom:10 }}>
                  <select value={reportOwner} onChange={e=>setReportOwner(e.target.value)} style={{ padding:'5px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12, background:'#fff' }}>
                    <option value="all">All owners</option>
                    {['Cole','Pam','Vicki','Blake','Tabetha'].map(o => <option key={o}>{o}</option>)}
                  </select>
                  <select value={reportGc} onChange={e=>setReportGc(e.target.value)} style={{ padding:'5px 10px', border:'0.5px solid #ccc', borderRadius:6, fontSize:12, background:'#fff', maxWidth:220 }}>
                    <option value="all">All GCs</option>
                    {[...new Set(jobs.filter(j=>!j.is_test).map(j => j.gc_name).filter(Boolean))].sort().map(g => <option key={g}>{g}</option>)}
                  </select>
                </div>
                <div style={card}>
                  <div style={{ fontWeight: 500, marginBottom: 12 }}>Won $ vs Bid $ — last 6 months <span style={{ fontSize:10, color:'#999', fontWeight:400 }}>(won by award date · bids by bid-due date — award dates start counting from today forward)</span></div>
                  {byMonth.map(x => {
                    const wonV = x.won.reduce((s,j)=>s+effVal(j),0), bidV = x.bids.reduce((s,j)=>s+effVal(j),0)
                    return (
                      <div key={x.m} style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 11, color:'#888', marginBottom: 2 }}>{x.m}</div>
                        <div style={{ display:'flex', alignItems:'center', gap:8 }}>
                          <div style={{ height: 12, width: `${Math.round(70*bidV/maxBar)}%`, minWidth: bidV>0?4:0, background:'#b9cbe0', borderRadius: 3 }}/>
                          <span style={{ fontSize: 10, color:'#1B5EA6' }}>{bidV>0?fmt(bidV):''} bid ({x.bids.length})</span>
                        </div>
                        <div style={{ display:'flex', alignItems:'center', gap:8, marginTop:2 }}>
                          <div style={{ height: 12, width: `${Math.round(70*wonV/maxBar)}%`, minWidth: wonV>0?4:0, background:'#2D7A3A', borderRadius: 3 }}/>
                          <span style={{ fontSize: 10, color:'#2D7A3A' }}>{wonV>0?fmt(wonV):''} won ({x.won.length})</span>
                        </div>
                      </div>
                    )
                  })}
                </div>
                <div style={card}>
                  <div style={{ fontWeight: 500, marginBottom: 10 }}>Team Performance</div>
                  <div style={{ display:'grid', gridTemplateColumns:'120px 1fr 1fr 1fr 60px', gap:6, fontSize:12 }}>
                    <div style={{ fontWeight:600, color:'#888', fontSize:10 }}>OWNER</div><div style={{ fontWeight:600, color:'#888', fontSize:10 }}>OPEN PIPELINE</div><div style={{ fontWeight:600, color:'#888', fontSize:10 }}>WON</div><div style={{ fontWeight:600, color:'#888', fontSize:10 }}>LOST</div><div style={{ fontWeight:600, color:'#888', fontSize:10 }}>WIN %</div>
                    {ownerRows.map(r => (
                      <React.Fragment key={r.o}>
                        <div style={{ fontWeight:600 }}>{r.o}</div>
                        <div>{r.open.length} · {fmt(r.openVal)}</div>
                        <div style={{ color:'#2D7A3A' }}>{r.won.length} · {fmt(r.wonVal)}</div>
                        <div style={{ color:'#A32D2D' }}>{r.lost.length}</div>
                        <div>{r.wr !== null ? r.wr + '%' : '—'}</div>
                      </React.Fragment>
                    ))}
                  </div>
                </div>
                <div style={card}>
                  <div style={{ fontWeight: 500, marginBottom: 10 }}>Margin Leaders <span style={{ fontSize:10, color:'#999', fontWeight:400 }}>(OS-generated proposals, active jobs)</span></div>
                  {marginRows.map(j => (
                    <div key={j.id} onClick={()=>{ setSelectedJob(j); setView('job-detail') }} style={{ display:'flex', gap:10, fontSize:12, padding:'4px 0', borderTop:'0.5px dotted #eee', cursor:'pointer' }}>
                      <span style={{ flex:1, fontWeight:500 }}>{j.name}</span>
                      <span style={{ color:'#888' }}>{j.gc_name || ''}</span>
                      <span style={{ fontWeight:600 }}>{fmt(Number(j.os_bid_value)||0)}</span>
                      <span style={{ fontWeight:700, color: Number(j.os_margin_pct) >= 0.2 ? '#2D7A3A' : '#e0a800', width:52, textAlign:'right' }}>{fmtPct(Number(j.os_margin_pct))}</span>
                    </div>
                  ))}
                  {marginRows.length === 0 && <div style={{ fontSize:12, color:'#999' }}>Generate proposals to populate — margins record automatically.</div>}
                </div>
                <div style={card}>
                  <div style={{ fontWeight: 500, marginBottom: 10 }}>Stale Open Bids <span style={{ fontSize:10, color:'#999', fontWeight:400 }}>(past bid due date)</span></div>
                  {aging.map(j => (
                    <div key={j.id} onClick={()=>{ setSelectedJob(j); setView('job-detail') }} style={{ display:'flex', gap:10, fontSize:12, padding:'4px 0', borderTop:'0.5px dotted #eee', cursor:'pointer' }}>
                      <span style={{ flex:1, fontWeight:500 }}>{(j.priority==='hot')?'🔥 ':''}{j.name}</span>
                      <span style={{ color:'#888' }}>{j.gc_name || ''}</span>
                      <span style={{ color:'#A32D2D', fontWeight:600 }}>{j.__d}d overdue</span>
                    </div>
                  ))}
                  {aging.length === 0 && <div style={{ fontSize:12, color:'#2D7A3A' }}>✓ Nothing stale — every open bid is inside its due date.</div>}
                </div>
              </div>
            )
          })()}

          {/* CONTRACTORS VIEW */}
          {view === 'contacts' && (
            <div>
              {(() => {
                const BIDDING = ['RFQ', 'Open Proposals', 'On Hold']
                const WONISH  = ['Awarded', 'Shop Drawings', 'Ordered', 'Delivered', 'Closeout']
                const groups = {}
                jobs.forEach(j => {
                  const gc = (j.gc_name || '').trim() || '(No GC on record)'
                  groups[gc] = groups[gc] || []
                  groups[gc].push(j)
                })
                const rows = Object.entries(groups).map(([gc, js]) => {
                  const won = js.filter(j => WONISH.includes(j.stage))
                  const lost = js.filter(j => j.stage === 'Lost')
                  const bidding = js.filter(j => BIDDING.includes(j.stage))
                  const awardedVal = won.reduce((s, j) => s + effVal(j), 0)
                  const pipelineVal = bidding.reduce((s, j) => s + effVal(j), 0)
                  const contacts = [...new Set(js.map(j => j.gc_contact).filter(Boolean))]
                  const phones   = [...new Set(js.map(j => j.gc_phone).filter(Boolean))]
                  const emails   = [...new Set(js.map(j => j.gc_email).filter(Boolean))]
                  const lastContact = js.map(j => j.last_contacted_at).filter(Boolean).sort().pop() || null
                  const winDen = won.length + lost.length
                  return { gc, js, won, lost, bidding, awardedVal, pipelineVal, contacts, phones, emails, lastContact, winRate: winDen > 0 ? Math.round(100 * won.length / winDen) : null }
                }).sort((a, b) => (b.awardedVal + b.pipelineVal) - (a.awardedVal + a.pipelineVal))
                return rows.map(r => (
                  <div key={r.gc} style={{ ...card, marginBottom: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
                      <div style={{ fontWeight: 600, fontSize: 15 }}>{r.gc}</div>
                      <span style={{ fontSize: 11, color: '#888' }}>{r.contacts.join(' · ')}</span>
                      <span style={{ fontSize: 11, color: '#888' }}>{r.phones.join(' · ')}</span>
                      <span style={{ fontSize: 11, color: '#1B5EA6' }}>{r.emails.join(' · ')}</span>
                    </div>
                    <div style={{ display: 'flex', gap: 20, marginTop: 8, fontSize: 12, flexWrap: 'wrap' }}>
                      <span><b>{r.bidding.length}</b> bidding {r.pipelineVal > 0 ? `(${fmt(r.pipelineVal)})` : ''}</span>
                      <span><b>{r.won.length}</b> won {r.awardedVal > 0 ? `(${fmt(r.awardedVal)})` : ''}</span>
                      <span><b>{r.lost.length}</b> lost</span>
                      {r.winRate !== null && <span>win rate <b>{r.winRate}%</b></span>}
                      {r.lastContact && <span style={{ color: '#888' }}>last contact {r.lastContact}</span>}
                    </div>
                    <div style={{ display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
                      {r.js.sort((a, b) => (a.stage === 'Lost') - (b.stage === 'Lost')).map(j => (
                        <button key={j.id} onClick={() => { setSelectedJob(j); setView('job-detail') }} style={{ padding: '4px 10px', fontSize: 11, borderRadius: 6, cursor: 'pointer', border: '0.5px solid #ddd', background: j.stage === 'Lost' ? '#faf5f5' : '#f5f5f3', color: j.stage === 'Lost' ? '#A32D2D' : '#333' }}>
                          {(j.priority === 'hot') ? '🔥 ' : ''}{j.name} <span style={{ color: '#999' }}>· {j.stage}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ))
              })()}
            </div>
          )}

          {/* SHIPMENTS VIEW */}
          {view === 'shipments' && (
            <div>
              {delayedCount > 0 && (
                <div style={{ background: '#FCEBEB', border: '0.5px solid #E24B4A', borderRadius: 8, padding: '10px 14px', marginBottom: 16, fontSize: 12, color: '#A32D2D' }}>
                  ⚠ {delayedCount} shipment{delayedCount > 1 ? 's' : ''} marked as delayed
                </div>
              )}
              <div style={{ background: '#fff', border: '0.5px solid #e5e5e0', borderRadius: 10, overflow: 'hidden' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <thead><tr style={{ background: '#f5f5f3' }}>
                    {['Job', 'GC', 'Load', 'Carrier', 'Tracking #', 'Expected', 'Floors / Units', 'Cabinets', 'Status', ''].map(h => (
                      <th key={h} style={{ padding: '10px 12px', textAlign: 'left', fontWeight: 500, color: '#888', borderBottom: '0.5px solid #e5e5e0', fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.4 }}>{h}</th>
                    ))}
                  </tr></thead>
                  <tbody>
                    {allActiveShipments.length === 0
                      ? <tr><td colSpan={10} style={{ padding: 24, textAlign: 'center', color: '#888' }}>No active shipments</td></tr>
                      : allActiveShipments.map(s => (
                          <tr key={s.id} style={{ borderBottom: '0.5px solid #f0f0ec', background: s.status === 'Delayed' ? '#FFF8F0' : '' }}>
                            <td style={{ padding: '10px 12px', fontWeight: 500, cursor: 'pointer', color: '#3C3489' }} onClick={() => { const job = jobs.find(j => j.id === s.job_id); if (job) { setSelectedJob(job); setView('job-detail') } }}>{s.jobs?.name || '—'}</td>
                            <td style={{ padding: '10px 12px', color: '#555' }}>{s.jobs?.gc_name || '—'}</td>
                            <td style={{ padding: '10px 12px', color: '#555' }}>{s.load_number} of {s.total_loads}</td>
                            <td style={{ padding: '10px 12px', color: '#555' }}>{s.carrier}</td>
                            <td style={{ padding: '10px 12px', color: '#555', fontFamily: 'monospace', fontSize: 11 }}>{s.tracking_number || '—'}</td>
                            <td style={{ padding: '10px 12px', color: s.status === 'Delayed' ? '#A32D2D' : '#555', fontWeight: s.status === 'Delayed' ? 500 : 400 }}>{s.scheduled_date || '—'}</td>
                            <td style={{ padding: '10px 12px', color: '#555' }}>{s.floors_covered || '—'}</td>
                            <td style={{ padding: '10px 12px', color: '#555' }}>{s.cabinet_count ? Number(s.cabinet_count).toLocaleString() : '—'}</td>
                            <td style={{ padding: '10px 12px' }}><ShipmentBadge status={s.status} /></td>
                            <td style={{ padding: '10px 12px' }}>
                              <select value={s.status} onChange={e => updateShipmentStatus(s.id, e.target.value, s.job_id)} style={{ padding: '4px 6px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 11, cursor: 'pointer' }}>
                                <option>Scheduled</option><option>In Transit</option><option>Delivered</option><option>Delayed</option>
                              </select>
                            </td>
                          </tr>
                        ))
                    }
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* AGENT PIPELINE — new unified dark UI, always mounted so state survives navigation */}
          <div style={{ display: view === 'agent-pipeline' ? 'block' : 'none' }}>
            <AgentPipeline jobs={jobs} onComplete={() => { loadJobs(); setView('jobs') }} />
          </div>

          {/* AGENT PORTAL — plans → pages → matrix → elevations → count → submittals (always mounted so work survives navigation) */}
          <div style={{ display: view === 'agent-portal' ? 'block' : 'none' }}>
            <AgentPortal jobs={jobs} userName={authProfile?.name || ''} onComplete={() => { loadJobs() }} openRequest={portalOpenReq} />
          </div>

          {/* COUNTERTOP TAKEOFF — runs, AI layout from unit plan, Save to Job, Countertop Layout PDF */}
          <div style={{ display: view === 'countertops' ? 'block' : 'none' }}>
            <CountertopCalc jobs={jobs} initialJobId={ctJumpJobId} />
          </div>

          {/* UPLOAD MFR QUOTE */}
          {view === 'takeoff' && (
            <div style={{ background: '#fff', border: '0.5px solid #e5e5e0', borderRadius: 10, padding: 32, textAlign: 'center', maxWidth: 500, margin: '0 auto' }}>
              <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8 }}>Upload Manufacturer Quote PDF</div>
              <div style={{ fontSize: 12, color: '#888', marginBottom: 24 }}>Select a job then upload the PDF. Claude extracts all unit types, SKUs, and pricing automatically.</div>
              <select onChange={e => setSelectedJob(jobs.find(j => j.id === e.target.value))} style={{ width: '100%', padding: '8px 10px', border: '0.5px solid #ccc', borderRadius: 6, fontSize: 13, marginBottom: 16 }}>
                <option value="">Choose a job...</option>
                {jobs.map(j => <option key={j.id} value={j.id}>{j.name}</option>)}
              </select>
              {selectedJob && (
                <label style={{ display: 'block', border: '1.5px dashed #ccc', borderRadius: 8, padding: 32, cursor: 'pointer', background: '#fafaf8' }}>
                  <div style={{ fontSize: 13, color: '#555' }}>{quoteUploading ? 'AI is parsing your quote...' : 'Drop PDF here or click to upload'}</div>
                  <div style={{ fontSize: 11, color: '#999', marginTop: 4 }}>Leedo · Skyline · SMART · Ukon</div>
                  <input type="file" accept=".pdf,.xlsx,.xlsm" onChange={handleQuoteUpload} style={{ display: 'none' }} disabled={quoteUploading} />
                </label>
              )}
            </div>
          )}

          {/* REMINDERS */}
          {view === 'reminders' && (
            <div style={{ background: '#fff', border: '0.5px solid #e5e5e0', borderRadius: 10, overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <thead><tr style={{ background: '#f5f5f3' }}>
                  {['Due Date', 'Job', 'Type', 'Message', 'Assigned To', ''].map(h => (
                    <th key={h} style={{ padding: '10px 14px', textAlign: 'left', fontWeight: 500, color: '#888', borderBottom: '0.5px solid #e5e5e0', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.4 }}>{h}</th>
                  ))}
                </tr></thead>
                <tbody>
                  {visibleReminders.length === 0
                    ? <tr><td colSpan={6} style={{ padding: 24, textAlign: 'center', color: '#888' }}>No upcoming reminders</td></tr>
                    : visibleReminders.map(r => {
                        const isOverdue = r.due_date <= new Date().toISOString().split('T')[0]
                        return (
                          <tr key={r.id} style={{ borderBottom: '0.5px solid #f0f0ec', background: isOverdue ? '#FCEBEB' : '' }}>
                            <td style={{ padding: '10px 14px', fontWeight: 500, color: isOverdue ? '#A32D2D' : '#333' }}>{r.due_date}</td>
                            <td style={{ padding: '10px 14px' }}>{r.jobs?.name || '—'}</td>
                            <td style={{ padding: '10px 14px', color: '#555' }}>{r.reminder_type}</td>
                            <td style={{ padding: '10px 14px', color: '#555' }}>{r.message}</td>
                            <td style={{ padding: '10px 14px', color: '#555' }}>{r.assigned_to}</td>
                            <td style={{ padding: '10px 14px' }}><button onClick={() => completeReminder(r.id)} style={{ fontSize: 10, padding: '3px 10px', background: '#EAF3DE', color: '#3B6D11', border: 'none', borderRadius: 6, cursor: 'pointer' }}>Mark Done</button></td>
                          </tr>
                        )
                      })
                  }
                </tbody>
              </table>
            </div>
          )}

        </div>
      </div>

      {/* New Job Modal */}
      {showNewJob && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
          <div style={{ background: '#fff', borderRadius: 12, padding: 28, width: 440, maxHeight: '80vh', overflowY: 'auto' }}>
            <div style={{ fontWeight: 500, fontSize: 15, marginBottom: 20 }}>New Job</div>
            {[{ label: 'Project Name *', key: 'name' }, { label: 'General Contractor', key: 'gc_name' }, { label: 'Address', key: 'address' }, { label: 'City', key: 'city' }].map(field => (
              <div key={field.key} style={{ marginBottom: 14 }}>
                <label style={lbl}>{field.label}</label>
                <input value={newJob[field.key] || ''} onChange={e => setNewJob(p => ({ ...p, [field.key]: e.target.value }))} style={inp} />
              </div>
            ))}
            {[{ label: 'Owner', key: 'owner', options: ['Cole', 'Pam', 'Blake'] }, { label: 'Manufacturer', key: 'manufacturer', options: ['TBD', 'Leedo', 'Skyline', 'SMART', 'Ukon', 'Multiple'] }].map(field => (
              <div key={field.key} style={{ marginBottom: 14 }}>
                <label style={lbl}>{field.label}</label>
                <select value={newJob[field.key]} onChange={e => setNewJob(p => ({ ...p, [field.key]: e.target.value }))} style={inp}>
                  {field.options.map(o => <option key={o}>{o}</option>)}
                </select>
              </div>
            ))}
            <div style={{ marginBottom: 20 }}>
              <label style={lbl}>Bid Due Date</label>
              <input type="date" value={newJob.bid_due_date || ''} onChange={e => setNewJob(p => ({ ...p, bid_due_date: e.target.value }))} style={inp} />
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={createJob} style={{ flex: 1, padding: 8, background: '#3C3489', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 13 }}>Create Job</button>
              <button onClick={() => setShowNewJob(false)} style={{ flex: 1, padding: 8, background: '#f5f5f3', border: '0.5px solid #ccc', borderRadius: 6, cursor: 'pointer', fontSize: 13 }}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
