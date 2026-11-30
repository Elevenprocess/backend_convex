import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import { makeT } from "./test.kit";
import { asUser, insertUser } from "./test.helpers";

const DAY = 86_400_000;

// Alain MARIANNE (30/11) : qualifié en juillet avec un RDV jamais clôturé,
// remis à « Nouveau » par la promo, requalifié par Ony → le RDV de juillet était
// DÉPLACÉ et la qualification comptait en juillet.

test("une nouvelle prise de RDV ne réutilise pas un vieux RDV ouvert passé", async () => {
  const t = makeT();
  const now = Date.now();
  const leadId = await t.run((ctx) => ctx.db.insert("leads", { source: "ghl", status: "nouveau", createdAt: now - 200 * DAY }));
  const oldRdv = await t.run((ctx) => ctx.db.insert("rdv", {
    leadId, status: "planifie", scheduledAt: now - 120 * DAY, locationType: "domicile", createdAt: now - 125 * DAY,
  }));
  const { rdvId } = await t.mutation(internal.ghlAppointments.finalizeAppointment, {
    leadId, contactId: "ghl-x", appointmentId: "appt-new", scheduledAt: now + 2 * DAY,
  });
  expect(rdvId).not.toBe(oldRdv);
  expect((await t.run((ctx) => ctx.db.get(oldRdv)))?.status).toBe("annule");
  const fresh = await t.run((ctx) => ctx.db.get(rdvId));
  expect(fresh).toMatchObject({ status: "planifie", scheduledAt: now + 2 * DAY, ghlEventId: "appt-new" });
  expect(fresh!.createdAt).toBeGreaterThan(now - DAY);
});

test("un RDV ouvert à venir est toujours re-planifié (pas de doublon)", async () => {
  const t = makeT();
  const now = Date.now();
  const leadId = await t.run((ctx) => ctx.db.insert("leads", { source: "ghl", status: "qualifie", createdAt: now }));
  const open = await t.run((ctx) => ctx.db.insert("rdv", {
    leadId, status: "planifie", scheduledAt: now + DAY, locationType: "domicile", createdAt: now,
  }));
  const { rdvId } = await t.mutation(internal.ghlAppointments.finalizeAppointment, {
    leadId, contactId: "ghl-x", appointmentId: "appt-2", scheduledAt: now + 3 * DAY,
  });
  expect(rdvId).toBe(open);
});

test("un lead remis à zéro par une promo compte une nouvelle qualification, l'ancienne reste à sa date", async () => {
  const t = makeT();
  const now = Date.now();
  const adminId = await insertUser(t, { role: "admin" });
  const setterId = await insertUser(t, { role: "setter", email: "ony@e.fr", name: "Ony" });
  const joinedAt = now - 2 * DAY;
  const julyAt = now - 130 * DAY;
  await t.run(async (ctx) => {
    const leadId = await ctx.db.insert("leads", {
      source: "ghl", status: "qualifie", setterId, createdAt: now - 140 * DAY,
      promotionJoinedAt: joinedAt, promotionStatusBefore: "qualifie",
    });
    await ctx.db.insert("rdv", { leadId, status: "annule", scheduledAt: julyAt + 3 * DAY, locationType: "domicile", createdAt: julyAt });
    await ctx.db.insert("rdv", { leadId, status: "planifie", scheduledAt: now + 2 * DAY, locationType: "domicile", createdAt: now - 3_600_000 });
    await ctx.db.insert("callLogs", { leadId, setterId, calledAt: now - 3_600_000, result: "joint" });
  });
  const summary = (from: number, to: number) =>
    asUser(t, adminId).query(api.analytics.summary, {
      now, from: new Date(from).toISOString(), to: new Date(to).toISOString(),
    });
  const today = await summary(now - DAY, now + DAY);
  expect(today.admin!.qualified).toBe(1);
  expect(today.admin!.setters.find((s: { name: string }) => s.name === "Ony")?.qualified).toBe(1);
  const july = await summary(julyAt - DAY, julyAt + DAY);
  expect(july.admin!.qualified).toBe(1);
});
