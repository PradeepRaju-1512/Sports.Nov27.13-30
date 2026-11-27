import { Router } from "express";
import { and, asc, desc, eq, ilike, inArray, notInArray, or } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/index.ts";
import {
  auditLogs,
  clubMemberships,
  matches,
  notifications,
  playerProfiles,
  roleRequests,
  sports,
  sportsClubs,
  teams,
  userRoles,
  users,
} from "../db/schema.ts";
import { requireAuth } from "../middleware/auth.ts";
import { hasGlobalSportsAuthority, isFacultyAdvisor } from "../middleware/rbac.ts";
import { recordAuditLog } from "../lib/audit.ts";
import { broadcastSse } from "../lib/sse.ts";
import {
  appointClubCoordinator,
  assertStudentCandidate,
  canActorActAsClubSecretary,
  ensureStudentPlayerProfileId,
  getExcludedNonStudentIds,
  removeClubCoordinator,
} from "../lib/clubLeadership.ts";

const router = Router();

router.get("/directory", requireAuth, async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  const excludedIds = await getExcludedNonStudentIds();

  const conditions = [eq(users.accountType, "STUDENT")];
  if (excludedIds.length > 0) {
    conditions.push(notInArray(users.id, excludedIds));
  }
  if (q) {
    conditions.push(
      or(
        ilike(users.name, `%${q}%`),
        ilike(users.rollNumber, `%${q}%`),
        ilike(users.batch, `%${q}%`),
        ilike(playerProfiles.branch, `%${q}%`),
        ilike(users.email, `%${q}%`)
      )!
    );
  }

  const rows = await db
    .select({
      userId: users.id,
      playerProfileId: playerProfiles.id,
      name: users.name,
      rollNumber: users.rollNumber,
      batch: users.batch,
      branch: playerProfiles.branch,
    })
    .from(users)
    .innerJoin(playerProfiles, eq(playerProfiles.userId, users.id))
    .where(and(...conditions))
    .orderBy(asc(users.name))
    .limit(30);

  res.json({ students: rows });
});

router.get("/requests", requireAuth, async (req, res) => {
  const rows = await db
    .select({
      id: roleRequests.id,
      requesterUserId: roleRequests.requesterUserId,
      targetUserId: roleRequests.targetUserId,
      requestedRole: roleRequests.requestedRole,
      action: roleRequests.action,
      clubId: roleRequests.clubId,
      batchScope: roleRequests.batchScope,
      scopeLabel: roleRequests.scopeLabel,
      matchId: roleRequests.matchId,
      reason: roleRequests.reason,
      status: roleRequests.status,
      reviewNotes: roleRequests.reviewNotes,
      createdAt: roleRequests.createdAt,
      reviewedAt: roleRequests.reviewedAt,
    })
    .from(roleRequests)
    .orderBy(desc(roleRequests.createdAt));

  const allUsers = await db
    .select({ id: users.id, name: users.name, rollNumber: users.rollNumber, batch: users.batch })
    .from(users);
  const userMap = Object.fromEntries(allUsers.map((u) => [u.id, u]));

  const allClubs = await db.select({ id: sportsClubs.id, name: sportsClubs.name }).from(sportsClubs);
  const clubMap = Object.fromEntries(allClubs.map((c) => [c.id, c]));

  const matchIds = Array.from(new Set(rows.map((r) => r.matchId).filter((id): id is number => id !== null)));
  const matchLabelMap: Record<number, string> = {};
  if (matchIds.length > 0) {
    const matchRows = await db
      .select({
        id: matches.id,
        status: matches.status,
        roundLabel: matches.roundLabel,
        sportId: matches.sportId,
        teamAId: matches.teamAId,
        teamBId: matches.teamBId,
      })
      .from(matches)
      .where(inArray(matches.id, matchIds));
    const allSports = await db.select({ id: sports.id, name: sports.name }).from(sports);
    const sportNameMap = Object.fromEntries(allSports.map((s) => [s.id, s.name]));
    const teamIds = Array.from(new Set(matchRows.flatMap((m) => [m.teamAId, m.teamBId])));
    const teamRows =
      teamIds.length > 0
        ? await db.select({ id: teams.id, shortCode: teams.shortCode }).from(teams).where(inArray(teams.id, teamIds))
        : [];
    const teamCodeMap = Object.fromEntries(teamRows.map((t) => [t.id, t.shortCode]));
    for (const m of matchRows) {
      matchLabelMap[m.id] = `[${m.status}] ${sportNameMap[m.sportId] ?? "Sport"}: ${teamCodeMap[m.teamAId] ?? "T1"} vs ${teamCodeMap[m.teamBId] ?? "T2"} (${m.roundLabel})`;
    }
  }

  res.json({
    requests: rows.map((r) => ({
      ...r,
      requester: userMap[r.requesterUserId] ?? null,
      target: userMap[r.targetUserId] ?? null,
      clubName: r.clubId ? clubMap[r.clubId]?.name ?? null : null,
      matchLabel: r.matchId ? matchLabelMap[r.matchId] ?? `Match #${r.matchId}` : null,
    })),
  });
});

router.post("/requests", requireAuth, async (req, res) => {
  const schema = z.object({
    targetUserId: z.number().int().positive(),
    requestedRole: z.enum(["CLUB_SECRETARY", "CLUB_COORDINATOR", "MATCH_SCORER", "AUCTION_OPERATOR"]),
    action: z.enum(["APPOINT", "REMOVE"]),
    clubId: z.number().int().positive().nullable().optional(),
    batchScope: z.enum(["1ST", "2ND", "3RD", "4TH", "MTECH", "ALL"]).nullable().optional(),
    scopeLabel: z.string().max(40).nullable().optional(),
    matchId: z.number().int().positive().nullable().optional(),
    reason: z.string().min(3).max(300),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid role request payload." });
    return;
  }

  if (
    (parsed.data.requestedRole === "CLUB_SECRETARY" || parsed.data.requestedRole === "CLUB_COORDINATOR") &&
    !parsed.data.clubId
  ) {
    res.status(400).json({ error: "Club selection is required for Club Secretary / Coordinator requests." });
    return;
  }

  const candidateErr = await assertStudentCandidate(parsed.data.targetUserId);
  if (candidateErr) {
    res.status(400).json({ error: candidateErr });
    return;
  }

  const [created] = await db
    .insert(roleRequests)
    .values({
      requesterUserId: req.actor!.id,
      targetUserId: parsed.data.targetUserId,
      requestedRole: parsed.data.requestedRole,
      action: parsed.data.action,
      clubId: parsed.data.clubId ?? null,
      batchScope: parsed.data.batchScope ?? null,
      scopeLabel:
        parsed.data.requestedRole === "CLUB_COORDINATOR"
          ? parsed.data.scopeLabel?.trim() || null
          : null,
      matchId: parsed.data.matchId ?? null,
      reason: parsed.data.reason.trim(),
      status: "PENDING",
    })
    .returning();

  res.status(201).json({ request: created });
});

router.patch("/requests/:id/review", requireAuth, async (req, res) => {
  const requestId = Number(req.params.id);
  const [reqRow] = await db
    .select()
    .from(roleRequests)
    .where(eq(roleRequests.id, requestId))
    .limit(1);

  if (!reqRow) {
    res.status(404).json({ error: "Role request not found." });
    return;
  }
  if (reqRow.status !== "PENDING") {
    res.status(409).json({ error: "Role request has already been reviewed." });
    return;
  }

  // Authority checks: MATCH_SCORER and CLUB_SECRETARY require Sports Secretary or Faculty Advisor!
  const isGlobal = hasGlobalSportsAuthority(req.actor);
  const isClubSecForClub =
    reqRow.requestedRole === "CLUB_COORDINATOR" &&
    reqRow.clubId !== null &&
    (await canActorActAsClubSecretary(req.actor, reqRow.clubId));

  if (reqRow.requestedRole === "MATCH_SCORER" && !isGlobal) {
    res.status(403).json({ error: "Match Scorers can only be appointed or removed by the Sports Secretary." });
    return;
  }
  if (reqRow.requestedRole === "AUCTION_OPERATOR" && !isGlobal) {
    res.status(403).json({ error: "Auction Operators can only be appointed or removed by the Sports Secretary." });
    return;
  }
  if (reqRow.requestedRole === "CLUB_SECRETARY" && !isGlobal) {
    res.status(403).json({ error: "Club Secretaries can only be appointed or removed by the Sports Secretary." });
    return;
  }
  if (reqRow.requestedRole === "CLUB_COORDINATOR" && !isGlobal && !isClubSecForClub) {
    res.status(403).json({ error: "Only the Sports Secretary or that Club's Secretary can review Coordinators." });
    return;
  }

  const schema = z.object({
    decision: z.enum(["APPROVED", "REJECTED"]),
    reviewNotes: z.string().max(300).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid review payload." });
    return;
  }

  try {
    const updated = await db.transaction(async (tx) => {
      const [reviewed] = await tx
        .update(roleRequests)
        .set({
          status: parsed.data.decision,
          reviewedBy: req.actor!.id,
          reviewNotes: parsed.data.reviewNotes?.trim() || null,
          reviewedAt: new Date(),
        })
        .where(eq(roleRequests.id, requestId))
        .returning();

      if (parsed.data.decision === "APPROVED") {
        if (reqRow.action === "APPOINT") {
          if (reqRow.requestedRole === "CLUB_COORDINATOR" && reqRow.clubId) {
            const coordRes = await appointClubCoordinator(tx, {
              clubId: reqRow.clubId,
              targetUserId: reqRow.targetUserId,
              batchScope: reqRow.batchScope ?? "ALL",
              scopeLabel: reqRow.scopeLabel,
              actorId: req.actor!.id,
            });
            if (!coordRes.ok) {
              throw Object.assign(new Error(coordRes.error), { status: coordRes.status });
            }
          } else {
            const existingSameRole = await tx
              .select({ id: userRoles.id })
              .from(userRoles)
              .where(
                and(
                  eq(userRoles.userId, reqRow.targetUserId),
                  eq(userRoles.roleCode, reqRow.requestedRole),
                  eq(userRoles.active, true)
                )
              )
              .limit(1);

            if (existingSameRole.length === 0 || reqRow.clubId || reqRow.matchId) {
              await tx.insert(userRoles).values({
                userId: reqRow.targetUserId,
                roleCode: reqRow.requestedRole,
                clubId: reqRow.clubId,
                batchScope: reqRow.batchScope,
                scopeLabel: reqRow.scopeLabel,
                matchId: reqRow.matchId,
                grantedBy: req.actor!.id,
              });
            }

            if (reqRow.requestedRole === "MATCH_SCORER" && reqRow.matchId) {
              await tx
                .update(matches)
                .set({ scorerUserId: reqRow.targetUserId })
                .where(eq(matches.id, reqRow.matchId));
            }

            if (reqRow.clubId && reqRow.requestedRole === "CLUB_SECRETARY") {
              const profileId = await ensureStudentPlayerProfileId(tx, reqRow.targetUserId);
              if (profileId) {
                await tx
                  .insert(clubMemberships)
                  .values({
                    clubId: reqRow.clubId,
                    playerProfileId: profileId,
                    role: "SECRETARY",
                    batchScope: reqRow.batchScope,
                    status: "INDUCTED",
                    approvedBy: req.actor!.id,
                    inductedAt: new Date(),
                  })
                  .onConflictDoUpdate({
                    target: [clubMemberships.clubId, clubMemberships.playerProfileId],
                    set: {
                      role: "SECRETARY",
                      batchScope: reqRow.batchScope,
                      scopeLabel: null,
                      status: "INDUCTED",
                      approvedBy: req.actor!.id,
                    },
                  });
              }
            }
          }
        } else {
          // REMOVE: demote only the specified role/coordinator entry without touching other coordinators or other clubs
          if (reqRow.requestedRole === "CLUB_COORDINATOR" && reqRow.clubId) {
            await removeClubCoordinator(tx, {
              clubId: reqRow.clubId,
              targetUserId: reqRow.targetUserId,
              batchScope: reqRow.batchScope,
            });
          } else {
            const conditions = [
              eq(userRoles.userId, reqRow.targetUserId),
              eq(userRoles.roleCode, reqRow.requestedRole),
              eq(userRoles.active, true),
            ];
            if (reqRow.clubId) conditions.push(eq(userRoles.clubId, reqRow.clubId));
            if (reqRow.matchId) conditions.push(eq(userRoles.matchId, reqRow.matchId));
            await tx.update(userRoles).set({ active: false }).where(and(...conditions));

            if (reqRow.requestedRole === "MATCH_SCORER") {
              if (reqRow.matchId) {
                await tx
                  .update(matches)
                  .set({ scorerUserId: null })
                  .where(
                    and(
                      eq(matches.id, reqRow.matchId),
                      eq(matches.scorerUserId, reqRow.targetUserId)
                    )
                  );
              } else {
                await tx
                  .update(matches)
                  .set({ scorerUserId: null })
                  .where(
                    and(
                      eq(matches.scorerUserId, reqRow.targetUserId),
                      inArray(matches.status, ["UPCOMING", "LIVE"])
                    )
                  );
              }
            }

            if (reqRow.clubId && reqRow.requestedRole === "CLUB_SECRETARY") {
              const [prof] = await tx
                .select({ id: playerProfiles.id })
                .from(playerProfiles)
                .where(eq(playerProfiles.userId, reqRow.targetUserId))
                .limit(1);
              if (prof) {
                await tx
                  .update(clubMemberships)
                  .set({ role: "MEMBER", batchScope: null, scopeLabel: null })
                  .where(
                    and(
                      eq(clubMemberships.clubId, reqRow.clubId),
                      eq(clubMemberships.playerProfileId, prof.id),
                      eq(clubMemberships.role, "SECRETARY")
                    )
                  );
              }
            }
          }
        }

        await tx.insert(notifications).values({
          userId: reqRow.targetUserId,
          title: `Role ${reqRow.action === "APPOINT" ? "Appointed" : "Removed"}: ${reqRow.requestedRole}`,
          message: `Approved by ${req.actor!.name}.`,
          linkUrl:
            reqRow.requestedRole === "MATCH_SCORER"
              ? reqRow.matchId
                ? `/scorer?matchId=${reqRow.matchId}`
                : "/scorer"
              : "/roles",
        });
      }

      await recordAuditLog(tx, req.actor!.id, `ROLE_REQUEST_${parsed.data.decision}`, "role_requests", requestId, {
        targetUserId: reqRow.targetUserId,
        role: reqRow.requestedRole,
        action: reqRow.action,
        matchId: reqRow.matchId,
      });

      return reviewed;
    });

    if (parsed.data.decision === "APPROVED") {
      broadcastSse("NOTIFICATION", { role: reqRow.requestedRole, matchId: reqRow.matchId }, [reqRow.targetUserId]);
      broadcastSse("NAV_UPDATED", { role: reqRow.requestedRole, targetUserId: reqRow.targetUserId });
      if (reqRow.requestedRole === "MATCH_SCORER" && reqRow.matchId) {
        broadcastSse("MATCH_STATUS", { matchId: reqRow.matchId });
      }
    }
    res.json({ request: updated });
  } catch (err) {
    const status = (err as { status?: number })?.status;
    if (status && status < 500) {
      res.status(status).json({ error: (err as Error).message });
      return;
    }
    throw err;
  }
});

router.post("/handover-secretary", requireAuth, async (req, res) => {
  if (!isFacultyAdvisor(req.actor)) {
    res.status(403).json({ error: "Only the Faculty Advisor / PED can hand over Sports Secretary authority." });
    return;
  }

  const schema = z.object({ newSecretaryUserId: z.number().int().positive() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid user selected." });
    return;
  }

  const candidateErr = await assertStudentCandidate(parsed.data.newSecretaryUserId);
  if (candidateErr) {
    res.status(400).json({ error: candidateErr });
    return;
  }

  await db.transaction(async (tx) => {
    await tx
      .update(userRoles)
      .set({ active: false })
      .where(and(eq(userRoles.roleCode, "SPORTS_SECRETARY"), eq(userRoles.active, true)));

    await tx.insert(userRoles).values({
      userId: parsed.data.newSecretaryUserId,
      roleCode: "SPORTS_SECRETARY",
      grantedBy: req.actor!.id,
    });

    await tx.insert(notifications).values({
      userId: parsed.data.newSecretaryUserId,
      title: "Sports Secretary Handover Complete",
      message: "Dr. Karthikeyan (PED) has transferred Institute Sports Secretary access to your account.",
      linkUrl: "/roles",
    });

    await recordAuditLog(tx, req.actor!.id, "HANDOVER_SPORTS_SECRETARY", "users", parsed.data.newSecretaryUserId, {});
  });

  res.json({ ok: true });
});

router.get("/audit-logs", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({ error: "Audit logs are restricted to Sports Secretary and Faculty Advisor." });
    return;
  }
  const rows = await db
    .select({
      id: auditLogs.id,
      actorUserId: auditLogs.actorUserId,
      action: auditLogs.action,
      entityType: auditLogs.entityType,
      entityId: auditLogs.entityId,
      metadataJson: auditLogs.metadataJson,
      createdAt: auditLogs.createdAt,
      actorName: users.name,
    })
    .from(auditLogs)
    .leftJoin(users, eq(auditLogs.actorUserId, users.id))
    .orderBy(desc(auditLogs.createdAt))
    .limit(50);

  res.json({ logs: rows });
});

export default router;
