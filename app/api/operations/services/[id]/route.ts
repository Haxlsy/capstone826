import { NextResponse } from "next/server"
import { cookies } from "next/headers"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { logAudit, logAuditCall } from "@/hooks/audit-helpers"
import { getLiveJobOrdersForService } from "@/lib/operations/service-usage"
import { getRoleCaller } from "@/lib/auth/caller"
import { findDuplicateStageName } from "@/lib/admin/service-stage-validation"
import { emojiError, stageNamesEmojiError } from "@/lib/text"
import { readJsonBody } from "@/lib/http/read-json-body"
import { formatServiceName } from "@/lib/name"

// GET /api/operations/services/[id]
// Returns a single service with its stages (including category info) for editing.
// Despite the /api/operations/ prefix, this is Admin's own Service
// Management CRUD (components/AdminSide/ServiceManagement/*) — the only
// callers found in the codebase — not an Operations-facing endpoint.
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await getRoleCaller(["admin", "super_admin"])
    if ("error" in auth) return auth.error

    const { id } = await params
    const supabase = createAdminClient()

    const [serviceRes, stagesRes] = await Promise.all([
      supabase
        .from("service")
        .select("id, name, service_type, description, estimated_duration_mins, is_archived")
        .eq("id", id)
        .single(),
      supabase
        .from("service_stage")
        .select("id, name, sequence_order, stage_duration_mins, workflow_category(id, name, technician_role, display_color)")
        .eq("service_id", id)
        .order("sequence_order"),
    ])

    if (serviceRes.error) return NextResponse.json({ error: serviceRes.error.message }, { status: 500 })
    if (!serviceRes.data)  return NextResponse.json({ error: "Service not found." }, { status: 404 })

    const stages = (stagesRes.data ?? []).map((s) => {
      const cat = Array.isArray(s.workflow_category)
        ? s.workflow_category[0]
        : s.workflow_category
      return {
        id:                  s.id,
        name:                s.name,
        sequence_order:      s.sequence_order,
        stage_duration_mins: (s as unknown as { stage_duration_mins: number }).stage_duration_mins ?? 0,
        category_id:         cat?.id    ?? null,
        category_name:       cat?.name  ?? null,
        category_role:       cat?.technician_role ?? null,
        category_color:      cat?.display_color ?? null,
      }
    })

    await logAuditCall(auth.caller, {
      category: "view",
      action:   "Viewed service details",
      target:   serviceRes.data.name,
    })

    return NextResponse.json({
      service: serviceRes.data,
      stages,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

// PATCH /api/operations/services/[id]
// Body (archive toggle): { is_archived: boolean }
// Body (full edit):      { serviceType, serviceName, description, estimatedDurationMins, stages }
//   Each stage: { dbId?: string | null, name: string, category_id: string, sequence_order: number }
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await getRoleCaller(["admin", "super_admin"])
    if ("error" in auth) return auth.error

    const cookieStore = await cookies()
    const supabaseAuth = createClient(cookieStore)
    const { data: { user } } = await supabaseAuth.auth.getUser()
    if (!user) return NextResponse.json({ error: "Unauthorized." }, { status: 401 })

    const { id }  = await params
    const body    = await readJsonBody(request)
    const supabase = createAdminClient()

    const { data: profile } = await supabase
      .from("user_account")
      .select("full_name, role")
      .eq("id", user.id)
      .single()

    if (!profile || !["admin", "super_admin"].includes(profile.role)) {
      return NextResponse.json({ error: "Forbidden. Admin access required." }, { status: 403 })
    }

    // Archive toggle — restoring (is_archived: false) is always safe; only
    // archiving is blocked while the service has live job orders.
    if (typeof body.is_archived === "boolean") {
      if (body.is_archived) {
        const liveJobs = await getLiveJobOrdersForService(supabase, id)
        if (liveJobs.length > 0) {
          return NextResponse.json(
            {
              error: `Cannot archive — ${liveJobs.length} job order${liveJobs.length === 1 ? "" : "s"} currently using this service must finish first.`,
              liveJobs: liveJobs.map((j) => `${j.job_order_code} (${j.customer_name ?? "—"}) — ${j.status}`),
            },
            { status: 409 },
          )
        }
      }
      const { data: svc, error } = await supabase
        .from("service")
        .update({ is_archived: body.is_archived })
        .eq("id", id)
        .select("name")
        .single()
      if (error) return NextResponse.json({ error: error.message }, { status: 500 })
      logAudit({
        user_id:   user.id,
        user_name: profile.full_name,
        role:      profile.role,
        category:  "delete",
        action:    body.is_archived ? "Archived service" : "Restored service",
        target:    svc?.name ?? id,
      })
      return NextResponse.json({ success: true })
    }

    // Full edit
    const { serviceType, serviceName, description, stages } = body

    if (!serviceName?.trim()) {
      return NextResponse.json({ error: "Service name is required." }, { status: 400 })
    }
    if (!serviceType?.trim()) {
      return NextResponse.json({ error: "Service type is required." }, { status: 400 })
    }
    const emojiErr =
      emojiError(serviceName, "Service name") ??
      emojiError(serviceType, "Service type") ??
      emojiError(description, "Description") ??
      stageNamesEmojiError(stages)
    if (emojiErr) return NextResponse.json({ error: emojiErr }, { status: 400 })

    const dupStage = findDuplicateStageName(Array.isArray(stages) ? stages : [])
    if (dupStage) {
      return NextResponse.json(
        { error: `Two stages are both named "${dupStage}" — stage names must be unique.` },
        { status: 400 },
      )
    }

    // An archived service is frozen — the UI already disables Edit for it, but
    // this is the authoritative check (e.g. against a direct API call).
    const { data: target } = await supabase
      .from("service")
      .select("is_archived")
      .eq("id", id)
      .single()
    if (target?.is_archived) {
      return NextResponse.json(
        { error: "This service is archived and can't be edited. Restore it first." },
        { status: 409 },
      )
    }

    // Edits are blocked wholesale while the service has live job orders — a
    // renamed stage is a live FK (job_stage_progress.service_stage_id), so it
    // would change what an in-progress job order shows right away.
    const liveJobsForEdit = await getLiveJobOrdersForService(supabase, id)
    if (liveJobsForEdit.length > 0) {
      return NextResponse.json(
        {
          error: `Cannot edit — ${liveJobsForEdit.length} job order${liveJobsForEdit.length === 1 ? "" : "s"} currently using this service must finish first.`,
          liveJobs: liveJobsForEdit.map((j) => `${j.job_order_code} (${j.customer_name ?? "—"}) — ${j.status}`),
        },
        { status: 409 },
      )
    }

    // Saved in Title Case with shop acronyms kept ("Full Body PPF"), see
    // formatServiceName in lib/name.ts.
    const trimmedName = formatServiceName(serviceName)

    // Pre-check for a friendlier message than the 23505 the unique index
    // below would otherwise raise — normalized the same way (case/space
    // insensitive), scoped to "another service" so saving this one under its
    // own existing name isn't flagged as a clash with itself.
    const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, "")
    const { data: otherServices } = await supabase.from("service").select("id, name").neq("id", id)
    if ((otherServices ?? []).some((s) => normalize(s.name as string) === normalize(trimmedName))) {
      return NextResponse.json(
        { error: `A service named "${trimmedName}" already exists.` },
        { status: 409 }
      )
    }

    // ── Smart stage update (avoid FK violations on job_stage_progress) ──
    type StagePayload = { dbId: string | null; name: string; category_id: string; sequence_order: number; stage_duration_mins: number }
    const stageList: StagePayload[] = Array.isArray(stages)
      ? (stages as StagePayload[]).map((s) => (typeof s?.name === "string" ? { ...s, name: formatServiceName(s.name) } : s))
      : []

    const { error: updateError } = await supabase
      .from("service")
      .update({
        name:          trimmedName,
        service_type:  serviceType.trim(),
        description:   description?.trim() || null,
      })
      .eq("id", id)

    if (updateError) {
      // Defensive backstop for a race the pre-check above can't catch.
      if (updateError.code === "23505") {
        return NextResponse.json(
          { error: `A service named "${trimmedName}" already exists.` },
          { status: 409 }
        )
      }
      return NextResponse.json({ error: updateError.message }, { status: 500 })
    }

    // 1. Find which existing DB stage IDs were removed by the user
    const keptDbIds = new Set(stageList.filter((s) => s.dbId).map((s) => s.dbId as string))

    const { data: currentStages } = await supabase
      .from("service_stage")
      .select("id")
      .eq("service_id", id)

    const removedIds = (currentStages ?? [])
      .map((s) => s.id as string)
      .filter((sid) => !keptDbIds.has(sid))

    // 2. Delete only removed stages that have no job_stage_progress references
    let blockedStageIds: string[] = []
    if (removedIds.length > 0) {
      const { data: referenced } = await supabase
        .from("job_stage_progress")
        .select("service_stage_id")
        .in("service_stage_id", removedIds)

      const referencedSet = new Set((referenced ?? []).map((r) => r.service_stage_id as string))
      const safeToDelete  = removedIds.filter((sid) => !referencedSet.has(sid))
      blockedStageIds     = removedIds.filter((sid) => referencedSet.has(sid))

      if (safeToDelete.length > 0) {
        const { error: delErr } = await supabase
          .from("service_stage")
          .delete()
          .in("id", safeToDelete)
        if (delErr) return NextResponse.json({ error: delErr.message }, { status: 500 })
      }
    }

    // 3. Update existing stages
    for (const s of stageList.filter((s) => s.dbId)) {
      const { error: upErr } = await supabase
        .from("service_stage")
        .update({
          name:                s.name,
          category_id:         s.category_id,
          sequence_order:      s.sequence_order,
          stage_duration_mins: s.stage_duration_mins ?? 0,
        })
        .eq("id", s.dbId as string)
      if (upErr) return NextResponse.json({ error: upErr.message }, { status: 500 })
    }

    // 4. Insert new stages
    const newStages = stageList.filter((s) => !s.dbId)
    if (newStages.length > 0) {
      const { error: insErr } = await supabase
        .from("service_stage")
        .insert(newStages.map((s) => ({
          service_id:          id,
          name:                s.name,
          category_id:         s.category_id,
          sequence_order:      s.sequence_order,
          stage_duration_mins: s.stage_duration_mins ?? 0,
        })))
      if (insErr) return NextResponse.json({ error: insErr.message }, { status: 500 })
    }

    // Recompute estimated_duration_mins from what's actually left in
    // service_stage now, rather than from the submitted stageList — a stage
    // whose removal was blocked above (still referenced by an active job's
    // progress) stays in the table even though it was dropped from the
    // payload, and must still count toward the total.
    const { data: finalStages, error: finalStagesError } = await supabase
      .from("service_stage")
      .select("stage_duration_mins")
      .eq("service_id", id)
    if (finalStagesError) return NextResponse.json({ error: finalStagesError.message }, { status: 500 })
    const finalDuration = (finalStages ?? []).reduce((acc, s) => acc + (s.stage_duration_mins ?? 0), 0)

    const { error: durationError } = await supabase
      .from("service")
      .update({ estimated_duration_mins: finalDuration })
      .eq("id", id)
    if (durationError) return NextResponse.json({ error: durationError.message }, { status: 500 })

    logAudit({
      user_id:   user.id,
      user_name: profile.full_name,
      role:      profile.role,
      category:  "update",
      action:    "Updated service",
      target:    trimmedName,
    })

    // If some stages couldn't be removed because of active job references, surface them
    if (blockedStageIds.length > 0) {
      const { data: blockedRows } = await supabase
        .from("service_stage")
        .select("name")
        .in("id", blockedStageIds)
      const blockedStageNames = (blockedRows ?? []).map((s) => s.name as string)
      return NextResponse.json({
        success: true,
        warning: "Some stages could not be removed because they are referenced by active job orders.",
        blockedStageNames,
      })
    }

    return NextResponse.json({ success: true })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
