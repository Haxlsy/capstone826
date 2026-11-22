import { jobCustomer } from "@/lib/operations/job-customer"
import {createAdminClient} from '@/lib/supabase/admin'
import { ACTIVE_JOB_STATUSES, isJobDelayed, stageDelayedSince, type StageRowForDelay } from '@/lib/job-delay'
import { loadWorkSchedule } from '@/lib/operating-hours'

/** A pending concern, for the Concerns card's list on the dashboard. */
export interface ConcernSummary {
  id: string
  title: string
  job_order_code: string | null
  submitter_name: string | null
  submitted_at: string
}

export interface JobSummary {
  id: string
  job_order_code: string
  customer_name: string
  service_name: string
  status: string
  is_overdue: boolean
}

/**
 * Pure — which jobs_by_status bucket key(s) a row belongs to: its own raw
 * status, plus "delayed" too when it's active-but-overdue. Mirrors
 * status_counts["delayed"]'s own combined rule below exactly (status==="Delayed"
 * OR computed-overdue), so a card's modal list always has the same length as
 * the number printed on the card.
 */
export function statusKeysForRow(
  row: { id: string; status: string },
  overdueJobIds: Set<string>,
  statusLabelToKey: Record<string, string>,
): string[] {
  const keys: string[] = []
  const ownKey = statusLabelToKey[row.status]
  if (ownKey) keys.push(ownKey)
  if (overdueJobIds.has(row.id) && !keys.includes("delayed")) keys.push("delayed")
  return keys
}

export async function getDashboardData(){
       const supabase = createAdminClient()

    // Bounded to a rolling 12 months — this used to fetch every job order the
    // shop has ever created, on every single page load, getting slower
    // forever as history accumulates. Stat cards and "recent jobs" only ever
    // cared about recent/active work anyway; the Job Calendar's Year view
    // (which wanted the full history) has been removed to match.
    const twelveMonthsAgo = new Date()
    twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12)

    // The concern count has no dependency on job_order data — run it
    // alongside the job_order fetch instead of after it, since nothing about
    // it needs jobIds. Removes one full round-trip from the critical path
    // this whole page is gated behind.
    const [{ data: jobs }, concernResult, schedule] = await Promise.all([
      supabase
        .from("job_order")
        .select(
          `id, status, scheduled_at, actual_start_at, expected_completion_at, created_at, updated_at, job_order_code,
           customer:customer_record_id(plate_number, vehicle_unit, owner:customer!customer_id(full_name)),
           service:service_id(name)`
        )
        .gte("created_at", twelveMonthsAgo.toISOString())
        .order("created_at", { ascending: false }),

      // Pending concerns: the count for the Concerns card, plus the rows for
      // its list (newest first), like the other cards' job lists.
      supabase
        .from("concern")
        .select(
          "id, title, submitted_at, job:job_order_id(job_order_code), submitter:submitted_by_id(full_name)",
          { count: "exact" },
        )
        .eq("status", "Pending")
        .order("submitted_at", { ascending: false }),

      loadWorkSchedule(supabase),
    ])

    const rows   = jobs ?? []
    const jobIds = rows.map((j: any) => j.id)

    const activeJobs    = rows.filter((r: any) => (ACTIVE_JOB_STATUSES as readonly string[]).includes(r.status) && r.actual_start_at)
    const activeJobIds  = activeJobs.map((r: any) => r.id as string)

    // Run remaining (genuinely jobIds-dependent) queries in parallel
    const [teamResult, stageResult] = await Promise.all([
      supabase
        .from("job_order_team")
        .select("job_order_id, role_in_job, user_account:user_account_id(full_name)")
        .in("job_order_id", jobIds)
        .in("role_in_job", ["head_detailer", "head_installer"]),

      activeJobIds.length > 0
        ? supabase
            .from("job_stage_progress")
            .select("job_order_id, status, stage_duration_mins, custom_sequence_order, service_stage:service_stage_id(stage_duration_mins, sequence_order)")
            .in("job_order_id", activeJobIds)
        : Promise.resolve({ data: [] }),
    ])

    const teamRows = teamResult.data ?? []
    const stageRows = stageResult.data ?? []
    const concern_count = concernResult.count
    const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null)
    const pending_concerns: ConcernSummary[] = (concernResult.data ?? []).map((c) => ({
      id:             c.id as string,
      title:          c.title as string,
      job_order_code: one(c.job as { job_order_code: string | null } | { job_order_code: string | null }[] | null)?.job_order_code ?? null,
      submitter_name: one(c.submitter as { full_name: string | null } | { full_name: string | null }[] | null)?.full_name ?? null,
      submitted_at:   c.submitted_at as string,
    }))

    const teamMap = new Map<string, { head_detailer: string | null; head_installer: string | null }>()
    for (const t of teamRows) {
      const entry = teamMap.get(t.job_order_id) ?? { head_detailer: null, head_installer: null }
      const name  = (t.user_account as any)?.full_name ?? null
      if (t.role_in_job === "head_detailer")  entry.head_detailer  = name
      if (t.role_in_job === "head_installer") entry.head_installer = name
      teamMap.set(t.job_order_id, entry)
    }

    // Status counts — keys normalised to snake_case to match the frontend STATUS_CONFIG keys
    const STATUS_LABEL_TO_KEY: Record<string, string> = {
      "Pending":    "pending",
      "Ongoing":    "ongoing",
      "For Rework": "for_rework",
      "For Inspection":"for_inspection",
      "For Release":   "for_release",
      "Delayed":    "delayed",
      "Cancelled":  "cancelled",
    }
    const status_counts: Record<string, number> = Object.fromEntries(
      Object.values(STATUS_LABEL_TO_KEY).map((k) => [k, 0])
    )
    for (const row of rows) {
      const key = STATUS_LABEL_TO_KEY[row.status as string]
      if (key) status_counts[key]++
    }

    // Auto-detect overdue — two signals, each job counted at most once. Both
    // go through lib/job-delay.ts, the single shared definition of "delayed"
    // every other surface (Admin, Head Detailer/Installer) also uses.
    const overdueJobIds = new Set<string>()

    // Signal 1: job-level expected_completion_at (isJobDelayed) — checked
    // against every active-status row, NOT just `activeJobs` (which also
    // requires actual_start_at, a condition isJobDelayed itself never asks
    // for). A job that was scheduled but never started (still "Pending", no
    // actual_start_at) can still blow its expected_completion_at — that case
    // must count here too, matching Admin's getDelayedJobs() and this same
    // file's recent_jobs/calendar_jobs below, which already check every row.
    const activeStatusRows = rows.filter((r: any) => (ACTIVE_JOB_STATUSES as readonly string[]).includes(r.status))
    for (const row of activeStatusRows) {
      if (isJobDelayed(row as { status: string; expected_completion_at: string | null })) {
        overdueJobIds.add(row.id as string)
      }
    }

    // Signal 2: stage-level — any incomplete stage past its cumulative expected end.
    // Shared with Admin's Delayed Jobs table (stageDelayedSince) so both
    // screens flag the same jobs.
    const startMap = new Map(activeJobs.map((r: any) => [r.id as string, r.actual_start_at as string]))
    for (const jobId of stageDelayedSince(stageRows as unknown as StageRowForDelay[], startMap, schedule).keys()) {
      overdueJobIds.add(jobId)
    }

    for (const _ of overdueJobIds) status_counts["delayed"]++

    // Per-status job lists for the dashboard's clickable summary cards — built
    // from the exact same `rows` already fetched above for the counts, so
    // this costs no extra query, and statusKeysForRow guarantees each
    // bucket's length matches its status_counts entry.
    const jobs_by_status: Record<string, JobSummary[]> = Object.fromEntries(
      Object.values(STATUS_LABEL_TO_KEY).map((k) => [k, [] as JobSummary[]])
    )
    for (const row of rows as any[]) {
      const keys = statusKeysForRow(row, overdueJobIds, STATUS_LABEL_TO_KEY)
      if (keys.length === 0) continue
      const summary: JobSummary = {
        id: row.id,
        job_order_code: row.job_order_code,
        customer_name: jobCustomer(row).name ?? "Manual Entry",
        service_name: row.service?.name ?? "—",
        status: row.status,
        is_overdue: isJobDelayed(row) || overdueJobIds.has(row.id),
      }
      for (const key of keys) jobs_by_status[key].push(summary)
    }

    // Recent jobs — last touched (updated_at), not last created, and excludes
    // jobs that are already finished (nothing left to keep an eye on there).
    const FINISHED_STATUSES = ["Released", "Cancelled"]
    const recent_jobs = rows
      .filter((r: any) => !FINISHED_STATUSES.includes(r.status as string))
      .sort((a: any, b: any) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())
      .slice(0, 5)
      .map((r: any) => ({
        id:         r.id,
        display_id: r.job_order_code,
        customer:   jobCustomer(r).name ?? "Manual Entry",
        service:    r.service?.name ?? "—",
        status:     r.status,
        is_overdue: isJobDelayed(r) || overdueJobIds.has(r.id),
        created_at: r.created_at,
      }))

    // Calendar jobs — enriched with timing + team
    const calendar_jobs = rows
      .filter((r: any) => r.scheduled_at)
      .map((r: any) => {
        const team = teamMap.get(r.id) ?? { head_detailer: null, head_installer: null }
        return {
          id:                     r.id,
          scheduled_at:           r.scheduled_at,
          actual_start_at:        r.actual_start_at,
          expected_completion_at: r.expected_completion_at,
          status:                 r.status,
          is_overdue:             isJobDelayed(r) || overdueJobIds.has(r.id),
          customer:               jobCustomer(r).name ?? "Manual Entry",
          service:                r.service?.name ?? "—",
          head_detailer:          team.head_detailer,
          head_installer:         team.head_installer,
          job_order_code:         r.job_order_code,
          plate:                  jobCustomer(r).plate,
          vehicle:                jobCustomer(r).vehicle,
        }
      })

    return {
      status_counts,
      jobs_by_status,
      concern_count: concern_count ?? 0,
      pending_concerns,
      recent_jobs,
      calendar_jobs,
    }
}

export type DashboardData = Awaited<ReturnType<typeof getDashboardData>>