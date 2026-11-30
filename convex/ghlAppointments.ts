/**
 * Prise de RDV setter → GHL (flux sortant). Portage de
 * GhlCalendarService.createAppointment / updateAppointment (NestJS) :
 *
 *  1. upsert du contact GHL (identité/adresse du lead, source "ECOI SaaS") ;
 *  2. note « remarque prospect » professionnelle (créneau, adresse, logement,
 *     revenu, commentaire setter, éligibilité) postée sur le contact ;
 *  3. création de l'appointment GHL (confirmé, titre "RDV ECOI <secteur> — <nom>",
 *     note = remarque) sur le calendrier du secteur ;
 *  4. déplacement de l'opportunité du contact vers "5. RDV Planifié 📅"
 *     (pipeline CRM Vente) — best-effort, jamais bloquant ;
 *  5. localement : création du rdv (externalId/ghlEventId = appointment GHL),
 *     patch du lead (ghlContactId, infos, statut "qualifie").
 *
 * L'écho webhook GHL (stage → rdv_pris) reboucle ensuite sans effet de bord
 * (statut identique → no-op côté applyGhlStageChange).
 */
import { cancelOfficeSlotIfDomicile } from "./model/officeSlotCancel";
import { v } from "convex/values";
import { action, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { ghlRequest, isGhlConfigured, requireGhlLocationId } from "./ghlClient";
import { calendarIdForSector, parseSectorCalendars } from "./model/ghl/sectorConfig";
import { buildGhlProspectRemark } from "./model/ghl/prospectRemark";
import { requireRole, requireUser } from "./model/access";
import { logActivity, leadLabel, leadLabelById, userLabelById, fmtDateTime } from "./model/activity";
import { rdvLocationValidator } from "./model/enums";
import { refreshLeadAgg } from "./model/leadAgg";
import { OPEN_RDV_STATUSES } from "./rdv";

const RDV_PLANIFIE_STAGE = "5. RDV Planifié 📅";
const CLOSING_PIPELINE = "CRM Vente";

// ─── Helpers GHL (parsing minimal des réponses opportunity) ───────────────────

export function normalizeText(value: string): string {
  return value.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export type PipelineInfo = { id: string; name: string; stages: Array<{ id: string; name: string }> };

export async function listPipelines(): Promise<PipelineInfo[]> {
  const raw = (await ghlRequest("/opportunities/pipelines", {
    query: { locationId: requireGhlLocationId() },
  })) as { pipelines?: Array<Record<string, unknown>> } | null;
  return (raw?.pipelines ?? []).map((p) => ({
    id: str(p.id) ?? "",
    name: str(p.name) ?? "",
    stages: (Array.isArray(p.stages) ? p.stages : []).map((s: Record<string, unknown>) => ({
      id: str(s.id) ?? "",
      name: str(s.name) ?? "",
    })),
  }));
}

export async function findOpportunityForContact(
  contactId: string,
): Promise<{ id: string; pipelineId: string; pipelineStageId: string } | null> {
  const pipelines = await listPipelines();
  const wanted = normalizeText(CLOSING_PIPELINE);
  const pipeline = pipelines.find((p) => normalizeText(p.name).includes(wanted)) ?? pipelines[0];
  if (!pipeline) return null;

  const raw = (await ghlRequest("/opportunities/search", {
    query: {
      location_id: requireGhlLocationId(),
      pipeline_id: pipeline.id,
      contact_id: contactId,
      limit: 20,
    },
  })) as { opportunities?: Array<Record<string, unknown>> } | null;
  const list = (raw?.opportunities ?? [])
    .map((o) => ({
      id: str(o.id) ?? "",
      pipelineId: str(o.pipelineId) ?? pipeline.id,
      pipelineStageId: str(o.pipelineStageId) ?? "",
      contactId:
        str(o.contactId) ??
        str((o.contact as Record<string, unknown> | undefined)?.id) ??
        "",
      updatedAt: str(o.updatedAt) ?? str(o.lastStatusChangeAt) ?? "",
    }))
    .filter((o) => o.id && o.contactId === contactId);
  if (list.length === 0) return null;
  list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return list[0];
}

/** Déplace l'opportunité du contact vers un stage nommé. Best-effort. */
async function moveOpportunityForContactToStage(
  contactId: string,
  stageName: string,
): Promise<boolean> {
  try {
    const opp = await findOpportunityForContact(contactId);
    if (!opp) return false;
    const pipelines = await listPipelines();
    const pipeline = pipelines.find((p) => p.id === opp.pipelineId);
    const stage = pipeline?.stages.find((s) => normalizeText(s.name) === normalizeText(stageName));
    if (!stage) {
      console.warn(`Stage "${stageName}" introuvable dans pipeline ${opp.pipelineId}`);
      return false;
    }
    if (stage.id === opp.pipelineStageId) return true;
    const updated = (await ghlRequest(`/opportunities/${encodeURIComponent(opp.id)}`, {
      method: "PUT",
      body: { pipelineStageId: stage.id },
    })) as { opportunity?: unknown } | null;
    return Boolean(updated?.opportunity);
  } catch (err) {
    console.warn(
      `moveOpportunityForContactToStage(${contactId}) failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

// ─── Internes (auth + écriture locale) ────────────────────────────────────────

export const assertCanBook = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    return { userId: user._id };
  },
});

const contactFieldsValidator = {
  firstName: v.optional(v.union(v.string(), v.null())),
  lastName: v.optional(v.union(v.string(), v.null())),
  email: v.optional(v.union(v.string(), v.null())),
  phone: v.optional(v.union(v.string(), v.null())),
  addressLine: v.optional(v.union(v.string(), v.null())),
  city: v.optional(v.union(v.string(), v.null())),
  postalCode: v.optional(v.union(v.string(), v.null())),
  typeLogement: v.optional(v.union(v.string(), v.null())),
  revenuFiscal: v.optional(v.union(v.number(), v.null())),
};

export const leadForBooking = internalQuery({
  args: { leadId: v.id("leads") },
  handler: async (ctx, args): Promise<Doc<"leads"> | null> => {
    const lead = await ctx.db.get(args.leadId);
    return lead && lead.deletedAt === undefined ? lead : null;
  },
});

const STALE_OPEN_RDV_MS = 24 * 60 * 60 * 1000;

/** RDV encore « ouvert » dont la date est passée depuis plus d'un jour. */
export function isStaleOpenRdv(r: { scheduledAt?: number }, now: number): boolean {
  return r.scheduledAt !== undefined && r.scheduledAt < now - STALE_OPEN_RDV_MS;
}

export const finalizeAppointment = internalMutation({
  args: {
    leadId: v.id("leads"),
    contactId: v.string(),
    appointmentId: v.union(v.string(), v.null()),
    scheduledAt: v.number(),
    locationType: v.optional(rdvLocationValidator),
    promotionId: v.optional(v.id("promotions")),
    notes: v.optional(v.string()),
    ...contactFieldsValidator,
  },
  handler: async (ctx, args) => {
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.deletedAt !== undefined) throw new Error("Lead introuvable");

    // Garde anti-doublon identique à rdv:create : un seul RDV ouvert par lead.
    const existing = await ctx.db
      .query("rdv")
      .withIndex("by_lead", (q) => q.eq("leadId", args.leadId))
      .collect();
    const now = Date.now();
    const openRows = existing.filter(
      (r) =>
        r.deletedAt === undefined &&
        (OPEN_RDV_STATUSES as readonly string[]).includes(r.status),
    );
    // Un RDV « ouvert » passé depuis plus d'un jour n'a jamais été clôturé (ni
    // honoré ni annulé) : ce n'est pas un re-book. Le déplacer garderait sa date
    // de création d'origine et la qualification du jour compterait à cette
    // vieille date (Alain MARIANNE, 30/11 : RDV du 21/07 re-planifié). On le
    // clôture et on crée un nouveau RDV.
    const stale = openRows.filter((r) => isStaleOpenRdv(r, now));
    for (const r of stale) {
      await ctx.db.patch(r._id, { status: "annule" });
      await logActivity(ctx, {
        fallbackSource: "GHL",
        action: "rdv.cancelled", entityType: "rdv", entityId: r._id, leadId: args.leadId,
        subject: leadLabel(lead),
        summary: `ancien RDV de ${leadLabel(lead)}${r.scheduledAt ? ` du ${fmtDateTime(r.scheduledAt)}` : ""} jamais clôturé, annulé à la nouvelle prise de RDV`,
        details: { scheduledAt: r.scheduledAt ?? null, reason: "rdv_ouvert_perime" },
      });
    }
    const open = openRows.find((r) => !isStaleOpenRdv(r, now));

    let rdvId;
    if (open) {
      // RDV ouvert déjà présent (ex. re-book) : on le met à jour plutôt que doubler.
      await ctx.db.patch(open._id, {
        scheduledAt: args.scheduledAt,
        ...(args.locationType ? { locationType: args.locationType } : {}),
        ...(args.promotionId ? { promotionId: args.promotionId } : {}),
        ...(args.notes !== undefined ? { notes: args.notes } : {}),
        ...(args.appointmentId ? { externalId: args.appointmentId, ghlEventId: args.appointmentId } : {}),
      });
      rdvId = open._id;
    } else {
      rdvId = await ctx.db.insert("rdv", {
        leadId: args.leadId,
        scheduledAt: args.scheduledAt,
        locationType: args.locationType ?? "domicile",
        status: "planifie",
        createdAt: Date.now(),
        ...(args.promotionId ? { promotionId: args.promotionId } : {}),
        ...(args.notes !== undefined ? { notes: args.notes } : {}),
        ...(args.appointmentId
          ? { externalId: args.appointmentId, ghlEventId: args.appointmentId }
          : {}),
      });
    }

    {
      const finalRdv = await ctx.db.get(rdvId);
      await cancelOfficeSlotIfDomicile(ctx, args.leadId, finalRdv?.locationType);
    }

    // Lead : id contact GHL + infos corrigées + statut qualifie (parité NestJS).
    const clean = (s: string | null | undefined) => {
      const t = (s ?? "").trim();
      return t === "" ? undefined : t;
    };
    const patch: Record<string, unknown> = {
      ghlContactId: args.contactId,
      status: "qualifie",
    };
    if (!lead.externalId) patch.externalId = args.contactId;
    for (const key of [
      "firstName", "lastName", "email", "phone", "addressLine", "city", "postalCode", "typeLogement",
    ] as const) {
      const value = clean(args[key] as string | null | undefined);
      if (value !== undefined) patch[key] = value;
    }
    if (args.revenuFiscal != null) patch.revenuFiscal = args.revenuFiscal;
    await ctx.db.patch(args.leadId, patch as never);

    const rdv = await ctx.db.get(rdvId);
    await logActivity(ctx, {
      fallbackSource: "GHL",
      action: open ? "rdv.rescheduled" : "rdv.created", entityType: "rdv", entityId: rdvId, leadId: args.leadId,
      subject: leadLabel(lead),
      summary: open
        ? `a re-planifié le RDV de ${leadLabel(lead)} au ${fmtDateTime(args.scheduledAt)} (calendrier GHL)`
        : `a pris un RDV pour ${leadLabel(lead)} le ${fmtDateTime(args.scheduledAt)} (calendrier GHL)`,
      details: { scheduledAt: args.scheduledAt, appointmentId: args.appointmentId, locationType: args.locationType ?? "domicile", notes: args.notes ?? null, statusBefore: lead.status, statusAfter: "qualifie" },
    });
    await refreshLeadAgg(ctx, args.leadId);
    return { rdvId, rdv };
  },
});

// ─── Action publique ──────────────────────────────────────────────────────────

export const createAppointment = action({
  args: {
    leadId: v.id("leads"),
    sector: v.string(),
    calendarId: v.optional(v.string()),
    scheduledAt: v.number(), // ms epoch
    locationType: v.optional(rdvLocationValidator),
    notes: v.optional(v.union(v.string(), v.null())),
    ...contactFieldsValidator,
  },
  handler: async (ctx, args): Promise<{ rdvId: string; contactId: string; appointmentId: string | null; movedToRdvPlanifie: boolean }> => {
    await ctx.runQuery(internal.ghlAppointments.assertCanBook, {});
    if (!isGhlConfigured()) throw new Error("GHL non configuré côté serveur.");

    // RDV au bureau : uniquement sur le calendrier bureau d'une promo en cours
    // (jamais un calendrier arbitraire envoyé par le navigateur).
    let office: { promotionId: Id<"promotions">; officeAddress?: string } | null = null;
    if (args.locationType === "agence") {
      if (!args.calendarId) throw new Error("Calendrier bureau manquant.");
      office = await ctx.runQuery(internal.promotions.officeCalendarForBooking, { calendarId: args.calendarId, now: Date.now() });
      if (!office) throw new Error("Ce calendrier bureau n'est rattaché à aucune promotion en cours.");
    }
    const calendarId =
      args.calendarId || calendarIdForSector(parseSectorCalendars(process.env.GHL_SECTOR_CALENDARS), args.sector);
    if (!calendarId) throw new Error(`Aucun calendrier GHL configuré pour le secteur ${args.sector}.`);
    const locationId = requireGhlLocationId();

    const lead = await ctx.runQuery(internal.ghlAppointments.leadForBooking, { leadId: args.leadId });
    if (!lead) throw new Error("Lead introuvable.");

    const identity = {
      firstName: args.firstName ?? lead.firstName ?? null,
      lastName: args.lastName ?? lead.lastName ?? null,
      email: args.email ?? lead.email ?? null,
      phone: args.phone ?? lead.phone ?? null,
      addressLine: args.addressLine ?? lead.addressLine ?? null,
      city: args.city ?? lead.city ?? null,
      postalCode: args.postalCode ?? lead.postalCode ?? null,
      typeLogement: args.typeLogement ?? lead.typeLogement ?? null,
      revenuFiscal: args.revenuFiscal ?? lead.revenuFiscal ?? null,
    };

    // 1. Upsert contact GHL.
    const contactRaw = (await ghlRequest("/contacts/upsert", {
      method: "POST",
      body: {
        locationId,
        firstName: identity.firstName || undefined,
        lastName: identity.lastName || undefined,
        name: [identity.firstName, identity.lastName].filter(Boolean).join(" ") || undefined,
        email: identity.email || undefined,
        phone: identity.phone || undefined,
        address1: identity.addressLine || undefined,
        city: identity.city || undefined,
        postalCode: identity.postalCode || undefined,
        source: "ECOI SaaS",
      },
    })) as Record<string, unknown>;
    const contactObj = (contactRaw?.contact ?? contactRaw) as Record<string, unknown>;
    const contactId = str(contactObj?.id) ?? str(contactObj?.contactId);
    if (!contactId) throw new Error("GHL n'a pas retourné de contactId.");

    // 2. Remarque prospect professionnelle → note contact.
    const prospectRemark = buildGhlProspectRemark({
      sector: args.sector,
      ...identity,
      scheduledAt: args.scheduledAt,
      notes: args.notes ?? null,
    });
    if (prospectRemark) {
      try {
        await ghlRequest(`/contacts/${encodeURIComponent(contactId)}/notes`, {
          method: "POST",
          body: { body: prospectRemark },
        });
      } catch (err) {
        console.warn(`Note contact GHL non créée (${contactId}) : ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const appointmentNotes = prospectRemark || (args.sector ? `RDV ECOI — ${args.sector}` : undefined);

    // 3. Appointment GHL confirmé sur le calendrier secteur.
    const name = [identity.firstName, identity.lastName].filter(Boolean).join(" ").trim();
    const reachInfo = [identity.phone, identity.email].filter(Boolean).join(" · ");
    const appointmentRaw = (await ghlRequest("/calendars/events/appointments", {
      method: "POST",
      body: {
        locationId,
        calendarId,
        contactId,
        startTime: new Date(args.scheduledAt).toISOString(),
        appointmentStatus: "confirmed",
        title: `${office ? "RDV BUREAU ECOI" : `RDV ECOI ${args.sector}`}${name ? ` — ${name}` : ""}${reachInfo ? ` — ${reachInfo}` : ""}`,
        ...(office?.officeAddress ? { address: office.officeAddress } : {}),
        notes: appointmentNotes,
      },
    })) as Record<string, unknown>;
    const apptObj = (appointmentRaw?.appointment ?? appointmentRaw) as Record<string, unknown>;
    const appointmentId = str(apptObj?.id) ?? str(apptObj?.appointmentId) ?? str(appointmentRaw?.id) ?? null;

    // 4. Opportunité → "5. RDV Planifié 📅" (best-effort, jamais bloquant).
    const movedToRdvPlanifie = await moveOpportunityForContactToStage(contactId, RDV_PLANIFIE_STAGE);

    // 5. Écriture locale (rdv + lead).
    const { rdvId } = await ctx.runMutation(internal.ghlAppointments.finalizeAppointment, {
      leadId: args.leadId,
      contactId,
      appointmentId,
      scheduledAt: args.scheduledAt,
      locationType: args.locationType,
      ...(office ? { promotionId: office.promotionId } : {}),
      notes: appointmentNotes ?? undefined,
      ...identity,
    });

    return { rdvId, contactId, appointmentId, movedToRdvPlanifie };
  },
});

// ─── Édition d'un RDV déjà envoyé à GHL ──────────────────────────────────────
// Portage allégé de updateAppointment : replanification/note → PUT appointment ;
// infos lead → PUT contact ; puis mise à jour locale.

export const rdvForUpdate = internalQuery({
  args: { rdvId: v.id("rdv") },
  handler: async (ctx, args) => {
    const rdv = await ctx.db.get(args.rdvId);
    if (!rdv || rdv.deletedAt !== undefined) return null;
    const lead = await ctx.db.get(rdv.leadId);
    return {
      rdv: { _id: rdv._id, ghlEventId: rdv.ghlEventId ?? rdv.externalId ?? null },
      lead: lead && lead.deletedAt === undefined
        ? { _id: lead._id, ghlContactId: lead.ghlContactId ?? lead.externalId ?? null, firstName: lead.firstName ?? null, lastName: lead.lastName ?? null }
        : null,
    };
  },
});

export const applyAppointmentUpdate = internalMutation({
  args: {
    rdvId: v.id("rdv"),
    scheduledAt: v.optional(v.number()),
    notes: v.optional(v.union(v.string(), v.null())),
    ...contactFieldsValidator,
  },
  handler: async (ctx, args) => {
    const rdv = await ctx.db.get(args.rdvId);
    if (!rdv || rdv.deletedAt !== undefined) throw new Error("RDV introuvable");
    const patch: Record<string, unknown> = {};
    if (args.scheduledAt !== undefined) patch.scheduledAt = args.scheduledAt;
    if (args.notes !== undefined) patch.notes = args.notes ?? undefined;
    if (Object.keys(patch).length > 0) await ctx.db.patch(args.rdvId, patch as never);

    const clean = (s: string | null | undefined) => {
      const t = (s ?? "").trim();
      return t === "" ? undefined : t;
    };
    const leadPatch: Record<string, unknown> = {};
    for (const key of [
      "firstName", "lastName", "email", "phone", "addressLine", "city", "postalCode", "typeLogement",
    ] as const) {
      const value = clean(args[key] as string | null | undefined);
      if (value !== undefined) leadPatch[key] = value;
    }
    if (args.revenuFiscal != null) leadPatch.revenuFiscal = args.revenuFiscal;
    if (Object.keys(leadPatch).length > 0) await ctx.db.patch(rdv.leadId, leadPatch as never);
    if (Object.keys(patch).length > 0 || Object.keys(leadPatch).length > 0) {
      const { subject } = await leadLabelById(ctx, rdv.leadId);
      const moved = args.scheduledAt !== undefined && args.scheduledAt !== rdv.scheduledAt;
      await logActivity(ctx, {
        fallbackSource: "GHL",
        action: moved ? "rdv.rescheduled" : "rdv.updated", entityType: "rdv", entityId: args.rdvId, leadId: rdv.leadId, subject,
        summary: moved
          ? `a déplacé le RDV de ${subject} au ${fmtDateTime(args.scheduledAt)} (calendrier GHL)`
          : `a modifié le RDV de ${subject} (${[...Object.keys(patch), ...Object.keys(leadPatch)].join(", ")}) via GHL`,
        details: { before: { scheduledAt: rdv.scheduledAt ?? null }, after: { scheduledAt: args.scheduledAt ?? rdv.scheduledAt ?? null }, leadPatch },
      });
    }
    if (Object.keys(patch).length > 0) await refreshLeadAgg(ctx, rdv.leadId);
    return null;
  },
});

export const updateAppointment = action({
  args: {
    rdvId: v.id("rdv"),
    scheduledAt: v.optional(v.number()),
    notes: v.optional(v.union(v.string(), v.null())),
    ...contactFieldsValidator,
  },
  handler: async (ctx, args) => {
    await ctx.runQuery(internal.ghlAppointments.assertCanBook, {});
    const info = await ctx.runQuery(internal.ghlAppointments.rdvForUpdate, { rdvId: args.rdvId });
    if (!info) throw new Error("RDV introuvable.");

    if (isGhlConfigured()) {
      // Push GHL AVANT le local (parité NestJS : si GHL refuse, rien n'est appliqué).
      const contactFieldChanged = [
        args.firstName, args.lastName, args.email, args.phone,
        args.addressLine, args.city, args.postalCode,
      ].some((v) => v !== undefined);
      if (contactFieldChanged && info.lead?.ghlContactId) {
        await ghlRequest(`/contacts/${encodeURIComponent(info.lead.ghlContactId)}`, {
          method: "PUT",
          body: {
            ...(args.firstName !== undefined ? { firstName: args.firstName ?? undefined } : {}),
            ...(args.lastName !== undefined ? { lastName: args.lastName ?? undefined } : {}),
            ...(args.email !== undefined ? { email: args.email ?? undefined } : {}),
            ...(args.phone !== undefined ? { phone: args.phone ?? undefined } : {}),
            ...(args.addressLine !== undefined ? { address1: args.addressLine ?? undefined } : {}),
            ...(args.city !== undefined ? { city: args.city ?? undefined } : {}),
            ...(args.postalCode !== undefined ? { postalCode: args.postalCode ?? undefined } : {}),
          },
        });
      }
      if (info.rdv.ghlEventId && (args.scheduledAt !== undefined || args.notes !== undefined)) {
        await ghlRequest(`/calendars/events/appointments/${encodeURIComponent(info.rdv.ghlEventId)}`, {
          method: "PUT",
          body: {
            ...(args.scheduledAt !== undefined
              ? { startTime: new Date(args.scheduledAt).toISOString() }
              : {}),
            ...(args.notes !== undefined ? { notes: args.notes ?? "" } : {}),
          },
        });
      }
    }

    await ctx.runMutation(internal.ghlAppointments.applyAppointmentUpdate, args);
    return { ok: true };
  },
});

// ─── Réattribution d'un RDV à un autre commercial (admin) ────────────────────
// Pousse GHL d'abord (assignedUserId de l'appointment + owner du contact), puis
// aligne le local (rdv.commercialId, lead.assignedToId). Si le commercial n'est
// pas membre du calendrier secteur du RDV, il y est ajouté en priorité 0
// (assignable, mais ne reçoit pas de RDV du round-robin).

export const assertAdmin = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await requireRole(ctx, ["admin"]);
    return { userId: user._id };
  },
});

export const rdvForReassign = internalQuery({
  args: { rdvId: v.id("rdv"), commercialId: v.id("users") },
  handler: async (ctx, args) => {
    const rdv = await ctx.db.get(args.rdvId);
    if (!rdv || rdv.deletedAt !== undefined) throw new Error("RDV introuvable.");
    const commercial = await ctx.db.get(args.commercialId);
    if (!commercial || commercial.deletedAt !== undefined || commercial.active === false) {
      throw new Error("Commercial introuvable ou inactif.");
    }
    if (commercial.role !== "commercial" && commercial.role !== "commercial_lead") {
      throw new Error("Le compte choisi n'est pas un commercial.");
    }
    const lead = await ctx.db.get(rdv.leadId);
    return {
      ghlEventId: rdv.ghlEventId ?? rdv.externalId ?? null,
      ghlContactId:
        lead && lead.deletedAt === undefined ? lead.ghlContactId ?? lead.externalId ?? null : null,
      ghlUserId: commercial.ghlUserId ?? null,
      commercialName: commercial.name ?? commercial.email,
    };
  },
});

export const applyReassignment = internalMutation({
  args: { rdvId: v.id("rdv"), commercialId: v.id("users") },
  handler: async (ctx, args) => {
    const rdv = await ctx.db.get(args.rdvId);
    if (!rdv || rdv.deletedAt !== undefined) throw new Error("RDV introuvable.");
    await ctx.db.patch(args.rdvId, { commercialId: args.commercialId });
    const lead = await ctx.db.get(rdv.leadId);
    if (lead && lead.deletedAt === undefined) {
      await ctx.db.patch(rdv.leadId, { assignedToId: args.commercialId });
    }
    {
      const commercialName = await userLabelById(ctx, args.commercialId);
      await logActivity(ctx, {
        fallbackSource: "GHL",
        action: "rdv.reassigned", entityType: "rdv", entityId: args.rdvId, leadId: rdv.leadId, subject: leadLabel(lead),
        summary: `a réattribué le RDV de ${leadLabel(lead)} au commercial ${commercialName}`,
        details: { before: { commercialId: rdv.commercialId ?? null }, after: { commercialId: args.commercialId } },
      });
    }
    await refreshLeadAgg(ctx, rdv.leadId);
    return null;
  },
});

async function ensureCalendarTeamMember(calendarId: string, ghlUserId: string): Promise<void> {
  const read = async () => {
    const raw = (await ghlRequest(`/calendars/${encodeURIComponent(calendarId)}`)) as
      | { calendar?: Record<string, unknown> }
      | null;
    const calendar = raw?.calendar;
    const members = Array.isArray(calendar?.teamMembers)
      ? (calendar.teamMembers as Array<Record<string, unknown>>)
      : [];
    return { calendar, members };
  };
  const { calendar, members } = await read();
  // Un GET en timeout GHL renvoie une équipe vide : un PUT derrière effacerait
  // toute l'équipe du calendrier.
  if (!calendar || members.length === 0) {
    throw new Error("Équipe du calendrier GHL illisible — réattribution annulée.");
  }
  if (members.some((member) => member.userId === ghlUserId)) return;

  const template = members[0];
  await ghlRequest(`/calendars/${encodeURIComponent(calendarId)}`, {
    method: "PUT",
    body: {
      teamMembers: [
        ...members,
        {
          priority: 0,
          selected: true,
          userId: ghlUserId,
          isZoomAdded: "false",
          zoomOauthId: "",
          msTeamsOauthId: "",
          meetingLocation: template.meetingLocation ?? "",
          locationConfigurations: template.locationConfigurations ?? [],
        },
      ],
      // Un PUT teamMembers réinitialise slotDuration s'il n'est pas dans le body.
      slotDuration: (calendar.slotDuration as number | undefined) ?? 90,
      slotDurationUnit: (calendar.slotDurationUnit as string | undefined) ?? "mins",
    },
  });
  const after = await read();
  if (!after.members.some((member) => member.userId === ghlUserId)) {
    throw new Error("Ajout du commercial au calendrier GHL non confirmé — réattribution annulée.");
  }
}

export const reassignAppointment = action({
  args: { rdvId: v.id("rdv"), commercialId: v.id("users") },
  handler: async (ctx, args) => {
    await ctx.runQuery(internal.ghlAppointments.assertAdmin, {});
    const info = await ctx.runQuery(internal.ghlAppointments.rdvForReassign, args);

    if (isGhlConfigured() && info.ghlEventId) {
      if (!info.ghlUserId) {
        throw new Error(`${info.commercialName} n'est pas relié à un compte GHL (ghlUserId manquant).`);
      }
      const raw = (await ghlRequest(
        `/calendars/events/appointments/${encodeURIComponent(info.ghlEventId)}`,
      )) as { appointment?: { calendarId?: string } } | null;
      const calendarId = raw?.appointment?.calendarId;
      if (calendarId) await ensureCalendarTeamMember(calendarId, info.ghlUserId);
      await ghlRequest(`/calendars/events/appointments/${encodeURIComponent(info.ghlEventId)}`, {
        method: "PUT",
        body: { assignedUserId: info.ghlUserId, ignoreFreeSlotValidation: true, toNotify: false },
      });
      if (info.ghlContactId) {
        try {
          await ghlRequest(`/contacts/${encodeURIComponent(info.ghlContactId)}`, {
            method: "PUT",
            body: { assignedTo: info.ghlUserId },
          });
        } catch (err) {
          console.warn(
            `Owner du contact GHL non mis à jour (${info.ghlContactId}) : ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    await ctx.runMutation(internal.ghlAppointments.applyReassignment, args);
    return { ok: true };
  },
});
