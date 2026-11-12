import { NextResponse } from "next/server"
import { loadHeadWarningTexts } from "@/lib/operations/head-accounts"
import { createAdminClient } from "@/lib/supabase/admin"
import { isJobDelayed } from "@/lib/job-delay"
import { loadStageDelayedSince } from "@/lib/job-delay-data"
import { getRoleCaller } from "@/lib/auth/caller"
import { jobCustomer } from "@/lib/operations/job-customer"

// GET /api/operations/job-management/list-job-orders
// ?released=1  → only Released jobs  (Job Order Records)
// (default)    → all non-Released jobs (Job Management)
export async function GET(request: Request) {
  try {
    const auth = await getRoleCaller(["operations"])
    if ("error" in auth) return auth.error

    const supabase = createAdminClient()
    const { searchParams } = new URL(request.url)
    const releasedOnly = searchParams.get("released") === "1"

    let query = supabase
      .from("job_order")
      .select(
        `id, status, scheduled_at, actual_start_at, expected_completion_at, created_at, job_order_code,
         customer:customer_record_id(plate_number, vehicle_unit, owner:customer!customer_id(full_name, contact_number, email)),
         service:service_id(name),
         customer_name, contact_number, plate_number, vehicle_unit`
      )
      .order("created_at", { ascending: false })

    if (releasedOnly) {
      query = query.eq("status", "Released")
    } else {
      query = query.neq("status", "Released")
    }

    const { data: jobs, error } = await query

    if (error) return NextResponse.json({ error: error.message }, { status: 500 })

    const jobIds = (jobs ?? []).map((j: any) => j.id)

    // Team assignments (head detailer / head installer)
    const { data: teamRows } = await supabase
      .from("job_order_team")
      .select("job_order_id, role_in_job, user_account:user_account_id(id, full_name)")
      .in("job_order_id", jobIds)
      .in("role_in_job", ["head_detailer", "head_installer"])

    // Stage progress counts
    const { data: stageCounts } = await supabase
      .from("job_stage_progress")
      .select("job_order_id, status")
      .in("job_order_id", jobIds)

    // Released-at timestamps from history (only needed for released jobs)
    const releasedAtMap = new Map<string, string>()
    if (releasedOnly && jobIds.length > 0) {
      const { data: historyRows } = await supabase
        .from("job_order_history")
        .select("job_order_id, created_at")
        .in("job_order_id", jobIds)
        .eq("status", "Released")
        .order("created_at", { ascending: false })
      for (const h of historyRows ?? []) {
        if (!releasedAtMap.has(h.job_order_id)) {
          releasedAtMap.set(h.job_order_id, h.created_at)
        }
      }
    }

    // Stage-level delays, combined with the job-level check below. Released
    // jobs are finished, so Job Order Records skips this.
    const lateStage = releasedOnly
      ? new Map<string, string>()
      : await loadStageDelayedSince(supabase, (jobs ?? []) as any[])

    // "No available head technician" (lib/operations/head-coverage.ts). The
    // released list never warns, so it skips the extra account lookup.
    const headWarnings = releasedOnly
      ? new Map<string, string[]>()
      : await loadHeadWarningTexts(supabase, (jobs ?? []) as { id: string; status: string; scheduled_at: string | null }[], teamRows ?? [])

    // Build maps
    const teamMap = new Map<string, { head_detailer: string; head_installer: string }>()
    for (const t of teamRows ?? []) {
      const entry = teamMap.get(t.job_order_id) ?? { head_detailer: "Unassigned", head_installer: "Unassigned" }
      const ua = t.user_account as any
      if (t.role_in_job === "head_detailer") entry.head_detailer = ua?.full_name ?? "Unassigned"
      if (t.role_in_job === "head_installer") entry.head_installer = ua?.full_name ?? "Unassigned"
      teamMap.set(t.job_order_id, entry)
    }

    const progressMap = new Map<string, { total: number; done: number }>()
    for (const s of stageCounts ?? []) {
      const entry = progressMap.get(s.job_order_id) ?? { total: 0, done: 0 }
      entry.total++
      if (s.status === "done") entry.done++
      progressMap.set(s.job_order_id, entry)
    }

    const result = (jobs ?? []).map((j: any) => {
      const prog = progressMap.get(j.id) ?? { total: 0, done: 0 }
      const team = teamMap.get(j.id) ?? { head_detailer: "Unassigned", head_installer: "Unassigned" }
      const cust = jobCustomer(j)
      return {
        id:                      j.id,
        job_order_code:          j.job_order_code,
        customer_name:           cust.name ?? "—",
        plate_number:            cust.plate ?? "—",
        vehicle_unit:            cust.vehicle ?? "—",
        contact_number:          cust.phone ?? "—",
        service:                 j.service?.name ?? "—",
        head_detailer:           team.head_detailer,
        head_installer:          team.head_installer,
        status:                  j.status,
        scheduled_at:            j.scheduled_at,
        actual_start_at:         j.actual_start_at,
        expected_completion_at:  j.expected_completion_at,
        released_at:             releasedAtMap.get(j.id) ?? null,
        created_at:              j.created_at,
        progress:                prog.total > 0 ? Math.round((prog.done / prog.total) * 100) : 0,
        is_overdue:              isJobDelayed(j) || lateStage.has(j.id),
        // One sentence per head role with no available head (empty = fine).
        head_warnings:           headWarnings.get(j.id) ?? [],
      }
    })

    return NextResponse.json({ job_orders: result })
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 })
  }
}
