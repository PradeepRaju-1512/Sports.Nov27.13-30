import { Router } from "express";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/index.ts";
import {
  clubMemberships,
  matches,
  playerMatchStats,
  playerProfiles,
  sports,
  sportsClubs,
  teamRosters,
  teams,
  tournaments,
} from "../db/schema.ts";
import { requireAuth } from "../middleware/auth.ts";

const router = Router();

router.get("/:id", async (req, res) => {
  const profileId = Number(req.params.id);
  if (!Number.isFinite(profileId)) {
    res.status(400).json({ error: "Invalid player profile ID." });
    return;
  }

  const [profile] = await db
    .select()
    .from(playerProfiles)
    .where(eq(playerProfiles.id, profileId))
    .limit(1);

  if (!profile) {
    res.status(404).json({ error: "Player profile not found." });
    return;
  }

  const isAuthenticated = Boolean(req.actor);
  const isOwner = req.actor?.playerProfileId === profile.id;

  // Strict privacy split:
  // Public never sees email, phone, facility bookings, or equipment borrowing history.
  // If visibility is IIITT_ONLY or PRIVATE, personal bio/roll are hidden to public,
  // while official tournament participation & career archive history remain public institute records.
  const canViewPersonalBio =
    isOwner ||
    profile.visibility === "PUBLIC" ||
    (profile.visibility === "IIITT_ONLY" && isAuthenticated);

  const clubBadges = await db
    .select({
      clubId: sportsClubs.id,
      clubSlug: sportsClubs.slug,
      clubName: sportsClubs.name,
      role: clubMemberships.role,
      batchScope: clubMemberships.batchScope,
      scopeLabel: clubMemberships.scopeLabel,
      status: clubMemberships.status,
      inductedAt: clubMemberships.inductedAt,
    })
    .from(clubMemberships)
    .innerJoin(sportsClubs, eq(clubMemberships.clubId, sportsClubs.id))
    .where(
      and(eq(clubMemberships.playerProfileId, profile.id), eq(clubMemberships.status, "INDUCTED"))
    )
    .orderBy(asc(sportsClubs.name));

  const teamAppearances = await db
    .select({
      teamId: teams.id,
      teamName: teams.name,
      shortCode: teams.shortCode,
      playingRole: teamRosters.playingRole,
      playerClass: teamRosters.playerClass,
      tournamentId: tournaments.id,
      tournamentName: tournaments.name,
      academicYear: tournaments.academicYear,
      sportName: sports.name,
      sportSlug: sports.slug,
    })
    .from(teamRosters)
    .innerJoin(teams, eq(teamRosters.teamId, teams.id))
    .innerJoin(tournaments, eq(teams.tournamentId, tournaments.id))
    .innerJoin(sports, eq(teams.sportId, sports.id))
    .where(eq(teamRosters.playerProfileId, profile.id))
    .orderBy(desc(tournaments.academicYear));

  const matchStatRows = await db
    .select({
      matchId: matches.id,
      roundLabel: matches.roundLabel,
      scoreSummary: matches.scoreSummary,
      resultNote: matches.resultNote,
      scheduledAt: matches.scheduledAt,
      sportName: sports.name,
      statsJson: playerMatchStats.statsJson,
      isMvp: playerMatchStats.isMvp,
    })
    .from(playerMatchStats)
    .innerJoin(matches, eq(playerMatchStats.matchId, matches.id))
    .innerJoin(sports, eq(playerMatchStats.sportId, sports.id))
    .where(eq(playerMatchStats.playerProfileId, profile.id))
    .orderBy(desc(matches.scheduledAt));

  res.json({
    profile: {
      id: profile.id,
      displayName: profile.displayName,
      batch: profile.batch,
      branch: profile.branch,
      rollNumber: isAuthenticated ? profile.rollNumber : null, // Internal @iiitt.ac.in only
      avatarUrl: profile.avatarUrl,
      visibility: profile.visibility,
      isClaimed: profile.isClaimed,
      bio: canViewPersonalBio ? profile.bio : null,
      preferredSports: canViewPersonalBio ? profile.preferredSports : [],
      privacyRestricted: !canViewPersonalBio,
    },
    clubBadges,
    teamAppearances,
    matchStats: matchStatRows,
  });
});

router.patch("/me", requireAuth, async (req, res) => {
  if (!req.actor?.playerProfileId) {
    res.status(404).json({ error: "Player profile not found." });
    return;
  }

  const schema = z.object({
    bio: z.string().max(400).optional().nullable(),
    branch: z.string().max(40).optional().nullable(),
    preferredSports: z.array(z.string()).max(10).optional(),
    visibility: z.enum(["PUBLIC", "IIITT_ONLY", "PRIVATE"]).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid profile update payload." });
    return;
  }

  const [updated] = await db
    .update(playerProfiles)
    .set({
      ...(parsed.data.bio !== undefined ? { bio: parsed.data.bio?.trim() || null } : {}),
      ...(parsed.data.branch !== undefined ? { branch: parsed.data.branch?.trim() || null } : {}),
      ...(parsed.data.preferredSports ? { preferredSports: parsed.data.preferredSports } : {}),
      ...(parsed.data.visibility ? { visibility: parsed.data.visibility } : {}),
    })
    .where(eq(playerProfiles.id, req.actor.playerProfileId))
    .returning();

  res.json({ profile: updated });
});

export default router;
