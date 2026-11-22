"use client"

import { useState, useEffect, useCallback, useRef } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { onAppEvent } from "@/lib/app-events"
import { useRealtimeRefetch } from "@/hooks/useRealtimeRefetch"
import { RealtimeStatusDot } from "@/components/shared/RealtimeStatusDot"
import {
  ArrowRightLeft, Clock,
  CheckCircle2, ChevronLeft, ChevronRight, User, Car,
  Phone, Hash, CheckCheck, CircleDot, Search,
  AlertCircle, Mail, Layers, AlertTriangle, Truck,
} from "lucide-react"
import { fmtDateTime } from "@/lib/time-display"
import { PageHeader } from "@/components/ui/PageHeader"
import { StatCard } from "@/components/ui/StatCard"
import { Modal, ConfirmModal } from "@/components/ui/Modal"
import { Button } from "@/components/ui/Button"
import { Input, FieldLabel } from "@/components/ui/Field"
import { Badge, StatusBadge } from "@/components/ui/Badge"
import { useToast } from "@/components/ui/Toast"
import { cn } from "@/lib/utils"
import { inquiryTypeStyle } from "@/lib/ui/status"
import { newInquiryIds, resolveSelectedId, newInquiryToast, escalationHeading, canRecordCustomerDetails, resolveConfirmMessage, inquiryStatusBadges, isUnrecordedBooking } from "@/lib/sales/inquiry-list"
import { LinkAccountModal } from "./LinkAccountModal"
import { logView } from "@/lib/client/log-view"
import { NAME_INPUT_BLOCKED_MESSAGE, joinName, sanitizeNameInput, splitFullName, validateName } from "@/lib/name"
import { ExpiresBadge } from "@/components/shared/RetentionDate"
import { useRetentionPolicy } from "@/hooks/useRetentionPolicy"
import { isExpiringSoon, EXPIRING_SOON_DAYS } from "@/lib/retention/plan"

type InquiryStatus = "open" | "resolved" | "recorded"
type InquiryType   = "Booking" | "Human Response" | "Report"

interface Inquiry {
  id:                string
  psid:              string
  messengerName:     string
  timeElapsed:       string
  escalationDate:    string
  type:              InquiryType
  status:            InquiryStatus
  extractedName:     string | null
  extractedContact:  string | null
  extractedEmail:    string | null
  extractedPlate:    string | null
  extractedVehicle:  string | null
  lastMessage:       string | null
  conflictNote:      string | null
  /** Its data-retention clock: resolved inquiries are deleted after the period. */
  resolvedAt:        string | null
}

type Tab = "all" | "unresolved" | "open" | "recorded" | "resolved" | "expiring"

const TABS: { key: Tab; label: string }[] = [
  { key: "all",        label: "All" },
  { key: "unresolved", label: "Unresolved" },
  { key: "open",       label: "Unrecorded" },
  { key: "recorded",   label: "Recorded" },
  { key: "resolved",   label: "Resolved" },
  { key: "expiring",   label: "Expiring soon" },
]

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 60)  return `${mins} min ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24)   return `${hrs} hour${hrs > 1 ? "s" : ""} ago`
  const days = Math.floor(hrs / 24)
  return `${days} day${days > 1 ? "s" : ""} ago`
}

function getInitials(name: string) {
  return name.split(" ").slice(0, 2).map((n) => n[0]).join("").toUpperCase()
}

export default function InquiryManagement() {
  const toast = useToast()
  const router = useRouter()
  const searchParams = useSearchParams()
  const retention = useRetentionPolicy()
  const tabBarRef = useRef<HTMLDivElement>(null)
  // Inquiry asked for by a notification click, until it is selected.
  const requestedIdRef = useRef<string | null>(null)
  const [inquiries, setInquiries]   = useState<Inquiry[]>([])
  const [loading, setLoading]       = useState(true)
  // ?expiring=1 (the weekly data-retention notice) opens on "Expiring soon".
  const [activeTab, setActiveTab]   = useState<Tab>(() => (searchParams.get("expiring") === "1" ? "expiring" : "all"))
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [search, setSearch]         = useState("")
  // Below 1024px the list and the detail don't fit side by side, so only one
  // shows at a time: picking an inquiry opens its detail, "Back" returns.
  const [narrowView, setNarrowView] = useState<"list" | "detail">("list")

  // Record modal
  const [recordOpen, setRecordOpen] = useState(false)
  const [linkOpen, setLinkOpen]     = useState(false)
  const [recordForm, setRecordForm] = useState({ first_name: "", last_name: "", contact_number: "", email: "", plate_number: "", vehicle_unit: "" })
  const [recording, setRecording]   = useState(false)
  const [recordErrors, setRecordErrors] = useState<Record<string, string>>({})

  // Validation patterns
  const PLATE_RE = /^[A-Z]{1,4}\s?-?\s?\d{1,6}(?:\s?-\s?[A-Z]{1,2})?$/i
  const PHONE_RE = /^(?:\+?63|0)\s?9\d{2}[\s.-]?\d{3}[\s.-]?\d{4}$/
  const EMAIL_RE = /^[\w.+-]+@[\w-]+\.[\w.]+$/

  function validateRecordForm(): Record<string, string> {
    const errs: Record<string, string> = {}
    const { first_name, last_name, contact_number, email, plate_number, vehicle_unit } = recordForm

    // Both parts required; they're joined into the customer's full name.
    const firstError = validateName(first_name, "First name", 127)
    if (firstError) errs.first_name = firstError
    const lastError = validateName(last_name, "Last name", 127)
    if (lastError) errs.last_name = lastError

    if (!contact_number.trim()) {
      errs.contact_number = "Contact number is required."
    } else if (!PHONE_RE.test(contact_number.trim())) {
      errs.contact_number = "Enter a valid PH mobile number (e.g., 09171234567)."
    }

    if (email.trim() && !EMAIL_RE.test(email.trim())) {
      errs.email = "Enter a valid email address (e.g., juan@email.com)."
    }

    if (!plate_number.trim()) {
      errs.plate_number = "Plate number is required."
    } else if (!PLATE_RE.test(plate_number.trim())) {
      errs.plate_number = "Enter a valid plate number (e.g., ABC 1234, ABC-1234)."
    }

    if (!vehicle_unit.trim()) {
      errs.vehicle_unit = "Vehicle unit is required."
    } else if (vehicle_unit.trim().length < 2) {
      errs.vehicle_unit = "Vehicle unit must be at least 2 characters."
    }

    return errs
  }

  // Resolve confirm
  const [resolveTarget, setResolveTarget] = useState<string | null>(null)
  const [resolvingId, setResolvingId]     = useState<string | null>(null)

  // Mirrors `inquiries` so a realtime refresh can diff against the current list
  // without taking a dependency on it (which would resubscribe the channel).
  const inquiriesRef = useRef<Inquiry[]>([])
  useEffect(() => { inquiriesRef.current = inquiries }, [inquiries])

  // Also held in a ref: `load` must have an empty dependency list, because it
  // drives `useEffect(() => { load() }, [load])` — any dependency that changes
  // identity per render would turn that into a refetch loop.
  const toastRef = useRef(toast)
  toastRef.current = toast

  /**
   * `silent` is used by the realtime handler: it refreshes the data without
   * flipping the panel into its loading state, so the list can update under
   * someone who is mid-read.
   */
  const load = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = opts?.silent === true
    const requestAtStart = requestedIdRef.current
    if (!silent) setLoading(true)
    try {
      const res  = await fetch("/api/sales/inquiries")
      const json = await res.json()
      if (!res.ok) throw new Error(json?.error ?? "Failed to load inquiries")

      const shaped: Inquiry[] = (json.inquiries ?? []).map((i: any) => ({
        id:               i.id,
        psid:             i.psid,
        messengerName:    i.messenger_name,
        timeElapsed:      timeAgo(i.escalated_at),
        escalationDate:   fmtDateTime(i.escalated_at),
        type:             i.inquiry_type as InquiryType,
        status:           i.status as InquiryStatus,
        extractedName:    i.extracted_name    ?? null,
        extractedContact: i.extracted_contact ?? null,
        extractedEmail:   i.extracted_email   ?? null,
        extractedPlate:   i.extracted_plate   ?? null,
        extractedVehicle: i.extracted_vehicle ?? null,
        lastMessage:      i.last_message      ?? null,
        conflictNote:     i.conflict_note     ?? null,
        resolvedAt:       i.resolved_at       ?? null,
      }))
      // Announce only escalations that weren't already on screen. Diffing the
      // list (rather than toasting per realtime event) avoids a double-toast
      // when an INSERT is immediately followed by an UPDATE, and avoids toasting
      // when a colleague merely resolves something.
      if (silent) {
        const addedIds = newInquiryIds(inquiriesRef.current.map((i) => i.id), shaped.map((i) => i.id))
        if (addedIds.length > 0) {
          const added = shaped.filter((i) => addedIds.includes(i.id))
          toastRef.current.info(newInquiryToast(added.map((i) => ({ messengerName: i.messengerName, type: i.type }))))
        }
      }

      setInquiries(shaped)
      // Never move someone off the inquiry they are reading — only pick a row
      // when nothing is selected or the selection has disappeared.
      // A notification click may have asked for a specific inquiry. Keep waiting
      // for it if this load started before the request or predates the row;
      // give up (normal fallback) only after a load that started after the
      // request still doesn't contain it.
      const requested = requestedIdRef.current
      const found = requested !== null && shaped.some((i) => i.id === requested)
      const stillPending = requested !== null && !found && requestAtStart !== requested
      setSelectedId((current) => resolveSelectedId(current, shaped, stillPending || found ? requested : null))
      if (!stillPending) requestedIdRef.current = null
    } catch (err) {
      // Was swallowed: an expired session or network error made the list quietly
      // stop updating while realtime events kept arriving.
      console.warn("[inquiries] load failed", err)
    }
    finally { if (!silent) setLoading(false) }
  }, [])

  useEffect(() => { load() }, [load])

  // Deep-link from a notification click (NotificationBell.tsx pushes
  // /dashboard/sales?inquiry={id}). Driven by useSearchParams so a click while
  // this page is already open works too, not just a fresh navigation. Clears
  // the tab/search filters so the row is actually visible, and waits for the
  // inquiry to arrive if it isn't in the list yet (see `load`).
  const requestedParam = searchParams.get("inquiry")
  useEffect(() => {
    if (!requestedParam) return
    requestedIdRef.current = requestedParam
    setActiveTab("all")
    setSearch("")
    setSelectedId(requestedParam)
    setNarrowView("detail")
    if (!inquiriesRef.current.some((i) => i.id === requestedParam)) load({ silent: true })
    else requestedIdRef.current = null
    const url = new URL(window.location.href)
    url.searchParams.delete("inquiry")
    router.replace(url.pathname + url.search)
  }, [requestedParam, router, load])

  // Bring the selected row into view (e.g. after a notification click) — only
  // when the selection itself changes, so scrolling the list isn't fought.
  useEffect(() => {
    if (!selectedId) return
    document.querySelector(`[data-inquiry-id="${selectedId}"]`)?.scrollIntoView({ block: "nearest" })
  }, [selectedId, loading])

  // A new notification (delivered on a lighter RLS path than this table's own
  // change event) is also a cue to refetch.
  useEffect(() => onAppEvent("notification-arrived", () => { load({ silent: true }) }), [load])

  // Realtime: new escalations and status changes made by other staff.
  //
  // Listens to every event, not just INSERT — a colleague claiming, recording,
  // or resolving an inquiry has to reach the other open screens too.
  //
  // The refetch is held in a ref so this effect depends on nothing that changes
  // per render: it previously depended on `load`, which was rebuilt whenever
  // `selectedId` changed, so the channel was torn down and reopened every time
  // someone clicked an inquiry.
  // Supervised (recreated when it drops) and reconciled with a refetch after any
  // gap — Realtime never replays what was missed. See lib/realtime/supervised-channel.ts.
  useRealtimeRefetch("inquiry", () => { load({ silent: true }) }, { catchUp: true })

  useEffect(() => {
    const el = tabBarRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return
      e.preventDefault()
      el.scrollLeft += e.deltaY
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    return () => el.removeEventListener("wheel", onWheel)
  }, [])

  // "Unresolved" == status "open" only — a recorded inquiry already has
  // resolved_at/resolved_by_id stamped server-side the moment it's recorded
  // (see app/api/sales/inquiries/[id]/route.ts), so it's already concluded
  // and shouldn't keep showing up here. "Unrecorded" is the open Booking
  // inquiries only: nothing is recorded for any other type.
  const tabFiltered = activeTab === "all"
    ? inquiries
    : activeTab === "unresolved"
      ? inquiries.filter((i) => i.status === "open")
      : activeTab === "open"
        ? inquiries.filter(isUnrecordedBooking)
        : activeTab === "expiring"
          ? inquiries.filter((i) => retention && isExpiringSoon(i.resolvedAt, retention, new Date()))
          : inquiries.filter((i) => i.status === activeTab)
  const filtered    = search.trim()
    ? tabFiltered.filter((i) => {
        const q = search.toLowerCase()
        return [i.messengerName, i.extractedName, i.extractedVehicle, i.extractedPlate, i.extractedContact, i.extractedEmail]
          .some((f) => f?.toLowerCase().includes(q))
      })
    : tabFiltered

  const selected      = inquiries.find((i) => i.id === selectedId) ?? null

  // Below 1024 the list and detail swap in place and the page itself scrolls,
  // so move the view with them: opening an inquiry jumps to its detail, and
  // "Back" returns to the row it came from. Only on a view change, so the
  // first auto-selected row never yanks the page on load.
  const detailRef   = useRef<HTMLDivElement>(null)
  const prevViewRef = useRef(narrowView)
  useEffect(() => {
    const prev = prevViewRef.current
    prevViewRef.current = narrowView
    if (prev === narrowView || !window.matchMedia("(max-width: 1023px)").matches) return
    if (narrowView === "detail") {
      detailRef.current?.scrollIntoView({ block: "start" })
    } else if (selectedId) {
      document.querySelector(`[data-inquiry-id="${CSS.escape(selectedId)}"]`)?.scrollIntoView({ block: "center" })
    }
  }, [narrowView, selectedId])

  useEffect(() => {
    if (selected) logView("inquiry", selected.extractedName || selected.messengerName)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id])

  const totalCount    = inquiries.length
  const unresolvedCnt = inquiries.filter((i) => i.status === "open").length
  const unrecordedCnt = inquiries.filter(isUnrecordedBooking).length
  const recCount      = inquiries.filter((i) => i.status === "recorded").length
  const resCount      = inquiries.filter((i) => i.status === "resolved").length

  function openRecordModal(inq: Inquiry) {
    setRecordForm({
      // Pre-filled from the chatbot's extracted name, split into First / Last
      // (Sales can correct the split before saving).
      ...(() => {
        const { first, last } = splitFullName(sanitizeNameInput(inq.extractedName ?? ""))
        return { first_name: first, last_name: last }
      })(),
      contact_number: inq.extractedContact ?? "",
      email:          inq.extractedEmail   ?? "",
      plate_number:   inq.extractedPlate   ?? "",
      vehicle_unit:   inq.extractedVehicle ?? "",
    })
    setRecordErrors({})
    setRecordOpen(true)
  }

  async function submitRecord() {
    if (!selected) return

    const errs = validateRecordForm()
    setRecordErrors(errs)
    if (Object.keys(errs).length > 0) return

    setRecording(true)
    setRecordErrors({})
    try {
      const trimmed = {
        full_name:      joinName(recordForm.first_name, recordForm.last_name),
        contact_number: recordForm.contact_number.trim(),
        email:          recordForm.email.trim() || null,
        plate_number:   recordForm.plate_number.trim().toUpperCase(),
        vehicle_unit:   recordForm.vehicle_unit.trim(),
      }
      const crRes  = await fetch("/api/sales/customer-records", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...trimmed, psid: selected.psid }),
      })
      const crJson = await crRes.json()
      if (!crRes.ok) throw new Error(crJson?.error ?? "Failed to create customer record")

      await fetch(`/api/sales/inquiries/${selected.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "recorded" }),
      })

      setInquiries((prev) => prev.map((i) => i.id === selected.id ? { ...i, status: "recorded" } : i))
      setRecordOpen(false)
      toast.success("Customer details recorded.")
    } catch (err: unknown) {
      setRecordErrors({ _submit: err instanceof Error ? err.message : String(err) })
    } finally {
      setRecording(false)
    }
  }

  async function confirmResolve() {
    if (!resolveTarget) return
    setResolvingId(resolveTarget)
    try {
      const res = await fetch(`/api/sales/inquiries/${resolveTarget}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "resolved" }),
      })
      if (res.ok) {
        setInquiries((prev) => prev.map((i) => i.id === resolveTarget ? { ...i, status: "resolved" } : i))
        toast.success("Inquiry marked as resolved.")
      }
    } catch {}
    setResolvingId(null)
    setResolveTarget(null)
  }

  return (
    <div className="flex flex-col gap-5 lg:h-full">
      <PageHeader
        title="Inquiry Management"
        subtitle="Escalated chatbot conversations requiring Sales action."
        actions={<RealtimeStatusDot group="rt:inquiry" />}
      />

      {/* Stats */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <StatCard label="Total" value={totalCount} icon={Layers} tone="total" />
        <StatCard label="Unresolved" value={unresolvedCnt} icon={AlertCircle} tone="delayed" />
        <StatCard label="Unrecorded" value={unrecordedCnt} icon={Clock} tone="pending" />
        <StatCard label="Recorded" value={recCount} icon={ArrowRightLeft} tone="ongoing" />
        <StatCard label="Resolved" value={resCount} icon={CheckCheck} tone="inspection" />
      </div>

      {/* Main Panel */}
      <div className="flex gap-4 lg:min-h-0 lg:flex-1">
        {/* Left: List */}
        <div className={cn(
          "flex w-full flex-col shrink-0 bg-surface border border-border rounded-card lg:w-96 lg:overflow-hidden",
          narrowView === "detail" && "max-lg:hidden",
        )}>
          {/* Tabs */}
          <div ref={tabBarRef} className="flex border-b border-border-subtle px-3 pt-2 gap-0.5 overflow-x-auto overflow-y-hidden scrollbar-none">
            {TABS.map((tab) => (
              <button
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                className={`shrink-0 px-3 py-2 text-xs font-medium whitespace-nowrap transition-colors border-b-2 -mb-px ${
                  activeTab === tab.key
                    ? "border-primary text-primary"
                    : "border-transparent text-muted hover:text-body"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Search */}
          <div className="px-3 py-2 border-b border-border-subtle">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted" />
              <input
                type="text"
                placeholder="Search by name, vehicle…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full pl-8 pr-3 py-1.5 text-xs border border-border rounded-sm focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary"
              />
            </div>
          </div>

          <div className="divide-y divide-border-subtle lg:flex-1 lg:overflow-y-auto">
            {loading ? (
              <p className="text-sm text-muted text-center py-10">Loading…</p>
            ) : filtered.length === 0 ? (
              <p className="text-sm text-muted text-center py-10">
                {activeTab === "expiring"
                  ? `No resolved inquiries are due for deletion in the next ${EXPIRING_SOON_DAYS} days.`
                  : "No inquiries."}
              </p>
            ) : (
              filtered.map((inq) => (
                <button
                  key={inq.id}
                  data-inquiry-id={inq.id}
                  onClick={() => { setSelectedId(inq.id); setNarrowView("detail") }}
                  className={cn(
                    "w-full text-left px-4 py-3.5 flex items-start gap-3 hover:bg-surface-muted transition-colors",
                    selectedId === inq.id && "bg-primary-soft",
                  )}
                >
                  <div className="w-9 h-9 rounded-full bg-surface-muted flex items-center justify-center text-xs font-bold shrink-0 text-body">
                    {inq.extractedName ? getInitials(inq.extractedName) : <User className="w-4 h-4 text-muted" />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-start justify-between gap-1">
                      <span className="text-sm font-semibold text-heading truncate leading-tight">{inq.messengerName}</span>
                      <div className="flex shrink-0 flex-col items-end gap-1">
                        {inquiryStatusBadges(inq).map((b) => (
                          <StatusBadge key={b} status={b} className="text-[10px]" />
                        ))}
                      </div>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <Badge className={cn("text-[10px]", inquiryTypeStyle(inq.type))}>{inq.type}</Badge>
                      {inq.conflictNote && (
                        <AlertTriangle className="w-3 h-3 text-status-warning" aria-label={escalationHeading(inq.conflictNote)} />
                      )}
                    </div>
                    <p className="text-[10px] text-muted mt-1">{inq.timeElapsed}</p>
                    <ExpiresBadge anchor={inq.resolvedAt} policy={retention} className="mt-1" />
                  </div>
                  <ChevronRight className="w-4 h-4 text-muted shrink-0 mt-1" />
                </button>
              ))
            )}
          </div>
        </div>

        {/* Right: Detail */}
        {selected ? (
          <div className={cn(
            "min-w-0 flex-1 scroll-mt-4 bg-surface border border-border rounded-card p-4 sm:p-6 flex flex-col gap-5 lg:overflow-y-auto",
            narrowView === "list" && "max-lg:hidden",
          )}>
            <button
              type="button"
              onClick={() => setNarrowView("list")}
              className="-mb-2 flex items-center gap-1 self-start text-sm font-medium text-primary hover:underline lg:hidden"
            >
              <ChevronLeft className="h-4 w-4" /> Back to inquiries
            </button>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <div className="w-12 h-12 shrink-0 rounded-full bg-surface-muted flex items-center justify-center text-sm font-bold text-body">
                  {selected.extractedName ? getInitials(selected.extractedName) : <User className="w-5 h-5 text-muted" />}
                </div>
                <div className="min-w-0">
                  <p className="truncate text-base font-bold text-heading">{selected.messengerName}</p>
                  <p className="text-xs text-muted mt-0.5">{selected.escalationDate}</p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge className={inquiryTypeStyle(selected.type)}>{selected.type}</Badge>
                {inquiryStatusBadges(selected).map((b) => (
                  <StatusBadge key={b} status={b} />
                ))}
              </div>
            </div>

            <hr className="border-border-subtle" />

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <p className="text-xs font-semibold text-body uppercase tracking-wider">Escalation Date</p>
                <div className="bg-surface-subtle border border-border-subtle rounded-card px-4 py-3 flex items-center gap-3 h-[58px]">
                  <Clock className="w-4 h-4 text-muted shrink-0" />
                  <div>
                    <p className="text-[10px] text-muted">Flagged At</p>
                    <p className="text-sm font-semibold text-body whitespace-nowrap">{selected.escalationDate}</p>
                  </div>
                </div>
              </div>
              <div className="space-y-2">
                <p className="text-xs font-semibold text-body uppercase tracking-wider">Messenger Identity</p>
                <div className="bg-surface-subtle border border-border-subtle rounded-card px-4 py-3 flex items-center gap-3 h-[58px]">
                  <Hash className="w-4 h-4 text-muted shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="text-[10px] text-muted">Page-Scoped ID</p>
                    <p className="text-sm font-mono font-semibold text-body truncate">{selected.psid}</p>
                  </div>
                  <button
                    onClick={() => setLinkOpen(true)}
                    className="shrink-0 text-xs font-semibold text-primary hover:underline"
                  >
                    Link Account
                  </button>
                </div>
              </div>
            </div>

            {selected.conflictNote && (
              <div className="flex items-start gap-3 rounded-card border border-status-warning/30 bg-status-warning/10 px-4 py-3">
                <AlertTriangle className="w-4 h-4 text-status-warning shrink-0 mt-0.5" />
                <div>
                  <p className="text-xs font-semibold text-status-warning uppercase tracking-wider">{escalationHeading(selected.conflictNote)}</p>
                  <p className="text-sm text-status-warning mt-1">{selected.conflictNote}</p>
                </div>
              </div>
            )}

            <div className="space-y-2">
              <p className="text-xs font-semibold text-body uppercase tracking-wider">AI-Extracted Fields</p>
              <div className="bg-surface-subtle border border-border-subtle rounded-card divide-y divide-border-subtle overflow-hidden">
                <FieldRow label="Full name"      value={selected.extractedName}    icon={<User  className="w-3.5 h-3.5 text-muted" />} />
                <FieldRow label="Plate number"   value={selected.extractedPlate}   icon={<Car   className="w-3.5 h-3.5 text-muted" />} />
                <FieldRow label="Vehicle unit"   value={selected.extractedVehicle} icon={<Truck className="w-3.5 h-3.5 text-muted" />} />
                <FieldRow label="Contact number" value={selected.extractedContact} icon={<Phone className="w-3.5 h-3.5 text-muted" />} />
                <FieldRow label="Email"          value={selected.extractedEmail}   icon={<Mail  className="w-3.5 h-3.5 text-muted" />} />
              </div>
            </div>

            <div className="mt-auto pt-4 flex flex-col gap-3">
              {canRecordCustomerDetails(selected) && (
                <div>
                  <button
                    onClick={() => openRecordModal(selected)}
                    disabled={!selected.extractedName || !selected.extractedContact || !selected.extractedPlate || !selected.extractedVehicle}
                    className="w-full py-2.5 rounded-card bg-primary text-white text-sm font-semibold hover:bg-primary-hover transition-colors flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-primary"
                  >
                    <ArrowRightLeft className="w-4 h-4" />
                    Record Customer Details
                  </button>
                  {(!selected.extractedName || !selected.extractedContact || !selected.extractedPlate || !selected.extractedVehicle) && (
                    <p className="text-[10px] text-muted text-center mt-2 px-4">
                      AI fields must be populated before recording details.
                    </p>
                  )}
                </div>
              )}

              {selected.status === "recorded" && (
                <div className="flex items-center justify-center gap-2 py-2.5 rounded-card bg-primary/10 border border-primary/30 text-primary text-sm font-medium">
                  <CheckCircle2 className="w-4 h-4" />
                  Customer Details Recorded
                </div>
              )}

              {selected.status === "open" && (
                <button
                  onClick={() => setResolveTarget(selected.id)}
                  disabled={resolvingId === selected.id}
                  className="w-full py-2.5 rounded-card border border-border text-body text-sm font-medium hover:bg-surface-muted transition-colors flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  <CircleDot className="w-4 h-4" />
                  Mark as Resolved
                </button>
              )}

              {selected.type === "Booking" && selected.status === "open" && (
                <p className="text-[10px] text-muted text-center px-4">
                  Record = the booking went ahead. Resolve = it didn&apos;t; nothing is saved to Customer Records.
                </p>
              )}

              {selected.status === "resolved" && (
                <div className="flex items-center justify-center gap-2 py-2.5 rounded-card bg-surface-subtle border border-border text-body text-sm font-medium">
                  <CheckCheck className="w-4 h-4" />
                  Resolved
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className={cn(
            "flex-1 bg-surface border border-border rounded-card flex items-center justify-center",
            narrowView === "list" && "max-lg:hidden",
          )}>
            <p className="text-sm text-muted">Select an inquiry to view details.</p>
          </div>
        )}
      </div>

      <ConfirmModal
        open={resolveTarget !== null}
        onClose={() => setResolveTarget(null)}
        onConfirm={confirmResolve}
        title="Mark as Resolved?"
        message={resolveConfirmMessage(inquiries.find((i) => i.id === resolveTarget)?.type ?? "")}
        confirmLabel="Confirm"
        loading={!!resolvingId}
        icon={CheckCheck}
      />

      <Modal
        open={recordOpen && !!selected}
        onClose={() => setRecordOpen(false)}
        title="Record Customer Details"
        size="md"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRecordOpen(false)}>
              Cancel
            </Button>
            <Button onClick={submitRecord} disabled={recording}>
              {recording ? "Recording…" : "Record & Save"}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {[
            { label: "First Name *", key: "first_name", type: "text", placeholder: "e.g. Juan" },
            { label: "Last Name *", key: "last_name", type: "text", placeholder: "e.g. Dela Cruz" },
            { label: "Contact Number *", key: "contact_number", type: "tel", placeholder: "e.g. 09171234567" },
            { label: "Email", key: "email", type: "email", placeholder: "e.g. juan@email.com" },
            { label: "Plate Number *", key: "plate_number", type: "text", placeholder: "e.g. ABC 1234" },
            { label: "Vehicle Unit *", key: "vehicle_unit", type: "text", placeholder: "e.g. 2025 Black Toyota Fortuner" },
          ].map(({ label, key, type, placeholder }) => (
            <div key={key}>
              <FieldLabel>{label}</FieldLabel>
              <Input
                type={type}
                value={(recordForm as Record<string, string>)[key]}
                onChange={(e) => {
                  // Name parts drop digits/emoji as typed, with a hint so the
                  // blocked keystroke isn't silently ignored.
                  if (key === "first_name" || key === "last_name") {
                    const clean = sanitizeNameInput(e.target.value)
                    setRecordForm((prev) => ({ ...prev, [key]: clean }))
                    setRecordErrors((prev) => {
                      const n = { ...prev }
                      if (clean !== e.target.value.normalize("NFC")) n[key] = NAME_INPUT_BLOCKED_MESSAGE
                      else delete n[key]
                      return n
                    })
                    return
                  }
                  setRecordForm((prev) => ({ ...prev, [key]: e.target.value }))
                  if (recordErrors[key])
                    setRecordErrors((prev) => {
                      const n = { ...prev }
                      delete n[key]
                      return n
                    })
                }}
                placeholder={placeholder}
                invalid={!!recordErrors[key]}
              />
              {recordErrors[key] && <p className="mt-1 text-[11px] text-status-delayed">{recordErrors[key]}</p>}
            </div>
          ))}
        </div>
        {recordErrors._submit && <p className="mt-3 text-xs text-status-delayed">{recordErrors._submit}</p>}
      </Modal>

      {selected && (
        <LinkAccountModal
          open={linkOpen}
          onClose={() => setLinkOpen(false)}
          psid={selected.psid}
        />
      )}
    </div>
  )
}

function FieldRow({ label, value, icon }: { label: string; value: string | null; icon: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between px-4 py-3">
      <div className="flex items-center gap-2 text-xs text-body">
        {icon}
        {label}
      </div>
      <span className={`text-sm font-semibold ${value ? "text-primary" : "text-muted"}`}>
        {value ?? "—"}
      </span>
    </div>
  )
}
