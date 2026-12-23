import { NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { LIVE_JOB_STATUSES } from "@/lib/operations/service-usage"
import { getRoleCaller } from "@/lib/auth/caller"

// GET /api/operations/services
// Returns paginated service list with stage counts, supporting search and status filter.
// Despite the /api/operations/ prefix, this is Admin's own Service
// Management list (components/AdminSide/ServiceManagement/ServiceTable.tsx)
// — the only caller found in the codebase.
export async function GET(request: Request) {
  try {
    const auth = await getRoleCaller(["admin", "super_admin"])
    if ("error" in auth) return auth.error

    const { searchParams } = new URL(request.url)
    const search      = searchParams.get("search")?.trim() ?? ""
    const status      = searchParams.get("status") ?? "all"
    const page        = Math.max(1, parseInt(searchParams.get("page")  ?? "1", 10))
    const pageSize    = Math.max(1, parseInt(searchParams.get("limit") ?? "15", 10))
    const durationMin = searchParams.get("durationMin") ? parseInt(searchParams.get("durationMin")!, 10) : null
    const durationMax = searchParams.get("durationMax") ? parseInt(searchParams.get("durationMax")!, 10) : null

    const supabase = createAdminClient()

    // Stage counts per service
    const { data: stageCounts } = await supabase
      .from("service_stage")
      .select("service_id")

    const countMap: Record<string, number> = {}
    for (const row of stageCounts ?? []) {
      countMap[row.service_id] = (countMap[row.service_id] ?? 0) + 1
    }

    // Live job order counts per service — drives the "In Use" badge and the
    // Edit/Archive lock in ServiceTable.tsx.
    const { data: liveJobRows } = await supabase
      .from("job_order")
      .select("service_id")
      .in("status", LIVE_JOB_STATUSES)

    const jobCountMap: Record<string, number> = {}
    for (const row of liveJobRows ?? []) {
      jobCountMap[row.service_id] = (jobCountMap[row.service_id] ?? 0) + 1
    }

    // Base query
    let query = supabase
      .from("service")
      .select("id, name, service_type, description, estimated_duration_mins, is_archived, archived_at, created_at", { count: "exact" })
      .order("created_at", { ascending: false })

    if (search) query = query.ilike("name", `%${search}%`)
    if (status === "active")   query = query.eq("is_archived", false)
    if (status === "archived") query = query.eq("is_archived", true)
    if (durationMin !== null) query = query.gte("estimated_duration_mins", durationMin)
    if (durationMax !== null) query = query.lte("estimated_duration_mins", durationMax)

    const from = (page - 1) * pageSize
    query = query.range(from, from + pageSize - 1)

    const { data, count, error } = await query
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })

    const services = (data ?? []).map((s) => ({
      id:                      s.id,
      name:                    s.name,
      service_type:            s.service_type ?? null,
      description:             s.description ?? null,
      estimated_duration_mins: s.estimated_duration_mins ?? null,
      is_archived:             s.is_archived,
      archived_at:             s.archived_at ?? null,
      stage_count:             countMap[s.id] ?? 0,
      job_order_count:         jobCountMap[s.id] ?? 0,
    }))

    return NextResponse.json({ services, total: count ?? 0 })
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 })
  }
}
