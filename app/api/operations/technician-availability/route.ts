import { jobCustomer } from "@/lib/operations/job-customer"
import { NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { getAuditCaller, getRoleCaller } from "@/lib/auth/caller"
import { logAuditCall } from "@/hooks/audit-helpers"
import { normalizeName, validateName } from "@/lib/name"
import { manilaToday } from "@/lib/technician-availability"
import { readJsonBody } from "@/lib/http/read-json-body"
import { HEAD_ROLES, loadHeadAccounts } from "@/lib/operations/head-accounts"

const ALL_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]

function validateWorkHours(start: string, end: string): string | null {
  const toMins = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m }
  const MIN = toMins("08:00"), MAX = toMins("20:00")
  if (toMins(start) < MIN || toMins(start) > MAX) return "Start time must be between 8:00 AM and 8:00 PM."
  if (toMins(end)   < MIN || toMins(end)   > MAX) return "End time must be between 8:00 AM and 8:00 PM."
  if (toMins(end) <= toMins(start))               return "End time must be after start time."
  return null
}

// GET — list technicians (detailers/installers) with availability.
// `?status=active` (default) | `archived` | `all` — technicians are archived,
// never deleted, since job_order_team rows reference them.
export async function GET(request: Request) {
  try {
    // Also read by the Admin Dashboard's oversight widget
    // (components/AdminSide/dashboard/TechnicianAvailability.tsx) — a
    // deliberate, narrow read-only exception, not a blanket cross-role grant.
    const auth = await getRoleCaller(["operations", "admin", "super_admin"])
    if ("error" in auth) return auth.error

    const supabase = createAdminClient()
    const status = new URL(request.url).searchParams.get("status") ?? "active"

    let techQuery = supabase
      .from("technician")
      .select("id, full_name, first_name, last_name, role, is_available, is_archived, available_days, work_start_time, work_end_time, availability_override_date")
    if (status === "active")        techQuery = techQuery.eq("is_archived", false)
    else if (status === "archived") techQuery = techQuery.eq("is_archived", true)

    // Head technicians come from Admin's Account Management (never added
    // here); only active ones, and only when the active crew list is asked for.
    const [{ data, error }, { data: assignments }, heads] = await Promise.all([
      techQuery
        .order("role")
        .order("full_name"),
      supabase
        .from("job_order_team")
        .select("technician_id, user_account_id, job_order_id")
        .or("technician_id.not.is.null,user_account_id.not.is.null"),
      status === "archived" ? Promise.resolve([]) : loadHeadAccounts(supabase),
    ])

    if (error) return NextResponse.json({ error: error.message }, { status: 500 })

    const assignedJobIds = [...new Set((assignments ?? []).map((a: any) => a.job_order_id as string))]

    // Every active job each technician is on — crew can be on several at once.
    const ongoingMap = new Map<string, { job_id: string; code: string; customer: string; service: string }[]>()

    const ACTIVE_STATUSES = ["Pending", "Ongoing", "For Rework", "Delayed"]

    if (assignedJobIds.length > 0) {
      const { data: ongoingJobs } = await supabase
        .from("job_order")
        .select(
          `id, status, customer_name, job_order_code,
           customer:customer_record_id(owner:customer!customer_id(full_name)),
           service:service_id(name)`
        )
        .in("id", assignedJobIds)
        .in("status", ACTIVE_STATUSES)

      const jobInfoMap = new Map<string, { job_id: string; code: string; customer: string; service: string }>()
      for (const j of ongoingJobs ?? []) {
        jobInfoMap.set(j.id, {
          job_id:   j.id,
          // Shown instead of the customer's name: one person can be on
          // several jobs, and the code identifies each one unambiguously.
          code:     (j.job_order_code as string | null) ?? `#${(j.id as string).slice(0, 8)}`,
          customer: jobCustomer(j as any).name ?? "—",
          service:  (j.service  as any)?.name ?? "—",
        })
      }

      for (const a of assignments ?? []) {
        const jobInfo = jobInfoMap.get(a.job_order_id)
        // Crew rows carry technician_id, head rows user_account_id; the two
        // id spaces are different tables, so one map can hold both.
        const personId = (a.technician_id ?? a.user_account_id) as string | null
        if (jobInfo && personId) {
          const jobs = ongoingMap.get(personId) ?? []
          // A person can have a primary and a substitute row on the same job.
          if (!jobs.some((j) => j.job_id === jobInfo.job_id)) jobs.push(jobInfo)
          ongoingMap.set(personId, jobs)
        }
      }
    }

    const technicians = (data ?? []).map((t: any) => ({
      id:               t.id,
      full_name:        t.full_name,
      first_name:       t.first_name ?? null,
      last_name:        t.last_name ?? null,
      role:             t.role,
      is_available:     t.is_available,
      is_archived:      t.is_archived ?? false,
      available_days:   (t.available_days as string[]) ?? ALL_DAYS,
      work_start_time:  t.work_start_time ?? "08:00:00",
      work_end_time:    t.work_end_time   ?? "20:00:00",
      availability_override_date: t.availability_override_date ?? null,
      active_jobs:      ongoingMap.get(t.id) ?? [],
    }))

    const headTechnicians = heads.map((h) => ({
      ...h,
      active_jobs: ongoingMap.get(h.id) ?? [],
    }))

    return NextResponse.json({ technicians, heads: headTechnicians })
  } catch (err: any) {
    return NextResponse.json({ error: err?.message ?? String(err) }, { status: 500 })
  }
}

// PATCH — update a technician's details
export async function PATCH(request: Request) {
  try {
    const auth = await getRoleCaller(["operations"])
    if ("error" in auth) return auth.error

    const { id, kind, is_available, first_name, last_name, role, is_archived, available_days, work_start_time, work_end_time } = await readJsonBody(request)

    if (!id) {
      return NextResponse.json({ error: "id is required." }, { status: 400 })
    }

    const supabase = createAdminClient()

    if (kind === "head") {
      return updateHeadAvailability(supabase, id, { is_available, available_days, work_start_time, work_end_time })
    }
    const updates: any = {}

    // Scopes the toggle to today (Manila) — see lib/technician-availability.ts.
    // Every other day, availability falls back to the weekly schedule, so this
    // override never needs to be manually undone.
    if (typeof is_available === "boolean") {
      updates.is_available = is_available
      updates.availability_override_date = manilaToday().dateKey
    }
    if (typeof is_archived  === "boolean") updates.is_archived  = is_archived
    if (first_name?.trim() || last_name?.trim()) {
      const firstName = normalizeName(first_name)
      const lastName  = normalizeName(last_name)
      const nameError = validateName(firstName, "First name") ?? validateName(lastName, "Last name")
      if (nameError) return NextResponse.json({ error: nameError }, { status: 400 })
      updates.first_name = firstName
      updates.last_name  = lastName
      updates.full_name  = `${firstName} ${lastName}`
    }
    if (role === "detailer" || role === "installer") updates.role = role
    if (Array.isArray(available_days))    updates.available_days = available_days

    if (work_start_time || work_end_time) {
      const start = work_start_time ?? "08:00"
      const end   = work_end_time   ?? "20:00"
      const err   = validateWorkHours(start, end)
      if (err) return NextResponse.json({ error: err }, { status: 400 })
      updates.work_start_time = start
      updates.work_end_time   = end
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: "No valid fields provided for update." }, { status: 400 })
    }

    const { error } = await supabase
      .from("technician")
      .update(updates)
      .eq("id", id)

    if (error) return NextResponse.json({ error: error.message }, { status: 500 })

    let techName: string | null = updates.full_name || null
    if (!techName) {
      const { data: techRow } = await supabase
        .from("technician")
        .select("full_name")
        .eq("id", id)
        .single()
      techName = (techRow as any)?.full_name ?? null
    }

    const caller = await getAuditCaller()
    if (caller) {
      await logAuditCall(caller, {
        category: "update",
        action:   "Updated technician",
        target:   techName ?? `technician ${id}`,
      })
    }

    return NextResponse.json({ success: true })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

/**
 * A head technician's availability. Only the schedule and today's toggle can
 * change here; name, role and archiving stay in Admin's Account Management.
 */
async function updateHeadAvailability(
  supabase: ReturnType<typeof createAdminClient>,
  id: string,
  body: { is_available?: unknown; available_days?: unknown; work_start_time?: unknown; work_end_time?: unknown },
) {
  const { data: account } = await supabase
    .from("user_account")
    .select("full_name, role, is_archived")
    .eq("id", id)
    .maybeSingle()
  if (!account || !(HEAD_ROLES as readonly string[]).includes(account.role as string) || account.is_archived) {
    return NextResponse.json({ error: "Head technician not found." }, { status: 404 })
  }

  const updates: Record<string, unknown> = {}
  if (typeof body.is_available === "boolean") {
    updates.is_available = body.is_available
    updates.availability_override_date = manilaToday().dateKey
  }
  if (Array.isArray(body.available_days)) {
    const days = body.available_days.filter((d): d is string => typeof d === "string" && ALL_DAYS.includes(d))
    updates.available_days = days
  }
  if (body.work_start_time || body.work_end_time) {
    const start = typeof body.work_start_time === "string" ? body.work_start_time : "08:00"
    const end   = typeof body.work_end_time === "string" ? body.work_end_time : "20:00"
    const err   = validateWorkHours(start, end)
    if (err) return NextResponse.json({ error: err }, { status: 400 })
    updates.work_start_time = start
    updates.work_end_time   = end
  }
  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: "No valid fields provided for update." }, { status: 400 })
  }

  const { error } = await supabase.from("user_account").update(updates).eq("id", id)
  if (error) {
    // 42703: the head availability migration (20261112000001) hasn't run yet.
    const msg = error.code === "42703"
      ? "Head technician availability isn't set up yet. Ask your admin to run the latest database update."
      : error.message
    return NextResponse.json({ error: msg }, { status: 500 })
  }

  const caller = await getAuditCaller()
  if (caller) {
    const what = typeof body.is_available === "boolean"
      ? (body.is_available ? "marked available today" : "marked unavailable today")
      : "schedule updated"
    await logAuditCall(caller, {
      category: "update",
      action:   "Updated head technician availability",
      target:   `${account.full_name} (${what})`,
    })
  }

  return NextResponse.json({ success: true })
}

// POST — create a new technician (detailer or installer)
export async function POST(request: Request) {
  try {
    const auth = await getRoleCaller(["operations"])
    if ("error" in auth) return auth.error

    const { first_name, last_name, role, available_days, work_start_time, work_end_time } = await readJsonBody(request)

    const firstName = normalizeName(first_name)
    const lastName  = normalizeName(last_name)
    const nameError = validateName(firstName, "First name") ?? validateName(lastName, "Last name")
    if (nameError) {
      return NextResponse.json({ error: nameError }, { status: 400 })
    }
    if (role !== "detailer" && role !== "installer") {
      return NextResponse.json({ error: "role must be 'detailer' or 'installer'." }, { status: 400 })
    }

    const start = work_start_time ?? "08:00"
    const end   = work_end_time   ?? "20:00"
    const hoursErr = validateWorkHours(start, end)
    if (hoursErr) return NextResponse.json({ error: hoursErr }, { status: 400 })

    const supabase = createAdminClient()
    const { data, error } = await supabase
      .from("technician")
      .insert({
        first_name:       firstName,
        last_name:        lastName,
        full_name:        `${firstName} ${lastName}`,
        role,
        is_available:     true,
        available_days:   Array.isArray(available_days) ? available_days : ALL_DAYS,
        work_start_time:  start,
        work_end_time:    end,
      })
      .select("id, full_name, first_name, last_name, role, is_available, available_days, work_start_time, work_end_time")
      .single()

    if (error) return NextResponse.json({ error: error.message }, { status: 500 })

    const caller = await getAuditCaller()
    if (caller) {
      await logAuditCall(caller, {
        category: "create",
        action:   "Created technician",
        target:   data.full_name,
      })
    }

    return NextResponse.json({ technician: data }, { status: 201 })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
