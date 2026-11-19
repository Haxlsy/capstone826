import { NextResponse } from "next/server"
import { cookies } from "next/headers"
import { createClient } from "@/lib/supabase/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { logAudit } from "@/hooks/audit-helpers"
import { getRoleCaller } from "@/lib/auth/caller"
import { findDuplicateStageName } from "@/lib/admin/service-stage-validation"
import { emojiError, stageNamesEmojiError } from "@/lib/text"
import { readJsonBody } from "@/lib/http/read-json-body"
import { formatServiceName } from "@/lib/name"

interface Stage {
  name:               string
  category_id:        string
  sequence_order:     number
  stage_duration_mins: number
}

export async function POST(request: Request) {
  const auth = await getRoleCaller(["admin", "super_admin"])
  if ("error" in auth) return auth.error

  const cookieStore = await cookies()
  const supabase    = createClient(cookieStore)
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: "Unauthorized." }, { status: 401 })

  const admin = createAdminClient()
  const { data: profile } = await admin
    .from("user_account")
    .select("full_name, role")
    .eq("id", user.id)
    .single()

  if (!profile || !["admin", "super_admin"].includes(profile.role)) {
    return NextResponse.json({ error: "Forbidden. Admin access required." }, { status: 403 })
  }

  const body = await readJsonBody(request)
  const { serviceType, serviceName, description, stages } = body

  if (!serviceName) {
    return NextResponse.json({ error: "Service name is required." }, { status: 400 })
  }

  if (!serviceType?.trim()) {
    return NextResponse.json({ error: "Service type is required." }, { status: 400 })
  }

  // Service and stage names are saved in Title Case with shop acronyms kept
  // ("Full Body PPF"), see formatServiceName in lib/name.ts.
  const stageList: Stage[] = Array.isArray(stages)
    ? (stages as Stage[]).map((s) => (typeof s?.name === "string" ? { ...s, name: formatServiceName(s.name) } : s))
    : []
  const estimatedDurationMins = stageList.reduce((acc, s) => acc + (s.stage_duration_mins ?? 0), 0)

  const emojiErr =
    emojiError(serviceName, "Service name") ??
    emojiError(serviceType, "Service type") ??
    emojiError(description, "Description") ??
    stageNamesEmojiError(stages)
  if (emojiErr) return NextResponse.json({ error: emojiErr }, { status: 400 })

  const dupStage = findDuplicateStageName(stageList)
  if (dupStage) {
    return NextResponse.json(
      { error: `Two stages are both named "${dupStage}" — stage names must be unique.` },
      { status: 400 },
    )
  }

  const trimmedName = formatServiceName(serviceName)

  // Pre-check for a friendlier message than the 23505 the unique index
  // below would otherwise raise — normalized the same way the index is
  // (case/space-insensitive), so "Ceramic Coating" and "ceramic coating"
  // are caught here too, not just an exact match.
  const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, "")
  const { data: existingServices } = await admin.from("service").select("id, name")
  if ((existingServices ?? []).some((s) => normalize(s.name as string) === normalize(trimmedName))) {
    return NextResponse.json(
      { error: `A service named "${trimmedName}" already exists.` },
      { status: 409 }
    )
  }

  const serviceInsert: Record<string, unknown> = {
    name:                   trimmedName,
    service_type:           serviceType.trim(),
    description:            description?.trim() || null,
    is_archived:            false,
    estimated_duration_mins: estimatedDurationMins,
  }

  const { data: service, error: serviceError } = await admin
    .from("service")
    .insert(serviceInsert)
    .select("id")
    .single()

  if (serviceError || !service) {
    // Defensive backstop for a race the pre-check above can't catch (two
    // concurrent creates with the same name) — the unique index still wins.
    if (serviceError?.code === "23505") {
      return NextResponse.json(
        { error: `A service named "${trimmedName}" already exists.` },
        { status: 409 }
      )
    }
    return NextResponse.json(
      { error: serviceError?.message ?? "Failed to create service." },
      { status: 500 }
    )
  }

  if (stageList.length > 0) {
    const stageRows = stageList.map((s) => ({
      service_id:          service.id,
      name:                s.name,
      category_id:         s.category_id,
      sequence_order:      s.sequence_order,
      stage_duration_mins: s.stage_duration_mins ?? 0,
    }))

    const { error: stageError } = await admin
      .from("service_stage")
      .insert(stageRows)

    if (stageError) {
      await admin.from("service").delete().eq("id", service.id)
      return NextResponse.json(
        { error: stageError.message ?? "Failed to save workflow stages." },
        { status: 500 }
      )
    }
  }

  logAudit({
    user_id:   user.id,
    user_name: profile.full_name,
    role:      profile.role,
    category:  "create",
    action:    "Created service",
    target:    trimmedName,
  })

  return NextResponse.json({ success: true, serviceId: service.id })
}
