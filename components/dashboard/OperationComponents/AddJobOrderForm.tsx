"use client"

import { useState, useEffect, useRef, useMemo } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { CheckCircle2, User, Phone, Mail, IdCard, Car, Info } from "lucide-react"
import { validateJobStages } from "@/lib/operations/job-stage-validation"
import ServiceOverridePanel, { type Stage } from "./ServiceOverridePanel"
import JobOrderConfirmDialog, { type JobOrderSummary } from "./JobOrderConfirmDialog"
import { fmtDateTime } from "@/lib/time-display"
import { requiredTeamRoles, teamAssignmentErrors, teamAssignmentHint } from "@/lib/operations/required-team"
import { normalizePhone } from "@/lib/phone"
import { applyTriggerEdit, clearMatch, plateConflict, emailConflict, type MatchField } from "@/lib/operations/customer-match"
import { useOnlineStatus } from "@/hooks/useOnlineStatus"
import { enqueue, get as getQueued } from "@/lib/offline/outbox"
import { queuedVehicles, isVehicleQueued } from "@/lib/offline/queued-vehicles"
import { useOfflineSyncContext } from "./OfflineSyncContext"
import { useToast } from "@/components/ui/Toast"
import { isTechnicianAvailableToday } from "@/lib/technician-availability"
import { workloadLabel } from "@/lib/operations/workload"
import { orderStagesByCategory } from "@/lib/operations/stage-order"
import { headPickerNote, workingDayFromDateKey } from "@/lib/operations/head-coverage"
import { NAME_INPUT_BLOCKED_MESSAGE, joinName, sanitizeNameInput, splitFullName, validateName } from "@/lib/name"
import { formatOperatingHours, isWithinOperatingHours, fmtTime12h, DEFAULT_OPERATING_DAYS, DEFAULT_OPERATING_OPEN_TIME, DEFAULT_OPERATING_CLOSE_TIME, type Weekday, type Holiday } from "@/types/chatbot"

interface CustomerRecord {
  /** The vehicle's id (customer_record). */
  id:             string
  /** The person the vehicle belongs to — one customer can have several vehicles. */
  customer_id:    string
  full_name:      string
  contact_number: string
  email:          string | null
  plate_number:   string
  vehicle_unit:   string | null
  has_active_job: boolean
  /** How job updates reach this customer on Messenger; null = they don't. */
  messenger_via?: "own" | "booked_by" | null
}

interface Service {
  id:                      string
  name:                    string
  service_type:            string | null
  description:             string | null
  estimated_duration_mins: number
}

interface HeadTech {
  id:          string
  full_name:   string
  role:        "head_detailer" | "head_installer"
  active_jobs: number
  /** Set by Operations in the Technician module (absent from older payloads). */
  is_available?:     boolean
  available_days?:   string[]
  availability_override_date?: string | null
}

const ALL_WEEK = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
const headAvailability = (t: HeadTech) => ({
  is_available: t.is_available ?? true,
  available_days: t.available_days ?? ALL_WEEK,
  availability_override_date: t.availability_override_date ?? null,
})

interface CrewMember {
  id:               string
  full_name:        string
  role:             "detailer" | "installer"
  is_available:     boolean
  on_job:           boolean
  /** Active job orders they're already on. Informational only — crew work as
   *  a team and can be on several jobs at once. */
  active_jobs?:     number
  available_days:   string[]
  work_start_time:  string
  work_end_time:    string
  availability_override_date: string | null
}

const STAGES_INVALID_MSG = "Fix the highlighted stages in the service panel."

interface FieldErrors {
  customer?:      string
  customerName?:  string
  customerFirstName?: string
  customerLastName?:  string
  contactNumber?: string
  plateNumber?:   string
  email?:         string
  vehicleUnit?:   string
  service?:       string
  stages?:        string
  scheduledAt?:   string
  headDetailer?:  string
  headInstaller?: string
  detailers?:     string
  installers?:    string
}

function inputCls(hasError?: boolean, locked?: boolean) {
  if (locked) return "w-full border border-border rounded-sm px-3 py-2 text-sm text-body bg-surface-muted cursor-not-allowed focus:outline-none"
  return `w-full border ${hasError ? "border-status-delayed focus:ring-status-delayed/30 bg-status-delayed/10" : "border-border focus:ring-primary/30 bg-surface"} rounded-sm px-3 py-2 text-sm text-body focus:outline-none focus:ring-2`
}

function selectCls(hasError?: boolean) {
  return `${inputCls(hasError)} disabled:opacity-50`
}

/** Shown under a head select when the picked head is off on the job's day. */
function HeadAvailabilityWarning({ note, role }: { note: string | null; role: string }) {
  if (!note) return null
  return (
    <p className="text-xs text-status-warning">
      {note}. You can still assign them, but the job order will show a warning to assign a substitute {role} until an
      available one covers it.
    </p>
  )
}

function FieldError({ msg }: { msg?: string }) {
  if (!msg) return null
  return <p className="text-xs text-status-delayed mt-1">{msg}</p>
}

function CrewCheckboxList({
  label,
  members,
  selected,
  onToggle,
  loading,
  required,
  error,
}: {
  label:     string
  members:   CrewMember[]
  selected:  Set<string>
  onToggle:  (id: string) => void
  loading:   boolean
  required?: boolean
  error?:    string
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label className="text-xs font-medium text-body">
        {label}
        {required && <span className="text-status-delayed ml-0.5">*</span>}
        {selected.size > 0 && (
          <span className="ml-1.5 text-primary font-semibold">({selected.size} selected)</span>
        )}
      </label>
      {loading ? (
        <p className="text-xs text-muted py-2">Loading…</p>
      ) : members.length === 0 ? (
        <p className="text-xs text-muted py-2">No available {label.toLowerCase()} at the moment.</p>
      ) : (
        <div className={`border rounded-sm divide-y divide-border-subtle max-h-40 overflow-y-auto ${error ? "border-status-delayed bg-status-delayed/10" : "border-border"}`}>
          {members.map((c) => {
            // Being on other jobs never blocks — only availability does.
            const disabled = !c.is_available
            const jobs = c.active_jobs ?? (c.on_job ? 1 : 0)
            return (
              <label
                key={c.id}
                className={`flex items-center gap-3 px-3 py-2.5 ${disabled ? "bg-surface-subtle cursor-not-allowed" : "hover:bg-surface-muted cursor-pointer"}`}
              >
                <input
                  type="checkbox"
                  checked={selected.has(c.id)}
                  onChange={() => !disabled && onToggle(c.id)}
                  disabled={disabled}
                  className="w-4 h-4 rounded border-border disabled:opacity-40"
                />
                <div className="flex-1 min-w-0">
                  <p className={`text-sm truncate ${disabled ? "text-muted" : "text-body"}`}>{c.full_name}</p>
                </div>
                <span className={`shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded-full ${
                  !c.is_available
                    ? "bg-surface-muted text-muted"
                    : jobs > 0
                      ? "bg-orange-100 text-status-rework"
                      : "bg-status-inspection/10 text-status-inspection"
                }`}>
                  {!c.is_available ? "Unavailable" : workloadLabel(jobs)}
                </span>
              </label>
            )
          })}
        </div>
      )}
      <FieldError msg={error} />
    </div>
  )
}

export default function AddJobOrderForm() {
  const router        = useRouter()
  const toast         = useToast()
  const redirectTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const plateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [customers,   setCustomers]   = useState<CustomerRecord[]>([])
  const [services,    setServices]    = useState<Service[]>([])
  const [headTechs,   setHeadTechs]   = useState<HeadTech[]>([])
  const [crewMembers, setCrewMembers] = useState<CrewMember[]>([])
  const [loadingRefs, setLoadingRefs] = useState(true)
  // Admin → AI Configuration's Operating Hours — defaults to the shop's
  // actual current hours while this loads, so the field never flashes wrong.
  const [operatingHours, setOperatingHours] = useState<{
    operating_days: Weekday[]
    operating_open_time: string
    operating_close_time: string
    holidays: Holiday[]
  }>({
    operating_days: DEFAULT_OPERATING_DAYS,
    operating_open_time: DEFAULT_OPERATING_OPEN_TIME,
    operating_close_time: DEFAULT_OPERATING_CLOSE_TIME,
    holidays: [],
  })

  const [useManualCustomer,    setUseManualCustomer]    = useState(false)
  const [selectedCustomerId,   setSelectedCustomerId]   = useState<string | null>(null)
  // Typed as First + Last (both required); `manualCustomerName` is always the
  // joined full name, which is what matching, suggestions and the payload use.
  const [manualFirstName,      setManualFirstName]      = useState("")
  const [manualLastName,       setManualLastName]       = useState("")
  const [manualCustomerName,   setManualCustomerName]   = useState("")
  const [manualContactNumber,  setManualContactNumber]  = useState("")
  const [manualEmail,          setManualEmail]          = useState("")
  const [manualPlateNumber,    setManualPlateNumber]    = useState("")
  const [manualVehicleUnit,    setManualVehicleUnit]    = useState("")
  const [matchedCustomer,      setMatchedCustomer]      = useState<CustomerRecord | null>(null)
  // Which field actually found the match — that one field stays editable (so
  // it can be corrected/cleared to search again); everything else locks.
  const [matchSource,          setMatchSource]          = useState<MatchField | null>(null)
  // Set when matchedCustomer came from clicking a name suggestion rather than
  // the shared phone/plate/email auto-match trigger (lib/operations/customer-match.ts
  // deliberately never matches on name) — see nameSuggestions below. Kept
  // separate from matchSource instead of widening its type, since that type
  // is shared with the matching module's own contract.
  const [isNameMatch,          setIsNameMatch]          = useState(false)

  const [selectedServiceType,     setSelectedServiceType]     = useState<string | null>(null)
  const [selectedServiceId,       setSelectedServiceId]       = useState<string | null>(null)
  const [customServiceName,       setCustomServiceName]       = useState("")
  const [customDescription,       setCustomDescription]       = useState("")
  const [customDurationMins,      setCustomDurationMins]      = useState<number | null>(null)
  const [originalStages,          setOriginalStages]          = useState<Stage[]>([])
  const [customStages,            setCustomStages]            = useState<Stage[]>([])
  const [stagesLoading,           setStagesLoading]           = useState(false)
  const [stagesUnavailable,       setStagesUnavailable]       = useState(false)
  // Every non-archived service's stages, bulk-fetched once on mount (see
  // /api/operations/job-management/all-service-stages) — pre-warmed by the
  // service worker so switching services works instantly, online or offline,
  // instead of relying on whichever specific services were clicked before.
  const [allServiceStages,        setAllServiceStages]        = useState<Record<string, Stage[]>>({})
  const [selectedHeadDetailerId,  setSelectedHeadDetailerId]  = useState<string | null>(null)
  const [selectedHeadInstallerId, setSelectedHeadInstallerId] = useState<string | null>(null)
  const [selectedDetailerIds,     setSelectedDetailerIds]     = useState<Set<string>>(new Set())
  const [selectedInstallerIds,    setSelectedInstallerIds]    = useState<Set<string>>(new Set())
  const [scheduledAt,             setScheduledAt] = useState("")

  const [loading,        setLoading]        = useState(false)
  const [fieldErrors,    setFieldErrors]    = useState<FieldErrors>({})
  // Per-stage problems in the Service Override panel. Computed live so a
  // message clears the moment its stage is fixed, but only shown once a
  // submit has been attempted (a stage just added is empty by design).
  const [showStageErrors, setShowStageErrors] = useState(false)
  const [apiError,       setApiError]       = useState<string | null>(null)
  const [success,        setSuccess]        = useState(false)
  const [queued,         setQueued]         = useState(false)
  const isOnline = useOnlineStatus()
  // Job orders still waiting in this device's outbox. The server can't see
  // them until they sync, so the form itself has to stop a second one being
  // queued for the same vehicle.
  const { queuedItems } = useOfflineSyncContext()
  const queuedVehicleSet = useMemo(() => queuedVehicles(queuedItems), [queuedItems])
  const [showConfirm,    setShowConfirm]    = useState(false)
  const [confirmSummary, setConfirmSummary] = useState<JobOrderSummary | null>(null)

  // Which teams this job needs, from its stages' categories (see
  // lib/operations/required-team.ts). A team the job has no stages for is
  // hidden and never required or submitted — any selection made while it was
  // still needed is simply ignored, and comes back if the stages do.
  const teamNeeds = useMemo(() => requiredTeamRoles(customStages), [customStages])
  const effHeadDetailerId  = teamNeeds.detailer  ? selectedHeadDetailerId  : null
  const effHeadInstallerId = teamNeeds.installer ? selectedHeadInstallerId : null
  const effDetailerIds     = teamNeeds.detailer  ? [...selectedDetailerIds]  : []
  const effInstallerIds    = teamNeeds.installer ? [...selectedInstallerIds] : []

  useEffect(() => {
    return () => {
      if (redirectTimer.current) clearTimeout(redirectTimer.current)
      if (plateTimerRef.current) clearTimeout(plateTimerRef.current)
    }
  }, [])

  useEffect(() => {
    async function loadRefs() {
      setLoadingRefs(true)
      try {
        // Each request falls back on its own. Offline, one that isn't in the
        // service worker's cache rejects — that must not discard the others
        // (services, stages) that are.
        let servicesFailed = false
        const [cRes, sRes, tRes, stagesRes, hoursRes] = await Promise.all([
          fetch("/api/operations/job-management/list-customers")
            .then((r) => (r.ok ? r.json() : { customers: [] }))
            .catch(() => ({ customers: [] })),
          fetch("/api/operations/job-management/list-services")
            .then((r) => (r.ok ? r.json() : { services: [] }))
            .catch(() => {
              servicesFailed = true
              return { services: [] }
            }),
          fetch("/api/operations/job-management/list-technicians")
            .then((r) => (r.ok ? r.json() : { technicians: [], crew_members: [] }))
            .catch(() => ({ technicians: [], crew_members: [] })),
          fetch("/api/operations/job-management/all-service-stages")
            .then((r) => (r.ok ? r.json() : { stagesByService: {} }))
            .catch(() => ({ stagesByService: {} })),
          fetch("/api/operations/job-management/operating-hours")
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null),
        ])
        if (servicesFailed) setApiError("Failed to load form data. Please refresh.")
        setCustomers(cRes.customers ?? [])
        setServices(sRes.services ?? [])
        setHeadTechs(tRes.technicians ?? [])
        setCrewMembers(tRes.crew_members ?? [])
        setAllServiceStages(stagesRes.stagesByService ?? {})
        if (hoursRes) {
          setOperatingHours({
            operating_days: hoursRes.operating_days ?? DEFAULT_OPERATING_DAYS,
            operating_open_time: hoursRes.operating_open_time ?? DEFAULT_OPERATING_OPEN_TIME,
            operating_close_time: hoursRes.operating_close_time ?? DEFAULT_OPERATING_CLOSE_TIME,
            holidays: hoursRes.holidays ?? [],
          })
        } // else keep the shop's actual current-hours default already in state
      } catch {
        setApiError("Failed to load form data. Please refresh.")
      } finally {
        setLoadingRefs(false)
      }
    }
    loadRefs()
  }, [])

  // Sets the full name from outside the two name boxes (a matched customer,
  // a cleared match) and keeps First / Last in step with it.
  function setCustomerName(full: string) {
    const { first, last } = splitFullName(full)
    setManualFirstName(first)
    setManualLastName(last)
    setManualCustomerName(full)
  }

  // One of the two name boxes changed: drop digits/emoji as typed (with a
  // hint so the blocked keystroke isn't silently ignored), then re-join.
  function setNamePart(part: "first" | "last", raw: string) {
    const clean = sanitizeNameInput(raw)
    const first = part === "first" ? clean : manualFirstName
    const last  = part === "last"  ? clean : manualLastName
    setManualFirstName(first)
    setManualLastName(last)
    setManualCustomerName(joinName(first, last))
    const key = part === "first" ? "customerFirstName" : "customerLastName"
    if (clean !== raw.normalize("NFC")) setFieldErrors((prev) => ({ ...prev, [key]: NAME_INPUT_BLOCKED_MESSAGE }))
    else clearField(key)
  }

  // Plate, phone, and email can each find an existing customer record. Only
  // the field being edited decides the match (see lib/operations/customer-match.ts)
  // — deriving it from every field on every keystroke used to re-fill the one
  // being edited from another auto-filled field, so it couldn't be backspaced.
  // Customer name isn't a match key: two different customers can share one.
  function handleTriggerEdit(field: MatchField, value: string) {
    const next = applyTriggerEdit(
      {
        matched: matchedCustomer,
        source:  matchSource,
        fields: {
          name: manualCustomerName, phone: manualContactNumber, email: manualEmail,
          plate: manualPlateNumber, vehicle: manualVehicleUnit,
        },
      },
      customers,
      field,
      value,
    )
    setMatchedCustomer(next.matched)
    setMatchSource(next.source)
    setCustomerName(next.fields.name)
    setManualContactNumber(next.fields.phone)
    setManualEmail(next.fields.email)
    setManualPlateNumber(next.fields.plate)
    setManualVehicleUnit(next.fields.vehicle)
    clearField(field === "phone" ? "contactNumber" : field === "plate" ? "plateNumber" : "email")
  }

  // "Not this customer" — back to a blank manual form.
  function handleClearMatch() {
    const blank = clearMatch<CustomerRecord>()
    setMatchedCustomer(blank.matched)
    setMatchSource(blank.source)
    setCustomerName(blank.fields.name)
    setManualContactNumber(blank.fields.phone)
    setManualEmail(blank.fields.email)
    setManualPlateNumber(blank.fields.plate)
    setManualVehicleUnit(blank.fields.vehicle)
    setIsNameMatch(false)
    setFieldErrors({})
    setShowStageErrors(false)
  }

  // Name is deliberately never an auto-match trigger (see handleTriggerEdit) —
  // two different customers can share a name, so this only ever *suggests*
  // candidates for staff to confirm with a click, never locks anything by
  // itself. Grouped by customer so someone with several vehicles on file
  // appears once, same as the "Select from records" search below.
  const nameSuggestions = useMemo(() => {
    const q = manualCustomerName.trim().toLowerCase()
    if (!useManualCustomer || matchedCustomer || q.length < 2) return []
    // A customer can have several vehicle rows, and only one is picked to
    // represent them here — but messenger_via is computed per-vehicle
    // (lib/messenger/recipient.ts falls back to who booked THAT vehicle when
    // the customer has no Messenger account of their own), so an arbitrary
    // row could under-report a link that a sibling vehicle actually has.
    // Prefer the customer's own account ("own", true for every one of their
    // rows alike) over a booking-specific link ("booked_by") over no link at
    // all, so the picked row never claims "no Messenger" when another of
    // their vehicles proves otherwise.
    const linkRank = (via: CustomerRecord["messenger_via"]) => (via === "own" ? 0 : via === "booked_by" ? 1 : 2)
    const bestPerCustomer = new Map<string, CustomerRecord>()
    for (const c of customers) {
      if (!c.full_name.toLowerCase().includes(q)) continue
      const current = bestPerCustomer.get(c.customer_id)
      if (!current || linkRank(c.messenger_via) < linkRank(current.messenger_via)) {
        bestPerCustomer.set(c.customer_id, c)
      }
    }
    return [...bestPerCustomer.values()]
  }, [manualCustomerName, customers, matchedCustomer, useManualCustomer])

  // Confirms "this is the same person" — fills identity fields from them, but
  // leaves Plate/Vehicle blank since the whole point is a brand-new vehicle,
  // unlike handleTriggerEdit's phone/plate/email match (which fills every
  // field, since that trigger implies the exact vehicle might already exist).
  function selectNameSuggestion(c: CustomerRecord) {
    setMatchedCustomer(c)
    setIsNameMatch(true)
    setCustomerName(c.full_name)
    setManualContactNumber(c.contact_number)
    setManualEmail(c.email ?? "")
    clearField("customerName")
    clearField("contactNumber")
    clearField("email")
  }

  function clearField(key: keyof FieldErrors) {
    setFieldErrors((prev) => { const next = { ...prev }; delete next[key]; return next })
  }

  // Fallback for a service not in the bulk all-service-stages snapshot (e.g.
  // created after the last online pre-warm) — a live, single-service fetch.
  async function fetchStages(serviceId: string) {
    setStagesLoading(true)
    setStagesUnavailable(false)
    try {
      const res  = await fetch(`/api/operations/job-management/service-stages?serviceId=${serviceId}`)
      const json = await res.json()
      const stages: Stage[] = json.stages ?? []
      setOriginalStages(stages)
      setCustomStages(stages)
    } catch {
      // Couldn't reach the server and this service wasn't in the bulk
      // snapshot either — genuinely unknown, not "zero stages". Flag it so
      // ServiceOverridePanel shows an honest message instead of the same
      // text a real zero-stage service gets.
      setStagesUnavailable(true)
    } finally {
      setStagesLoading(false)
    }
  }

  const selectedCustomer = !useManualCustomer
    ? customers.find((c) => c.id === selectedCustomerId) ?? null
    : null

  const selectedService = services.find((s) => s.id === selectedServiceId) ?? null

  const uniqueServiceTypes = useMemo(
    () => [...new Set(services.map((s) => s.service_type).filter(Boolean))] as string[],
    [services]
  )

  const availableServices = useMemo(
    () => (selectedServiceType ? services.filter((s) => s.service_type === selectedServiceType) : []),
    [selectedServiceType, services]
  )

  function handleServiceTypeChange(type: string | null) {
    setSelectedServiceType(type)
    setSelectedServiceId(null)
    setCustomServiceName("")
    setCustomDescription("")
    setCustomDurationMins(null)
    setOriginalStages([])
    setCustomStages([])
    setStagesUnavailable(false)
    clearField("service")
  }

  function handleServiceClear() {
    setSelectedServiceId(null)
    setCustomDescription("")
    setCustomDurationMins(null)
    setOriginalStages([])
    setCustomStages([])
    setStagesUnavailable(false)
  }

  function handleServiceSelect(svc: Service) {
    setSelectedServiceId(svc.id)
    setCustomServiceName(svc.name)
    setCustomDescription(svc.description ?? "")
    setCustomDurationMins(null)
    setStagesUnavailable(false)

    // Bulk snapshot (see all-service-stages, fetched once on mount) covers
    // this service — use it directly, no network round-trip, works offline.
    // A present key (even []) means this is a known, genuinely-empty service;
    // only an absent key (unknown to the snapshot) falls back to a live fetch.
    const known = allServiceStages[svc.id]
    if (known) {
      setOriginalStages(known)
      setCustomStages(known)
      setStagesLoading(false)
    } else {
      setOriginalStages([])
      setCustomStages([])
      fetchStages(svc.id)
    }
  }

  function handleResetOverrides() {
    if (!selectedService) return
    setCustomServiceName(selectedService.name)
    setCustomDescription(selectedService.description ?? "")
    setCustomDurationMins(null)
    setCustomStages(originalStages)
  }


  const PHONE_RE = /^(09|\+639)\d{9}$/
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

  // After an auto-fetch the plate/email are editable, so they can now collide
  // with ANOTHER customer's record — flagged live, and again by the server.
  const PLATE_DUPLICATE_MSG = "That plate number is already on file for another customer record."
  const EMAIL_DUPLICATE_MSG = "This email is already registered to another customer."
  const plateDuplicate = matchedCustomer ? plateConflict(customers, matchedCustomer, manualPlateNumber) : null
  const emailDuplicate = matchedCustomer ? emailConflict(customers, matchedCustomer, manualEmail) : null
  const PLATE_QUEUED_MSG = "A job order for this vehicle is already waiting to sync on this device."
  // `!queued`: once this form's own job order is queued, its plate is in the
  // outbox too — don't flag it against itself while the redirect is pending.
  const plateQueued = !queued && isVehicleQueued(queuedVehicleSet, { plate: manualPlateNumber })
  const plateLiveError = plateDuplicate ? PLATE_DUPLICATE_MSG : plateQueued ? PLATE_QUEUED_MSG : undefined

  const stageProblems = useMemo(() => validateJobStages(customStages), [customStages])

  function validate(): FieldErrors {
    const errs: FieldErrors = {}
    if (!useManualCustomer && !selectedCustomerId)
      errs.customer = "Please select a customer."
    if (useManualCustomer) {
      // A matched customer's name is locked to their record, so only a typed
      // name is checked — and a typed one needs both a first and last name.
      if (matchedCustomer) {
        if (!manualCustomerName.trim()) errs.customerName = "Customer name is required."
      } else {
        const firstError = validateName(manualFirstName, "First name", 127)
        if (firstError) errs.customerFirstName = firstError
        const lastError = validateName(manualLastName, "Last name", 127)
        if (lastError) errs.customerLastName = lastError
      }
      const rawPhone = manualContactNumber.replace(/[\s\-]/g, "")
      if (!rawPhone)
        errs.contactNumber = "Contact number is required."
      else if (!PHONE_RE.test(rawPhone))
        errs.contactNumber = "Must be a valid PH mobile number (e.g., 09XX-XXX-XXXX)."
      if (!manualPlateNumber.trim())
        errs.plateNumber = "Plate number is required."
      else if (plateDuplicate)
        errs.plateNumber = PLATE_DUPLICATE_MSG
      else if (plateQueued)
        errs.plateNumber = PLATE_QUEUED_MSG
      if (!manualEmail.trim())
        errs.email = "Email is required."
      else if (!EMAIL_RE.test(manualEmail.trim()))
        errs.email = "Enter a valid email address (e.g., juan@email.com)."
      else if (emailDuplicate)
        errs.email = EMAIL_DUPLICATE_MSG
      if (!manualVehicleUnit.trim())
        errs.vehicleUnit = "Vehicle unit is required."
    }
    if (!selectedServiceType) {
      errs.service = "Please select a service type."
    } else if (!selectedServiceId) {
      errs.service = "Please select a service name from the panel."
    }
    if (Object.keys(stageProblems).length > 0) {
      errs.stages = STAGES_INVALID_MSG
    }
    if (!scheduledAt) {
      errs.scheduledAt = isPPF
        ? "Please set a scheduled date."
        : "Please set a scheduled date and time."
    } else {
      const now = new Date()
      if (isPPF) {
        if (scheduledAt < todayStr) {
          errs.scheduledAt = "Scheduled date cannot be in the past."
        } else {
          // Local midnight for the picked calendar day — not `new Date(dateStr)`,
          // which parses a bare "YYYY-MM-DD" as UTC and can land on the wrong
          // weekday for a browser whose local offset crosses midnight.
          const [y, m, d] = scheduledAt.split("-").map(Number)
          const check = isWithinOperatingHours(operatingHours, new Date(y, (m ?? 1) - 1, d ?? 1))
          if (check.reason === "holiday") {
            errs.scheduledAt = `That date is closed for ${check.holidayLabel}.`
          } else if (check.reason === "closed_day") {
            errs.scheduledAt = `That date is closed. Open days: ${formatOperatingHours(operatingHours)}`
          }
        }
      } else {
        const selected = new Date(scheduledAt)
        if (selected <= now) {
          errs.scheduledAt = "Scheduled date and time cannot be in the past."
        } else {
          const check = isWithinOperatingHours(operatingHours, selected)
          if (check.reason === "holiday") {
            errs.scheduledAt = `That date is closed for ${check.holidayLabel}.`
          } else if (check.reason === "closed_day") {
            errs.scheduledAt = `That date is closed. Open days: ${formatOperatingHours(operatingHours)}`
          } else if (check.reason === "outside_hours") {
            errs.scheduledAt = `Start time must be within working hours (${formatOperatingHours(operatingHours)})`
          }
        }
      }
    }
    Object.assign(errs, teamAssignmentErrors(teamNeeds, {
      headDetailerId:  selectedHeadDetailerId,
      headInstallerId: selectedHeadInstallerId,
      detailerCount:   selectedDetailerIds.size,
      installerCount:  selectedInstallerIds.size,
    }))
    return errs
  }

  const headDetailers  = headTechs.filter((t) => t.role === "head_detailer")
  const headInstallers = headTechs.filter((t) => t.role === "head_installer")
  // A head who's off on the scheduled day can still be picked (plans change),
  // but is labelled, and the job will show "assign a substitute" until covered.
  const headDay = workingDayFromDateKey(scheduledAt)
  const headNote = (id: string | null) => {
    const t = id ? headTechs.find((h) => h.id === id) : undefined
    return t ? headPickerNote(headAvailability(t), headDay) : null
  }

  function toggleCrew(id: string, set: Set<string>, setter: (s: Set<string>) => void, field: keyof FieldErrors) {
    const next = new Set(set)
    next.has(id) ? next.delete(id) : next.add(id)
    setter(next)
    if (next.size > 0) clearField(field)
  }

  const isPPF    = selectedServiceType === "Paint Protection Film"
  const todayStr = new Date().toISOString().split("T")[0]

  // Day-of-week label derived from scheduled date — used to filter crew by available_days
  const scheduledDayLabel: string | null = useMemo(() => {
    if (!scheduledAt) return null
    const d = isPPF
      ? (() => { const [y, mo, dd] = scheduledAt.split("-").map(Number); return new Date(y, mo - 1, dd) })()
      : new Date(scheduledAt)
    return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()]
  }, [scheduledAt, isPPF])

  // Minutes-since-midnight for the scheduled time (null for PPF date-only or no schedule)
  const scheduledTimeMins: number | null = useMemo(() => {
    if (!scheduledAt || isPPF) return null
    const d = new Date(scheduledAt)
    if (isNaN(d.getTime())) return null
    return d.getHours() * 60 + d.getMinutes()
  }, [scheduledAt, isPPF])

  // Whether a crew member can be picked for this schedule. Being on other
  // active jobs doesn't count against them (crew can be on several at once).
  function crewAvailable(c: CrewMember): boolean {
    if (scheduledDayLabel) {
      // A specific date is picked — the recurring weekly schedule governs.
      // Today's one-off override (is_available) only ever applies to today,
      // so it must not block/allow a crew member for a different date.
      if (!(c.available_days ?? []).includes(scheduledDayLabel)) return false
    } else if (!isTechnicianAvailableToday(c)) {
      // No date picked yet — fall back to current real-time availability.
      return false
    }
    if (scheduledTimeMins !== null) {
      const toMins = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + (m || 0) }
      const start = toMins(c.work_start_time ?? "08:00")
      const end   = toMins(c.work_end_time   ?? "20:00")
      if (scheduledTimeMins < start || scheduledTimeMins > end) return false
    }
    return true
  }

  const detailers = crewMembers.filter((c) =>
    c.role === "detailer" && crewAvailable(c)
  )
  const installers = crewMembers.filter((c) =>
    c.role === "installer" && crewAvailable(c)
  )

  // Resolve a full ISO datetime from scheduledAt regardless of whether it's
  // a date-only string (PPF) or a full datetime string (other services).
  function resolveStartDate(raw: string, ppf: boolean): Date {
    if (ppf) {
      const [y, m, d] = raw.split("-").map(Number)
      return new Date(y, m - 1, d, 8, 0, 0)
    }
    return new Date(raw)
  }

  function scheduledDisplay(raw: string, ppf: boolean): string {
    if (!raw) return "—"
    return fmtDateTime(resolveStartDate(raw, ppf).toISOString())
  }

  const estimatedMins  = customDurationMins ?? (selectedService?.estimated_duration_mins ?? 0)

  // Expected-completion preview is computed server-side (same engine that
  // persists the estimate) so the browser never re-implements working-hours math.
  const [estimate, setEstimate] = useState<{ expectedDisplay: string } | null>(null)

  async function fetchEstimate(): Promise<string | null> {
    if (!scheduledAt || estimatedMins <= 0) { setEstimate(null); return null }
    try {
      const res = await fetch("/api/operations/job-management/estimate-completion", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({
          startIso:     resolveStartDate(scheduledAt, isPPF).toISOString(),
          durationMins: estimatedMins,
        }),
      })
      if (!res.ok) return null
      const data = await res.json()
      const display = (data?.expected_display as string) ?? null
      setEstimate(display ? { expectedDisplay: display } : null)
      return display
    } catch {
      return null
    }
  }

  useEffect(() => {
    fetchEstimate()
  }, [scheduledAt, estimatedMins, isPPF])

  async function handleConfirmClick() {
    setApiError(null)
    const errs = validate()
    setShowStageErrors(true)
    if (Object.keys(errs).length > 0) { setFieldErrors(errs); return }
    setFieldErrors({})

    const effDuration = customDurationMins ?? (selectedService?.estimated_duration_mins ?? 0)
    const dLabel = effDuration <= 0 ? "—"
      : effDuration >= 60
        ? `${Math.round(effDuration / 60)} hr${Math.round(effDuration / 60) !== 1 ? "s" : ""}`
        : `${effDuration} min${effDuration !== 1 ? "s" : ""}`

    const estimateDisplay = await fetchEstimate()

    const summary: JobOrderSummary = {
      customerName:  selectedCustomer?.full_name    ?? manualCustomerName.trim(),
      contactNumber: selectedCustomer?.contact_number ?? manualContactNumber.trim(),
      email:         selectedCustomer?.email          ?? (manualEmail.trim() || null),
      plateNumber:   selectedCustomer?.plate_number   ?? manualPlateNumber.trim(),
      vehicleUnit:   selectedCustomer?.vehicle_unit   ?? manualVehicleUnit.trim(),
      serviceName:   customServiceName || selectedService?.name || "—",
      isOverridden:  !!customServiceName && customServiceName !== selectedService?.name,
      stages:        customStages.map((s) => ({ name: s.name, category_name: s.category_name, category_color: s.category_color })),
      scheduledAt:   scheduledDisplay(scheduledAt, isPPF),
      expectedEnd:   scheduledAt && effDuration > 0
        ? (estimateDisplay ?? "…")
        : scheduledDisplay(scheduledAt, isPPF),
      duration:      dLabel,
      headDetailer:  headTechs.find((t) => t.id === effHeadDetailerId)?.full_name  ?? "—",
      headInstaller: headTechs.find((t) => t.id === effHeadInstallerId)?.full_name ?? "—",
      detailers:     crewMembers.filter((c) => effDetailerIds.includes(c.id)).map((c) => c.full_name),
      installers:    crewMembers.filter((c) => effInstallerIds.includes(c.id)).map((c) => c.full_name),
      teamNeeds,
    }
    setConfirmSummary(summary)
    setShowConfirm(true)
  }

  async function submitOrder() {
    setLoading(true)
    setApiError(null)
    try {
      // Determine which overrides actually changed
      const nameChanged = customServiceName !== (selectedService?.name ?? "")
      const descChanged = customDescription !== (selectedService?.description ?? "")

      // Send all stages — the API distinguishes new vs. existing via is_new.
      // Numbered in the order the panel shows them (grouped by category), so a
      // stage's number always matches where Operations sees it.
      const customStagesPayload = customStages.length > 0
        ? orderStagesByCategory(customStages, (s) => s.category_id ?? s.category_name).map((s, i) => ({
            service_stage_id:      s.isNew ? null : s.id,
            is_new:                s.isNew ?? false,
            custom_name:           s.name,
            custom_stage_category: s.isNew ? (s.category_name ?? null) : null,
            custom_sequence_order: i + 1,
            stage_duration_mins:   s.stage_duration_mins ?? 0,
          }))
        : null

      const payload: Record<string, unknown> = {
        service_id:           selectedServiceId,
        scheduled_at:         resolveStartDate(scheduledAt, isPPF).toISOString(),
        head_detailer_id:     effHeadDetailerId,
        head_installer_id:    effHeadInstallerId,
        detailer_ids:         effDetailerIds,
        installer_ids:        effInstallerIds,
        custom_service_name:  nameChanged ? customServiceName : null,
        custom_description:   descChanged ? customDescription : null,
        custom_duration_mins: customDurationMins,
        custom_stages:        customStagesPayload,
      }

      if (!useManualCustomer) {
        payload.customer_record_id = selectedCustomerId
      } else {
        payload.customer_name  = manualCustomerName.trim()
        payload.contact_number = manualContactNumber.trim()
        payload.email          = manualEmail.trim() || null
        payload.plate_number   = manualPlateNumber.trim()
        payload.vehicle_unit   = manualVehicleUnit.trim() || null
        // The auto-fetched customer (name locked) — lets the server add another
        // vehicle to them instead of reusing their first vehicle's record.
        if (matchedCustomer) payload.matched_customer_record_id = matchedCustomer.id
      }

      // Offline — queue it instead of creating it now. The actual creation
      // (and its server-side guards, e.g. "customer already has an active
      // job") only happens for real once this syncs — see
      // docs/plan/operations-offline-mode-plan.md.
      if (!isOnline) {
        const jobOrderId = crypto.randomUUID()
        // `_display` is a UI-only snapshot so the Job Order list can render this
        // queued row (the raw payload has ids, not names). Stripped before the
        // real POST — see lib/offline/sync-engine.ts.
        try {
          const saved = await enqueue(
            "add_job_order",
            {
              id: jobOrderId,
              ...payload,
              _display: {
                customer_name:  confirmSummary?.customerName  ?? "",
                plate_number:   confirmSummary?.plateNumber   ?? "",
                vehicle_unit:   confirmSummary?.vehicleUnit   ?? "",
                service:        confirmSummary?.serviceName   ?? "—",
                head_detailer:  confirmSummary?.headDetailer  ?? "Unassigned",
                head_installer: confirmSummary?.headInstaller ?? "Unassigned",
                scheduled_at:   payload.scheduled_at,
              },
            },
            jobOrderId,
          )
          // Read it straight back — proves it actually landed in IndexedDB
          // (private-mode / blocked-storage browsers fail the write silently).
          const check = await getQueued(saved.id)
          if (!check) throw new Error("The job order didn't persist to this device's storage.")
        } catch (err) {
          console.error("[offline] enqueue add_job_order failed", err)
          setShowConfirm(false)
          setApiError(
            "Couldn't save this job order offline — your browser may be blocking local storage " +
            "(private/incognito window, or storage disabled). Try a normal window, or reconnect " +
            "and submit again.",
          )
          return
        }
        setShowConfirm(false)
        setQueued(true)
        toast.success("Job order saved on this device — it'll sync automatically when you're back online.")
        redirectTimer.current = setTimeout(() => router.push("/dashboard/job-management"), 1200)
        return
      }

      const res  = await fetch("/api/operations/job-management/add-job-order", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify(payload),
      })
      const data = await res.json()
      if (!res.ok) {
        // A conflict the server caught (duplicate plate/email) belongs next
        // to the field it's actually about, same as every client-side
        // validation error on this form — not buried in the generic banner.
        const msg = data?.error ?? "Failed to create job order"
        if (res.status === 409 && /plate number/i.test(msg)) {
          setShowConfirm(false)
          setFieldErrors((prev) => ({ ...prev, plateNumber: msg }))
          return
        }
        if (res.status === 409 && /email/i.test(msg)) {
          setShowConfirm(false)
          setFieldErrors((prev) => ({ ...prev, email: msg }))
          return
        }
        throw new Error(msg)
      }
      setShowConfirm(false)
      setSuccess(true)
      redirectTimer.current = setTimeout(() => router.push("/dashboard/job-management"), 1200)
    } catch (err: unknown) {
      setShowConfirm(false)
      setApiError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  const hrs            = Math.round(estimatedMins / 60)
  const durationLabel  = estimatedMins > 0
    ? estimatedMins >= 60
      ? `${hrs} hr${hrs !== 1 ? "s" : ""}`
      : `${estimatedMins} min${estimatedMins !== 1 ? "s" : ""}`
    : "—"
  const effectiveServiceName = customServiceName || selectedService?.name || "—"
  const expectedCompletion   = scheduledAt
    ? (estimate?.expectedDisplay ?? "…")
    : "—"

  const [searchQuery, setSearchQuery] = useState("");
  const [isOpen, setIsOpen] = useState(false);

  const filteredCustomers = useMemo(() => {
    if(!searchQuery.trim()) return customers;
    return customers.filter((c)=>
      c.full_name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      c.plate_number.toLowerCase().includes(searchQuery.toLowerCase())
    )
  },[searchQuery, customers]);

  // Groups search results by customer so a customer with more than one vehicle
  // on file shows once, with each plate selectable underneath.
  const filteredCustomerGroups = useMemo(() => {
    const map = new Map<string, CustomerRecord[]>();
    for (const c of filteredCustomers) {
      const key = c.customer_id;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(c);
    }
    return [...map.values()];
  }, [filteredCustomers]);

  const isVehicleWaitingToSync = (c: CustomerRecord) =>
    isVehicleQueued(queuedVehicleSet, { id: c.id, plate: c.plate_number })
  const isUnavailable = (c: CustomerRecord) => c.has_active_job || isVehicleWaitingToSync(c)
  const unavailableLabel = (c: CustomerRecord) =>
    c.has_active_job ? "Being Serviced" : "Queued on this device"

  function selectCustomerVehicle(c: CustomerRecord) {
    if (isUnavailable(c)) return;
    setSelectedCustomerId(c.id);
    setSearchQuery(c.full_name);
    setIsOpen(false);
  }

  return (
    <>
    <div className="flex flex-col gap-5 max-w-5xl">
      {/* ── Page header (full width, above both columns) ─────────── */}
      <div>
        <div className="text-xs text-muted mb-1">
          <span>Job Order</span>
          <span className="mx-1.5">›</span>
          <span className="text-body">Add Job Order</span>
        </div>
        <h1 className="text-xl font-bold text-heading">Create New Job Order</h1>
      </div>

      {success && (
        <div className="flex items-center gap-2 bg-status-inspection/10 border border-status-inspection/30 rounded-card px-4 py-3 text-status-inspection text-sm font-medium">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          Job order created! Redirecting…
        </div>
      )}

      {queued && (
        <div className="flex items-center gap-2 bg-primary/10 border border-primary/30 rounded-card px-4 py-3 text-primary text-sm font-medium">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          You&apos;re offline — job order queued. It&apos;ll be created once you&apos;re back online.
        </div>
      )}

      {/* ── Two-column: form cards + panel ───────────────────────── */}
      <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
      {/* ── Left: form ──────────────────────────────────────────── */}
      <div className="flex flex-col gap-5 flex-1 min-w-0">
        {/* Card 1: Customer & Vehicle Details */}
        <div className="bg-surface border border-border rounded-card p-5 space-y-4">
          <div>
            <h2 className="font-semibold text-sm text-heading">Customer & Vehicle Details</h2>
            <p className="text-xs text-muted mt-0.5">Select from Sales records or enter manually.</p>
          </div>

          {!useManualCustomer ? (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-body">Customer <span className="text-status-delayed ml-0.5">*</span></label>
                  <button
                    type="button"
                    onClick={() => { setUseManualCustomer(true); setSelectedCustomerId(null); setFieldErrors({}); setMatchedCustomer(null); setMatchSource(null); setIsNameMatch(false); setManualPlateNumber(""); setCustomerName(""); setManualContactNumber(""); setManualEmail(""); setManualVehicleUnit("") }}
                    className="text-xs text-primary hover:underline"
                  >
                    Enter manually
                  </button>
                </div>
                <div className="relative group">
                <input
                  type="text"
                  placeholder="Search name or plate..."
                  value={searchQuery}
                  onFocus={() => setIsOpen(true)}
                  // Using a blur with delay so the click on the item actually registers
                  onBlur={() => setTimeout(() => setIsOpen(false), 200)}
                  onChange={(e) => {
                    const value = e.target.value;
                    setSearchQuery(e.target.value);
                    setIsOpen(true);

                    if(value === ""){
                      setSelectedCustomerId(null);
                    }
                  }}
                  className={selectCls(!!fieldErrors.customer)}
                />
                
                {/* Search Results Dropdown with Scrollbar */}
                {isOpen && (
                  <div className="absolute z-50 w-full mt-1 bg-surface border border-border rounded-card shadow-pop overflow-hidden">
                    <div className="max-h-[220px] overflow-y-auto scrollbar-thin scrollbar-thumb-gray-200">
                      {filteredCustomerGroups.length > 0 ? (
                        filteredCustomerGroups.map((vehicles) =>
                          vehicles.length === 1 ? (
                            <button
                              key={vehicles[0].id}
                              type="button"
                              disabled={isUnavailable(vehicles[0])}
                              className={`w-full text-left px-4 py-3 text-sm transition-colors border-b last:border-none border-border-subtle flex flex-col ${
                                isUnavailable(vehicles[0])
                                  ? "opacity-50 cursor-not-allowed bg-surface-subtle"
                                  : "hover:bg-status-inspection/10 cursor-pointer"
                              }`}
                              onClick={() => selectCustomerVehicle(vehicles[0])}
                            >
                              <span className="font-semibold text-heading flex items-center gap-2">
                                {vehicles[0].full_name}
                                {isUnavailable(vehicles[0]) && (
                                  <span className="text-[10px] font-medium bg-amber-100 text-status-warning px-1.5 py-0.5 rounded-full">
                                    {unavailableLabel(vehicles[0])}
                                  </span>
                                )}
                              </span>
                              <span className="text-[10px] text-body uppercase tracking-wider">{vehicles[0].plate_number}</span>
                            </button>
                          ) : (
                            // Same customer, multiple vehicles on file — shown once,
                            // with each plate selectable underneath (there should
                            // always be a plate + vehicle-unit pair per vehicle).
                            <div key={vehicles[0].id} className="border-b last:border-none border-border-subtle">
                              <p className="px-4 pt-2.5 pb-1 text-sm font-semibold text-heading">{vehicles[0].full_name}</p>
                              {vehicles.map((c) => (
                                <button
                                  key={c.id}
                                  type="button"
                                  disabled={isUnavailable(c)}
                                  className={`w-full text-left pl-6 pr-4 py-2 text-sm transition-colors flex items-center gap-2 ${
                                    isUnavailable(c)
                                      ? "opacity-50 cursor-not-allowed bg-surface-subtle"
                                      : "hover:bg-status-inspection/10 cursor-pointer"
                                  }`}
                                  onClick={() => selectCustomerVehicle(c)}
                                >
                                  <span className="text-[10px] text-body uppercase tracking-wider">{c.plate_number}</span>
                                  <span className="text-xs text-muted">{c.vehicle_unit}</span>
                                  {isUnavailable(c) && (
                                    <span className="ml-auto text-[10px] font-medium bg-amber-100 text-status-warning px-1.5 py-0.5 rounded-full">
                                      {unavailableLabel(c)}
                                    </span>
                                  )}
                                </button>
                              ))}
                            </div>
                          )
                        )
                      ) : (
                        <div className="px-4 py-8 text-center text-sm text-muted">
                          No matching customers
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
                <FieldError msg={fieldErrors.customer} />
              </div>

              {selectedCustomer && (
                <div className="bg-primary/10 border border-primary/30 rounded-sm p-4 space-y-2">
                  <p className="flex items-center gap-1.5 text-sm font-semibold text-heading">
                    <User className="h-3.5 w-3.5 shrink-0" />
                    {selectedCustomer.full_name}
                  </p>
                  <p className="flex items-center gap-1.5 text-xs text-primary">
                    <Phone className="h-3.5 w-3.5 shrink-0" />
                    {selectedCustomer.contact_number}
                  </p>
                  <p className="flex items-center gap-1.5 text-xs text-primary">
                    <Mail className="h-3.5 w-3.5 shrink-0" />
                    {selectedCustomer.email ?? "—"}
                  </p>
                  <p className="flex items-center gap-1.5 text-xs text-primary">
                    <IdCard className="h-3.5 w-3.5 shrink-0" />
                    {selectedCustomer.plate_number}
                  </p>
                  {selectedCustomer.vehicle_unit && (
                    <p className="flex items-center gap-1.5 text-xs text-primary">
                      <Car className="h-3.5 w-3.5 shrink-0" />
                      Vehicle Unit: {selectedCustomer.vehicle_unit}
                    </p>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5 col-span-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-body">Customer Name <span className="text-status-delayed ml-0.5">*</span></label>
                  <button
                    type="button"
                    onClick={() => { setUseManualCustomer(false); setFieldErrors({}); setMatchedCustomer(null); setMatchSource(null); setIsNameMatch(false) }}
                    className="text-xs text-primary hover:underline"
                  >
                    Select from records
                  </button>
                </div>
                {matchedCustomer ? (
                  // Existing customer: their name comes from their record and
                  // isn't edited here, so one read-only box.
                  <input
                    type="text"
                    value={manualCustomerName}
                    readOnly
                    className={inputCls(!!fieldErrors.customerName, true)}
                  />
                ) : (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1">
                      <input
                        type="text"
                        aria-label="First name"
                        value={manualFirstName}
                        onChange={(e) => setNamePart("first", e.target.value)}
                        placeholder="First name, e.g. Juan"
                        className={inputCls(!!fieldErrors.customerFirstName, false)}
                      />
                      <FieldError msg={fieldErrors.customerFirstName} />
                    </div>
                    <div className="flex flex-col gap-1">
                      <input
                        type="text"
                        aria-label="Last name"
                        value={manualLastName}
                        onChange={(e) => setNamePart("last", e.target.value)}
                        placeholder="Last name, e.g. Dela Cruz"
                        className={inputCls(!!fieldErrors.customerLastName, false)}
                      />
                      <FieldError msg={fieldErrors.customerLastName} />
                    </div>
                  </div>
                )}
                {nameSuggestions.length > 0 && (
                  <div className="rounded-sm border border-border bg-surface shadow-pop">
                    <p className="px-3 pt-2 pb-1 text-[11px] font-medium text-muted">
                      Did you mean an existing customer?
                    </p>
                    <ul>
                      {nameSuggestions.map((c) => (
                        <li key={c.customer_id}>
                          <button
                            type="button"
                            onClick={() => selectNameSuggestion(c)}
                            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-surface-muted"
                          >
                            <span className="font-medium text-body">{c.full_name}</span>
                            <span className="text-xs text-muted">{c.contact_number}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <FieldError msg={fieldErrors.customerName} />
                {matchedCustomer && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-sm border border-primary/30 bg-primary/10 px-3 py-2.5 text-[11px] text-primary">
                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                      <p className="flex items-start gap-1.5">
                        <Info className="mt-px h-3.5 w-3.5 shrink-0" />
                        <span>
                          {isNameMatch
                            ? "Existing customer selected by name — the name is locked. Enter the new vehicle's plate and unit below."
                            : <>Existing customer found (matched by {matchSource === "phone" ? "contact number" : matchSource}) — the name is locked.
                               Edit the plate, contact, email or vehicle to book another vehicle for this customer.</>}
                        </span>
                      </p>
                      <p className={`pl-5 font-semibold ${matchedCustomer.messenger_via ? "" : "text-status-delayed"}`}>
                        {matchedCustomer.messenger_via
                          ? "Job updates will be sent to their linked Messenger account."
                          : "No Messenger account is linked to this customer — job updates won't be sent. Ask Sales to link it."}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleClearMatch}
                      className="shrink-0 rounded-sm border border-primary bg-surface px-3 py-1.5 text-xs font-semibold text-primary transition-colors hover:bg-primary hover:text-white focus:outline-none focus:ring-2 focus:ring-primary/30"
                    >
                      Not this customer? Clear
                    </button>
                  </div>
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium text-body">Contact Number <span className="text-status-delayed ml-0.5">*</span></label>
                <input
                  type="tel"
                  value={manualContactNumber}
                  onChange={(e) => handleTriggerEdit("phone", e.target.value)}
                  placeholder="e.g., 09XX-XXX-XXXX"
                  className={inputCls(!!fieldErrors.contactNumber)}
                />
                <FieldError msg={fieldErrors.contactNumber} />
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium text-body">Plate Number <span className="text-status-delayed ml-0.5">*</span></label>
                <input
                  type="text"
                  value={manualPlateNumber}
                  onChange={(e) => handleTriggerEdit("plate", e.target.value)}
                  placeholder="e.g., ABC-1234"
                  className={inputCls(!!fieldErrors.plateNumber || !!plateLiveError)}
                />
                <FieldError msg={fieldErrors.plateNumber ?? plateLiveError} />
              </div>
              <div className="flex flex-col gap-1.5 col-span-2">
                <label className="text-xs font-medium text-body">Email <span className="text-status-delayed ml-0.5">*</span></label>
                <input
                  type="email"
                  value={manualEmail}
                  onChange={(e) => handleTriggerEdit("email", e.target.value)}
                  placeholder="e.g., juan@email.com"
                  className={inputCls(!!fieldErrors.email || !!emailDuplicate)}
                />
                <FieldError msg={fieldErrors.email ?? (emailDuplicate ? EMAIL_DUPLICATE_MSG : undefined)} />
              </div>
              <div className="flex flex-col gap-1.5 col-span-2">
                <label className="text-xs font-medium text-body">Vehicle Unit <span className="text-status-delayed ml-0.5">*</span></label>
                <input
                  type="text"
                  value={manualVehicleUnit}
                  onChange={(e) => { setManualVehicleUnit(e.target.value); clearField("vehicleUnit") }}
                  placeholder="e.g., 2026 Black Toyota Hilux"
                  className={inputCls(!!fieldErrors.vehicleUnit)}
                />
                <FieldError msg={fieldErrors.vehicleUnit} />
              </div>

            </div>
          )}
        </div>

        {/* Card 2: Service & Schedule */}
        <div className="bg-surface border border-border rounded-card p-5 space-y-4">
          <h2 className="font-semibold text-sm text-heading">Service & Schedule</h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-body">Service <span className="text-status-delayed ml-0.5">*</span></label>
              <select
                value={selectedServiceType ?? ""}
                onChange={(e) => handleServiceTypeChange(e.target.value || null)}
                disabled={loadingRefs}
                aria-label="Service Type"
                className={selectCls(!!fieldErrors.service)}
              >
                <option value="">{loadingRefs ? "Loading…" : services.length === 0 ? (isOnline ? "No services found" : "Not saved on this device — reconnect once to load services") : "— Select service type —"}</option>
                {uniqueServiceTypes.map((type) => <option key={type} value={type}>{type}</option>)}
              </select>
              <FieldError msg={fieldErrors.service} />
              <FieldError msg={showStageErrors && Object.keys(stageProblems).length > 0 ? STAGES_INVALID_MSG : undefined} />
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-body">
                {isPPF ? "Scheduled Date" : "Scheduled Date & Time"}
                <span className="text-status-delayed ml-0.5">*</span>
              </label>
              {isPPF ? (
                <input
                  aria-label="Scheduled Date"
                  type="date"
                  min={todayStr}
                  value={scheduledAt}
                  onChange={(e) => { setScheduledAt(e.target.value); clearField("scheduledAt"); setSelectedDetailerIds(new Set()); setSelectedInstallerIds(new Set()) }}
                  className={inputCls(!!fieldErrors.scheduledAt)}
                />
              ) : (
                <input
                  aria-label="Scheduled Date and Time"
                  type="datetime-local"
                  min={`${todayStr}T${operatingHours.operating_open_time}`}
                  value={scheduledAt}
                  onChange={(e) => { setScheduledAt(e.target.value); clearField("scheduledAt"); setSelectedDetailerIds(new Set()); setSelectedInstallerIds(new Set()) }}
                  className={inputCls(!!fieldErrors.scheduledAt)}
                />
              )}
              {!fieldErrors.scheduledAt && !isPPF && (
                <p className="text-[10px] text-muted">Working hours: {formatOperatingHours(operatingHours)}</p>
              )}
              <FieldError msg={fieldErrors.scheduledAt} />
            </div>
          </div>

          {scheduledAt && (
            <div className="bg-surface-subtle rounded-sm p-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <p className="text-xs text-body">Scheduled Start</p>
                <p className="text-sm font-medium text-heading mt-1">
                  {scheduledDisplay(scheduledAt, isPPF)}
                </p>
                {isPPF && (
                  <p className="text-[10px] text-muted mt-0.5">Starts at {fmtTime12h(operatingHours.operating_open_time)}</p>
                )}
              </div>
              <div>
                <p className="text-xs text-body">Expected Completion</p>
                <p className="text-sm font-medium text-heading mt-1">{expectedCompletion}</p>
              </div>
              <div>
                <p className="text-xs text-body">Service</p>
                <p className="text-sm font-medium text-heading mt-1">{effectiveServiceName}</p>
              </div>
              <div>
                <p className="text-xs text-body">Estimated Duration</p>
                <p className="text-sm font-medium text-heading mt-1">{durationLabel}</p>
              </div>
            </div>
          )}
        </div>

        {/* Card 3: Team Assignment */}
        <div className="bg-surface border border-border rounded-card p-5 space-y-5">
          <div>
            <h2 className="font-semibold text-sm text-heading">Team Assignment</h2>
            <p className="text-xs text-muted mt-0.5">{teamAssignmentHint(teamNeeds)}</p>
          </div>

          <div className={teamNeeds.detailer && teamNeeds.installer ? "grid grid-cols-1 gap-4 sm:grid-cols-2" : "grid grid-cols-1 gap-4"}>
            {teamNeeds.detailer && (
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium text-body">Head Detailer <span className="text-status-delayed">*</span></label>
                <select
                  value={selectedHeadDetailerId ?? ""}
                  onChange={(e) => { setSelectedHeadDetailerId(e.target.value || null); clearField("headDetailer") }}
                  disabled={loadingRefs}
                  aria-label="Head Detailer"
                  className={selectCls(!!fieldErrors.headDetailer)}
                >
                  <option value="">— Select head detailer —</option>
                  {headDetailers.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.full_name}{t.active_jobs > 0 ? ` (${t.active_jobs} active)` : ""}
                      {headNote(t.id) ? ` · ${headNote(t.id)}` : ""}
                    </option>
                  ))}
                </select>
                <FieldError msg={fieldErrors.headDetailer} />
                <HeadAvailabilityWarning note={headNote(selectedHeadDetailerId)} role="head detailer" />
              </div>
            )}
            {teamNeeds.installer && (
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium text-body">Head Installer <span className="text-status-delayed">*</span></label>
                <select
                  value={selectedHeadInstallerId ?? ""}
                  onChange={(e) => { setSelectedHeadInstallerId(e.target.value || null); clearField("headInstaller") }}
                  disabled={loadingRefs}
                  aria-label="Head Installer"
                  className={selectCls(!!fieldErrors.headInstaller)}
                >
                  <option value="">— Select head installer —</option>
                  {headInstallers.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.full_name}{t.active_jobs > 0 ? ` (${t.active_jobs} active)` : ""}
                      {headNote(t.id) ? ` · ${headNote(t.id)}` : ""}
                    </option>
                  ))}
                </select>
                <FieldError msg={fieldErrors.headInstaller} />
                <HeadAvailabilityWarning note={headNote(selectedHeadInstallerId)} role="head installer" />
              </div>
            )}
          </div>

          {!scheduledAt ? (
            <div className={teamNeeds.detailer && teamNeeds.installer ? "grid grid-cols-1 gap-4 sm:grid-cols-2" : "grid grid-cols-1 gap-4"}>
              {(["Detailers", "Installers"] as const)
                .filter((label) => (label === "Detailers" ? teamNeeds.detailer : teamNeeds.installer))
                .map((label) => (
                <div key={label} className="flex flex-col gap-1.5">
                  <label className="text-xs font-medium text-body">
                    {label} <span className="text-status-delayed">*</span>
                  </label>
                  <div className="border border-dashed border-border rounded-sm px-4 py-5 flex flex-col items-center gap-1.5 bg-surface-subtle select-none">
                    <svg className="w-4 h-4 text-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                    </svg>
                    <p className="text-xs text-muted text-center leading-snug">
                      Set a scheduled date &amp; time first to see available {label.toLowerCase()}.
                    </p>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className={teamNeeds.detailer && teamNeeds.installer ? "grid grid-cols-1 gap-4 sm:grid-cols-2" : "grid grid-cols-1 gap-4"}>
              {teamNeeds.detailer && (
                <CrewCheckboxList
                  label="Detailers"
                  required
                  members={detailers}
                  selected={selectedDetailerIds}
                  onToggle={(id) => toggleCrew(id, selectedDetailerIds, setSelectedDetailerIds, "detailers")}
                  loading={loadingRefs}
                  error={fieldErrors.detailers}
                />
              )}
              {teamNeeds.installer && (
                <CrewCheckboxList
                  label="Installers"
                  required
                  members={installers}
                  selected={selectedInstallerIds}
                  onToggle={(id) => toggleCrew(id, selectedInstallerIds, setSelectedInstallerIds, "installers")}
                  loading={loadingRefs}
                  error={fieldErrors.installers}
                />
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-col gap-3">
          {apiError && (
            <p className="text-xs text-status-delayed bg-status-delayed/10 border border-status-delayed/30 rounded-sm px-3 py-2">
              {apiError}
            </p>
          )}
          <div className="flex gap-3">
            <Link
              href="/dashboard/job-management"
              className="flex-1 py-3 text-sm font-medium text-body border border-border rounded-card text-center hover:bg-surface-muted transition-colors"
            >
              Cancel
            </Link>
            <button
              type="button"
              onClick={handleConfirmClick}
              disabled={loading || success || queued}
              className={`flex-1 py-3 text-sm font-semibold text-white rounded-card transition-colors ${
                loading || success || queued ? "bg-muted cursor-not-allowed" : "bg-primary hover:bg-primary-hover"
              }`}
            >
              {loading ? "Creating…" : success ? "Created!" : queued ? "Queued" : "Create Job Order"}
            </button>
          </div>
        </div>
      </div>

      {/* ── Right: service override panel (always visible) ───────── */}
      <div className="w-full lg:sticky lg:top-6 lg:w-auto">
        <ServiceOverridePanel
          primaryService={selectedService}
          availableServices={availableServices}
          originalStages={originalStages}
          stagesLoading={stagesLoading}
          stagesUnavailable={stagesUnavailable}
          customName={customServiceName}
          customDescription={customDescription}
          customDurationMins={customDurationMins}
          customStages={customStages}
          stageErrors={showStageErrors ? stageProblems : undefined}
          onNameChange={setCustomServiceName}
          onDescriptionChange={setCustomDescription}
          onDurationChange={setCustomDurationMins}
          onStagesChange={setCustomStages}
          onReset={handleResetOverrides}
          onServiceSelect={handleServiceSelect}
          onServiceClear={handleServiceClear}
        />
      </div>
      </div>
    </div>

    {showConfirm && confirmSummary && (
      <JobOrderConfirmDialog
        summary={confirmSummary}
        submitting={loading}
        onConfirm={submitOrder}
        onBack={() => setShowConfirm(false)}
      />
    )}
    </>
  )
}
