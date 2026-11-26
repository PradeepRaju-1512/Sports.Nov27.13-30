import { Router } from "express";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/index.ts";
import {
  matchEvents,
  matches,
  playerMatchStats,
  playerProfiles,
  sports,
  standings,
  teamRosters,
  teams,
  tournaments,
  users,
} from "../db/schema.ts";
import { requireAuth } from "../middleware/auth.ts";
import { canScoreMatch, hasGlobalSportsAuthority } from "../middleware/rbac.ts";
import { recordAuditLog } from "../lib/audit.ts";
import { broadcastSse } from "../lib/sse.ts";
import { reduceMatchEvents } from "../../shared/scoring/reducers/index.ts";
import { computeStandingsForSport } from "../../shared/scoring/standings.ts";
import type { SportId } from "../../shared/scoring/types.ts";

const router = Router();

async function hydrateMatchFull(matchId: number) {
  const [m] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1);
  if (!m) return null;

  const [sport] = await db.select().from(sports).where(eq(sports.id, m.sportId)).limit(1);
  const [tournament] = await db
    .select()
    .from(tournaments)
    .where(eq(tournaments.id, m.tournamentId))
    .limit(1);

  const pairTeams = await db
    .select()
    .from(teams)
    .where(inArray(teams.id, [m.teamAId, m.teamBId]));
  const teamA = pairTeams.find((t) => t.id === m.teamAId) ?? null;
  const teamB = pairTeams.find((t) => t.id === m.teamBId) ?? null;

  const rosterRows = await db
    .select({
      teamId: teamRosters.teamId,
      playerProfileId: teamRosters.playerProfileId,
      playingRole: teamRosters.playingRole,
      displayName: playerProfiles.displayName,
      batch: playerProfiles.batch,
      branch: playerProfiles.branch,
    })
    .from(teamRosters)
    .innerJoin(playerProfiles, eq(teamRosters.playerProfileId, playerProfiles.id))
    .where(inArray(teamRosters.teamId, [m.teamAId, m.teamBId]));

  const events = await db
    .select()
    .from(matchEvents)
    .where(eq(matchEvents.matchId, m.id))
    .orderBy(asc(matchEvents.seq));

  // Build comprehensive playerNames lookup across both teams' rosters, lineups, and event IDs
  const referencedIds = new Set<number>([
    ...rosterRows.map((r) => r.playerProfileId),
    ...(Array.isArray(m.lineupAJson) ? m.lineupAJson : []),
    ...(Array.isArray(m.lineupBJson) ? m.lineupBJson : []),
  ]);
  for (const ev of events) {
    const p = ev.payloadJson ?? {};
    for (const k of ["batterId", "nonStrikerId", "bowlerId", "fielderId", "scorerId", "assistId", "playerId", "defenderId", "chaserId"]) {
      const val = Number(p[k]);
      if (Number.isFinite(val) && val > 0) referencedIds.add(val);
    }
  }
  const extraProfileRows =
    referencedIds.size > 0
      ? await db
          .select({ id: playerProfiles.id, displayName: playerProfiles.displayName })
          .from(playerProfiles)
          .where(inArray(playerProfiles.id, Array.from(referencedIds)))
      : [];
  const playerNames: Record<number, string> = {};
  for (const r of rosterRows) playerNames[r.playerProfileId] = r.displayName;
  for (const p of extraProfileRows) playerNames[p.id] = p.displayName;

  const [mvpRow] = await db
    .select({ playerProfileId: playerMatchStats.playerProfileId })
    .from(playerMatchStats)
    .where(and(eq(playerMatchStats.matchId, m.id), eq(playerMatchStats.isMvp, true)))
    .limit(1);

  const scorerUser = m.scorerUserId
    ? (
        await db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(eq(users.id, m.scorerUserId))
          .limit(1)
      )[0] ?? null
    : null;

  const cfg = (m.configJson as Record<string, unknown>) ?? {};
  const derived = reduceMatchEvents(
    (sport?.slug as SportId) ?? "cricket",
    events.map((e) => ({
      id: e.id,
      seq: e.seq,
      occurredAt: e.occurredAt.toISOString(),
      matchClockMs: e.matchClockMs,
      eventType: e.eventType,
      payloadJson: e.payloadJson,
      voided: e.voided,
    })),
    {
      teamAShort: teamA?.shortCode ?? "TEAM A",
      teamBShort: teamB?.shortCode ?? "TEAM B",
      teamAName: teamA?.name ?? "Team A",
      teamBName: teamB?.name ?? "Team B",
      ...cfg,
    }
  );

  return {
    match: m,
    sport,
    tournament,
    teamA: teamA ? { ...teamA, roster: rosterRows.filter((r) => r.teamId === teamA.id) } : null,
    teamB: teamB ? { ...teamB, roster: rosterRows.filter((r) => r.teamId === teamB.id) } : null,
    scorerUser,
    events,
    playerNames,
    mvpPlayerProfileId: mvpRow?.playerProfileId ?? null,
    derived,
    clock: {
      clockRunning: derived.clock.running,
      clockAnchorMs: derived.clock.anchorEpochMs,
      clockAccumulatedMs: derived.clock.accumulatedMs,
    },
  };
}

router.get("/", async (_req, res) => {
  const allMatches = await db
    .select()
    .from(matches)
    .orderBy(desc(matches.scheduledAt));

  const allSports = await db.select().from(sports);
  const allTeams = await db.select().from(teams);
  const allTournaments = await db.select().from(tournaments);

  const sportMap = Object.fromEntries(allSports.map((s) => [s.id, s]));
  const teamMap = Object.fromEntries(allTeams.map((t) => [t.id, t]));
  const tourMap = Object.fromEntries(allTournaments.map((t) => [t.id, t]));

  const formatted = allMatches
    .filter((m) => tourMap[m.tournamentId]?.status !== "ARCHIVED")
    .map((m) => ({
      ...m,
      sport: sportMap[m.sportId] ?? null,
      teamA: teamMap[m.teamAId] ?? null,
      teamB: teamMap[m.teamBId] ?? null,
      tournamentName: tourMap[m.tournamentId]?.name ?? "",
    }));

  res.json({
    liveMatches: formatted.filter((m) => m.status === "LIVE"),
    upcomingMatches: formatted.filter((m) => m.status === "UPCOMING"),
    completedMatches: formatted.filter((m) => m.status === "COMPLETED"),
  });
});

router.get("/:id", async (req, res) => {
  const matchId = Number(req.params.id);
  if (!Number.isFinite(matchId)) {
    res.status(400).json({ error: "Invalid match ID." });
    return;
  }

  const hydrated = await hydrateMatchFull(matchId);
  if (!hydrated) {
    res.status(404).json({ error: "Match not found." });
    return;
  }

  res.json({
    ...hydrated,
    permissions: {
      canScore: canScoreMatch(req.actor, hydrated.match.scorerUserId),
      canVerify: hasGlobalSportsAuthority(req.actor),
    },
  });
});

router.post("/:id/transition", requireAuth, async (req, res) => {
  const matchId = Number(req.params.id);
  const [existing] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1);
  if (!existing) {
    res.status(404).json({ error: "Match not found." });
    return;
  }
  if (!canScoreMatch(req.actor, existing.scorerUserId)) {
    res.status(403).json({ error: "Only the assigned Match Scorer or Sports Secretary can change match state." });
    return;
  }

  const schema = z.object({
    nextStatus: z.enum(["LIVE", "COMPLETED"]),
    expectedVersion: z.number().int().positive(),
    winnerTeamId: z.number().int().positive().nullable().optional(),
    resultNote: z.string().max(240).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid match transition payload." });
    return;
  }

  if (existing.status === "COMPLETED" && parsed.data.nextStatus === "LIVE") {
    if (!hasGlobalSportsAuthority(req.actor)) {
      res.status(403).json({ error: "Only Sports Secretary or Faculty Advisor can reopen a completed match." });
      return;
    }
  }

  if (existing.version !== parsed.data.expectedVersion) {
    res.status(409).json({
      error: "Stale match version detected (concurrent update). Please refresh before continuing.",
    });
    return;
  }

  const [updated] = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(matches)
      .set({
        status: parsed.data.nextStatus,
        version: existing.version + 1,
        ...(parsed.data.winnerTeamId !== undefined ? { winnerTeamId: parsed.data.winnerTeamId } : {}),
        ...(parsed.data.resultNote ? { resultNote: parsed.data.resultNote.trim() } : {}),
      })
      .where(and(eq(matches.id, matchId), eq(matches.version, parsed.data.expectedVersion)))
      .returning();

    if (row) {
      await recordAuditLog(tx, req.actor!.id, `MATCH_STATUS_${parsed.data.nextStatus}`, "matches", matchId, {
        from: existing.status,
        to: parsed.data.nextStatus,
      });
    }
    return [row];
  });

  if (!updated) {
    res.status(409).json({ error: "Concurrent update conflict." });
    return;
  }

  const liveCountRows = await db.select({ id: matches.id }).from(matches).where(eq(matches.status, "LIVE"));
  broadcastSse("MATCH_STATUS", {
    matchId,
    status: updated.status,
    version: updated.version,
    hasLiveMatches: liveCountRows.length > 0,
  });
  broadcastSse("NAV_UPDATED", { hasLiveMatches: liveCountRows.length > 0 });

  res.json({ match: updated });
});

router.post("/:id/clock", requireAuth, async (req, res) => {
  const matchId = Number(req.params.id);
  const [match] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1);
  if (!match) {
    res.status(404).json({ error: "Match not found." });
    return;
  }
  if (!canScoreMatch(req.actor, match.scorerUserId)) {
    res.status(403).json({
      error: "Only the assigned Match Scorer or Sports Secretary can control the match clock.",
    });
    return;
  }

  const schema = z.object({
    action: z.enum(["START", "PAUSE", "RESET"]),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid clock action." });
    return;
  }

  const nowMs = Date.now();
  const prevCfg = (match.configJson as Record<string, unknown>) ?? {};
  const wasRunning = Boolean(prevCfg.clockRunning);
  const prevAnchor = prevCfg.clockAnchorMs ? Number(prevCfg.clockAnchorMs) : null;
  let clockAccumulatedMs = Math.max(0, Number(prevCfg.clockAccumulatedMs ?? 0));
  let clockRunning = wasRunning;
  let clockAnchorMs: number | null = prevAnchor;

  if (parsed.data.action === "START") {
    if (!wasRunning) {
      clockRunning = true;
      clockAnchorMs = nowMs;
    }
  } else if (parsed.data.action === "PAUSE") {
    if (wasRunning && prevAnchor !== null) {
      clockAccumulatedMs += Math.max(0, nowMs - prevAnchor);
    }
    clockRunning = false;
    clockAnchorMs = null;
  } else {
    clockRunning = false;
    clockAnchorMs = null;
    clockAccumulatedMs = 0;
  }

  const nextConfig = {
    ...prevCfg,
    clockRunning,
    clockAnchorMs,
    clockAccumulatedMs,
    clockManuallyReset: parsed.data.action === "RESET",
  };

  const [updated] = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(matches)
      .set({
        configJson: nextConfig,
        version: match.version + 1,
      })
      .where(eq(matches.id, matchId))
      .returning();

    await recordAuditLog(tx, req.actor!.id, `MATCH_CLOCK_${parsed.data.action}`, "matches", matchId, {
      clockRunning,
      clockAnchorMs,
      clockAccumulatedMs,
    });
    return [row];
  });

  const payload = {
    matchId,
    clockRunning,
    clockAnchorMs,
    clockAccumulatedMs,
    version: updated.version,
  };
  broadcastSse("MATCH_CLOCK", payload);
  res.json(payload);
});

router.post("/:id/events", requireAuth, async (req, res) => {
  const matchId = Number(req.params.id);
  const [match] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1);
  if (!match) {
    res.status(404).json({ error: "Match not found." });
    return;
  }
  if (!canScoreMatch(req.actor, match.scorerUserId)) {
    res.status(403).json({
      error: "Read-only access: Only the assigned Match Scorer or Sports Secretary can score this match.",
    });
    return;
  }

  const schema = z.object({
    eventType: z.string().min(2).max(40),
    payloadJson: z.record(z.unknown()).default({}),
    matchClockMs: z.number().int().nonnegative().nullable().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid scoring event payload." });
    return;
  }
  if (match.status !== "LIVE") {
    res.status(400).json({ error: "Match must be LIVE to record scoring events." });
    return;
  }

  const [sport] = await db.select().from(sports).where(eq(sports.id, match.sportId)).limit(1);
  const pairTeams = await db.select().from(teams).where(inArray(teams.id, [match.teamAId, match.teamBId]));
  const teamA = pairTeams.find((t) => t.id === match.teamAId);
  const teamB = pairTeams.find((t) => t.id === match.teamBId);

  const result = await db.transaction(async (tx) => {
    const existingEvents = await tx
      .select()
      .from(matchEvents)
      .where(eq(matchEvents.matchId, matchId))
      .orderBy(asc(matchEvents.seq));

    const nextSeq = (existingEvents[existingEvents.length - 1]?.seq ?? 0) + 1;
    const [inserted] = await tx
      .insert(matchEvents)
      .values({
        matchId,
        seq: nextSeq,
        eventType: parsed.data.eventType,
        payloadJson: parsed.data.payloadJson,
        matchClockMs: parsed.data.matchClockMs ?? null,
        createdBy: req.actor!.id,
      })
      .returning();

    const allEvents = [...existingEvents, inserted];
    const prevCfg = (match.configJson as Record<string, unknown>) ?? {};
    const shouldAutoStartClock =
      !prevCfg.clockRunning &&
      !prevCfg.clockAnchorMs &&
      Number(prevCfg.clockAccumulatedMs ?? 0) === 0 &&
      !prevCfg.clockManuallyReset &&
      !["CLOCK_START", "CLOCK_PAUSE", "CLOCK_RESET"].includes(parsed.data.eventType);

    const nextCfg = shouldAutoStartClock
      ? {
          ...prevCfg,
          clockRunning: true,
          clockAnchorMs: Date.now(),
          clockAccumulatedMs: 0,
        }
      : prevCfg;

    const derived = reduceMatchEvents(
      (sport?.slug as SportId) ?? "cricket",
      allEvents.map((e) => ({
        id: e.id,
        seq: e.seq,
        occurredAt: e.occurredAt.toISOString(),
        matchClockMs: e.matchClockMs,
        eventType: e.eventType,
        payloadJson: e.payloadJson,
        voided: e.voided,
      })),
      {
        teamAShort: teamA?.shortCode ?? "TEAM A",
        teamBShort: teamB?.shortCode ?? "TEAM B",
        ...nextCfg,
      }
    );

    await tx
      .update(matches)
      .set({
        scoreSummary: derived.summaryText,
        configJson: nextCfg,
        version: match.version + 1,
      })
      .where(eq(matches.id, matchId));

    return {
      inserted,
      derived,
      newVersion: match.version + 1,
      autoStartedClock: shouldAutoStartClock
        ? {
            clockRunning: true,
            clockAnchorMs: Number(nextCfg.clockAnchorMs),
            clockAccumulatedMs: 0,
          }
        : null,
    };
  });

  if (result.autoStartedClock) {
    broadcastSse("MATCH_CLOCK", {
      matchId,
      ...result.autoStartedClock,
      version: result.newVersion,
    });
  }

  broadcastSse("MATCH_EVENT", {
    matchId,
    event: result.inserted,
    scoreSummary: result.derived.summaryText,
    version: result.newVersion,
  });

  res.status(201).json({
    event: result.inserted,
    derived: result.derived,
    version: result.newVersion,
    clock: result.autoStartedClock,
  });
});

router.post("/:id/events/:seq/void", requireAuth, async (req, res) => {
  const matchId = Number(req.params.id);
  const seq = Number(req.params.seq);

  const [match] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1);
  if (!match) {
    res.status(404).json({ error: "Match not found." });
    return;
  }
  if (!canScoreMatch(req.actor, match.scorerUserId)) {
    res.status(403).json({ error: "Only the assigned Match Scorer or Sports Secretary can undo events." });
    return;
  }

  const [sport] = await db.select().from(sports).where(eq(sports.id, match.sportId)).limit(1);
  const pairTeams = await db.select().from(teams).where(inArray(teams.id, [match.teamAId, match.teamBId]));
  const teamA = pairTeams.find((t) => t.id === match.teamAId);
  const teamB = pairTeams.find((t) => t.id === match.teamBId);

  const result = await db.transaction(async (tx) => {
    await tx
      .update(matchEvents)
      .set({ voided: true })
      .where(and(eq(matchEvents.matchId, matchId), eq(matchEvents.seq, seq)));

    const allEvents = await tx
      .select()
      .from(matchEvents)
      .where(eq(matchEvents.matchId, matchId))
      .orderBy(asc(matchEvents.seq));

    const derived = reduceMatchEvents(
      (sport?.slug as SportId) ?? "cricket",
      allEvents.map((e) => ({
        id: e.id,
        seq: e.seq,
        occurredAt: e.occurredAt.toISOString(),
        matchClockMs: e.matchClockMs,
        eventType: e.eventType,
        payloadJson: e.payloadJson,
        voided: e.voided,
      })),
      {
        teamAShort: teamA?.shortCode ?? "TEAM A",
        teamBShort: teamB?.shortCode ?? "TEAM B",
        ...(match.configJson as Record<string, unknown>),
      }
    );

    await tx
      .update(matches)
      .set({ scoreSummary: derived.summaryText, version: match.version + 1 })
      .where(eq(matches.id, matchId));

    await recordAuditLog(tx, req.actor!.id, "VOID_MATCH_EVENT", "match_events", `${matchId}:${seq}`, {});
    return { derived, newVersion: match.version + 1 };
  });

  broadcastSse("MATCH_EVENT", {
    matchId,
    voidedSeq: seq,
    scoreSummary: result.derived.summaryText,
    version: result.newVersion,
  });

  res.json({ derived: result.derived, version: result.newVersion });
});

router.patch("/:id/lineup", requireAuth, async (req, res) => {
  const matchId = Number(req.params.id);
  const schema = z.object({
    side: z.enum(["A", "B"]),
    playerProfileIds: z.array(z.number().int().positive()),
    overrideReason: z.string().max(240).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid lineup payload." });
    return;
  }

  const [match] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1);
  if (!match) {
    res.status(404).json({ error: "Match not found." });
    return;
  }

  const targetTeamId = parsed.data.side === "A" ? match.teamAId : match.teamBId;
  const [team] = await db.select().from(teams).where(eq(teams.id, targetTeamId)).limit(1);
  const isTeamCaptain = team?.captainUserId === req.actor!.id;
  const isScorerOrAdmin = canScoreMatch(req.actor, match.scorerUserId);

  if (!isTeamCaptain && !isScorerOrAdmin) {
    res.status(403).json({ error: "Only the team Captain, assigned Scorer, or Sports Secretary can update lineup." });
    return;
  }

  const [updated] = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(matches)
      .set(
        parsed.data.side === "A"
          ? { lineupAJson: parsed.data.playerProfileIds }
          : { lineupBJson: parsed.data.playerProfileIds }
      )
      .where(eq(matches.id, matchId))
      .returning();

    if (isScorerOrAdmin && !isTeamCaptain) {
      await recordAuditLog(tx, req.actor!.id, "LINEUP_GROUND_OVERRIDE", "matches", matchId, {
        side: parsed.data.side,
        reason: parsed.data.overrideReason ?? "Ground-level scorer adjustment",
      });
    }
    return [row];
  });

  res.json({ match: updated });
});

router.post("/:id/verify", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({ error: "Only Sports Secretary or Faculty Advisor can verify match results." });
    return;
  }

  const matchId = Number(req.params.id);
  const schema = z.object({
    winnerTeamId: z.number().int().positive().nullable(),
    resultNote: z.string().min(2).max(240),
    mvpPlayerProfileId: z.number().int().positive().nullable().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid verification payload." });
    return;
  }

  const [match] = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1);
  if (!match) {
    res.status(404).json({ error: "Match not found." });
    return;
  }

  const [sport] = await db.select().from(sports).where(eq(sports.id, match.sportId)).limit(1);
  const sportSlug = (sport?.slug as SportId) ?? "cricket";

  await db.transaction(async (tx) => {
    await tx
      .update(matches)
      .set({
        status: "COMPLETED",
        winnerTeamId: parsed.data.winnerTeamId,
        resultNote: parsed.data.resultNote.trim(),
        verifiedBy: req.actor!.id,
        verifiedAt: new Date(),
        version: match.version + 1,
      })
      .where(eq(matches.id, matchId));

    // Recompute deterministic standings for this tournament + sport
    const sportTeams = await tx
      .select()
      .from(teams)
      .where(and(eq(teams.tournamentId, match.tournamentId), eq(teams.sportId, match.sportId)));
    const teamMap = Object.fromEntries(sportTeams.map((t) => [t.id, t]));

    const sportMatches = await tx
      .select()
      .from(matches)
      .where(
        and(
          eq(matches.tournamentId, match.tournamentId),
          eq(matches.sportId, match.sportId),
          eq(matches.status, "COMPLETED")
        )
      );

    const allEvents =
      sportMatches.length > 0
        ? await tx
            .select()
            .from(matchEvents)
            .where(inArray(matchEvents.matchId, sportMatches.map((m) => m.id)))
            .orderBy(asc(matchEvents.seq))
        : [];

    const completedInputs = sportMatches.map((m) => {
      const mEvents = allEvents.filter((e) => e.matchId === m.id);
      const derived = reduceMatchEvents(
        sportSlug,
        mEvents.map((e) => ({
          id: e.id,
          seq: e.seq,
          occurredAt: e.occurredAt.toISOString(),
          matchClockMs: e.matchClockMs,
          eventType: e.eventType,
          payloadJson: e.payloadJson,
          voided: e.voided,
        })),
        {
          teamAShort: teamMap[m.teamAId]?.shortCode ?? "A",
          teamBShort: teamMap[m.teamBId]?.shortCode ?? "B",
          ...(m.configJson as Record<string, unknown>),
        }
      );
      return {
        teamAId: m.teamAId,
        teamBId: m.teamBId,
        winnerTeamId: m.winnerTeamId,
        sportId: sportSlug,
        derived,
      };
    });

    const computed = computeStandingsForSport(
      sportSlug,
      sportTeams.map((t) => t.id),
      completedInputs
    );

    for (const row of computed) {
      await tx
        .insert(standings)
        .values({
          tournamentId: match.tournamentId,
          sportId: match.sportId,
          teamId: row.teamId,
          played: row.played,
          won: row.won,
          lost: row.lost,
          drawn: row.drawn,
          points: row.points,
          nrr: row.nrr,
          goalDiff: row.goalDiff,
          goalsFor: row.goalsFor,
          goalsAgainst: row.goalsAgainst,
          setsWon: row.setsWon,
          setsLost: row.setsLost,
          rank: row.rank,
        })
        .onConflictDoUpdate({
          target: [standings.tournamentId, standings.sportId, standings.teamId],
          set: {
            played: row.played,
            won: row.won,
            lost: row.lost,
            drawn: row.drawn,
            points: row.points,
            nrr: row.nrr,
            goalDiff: row.goalDiff,
            goalsFor: row.goalsFor,
            goalsAgainst: row.goalsAgainst,
            setsWon: row.setsWon,
            setsLost: row.setsLost,
            rank: row.rank,
            updatedAt: new Date(),
          },
        });
    }

    if (parsed.data.mvpPlayerProfileId) {
      const mvpTeamId = match.winnerTeamId ?? match.teamAId;
      await tx
        .insert(playerMatchStats)
        .values({
          matchId,
          playerProfileId: parsed.data.mvpPlayerProfileId,
          teamId: mvpTeamId,
          sportId: match.sportId,
          statsJson: { verifiedResult: parsed.data.resultNote },
          isMvp: true,
          verified: true,
        })
        .onConflictDoUpdate({
          target: [playerMatchStats.matchId, playerMatchStats.playerProfileId],
          set: { isMvp: true, verified: true },
        });
    }

    await recordAuditLog(tx, req.actor!.id, "VERIFY_MATCH_RESULT", "matches", matchId, {
      winnerTeamId: parsed.data.winnerTeamId,
      resultNote: parsed.data.resultNote,
    });
  });

  const liveCountRows = await db.select({ id: matches.id }).from(matches).where(eq(matches.status, "LIVE"));
  broadcastSse("MATCH_STATUS", {
    matchId,
    status: "COMPLETED",
    verified: true,
    hasLiveMatches: liveCountRows.length > 0,
  });
  broadcastSse("NAV_UPDATED", { hasLiveMatches: liveCountRows.length > 0 });

  res.json({ ok: true });
});

export default router;
