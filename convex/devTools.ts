import { internalMutation, internalAction, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { createAccount } from "@convex-dev/auth/server";
import { internal } from "./_generated/api";
import { roleValidator, teamValidator, leadStatusValidator } from "./model/enums";
import { insertStageHistory } from "./model/stageHistory";
import { enrichLead } from "./model/enrichLead";
import { refreshLeadAgg } from "./model/leadAgg";
import { findLeadByGhlContact } from "./webhooks";

// Outils dev uniquement — internes (jamais appelables par un client) : lancés
// via `npx convex run devTools:setRole '{"email":"…","role":"admin"}'` avec la
// deploy key. Sert à promouvoir un compte créé par signUp en environnement de
// dev (les comptes seed n'ont pas de mot de passe connu).
export const setRole = internalMutation({
  args: { email: v.string(), role: roleValidator },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .unique();
    if (!user) throw new Error(`Compte introuvable : ${args.email} (signup manquant)`);
    await ctx.db.patch(user._id, { role: args.role });
    return { userId: user._id, role: args.role };
  },
});

// Réparation ponctuelle : force le statut d'un lead (+ trace d'historique),
// ex. lead rétrogradé par erreur par un résultat d'appel « refus ». Lancé via
// `npx convex run devTools:setLeadStatus '{"leadId":"…","status":"rdv_pris"}'`.
export const setLeadStatus = internalMutation({
  args: { leadId: v.id("leads"), status: leadStatusValidator },
  handler: async (ctx, args) => {
    const lead = await ctx.db.get(args.leadId);
    if (!lead) throw new Error("Lead introuvable");
    if (lead.status === args.status) return { changed: false, status: args.status };
    await ctx.db.patch(args.leadId, { status: args.status });
    await insertStageHistory(ctx, {
      leadId: args.leadId,
      ghlStageName: args.status,
      saasStatus: args.status,
      assignedToId: lead.assignedToId,
      changedAt: Date.now(),
      source: "manual",
    });
    return { changed: true, from: lead.status, to: args.status };
  },
});

// Crée un compte Password (mot de passe hashé via le crypto better-auth) PUIS le
// promeut admin. createAccount doit tourner dans une action (écrit via runMutation).
// Dev only — lancé via
// `npx convex run devTools:createAdmin '{"email":"…","password":"…"}'`.
export const createAdmin = internalAction({
  args: { email: v.string(), password: v.string(), name: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const { user } = await createAccount(ctx, {
      provider: "password",
      account: { id: args.email, secret: args.password },
      profile: { email: args.email, name: args.name ?? "Admin Velora" },
    });
    await ctx.runMutation(internal.devTools.setRole, { email: args.email, role: "admin" });
    return { userId: user._id, email: args.email, role: "admin" };
  },
});

// Nettoyage post-sync mapGhlCommercials : soft-delete des comptes actifs dont
// le ghlUserId ne figure pas dans l'équipe GHL (source de vérité = page staff
// GHL). keepEmails protège les comptes à conserver malgré tout (ex. compte de
// connexion admin). Lancé via
// `npx convex run devTools:purgeUsersNotInGhl '{"ghlUserIds":["…"],"keepEmails":["…"],"dryRun":true}'`.
export const purgeUsersNotInGhl = internalMutation({
  args: {
    ghlUserIds: v.array(v.string()),
    keepEmails: v.optional(v.array(v.string())),
    dryRun: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const ghlIds = new Set(args.ghlUserIds);
    const keep = new Set((args.keepEmails ?? []).map((e) => e.trim().toLowerCase()));
    const purged: string[] = [];
    const kept: string[] = [];
    for (const user of await ctx.db.query("users").collect()) {
      if (user.deletedAt !== undefined) continue;
      if (user.ghlUserId && ghlIds.has(user.ghlUserId)) continue;
      const label = `${user.name ?? "?"} (${user.email ?? "sans email"})`;
      if (keep.has((user.email ?? "").toLowerCase())) {
        kept.push(label);
        continue;
      }
      if (args.dryRun !== true) await ctx.db.patch(user._id, { deletedAt: Date.now(), active: false });
      purged.push(label);
    }
    return { dryRun: args.dryRun === true, purged, kept };
  },
});

// Réparation d'un compte par email : restauration d'un soft-delete (restore)
// et/ou ajustement role/team — ex. commercial supprimé de Velora mais encore
// présent dans GHL. `npx convex run devTools:patchUserByEmail '{"email":"…","restore":true}'`.
export const patchUserByEmail = internalMutation({
  args: {
    email: v.string(),
    restore: v.optional(v.boolean()),
    role: v.optional(roleValidator),
    team: v.optional(teamValidator),
    phone: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const email = args.email.trim().toLowerCase();
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", email))
      .unique();
    if (!user) throw new Error(`Compte introuvable : ${email}`);
    await ctx.db.patch(user._id, {
      ...(args.restore === true ? { deletedAt: undefined, active: true } : {}),
      ...(args.role !== undefined ? { role: args.role } : {}),
      ...(args.team !== undefined ? { team: args.team } : {}),
      ...(args.phone !== undefined ? { phone: args.phone } : {}),
    });
    return { userId: user._id, email, restored: args.restore === true && user.deletedAt !== undefined };
  },
});


// ─── Fixture de test du lien débrief (internes, CLI uniquement) ──────────────
// createDebriefLinkFixture : lead + RDV honoré de test (sans externalId GHL →
// aucun push sortant). purgeDebriefLinkFixture : hard-delete lead/rdv/débriefs/
// projets/dossiers créés par le test pour ne pas polluer les stats.
export const createDebriefLinkFixture = internalMutation({
  args: { commercialId: v.optional(v.id("users")) },
  handler: async (ctx, args) => {
    const leadId = await ctx.db.insert("leads", {
      source: "manual",
      status: "rdv_honore",
      firstName: "TEST",
      lastName: "LIEN DEBRIEF — à ignorer",
      createdAt: Date.now(),
    });
    const rdvId = await ctx.db.insert("rdv", {
      leadId,
      ...(args.commercialId !== undefined ? { commercialId: args.commercialId } : {}),
      locationType: "domicile",
      status: "honore",
      scheduledAt: Date.now() - 60 * 60 * 1000,
      createdAt: Date.now(),
    });
    await refreshLeadAgg(ctx, leadId);
    return { leadId, rdvId };
  },
});

export const purgeDebriefLinkFixture = internalMutation({
  args: { leadId: v.id("leads") },
  handler: async (ctx, args) => {
    const lead = await ctx.db.get(args.leadId);
    if (!lead || !(lead.lastName ?? "").includes("LIEN DEBRIEF")) {
      throw new Error("Refus : ce lead n'est pas une fixture de test.");
    }
    let deleted = 0;
    const clientsRows = await ctx.db.query("clients").withIndex("by_lead", (q) => q.eq("leadId", args.leadId)).collect();
    for (const c of clientsRows) {
      for (const sub of await ctx.db.query("workflowSubsteps").withIndex("by_client", (q) => q.eq("clientId", c._id)).collect()) await ctx.db.delete(sub._id);
      for (const st of await ctx.db.query("workflowSteps").withIndex("by_client", (q) => q.eq("clientId", c._id)).collect()) await ctx.db.delete(st._id);
      await ctx.db.delete(c._id);
      deleted++;
    }
    for (const table of ["debriefs", "rdv", "projects"] as const) {
      const rows = await ctx.db
        .query(table)
        .withIndex("by_lead", (q) => q.eq("leadId", args.leadId))
        .collect();
      for (const r of rows) {
        await ctx.db.delete(r._id);
        deleted++;
      }
    }
    await ctx.db.delete(args.leadId);
    return { deleted: deleted + 1 };
  },
});

// Réparation : leads rétrogradés à tort par un résultat d'appel alors qu'ils
// ont un RDV encore ouvert (bug corrigé dans callLogs.logCall — garde
// leadHasOpenRdv). Repasse ces leads en « qualifie ». Sans {"apply": true},
// ne fait que lister les leads concernés (dry-run).
// `npx convex run devTools:repairQualifiesAvecRdvOuvert '{"apply": true}' --prod`
export const repairQualifiesAvecRdvOuvert = internalMutation({
  args: {
    apply: v.optional(v.boolean()),
    // Restreint la réparation à certains statuts d'origine. Par défaut :
    // tous les statuts atteignables par la régression, y compris pas_qualifie
    // (qui vient d'un « refus » explicite — à réparer avec discernement).
    statuses: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    // Statuts atteignables par la régression de logCall uniquement : on ne
    // touche ni aux décisions terminales (perdu/signe) ni aux leads déjà bons.
    const REGRESSED = new Set(
      args.statuses ?? ["pas_de_reponse", "a_rappeler", "relance", "pas_qualifie"],
    );
    // Seuls les RDV planifiés bloquent la régression (cf. leadHasPlannedRdv) :
    // un RDV reporté sans date rend le lead aux setters.
    const OPEN = new Set(["planifie"]);

    const rdvRows = await ctx.db.query("rdv").collect();
    const openLeadIds = new Set(
      rdvRows
        .filter((r) => r.deletedAt === undefined && OPEN.has(r.status))
        .map((r) => r.leadId),
    );

    const repaired: Array<{ leadId: string; from: string; name: string }> = [];
    for (const leadId of openLeadIds) {
      const lead = await ctx.db.get(leadId);
      if (!lead || lead.deletedAt !== undefined || !REGRESSED.has(lead.status)) continue;
      repaired.push({
        leadId,
        from: lead.status,
        name: [lead.firstName, lead.lastName].filter(Boolean).join(" "),
      });
      if (args.apply) {
        await ctx.db.patch(leadId, { status: "qualifie" });
        await insertStageHistory(ctx, {
          leadId,
          ghlStageName: "qualifie",
          saasStatus: "qualifie",
          assignedToId: lead.assignedToId,
          changedAt: Date.now(),
          source: "manual",
        });
      }
    }
    return { applied: args.apply === true, count: repaired.length, leads: repaired };
  },
});

// Diagnostic attribution commercial/setter d'un lead (par téléphone) : renvoie
// le lead, ses RDV et la résolution des users référencés — pour comprendre les
// « non assigné » de l'Overview. Lecture seule.
// `npx convex run devTools:debugRdvAttribution '{"phone":"+262692470465"}'`
/**
 * Retrouve des leads par email OU téléphone (normalisé sur les 9 derniers
 * chiffres) — audit de l'écart formulaires simulateur ↔ prospects Velora.
 */
export const debugLeadsByContact = internalQuery({
  args: { emails: v.array(v.string()), phones: v.array(v.string()) },
  handler: async (ctx, args) => {
    const wantedEmails = new Set(args.emails.map((e) => e.trim().toLowerCase()));
    const tail = (p: string) => p.replace(/\D/g, "").slice(-9);
    const wantedPhones = new Set(args.phones.map(tail).filter((p) => p.length >= 9));
    const all = await ctx.db.query("leads").collect();
    return all
      .filter((l) =>
        (l.email && wantedEmails.has(l.email.trim().toLowerCase())) ||
        (l.phone && wantedPhones.has(tail(l.phone))),
      )
      .map((l) => ({
        email: l.email ?? null,
        phone: l.phone ?? null,
        firstName: l.firstName ?? null,
        lastName: l.lastName ?? null,
        channel: l.acquisitionChannel ?? null,
        canalAcquisition: l.canalAcquisition ?? null,
        source: l.source,
        status: l.status,
        createdAt: new Date(l.createdAt ?? l._creationTime).toISOString(),
        resubmittedAt: l.resubmittedAt ? new Date(l.resubmittedAt).toISOString() : null,
        deleted: l.deletedAt !== undefined,
      }));
  },
});

/** Événements webhook d'une fenêtre dont le payload contient un des motifs. */
export const debugWebhookEventsByPayload = internalQuery({
  args: { fromMs: v.number(), toMs: v.number(), needles: v.array(v.string()) },
  handler: async (ctx, args) => {
    const events = await ctx.db
      .query("webhookEvents")
      .filter((q) =>
        q.and(
          q.gt(q.field("_creationTime"), args.fromMs),
          q.lt(q.field("_creationTime"), args.toMs),
        ),
      )
      .collect();
    const needles = args.needles.map((n) => n.toLowerCase());
    return {
      total: events.length,
      byType: events.reduce<Record<string, number>>((acc, e) => {
        acc[e.eventType] = (acc[e.eventType] ?? 0) + 1;
        return acc;
      }, {}),
      matches: events
        .filter((e) => {
          const p = e.payload.toLowerCase();
          return needles.some((n) => p.includes(n));
        })
        .map((e) => ({
          at: new Date(e._creationTime).toISOString(),
          eventType: e.eventType,
          status: e.status,
          excerpt: e.payload.slice(0, 200),
        })),
    };
  },
});

export const debugRdvAttribution = internalQuery({
  args: { phone: v.string() },
  handler: async (ctx, args) => {
    const digits = args.phone.replace(/\D/g, "").slice(-9);
    const leads = (await ctx.db.query("leads").collect()).filter(
      (l) => l.deletedAt === undefined && (l.phone ?? "").replace(/\D/g, "").endsWith(digits),
    );
    const userInfo = async (id: any) => {
      if (!id) return null;
      const u = await ctx.db.get(id as any);
      if (!u) return { id, missing: true };
      const anyU = u as any;
      return { id, name: anyU.name, role: anyU.role, active: anyU.active, deletedAt: anyU.deletedAt ?? null, ghlUserId: anyU.ghlUserId ?? null };
    };
    const out = [];
    for (const l of leads) {
      const rdvs = await ctx.db
        .query("rdv")
        .withIndex("by_lead", (q) => q.eq("leadId", l._id))
        .collect();
      out.push({
        lead: {
          id: l._id, name: `${l.firstName ?? ""} ${l.lastName ?? ""}`.trim(), phone: l.phone,
          status: l.status, source: l.source, ghlContactId: l.ghlContactId ?? null, externalId: l.externalId ?? null,
          setter: await userInfo(l.setterId), assignedTo: await userInfo(l.assignedToId),
          latestRdvCommercial: await userInfo((l as any).latestRdvCommercialId),
          assignedSetterIds: (l as any).assignedSetterIds ?? null,
        },
        rdvs: await Promise.all(rdvs.filter((r) => r.deletedAt === undefined).map(async (r) => ({
          id: r._id, scheduledAt: r.scheduledAt ? new Date(r.scheduledAt).toISOString() : null,
          status: r.status, ghlEventId: r.ghlEventId ?? null, externalId: r.externalId ?? null,
          commercial: await userInfo(r.commercialId),
        }))),
      });
    }
    return out;
  },
});

// Diagnostic : derniers débriefs avec le statut actuel de leur lead — pour
// comprendre les écarts « débrief non-vente mais lead à rappeler ». Lecture seule.
// `npx convex run devTools:debugRecentDebriefs '{"limit":15}'`
export const debugRecentDebriefs = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const rows = await ctx.db.query("debriefs").order("desc").take(Math.min(args.limit ?? 15, 50));
    return Promise.all(rows.map(async (d) => {
      const lead = d.leadId ? await ctx.db.get(d.leadId) : null;
      const commercial = d.commercialId ? await ctx.db.get(d.commercialId) : null;
      return {
        at: new Date(d.createdAt ?? d._creationTime).toISOString(),
        outcome: d.outcome,
        nonSaleReason: d.nonSaleReason ?? null,
        reflexionReason: (d as any).reflexionReason ?? null,
        suiviReason: (d as any).suiviReason ?? null,
        commercial: (commercial as any)?.name ?? null,
        lead: lead ? { id: lead._id, name: `${(lead as any).firstName ?? ""} ${(lead as any).lastName ?? ""}`.trim(), status: (lead as any).status, ghlStageName: (lead as any).ghlStageName ?? null } : null,
      };
    }));
  },
});

// Sonde de latence : mesure le coût serveur d'une page leads:listEnriched
// (pagination + enrichissement) sans passer par l'auth. Lecture seule.
// `npx convex run devTools:timeListEnriched '{"numItems":100}'`
export const timeListEnriched = internalQuery({
  args: { numItems: v.optional(v.number()), scope: v.optional(v.literal("clients")) },
  handler: async (ctx, args) => {
    const t0 = Date.now();
    let q = ctx.db.query("leads").withIndex("by_createdAt").order("desc")
      .filter((f) => f.eq(f.field("deletedAt"), undefined));
    const page = await q.paginate({ numItems: Math.min(args.numItems ?? 100, 500), cursor: null });
    const t1 = Date.now();
    const now = Date.now();
    const enriched = await Promise.all(page.page.map((lead) => enrichLead(ctx, lead, now)));
    const t2 = Date.now();
    return { rows: enriched.length, paginateMs: t1 - t0, enrichMs: t2 - t1, totalMs: t2 - t0 };
  },
});

// Réparation ponctuelle (03/09/2026) : avant la correction de logCall, un
// appel « pas de réponse » sur un lead appelé ≥11 jours distincts était
// auto-promu en « relance » (affiché dans l'onglet « À rappeler ») au lieu de
// passer en « pas_de_reponse ». Remet en « pas_de_reponse » les leads
// a_rappeler/relance dont le DERNIER appel est un non-joint sans rappel
// planifié ET postérieur (ou égal) au dernier changement de statut — donc
// non repassés « à rappeler » depuis (RDV reporté, re-soumission…).
// Dry-run par défaut ; `{"apply": true}` pour écrire.
// `npx convex run devTools:repairSansReponseApresNonJoint '{"apply": true}'`
export const repairSansReponseApresNonJoint = internalMutation({
  args: {
    apply: v.optional(v.boolean()),
    // Nombre max de leads réparés par appel (limites de lecture/écriture d'une
    // mutation) : relancer jusqu'à count = 0.
    limit: v.optional(v.number()),
    // Par défaut on ne répare que la signature exacte de l'ancienne règle :
    // dernier appel non joint ET entrée d'historique « relance » posée à la
    // même milliseconde par cet appel. `strict: false` élargit aux leads
    // a_rappeler/relance sans changement de statut postérieur au dernier appel.
    strict: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const NO_ANSWER = new Set(["non_joint", "messagerie", "injoignable"]);
    const strict = args.strict !== false;
    const limit = args.limit ?? 40;
    const candidates: Array<{ leadId: string; from: string; name: string; lastCallAt: number }> = [];
    let applied = 0;
    for (const status of ["a_rappeler", "relance"] as const) {
      const leads = await ctx.db
        .query("leads")
        .withIndex("by_status_createdAt", (q) => q.eq("status", status))
        .collect();
      for (const lead of leads) {
        if (lead.deletedAt !== undefined) continue;
        const lastCall = await ctx.db
          .query("callLogs")
          .withIndex("by_lead_calledAt", (q) => q.eq("leadId", lead._id))
          .order("desc")
          .first();
        if (!lastCall || !NO_ANSWER.has(lastCall.result) || lastCall.nextCallbackAt !== undefined) continue;
        const lastStage = await ctx.db
          .query("leadStageHistory")
          .withIndex("by_lead_changedAt", (q) => q.eq("leadId", lead._id))
          .order("desc")
          .first();
        if (lastStage && lastStage.changedAt > lastCall.calledAt) continue;
        if (strict && !(lastStage && lastStage.saasStatus === "relance" && lastStage.changedAt === lastCall.calledAt)) continue;
        // Re-soumission simulateur postérieure au dernier appel : le lead a été
        // repassé « à rappeler » légitimement (sans historique d'étape).
        if (lead.resubmittedAt !== undefined && lead.resubmittedAt > lastCall.calledAt) continue;
        const rdvRows = await ctx.db
          .query("rdv")
          .withIndex("by_lead", (q) => q.eq("leadId", lead._id))
          .collect();
        if (rdvRows.some((r) => r.deletedAt === undefined && r.status === "planifie")) continue;
        candidates.push({
          leadId: lead._id,
          from: lead.status,
          name: [lead.firstName, lead.lastName].filter(Boolean).join(" "),
          lastCallAt: lastCall.calledAt,
        });
        if (args.apply && applied < limit) {
          applied++;
          await ctx.db.patch(lead._id, { status: "pas_de_reponse" });
          await insertStageHistory(ctx, {
            leadId: lead._id,
            ghlStageName: "pas_de_reponse",
            saasStatus: "pas_de_reponse",
            assignedToId: lead.assignedToId,
            changedAt: Date.now(),
            source: "manual",
          });
          await refreshLeadAgg(ctx, lead._id);
        }
      }
    }
    return { applied, count: candidates.length, leads: candidates };
  },
});

// Chronologie d'un lead (statut, historique d'étapes, appels, RDV). Lecture seule.
// `npx convex run devTools:debugLeadTimeline '{"leadId":"..."}'`
export const debugLeadTimeline = internalQuery({
  args: { leadId: v.id("leads") },
  handler: async (ctx, args) => {
    const lead = await ctx.db.get(args.leadId);
    if (!lead) return null;
    const iso = (ms?: number) => (ms === undefined ? null : new Date(ms).toISOString());
    const stages = await ctx.db.query("leadStageHistory").withIndex("by_lead_changedAt", (q) => q.eq("leadId", args.leadId)).collect();
    const calls = await ctx.db.query("callLogs").withIndex("by_lead_calledAt", (q) => q.eq("leadId", args.leadId)).collect();
    const rdvs = await ctx.db.query("rdv").withIndex("by_lead", (q) => q.eq("leadId", args.leadId)).collect();
    return {
      status: lead.status, source: lead.source, createdAt: iso(lead.createdAt),
      lastContactAt: iso(lead.lastContactAt), datePassageRelance: iso(lead.datePassageRelance),
      resubmittedAt: iso(lead.resubmittedAt), ghlStage: lead.ghlStageName ?? null,
      stages: stages.map((s) => ({ at: iso(s.changedAt), stage: s.ghlStageName, status: s.saasStatus, source: s.source })),
      calls: calls.map((c) => ({ at: iso(c.calledAt), result: c.result, cb: iso(c.nextCallbackAt) })),
      rdvs: rdvs.map((r) => ({ at: iso(r.scheduledAt), status: r.status, result: r.result ?? null, deleted: r.deletedAt !== undefined })),
    };
  },
});

// État du « retour aux setters » : leads marqués retourSetters (par statut) et
// derniers passages par l'étape GHL « (BIS) Retour aux Setters 🔙 ». Lecture seule.
// `npx convex run devTools:debugRetourSetters`
export const debugRetourSetters = internalQuery({
  args: {},
  handler: async (ctx) => {
    const iso = (ms?: number) => (ms === undefined ? null : new Date(ms).toISOString());
    const leads = await ctx.db.query("leads").collect();
    const byStatus: Record<string, number> = {};
    let marked = 0;
    for (const l of leads) {
      if (l.deletedAt !== undefined || !l.retourSetters) continue;
      marked++;
      byStatus[l.status] = (byStatus[l.status] ?? 0) + 1;
    }
    const hist = await ctx.db.query("leadStageHistory").withIndex("by_changedAt").order("desc").take(3000);
    const retour = hist.filter((h) => h.ghlStageName === "(BIS) Retour aux Setters 🔙");
    const recent = [];
    for (const h of retour.slice(0, 12)) {
      const lead = await ctx.db.get(h.leadId);
      recent.push({ at: iso(h.changedAt), source: h.source, status: lead?.status ?? null, marked: Boolean(lead?.retourSetters),
        name: [lead?.firstName, lead?.lastName].filter(Boolean).join(" ") });
    }
    return { marked, byStatus, retourEntriesInLast3000: retour.length, recent };
  },
});

// Leads « À rappeler » côté setters (a_rappeler / relance) qui ont DÉJÀ eu un
// RDV avec un commercial. Lecture seule — sert à décider s'ils relèvent de la
// « Relance court terme » (retour aux setters). `npx convex run devTools:listRappelAvecRdv`
export const listRappelAvecRdv = internalQuery({
  args: { statuses: v.optional(v.array(leadStatusValidator)) },
  handler: async (ctx, args) => {
    const iso = (ms?: number) => (ms === undefined ? null : new Date(ms).toISOString().slice(0, 16));
    const out = [];
    for (const status of args.statuses ?? (["a_rappeler", "relance"] as const)) {
      const leads = await ctx.db.query("leads").withIndex("by_status_createdAt", (q) => q.eq("status", status)).collect();
      for (const l of leads) {
        if (l.deletedAt !== undefined) continue;
        const rdvs = (await ctx.db.query("rdv").withIndex("by_lead", (q) => q.eq("leadId", l._id)).collect())
          .filter((r) => r.deletedAt === undefined);
        if (rdvs.length === 0) continue;
        const last = [...rdvs].sort((a, b) => (b.scheduledAt ?? 0) - (a.scheduledAt ?? 0))[0];
        const calls = await ctx.db.query("callLogs").withIndex("by_lead_calledAt", (q) => q.eq("leadId", l._id)).order("desc").take(1);
        const debriefs = (await ctx.db.query("debriefs").withIndex("by_lead", (q) => q.eq("leadId", l._id)).collect())
          .filter((d) => d.deletedAt === undefined);
        const stages = await ctx.db.query("leadStageHistory").withIndex("by_lead_changedAt", (q) => q.eq("leadId", l._id)).order("desc").take(1);
        const commercial = last.commercialId ? await ctx.db.get(last.commercialId) : null;
        out.push({
          leadId: l._id, name: [l.firstName, l.lastName].filter(Boolean).join(" "), status: l.status,
          contactId: l.ghlContactId ?? l.externalId ?? null, ghlStage: l.ghlStageName ?? null,
          retourSetters: l.retourSetters ? iso(l.retourSetters.at) : null,
          nextCallbackAt: iso(l.agg?.nextCallbackAt), resubmittedAt: iso(l.resubmittedAt),
          rdvCount: rdvs.length, lastRdv: { at: iso(last.scheduledAt), status: last.status, result: last.result ?? null,
            commercial: commercial?.name ?? null },
          debrief: debriefs.length ? { outcome: debriefs[debriefs.length - 1].outcome, nonSale: debriefs[debriefs.length - 1].nonSaleReason ?? null } : null,
          lastCall: calls[0] ? { at: iso(calls[0].calledAt), result: calls[0].result } : null,
          lastStage: stages[0] ? { at: iso(stages[0].changedAt), stage: stages[0].ghlStageName, source: stages[0].source } : null,
        });
      }
    }
    return out;
  },
});

// Statut Velora des contacts GHL passés en paramètre (lecture seule) — sert à
// croiser l'étape GHL « Retour aux Setters » avec l'état Velora.
export const statusByGhlContacts = internalQuery({
  args: { contactIds: v.array(v.string()) },
  handler: async (ctx, args) => {

    const byStatus: Record<string, number> = {};
    let unknown = 0;
    const rappel: Array<{ name: string; status: string }> = [];
    for (const id of args.contactIds) {
      const lead = await findLeadByGhlContact(ctx, id);
      if (!lead || lead.deletedAt !== undefined) { unknown++; continue; }
      byStatus[lead.status] = (byStatus[lead.status] ?? 0) + 1;
      if (lead.status === "a_rappeler" || lead.status === "relance") rappel.push({ name: [lead.firstName, lead.lastName].filter(Boolean).join(" "), status: lead.status });
    }
    return { total: args.contactIds.length, unknownInVelora: unknown, byStatus, rappel };
  },
});

// Supprime un lead d’essai créé par le lien webhook d’une promo (démonstration
// du créneau d’arrivée) avec ses lignes de journal. Refuse tout lead qui n’est
// pas clairement un essai : nom « (à supprimer) » ET contact GHL « ESSAI… ».
export const purgePromoTestLead = internalMutation({
  args: { leadId: v.id("leads") },
  handler: async (ctx, { leadId }) => {
    const lead = await ctx.db.get(leadId);
    if (!lead || !(lead.lastName ?? "").includes("(à supprimer)") || !(lead.externalId ?? "").startsWith("ESSAI")) {
      throw new Error("Refus : ce lead n’est pas un lead d’essai.");
    }
    for (const table of ["rdv", "clients"] as const) {
      const linked = await ctx.db.query(table).withIndex("by_lead", (q) => q.eq("leadId", leadId)).first();
      if (linked) throw new Error(`Refus : ce lead a déjà des données (${table}).`);
    }
    const logs = await ctx.db.query("activityLog").withIndex("by_lead_at", (q) => q.eq("leadId", leadId)).collect();
    for (const row of logs) await ctx.db.delete(row._id);
    await ctx.db.delete(leadId);
    return { deleted: logs.length + 1 };
  },
});

// Remet l'identité d'un lead écrasée par erreur (fiche d'un prospect remplie
// avec les coordonnées d'un autre — Janick M'couezou ← Aimé BABOIS, 25/11).
// `npx convex run devTools:restoreLeadIdentity '{"leadId":"…","fields":{…},"status":"…"}'`
export const restoreLeadIdentity = internalMutation({
  args: {
    leadId: v.id("leads"),
    fields: v.object({
      firstName: v.optional(v.string()), lastName: v.optional(v.string()),
      phone: v.optional(v.string()), email: v.optional(v.string()),
      addressLine: v.optional(v.string()), city: v.optional(v.string()), postalCode: v.optional(v.string()),
    }),
    status: v.optional(leadStatusValidator),
    reason: v.string(),
  },
  handler: async (ctx, { leadId, fields, status, reason }) => {
    const lead = await ctx.db.get(leadId);
    if (!lead) throw new Error("Lead introuvable");
    const before = Object.fromEntries(Object.keys(fields).map((k) => [k, (lead as Record<string, unknown>)[k] ?? null]));
    await ctx.db.patch(leadId, { ...fields, ...(status ? { status } : {}) });
    if (status && status !== lead.status) {
      await insertStageHistory(ctx, { leadId, ghlStageName: status, saasStatus: status, assignedToId: lead.assignedToId, changedAt: Date.now(), source: "manual" });
    }
    await ctx.db.insert("activityLog", {
      action: "lead.updated", actorName: "Velora (correction)", at: Date.now(), domain: "system",
      entityType: "lead", entityId: leadId, leadId,
      subject: `${fields.firstName ?? lead.firstName ?? ""} ${fields.lastName ?? lead.lastName ?? ""}`.trim(),
      summary: `Fiche remise en état : ${reason}`,
      details: { before: { ...before, status: lead.status }, after: { ...fields, status: status ?? lead.status } },
    });
    await refreshLeadAgg(ctx, leadId);
    return { before, statusBefore: lead.status };
  },
});

/**
 * Réparation 30/11 : leads remis à « Nouveau » par une promo dont la
 * requalification a DÉPLACÉ un vieux RDV jamais clôturé au lieu d'en créer un
 * nouveau (Alain MARIANNE, johny zamidio, Samuel LEBON). Le RDV gardait sa date
 * de création d'origine → la qualification comptait à cette vieille date.
 * Pour chacun : le RDV actuel (même id, débrief, appointment GHL) est daté de la
 * requalification ; l'ancien RDV est recréé à part, annulé, à sa date d'origine.
 * Aperçu par défaut ; `{"apply":true}` pour écrire.
 */
export const repairRdvReutilisesPromo = internalMutation({
  args: { apply: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const leads = (await ctx.db.query("leads").collect()).filter(
      (l) => l.deletedAt === undefined && l.promotionStatusBefore !== undefined && l.promotionJoinedAt !== undefined,
    );
    const out: Array<Record<string, unknown>> = [];
    for (const lead of leads) {
      const joinedAt = lead.promotionJoinedAt!;
      const rdvs = await ctx.db.query("rdv").withIndex("by_lead", (q) => q.eq("leadId", lead._id)).collect();
      for (const r of rdvs) {
        const created = r.createdAt ?? r._creationTime;
        if (r.deletedAt !== undefined || !["planifie", "reporte"].includes(r.status)) continue;
        if (created >= joinedAt || (r.scheduledAt ?? 0) <= joinedAt) continue;

        const logs = await ctx.db
          .query("activityLog")
          .withIndex("by_lead_at", (q) => q.eq("leadId", lead._id).gte("at", joinedAt))
          .collect();
        const requalifiedAt =
          logs.find((a) => a.action === "rdv.rescheduled" && a.entityId === r._id)?.at ?? lead.lastContactAt ?? Date.now();
        const createdLog = await ctx.db
          .query("activityLog")
          .withIndex("by_entity_at", (q) => q.eq("entityType", "rdv").eq("entityId", r._id))
          .collect();
        const firstLog = createdLog.find((a) => a.action === "rdv.created" && a.at < joinedAt);
        const oldDue = r.debriefDueAt !== undefined && r.debriefDueAt < joinedAt ? r.debriefDueAt : undefined;
        const originalAt: number =
          (firstLog?.details as { scheduledAt?: number } | undefined)?.scheduledAt ?? oldDue ?? created;
        const oldNotified = r.debriefNotifiedAt !== undefined && r.debriefNotifiedAt < joinedAt ? r.debriefNotifiedAt : undefined;

        const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
        out.push({
          leadId: lead._id, name, rdvId: r._id,
          oldCreatedAt: new Date(created).toISOString(),
          oldScheduledAt: new Date(originalAt).toISOString(),
          newCreatedAt: new Date(requalifiedAt).toISOString(),
          newScheduledAt: r.scheduledAt ? new Date(r.scheduledAt).toISOString() : null,
        });
        if (!args.apply) continue;

        // Le RDV actuel garde son id (lien de débrief, appointment GHL) et prend
        // la date de la requalification ; l'ancien RDV est recréé à part, annulé.
        await ctx.db.insert("rdv", {
          leadId: lead._id,
          scheduledAt: originalAt,
          locationType: "domicile",
          status: "annule",
          createdAt: created,
          ...(r.commercialId ? { commercialId: r.commercialId } : {}),
          ...(oldNotified !== undefined ? { debriefNotifiedAt: oldNotified } : {}),
          ...(oldDue !== undefined ? { debriefDueAt: oldDue } : {}),
        });
        await ctx.db.patch(r._id, {
          createdAt: requalifiedAt,
          ...(oldNotified !== undefined ? { debriefNotifiedAt: undefined } : {}),
          ...(oldDue !== undefined ? { debriefDueAt: undefined } : {}),
        });
        await ctx.db.insert("activityLog", {
          at: Date.now(), actorName: "Système", domain: "admin", action: "rdv.repaired",
          entityType: "rdv", entityId: r._id, leadId: lead._id, subject: name,
          summary: `RDV de ${name} séparé : l'ancien RDV (jamais clôturé) est archivé en annulé, le RDV actuel est daté de la requalification du ${new Date(requalifiedAt).toLocaleDateString("fr-FR")}`,
        });
        await refreshLeadAgg(ctx, lead._id);
      }
    }
    return { applied: args.apply === true, count: out.length, rows: out };
  },
});
