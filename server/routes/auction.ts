import crypto from "crypto";
import type { Response } from "express";
import { Router } from "express";
import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/index.ts";
import {
  auctionBids,
  auctionFranchises,
  auctionRegistrations,
  auctionRounds,
  auctions,
  captainWatchlists,
  clubMemberships,
  notifications,
  playerProfiles,
  rtmEligibility,
  siteSettings,
  sports,
  sportsClubs,
  teamRosters,
  teams,
  tournaments,
  userRoles,
  users,
} from "../db/schema.ts";
import { requireAuth, type SessionActor } from "../middleware/auth.ts";
import { canOperateAuction, hasGlobalSportsAuthority } from "../middleware/rbac.ts";
import { assertStudentCandidate, ensureStudentPlayerProfileId, NON_STUDENT_ROLES } from "../lib/clubLeadership.ts";
import { recordAuditLog } from "../lib/audit.ts";
import { broadcastSse, registerSseStream } from "../lib/sse.ts";
import { saveValidatedUpload, uploadMiddleware } from "../lib/storage.ts";
import { computeMaxAllowedBid } from "../../shared/validation.ts";

const router = Router();

function getSportEffectiveBasePrices(
  auction: typeof auctions.$inferSelect,
  sportId: number
): { clubBasePrice: number; nonClubBasePrice: number } {
  const override = auction.sportBasePricesJson?.[String(sportId)];
  return {
    clubBasePrice: override?.clubBasePrice ?? auction.clubBasePrice,
    nonClubBasePrice: override?.nonClubBasePrice ?? auction.nonClubBasePrice,
  };
}

function getIncrementalStep(
  auction: typeof auctions.$inferSelect,
  currentAmount: number
): number {
  const slabs = auction.bidSlabsJson ?? [];
  for (const slab of slabs) {
    if (slab.upTo === null || currentAmount < slab.upTo) {
      return slab.increment;
    }
  }
  return auction.defaultIncrement;
}

async function getActiveOrLatestAuction(executor: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0] = db) {
  const all = await executor.select().from(auctions).orderBy(desc(auctions.id)).limit(5);
  return (
    all.find((a) => a.status === "LIVE") ??
    all.find((a) => a.status !== "COMPLETED") ??
    all[0] ??
    null
  );
}

function checkVersionConflict(
  res: Response,
  auction: typeof auctions.$inferSelect,
  expectedVersion?: number
): boolean {
  if (expectedVersion !== undefined && auction.version !== expectedVersion) {
    res.status(409).json({
      error: "Auction state changed concurrently. Synced latest state—please retry.",
      currentVersion: auction.version,
    });
    return true;
  }
  return false;
}

async function computeFranchiseGuardrail(
  executor: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0],
  auction: typeof auctions.$inferSelect,
  franchise: typeof auctionFranchises.$inferSelect,
  candidateClass: "CLUB" | "NON_CLUB"
) {
  const soldRows = await executor
    .select({
      playerClass: auctionRegistrations.playerClass,
    })
    .from(auctionRegistrations)
    .where(
      and(
        eq(auctionRegistrations.auctionId, auction.id),
        eq(auctionRegistrations.sportId, franchise.sportId),
        eq(auctionRegistrations.soldFranchiseId, franchise.id),
        eq(auctionRegistrations.status, "SOLD")
      )
    );

  const squadCount = soldRows.length;
  const clubCount = soldRows.filter((r) => r.playerClass === "CLUB").length;
  const nonClubCount = soldRows.filter((r) => r.playerClass === "NON_CLUB").length;
  const sportPrices = getSportEffectiveBasePrices(auction, franchise.sportId);

  const guardrail = computeMaxAllowedBid({
    remainingPurse: franchise.remainingPurse,
    currentSquadCount: squadCount,
    currentClubCount: clubCount,
    currentNonClubCount: nonClubCount,
    minSquad: franchise.minSquad,
    maxSquad: franchise.maxSquad,
    minClubQuota: franchise.minClubQuota,
    minNonClubQuota: franchise.minNonClubQuota,
    clubBasePrice: sportPrices.clubBasePrice,
    nonClubBasePrice: sportPrices.nonClubBasePrice,
    candidateClass,
  });

  return {
    squadCount,
    clubCount,
    nonClubCount,
    ...guardrail,
  };
}

async function buildAuctionSnapshot(
  actor: SessionActor | null,
  sportIdOverride?: number | null
) {
  const auction = await getActiveOrLatestAuction();
  const allSports = await db.select().from(sports).orderBy(asc(sports.displayOrder));
  const clubRows = await db.select().from(sportsClubs);
  const clubBySportId = Object.fromEntries(clubRows.map((c) => [c.sportId, c]));

  if (!auction) {
    return {
      auction: null,
      sports: allSports,
      rounds: [],
      franchises: [],
      registrations: [],
      activePlayer: null,
      activeBids: [],
      rtmEntries: [],
      myRegistrations: [],
      myWatchlist: [],
      myInductedSportIds: [],
      permissions: {
        canManageConfig: hasGlobalSportsAuthority(actor),
        canOperateStage: canOperateAuction(actor, null),
        canRegister: Boolean(actor && actor.accountType === "STUDENT"),
      },
    };
  }

  const effectiveSportId =
    sportIdOverride && allSports.some((s) => s.id === sportIdOverride)
      ? sportIdOverride
      : auction.activeSportId ?? allSports[0]?.id ?? null;

  const rounds = await db
    .select()
    .from(auctionRounds)
    .where(eq(auctionRounds.auctionId, auction.id))
    .orderBy(asc(auctionRounds.roundOrder), asc(auctionRounds.id));

  const franchiseRows = await db
    .select()
    .from(auctionFranchises)
    .where(eq(auctionFranchises.auctionId, auction.id))
    .orderBy(asc(auctionFranchises.sportId), asc(auctionFranchises.slotNumber), asc(auctionFranchises.id));

  const captainIds = Array.from(
    new Set(franchiseRows.map((f) => f.captainUserId).filter((id): id is number => id !== null))
  );
  const captainRows =
    captainIds.length > 0
      ? await db
          .select({
            id: users.id,
            name: users.name,
            rollNumber: users.rollNumber,
            batch: users.batch,
          })
          .from(users)
          .where(inArray(users.id, captainIds))
      : [];
  const captainMap = Object.fromEntries(captainRows.map((c) => [c.id, c]));

  const regRows = await db
    .select({
      reg: auctionRegistrations,
      profile: {
        displayName: playerProfiles.displayName,
        batch: playerProfiles.batch,
        branch: playerProfiles.branch,
        rollNumber: playerProfiles.rollNumber,
        userId: playerProfiles.userId,
        avatarUrl: playerProfiles.avatarUrl,
      },
    })
    .from(auctionRegistrations)
    .innerJoin(playerProfiles, eq(auctionRegistrations.playerProfileId, playerProfiles.id))
    .where(eq(auctionRegistrations.auctionId, auction.id))
    .orderBy(asc(auctionRegistrations.id));

  const activeRegRow = auction.activePlayerId
    ? regRows.find((r) => r.reg.id === auction.activePlayerId) ?? null
    : null;

  const activePlayerClass =
    (activeRegRow?.reg.playerClass as "CLUB" | "NON_CLUB" | undefined) ?? "NON_CLUB";

  const hydratedFranchises = franchiseRows.map((f) => {
    const boughtPlayers = regRows
      .filter(
        (r) =>
          r.reg.sportId === f.sportId &&
          r.reg.status === "SOLD" &&
          r.reg.soldFranchiseId === f.id
      )
      .map((r) => ({
        id: r.reg.id,
        playerProfileId: r.reg.playerProfileId,
        name: r.profile.displayName,
        batch: r.profile.batch,
        branch: r.profile.branch,
        rollNumber: r.profile.rollNumber,
        positions: r.reg.positionsJson,
        playerClass: r.reg.playerClass,
        soldPrice: r.reg.soldPrice ?? r.reg.basePrice,
      }));

    const clubCount = boughtPlayers.filter((p) => p.playerClass === "CLUB").length;
    const nonClubCount = boughtPlayers.filter((p) => p.playerClass === "NON_CLUB").length;
    const sportPrices = getSportEffectiveBasePrices(auction, f.sportId);
    const guard = computeMaxAllowedBid({
      remainingPurse: f.remainingPurse,
      currentSquadCount: boughtPlayers.length,
      currentClubCount: clubCount,
      currentNonClubCount: nonClubCount,
      minSquad: f.minSquad,
      maxSquad: f.maxSquad,
      minClubQuota: f.minClubQuota,
      minNonClubQuota: f.minNonClubQuota,
      clubBasePrice: sportPrices.clubBasePrice,
      nonClubBasePrice: sportPrices.nonClubBasePrice,
      candidateClass:
        activeRegRow && activeRegRow.reg.sportId === f.sportId
          ? activePlayerClass
          : "NON_CLUB",
    });

    return {
      ...f,
      captain: f.captainUserId ? captainMap[f.captainUserId] ?? null : null,
      boughtPlayers,
      squadCount: boughtPlayers.length,
      clubCount,
      nonClubCount,
      maxAllowedBid: guard.maxAllowedBid,
      requiredReserve: guard.requiredReserve,
      eligibleToBid: guard.eligible,
      guardReason: guard.reason,
    };
  });

  const activeBids = activeRegRow
    ? await db
        .select()
        .from(auctionBids)
        .where(
          and(
            eq(auctionBids.auctionPlayerId, activeRegRow.reg.id),
            eq(auctionBids.undone, false)
          )
        )
        .orderBy(desc(auctionBids.id))
    : [];

  const rtmEntries = await db
    .select()
    .from(rtmEligibility)
    .where(eq(rtmEligibility.seasonYear, auction.seasonYear));

  const hydratedRegistrations = regRows.map(({ reg, profile }) => ({
    ...reg,
    displayName: profile.displayName,
    batch: profile.batch,
    branch: profile.branch,
    rollNumber: profile.rollNumber,
    userId: profile.userId,
    photoUrl: reg.photoUrl ?? profile.avatarUrl,
  }));

  const myRegistrations = actor?.playerProfileId
    ? hydratedRegistrations.filter((r) => r.playerProfileId === actor.playerProfileId)
    : [];

  let myInductedSportIds: number[] = [];
  if (actor?.playerProfileId) {
    const mems = await db
      .select({ clubId: clubMemberships.clubId })
      .from(clubMemberships)
      .where(
        and(
          eq(clubMemberships.playerProfileId, actor.playerProfileId),
          eq(clubMemberships.status, "INDUCTED")
        )
      );
    const inductedClubSet = new Set(mems.map((m) => m.clubId));
    myInductedSportIds = allSports
      .filter((s) => clubBySportId[s.id] && inductedClubSet.has(clubBySportId[s.id].id))
      .map((s) => s.id);
  }

  const myCaptainFranchiseIds = actor
    ? hydratedFranchises.filter((f) => f.captainUserId === actor.id).map((f) => f.id)
    : [];
  const myWatchlist =
    myCaptainFranchiseIds.length > 0
      ? await db
          .select()
          .from(captainWatchlists)
          .where(inArray(captainWatchlists.franchiseId, myCaptainFranchiseIds))
      : [];

  const operatorRows = await db
    .select({
      roleId: userRoles.id,
      userId: userRoles.userId,
      roleCode: userRoles.roleCode,
      auctionId: userRoles.auctionId,
      name: users.name,
      rollNumber: users.rollNumber,
      batch: users.batch,
    })
    .from(userRoles)
    .innerJoin(users, eq(userRoles.userId, users.id))
    .where(
      and(
        eq(userRoles.active, true),
        inArray(userRoles.roleCode, ["AUCTION_OPERATOR", "AUCTIONEER"]),
        or(isNull(userRoles.auctionId), eq(userRoles.auctionId, auction.id))
      )
    )
    .orderBy(asc(users.name));

  return {
    auction,
    effectiveSportId,
    sports: allSports,
    rounds,
    franchises: hydratedFranchises,
    registrations: hydratedRegistrations,
    operators: operatorRows,
    activePlayer: activeRegRow
      ? hydratedRegistrations.find((r) => r.id === activeRegRow.reg.id) ?? null
      : null,
    activeBids,
    rtmEntries,
    myRegistrations,
    myWatchlist,
    myInductedSportIds,
    permissions: {
      canManageConfig: hasGlobalSportsAuthority(actor),
      canOperateStage: canOperateAuction(actor, auction.id),
      canRegister:
        Boolean(actor && actor.accountType === "STUDENT") &&
        !actor!.roles.some((r) => NON_STUDENT_ROLES.includes(r.roleCode)),
      isCaptain: myCaptainFranchiseIds.length > 0,
    },
  };
}

async function broadcastAuctionUpdate(
  eventType: "AUCTION_STAGE" | "AUCTION_BID" | "AUCTION_OUTCOME" | "AUCTION_UPDATED" | "AUCTION_PROJECTOR",
  payload: Record<string, unknown> = {}
) {
  broadcastSse(eventType, { ts: Date.now(), ...payload });
}

router.get("/state", async (req, res) => {
  const sportId = req.query.sportId ? Number(req.query.sportId) : null;
  const snapshot = await buildAuctionSnapshot(req.actor, Number.isFinite(sportId) ? sportId : null);
  res.json(snapshot);
});

router.get("/live-state", async (req, res) => {
  const sportId = req.query.sportId ? Number(req.query.sportId) : null;
  const snapshot = await buildAuctionSnapshot(req.actor, Number.isFinite(sportId) ? sportId : null);
  res.json(snapshot);
});

router.get("/stream", (req, res) => {
  registerSseStream(req, res, req.actor?.id ?? null);
});

router.post("/upload-photo", requireAuth, uploadMiddleware.single("file"), (req, res, next) => {
  if (!req.file || !req.file.buffer) {
    res.status(400).json({ error: "No player portrait file uploaded." });
    return;
  }
  try {
    const saved = saveValidatedUpload(req.file.buffer, "players");
    res.status(201).json({ photoUrl: saved.url, url: saved.url });
  } catch (err) {
    next(err);
  }
});

// Student Self-Service Registration (1 per sport, multi-position within sport, session-derived identity)
router.post("/registrations", requireAuth, async (req, res) => {
  const studentErr = await assertStudentCandidate(req.actor!.id);
  if (studentErr) {
    res.status(403).json({ error: studentErr });
    return;
  }

  const schema = z.object({
    sportId: z.number().int().positive(),
    positionsJson: z.array(z.string().min(1).max(60)).min(1).max(6),
    experience: z.string().max(400).optional().nullable(),
    achievements: z.string().max(400).optional().nullable(),
    photoUrl: z
      .string()
      .max(300)
      .refine((v) => v.startsWith("/uploads/players/") || v.startsWith("/uploads/"), {
        message: "Invalid uploaded photo URL.",
      })
      .optional()
      .nullable(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Select a sport and at least 1 playing position." });
    return;
  }

  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "No auction cycle configured." });
    return;
  }

  if (auction.status !== "REGISTRATION_OPEN") {
    res.status(400).json({ error: `Auction registration is closed (status: ${auction.status}).` });
    return;
  }
  if (
    auction.registrationDeadline &&
    Date.now() > new Date(auction.registrationDeadline).getTime()
  ) {
    res.status(400).json({ error: "Auction registration is closed (deadline has passed)." });
    return;
  }

  const [sport] = await db
    .select()
    .from(sports)
    .where(eq(sports.id, parsed.data.sportId))
    .limit(1);
  if (!sport) {
    res.status(404).json({ error: "Selected sport not found." });
    return;
  }

  const profileId = await ensureStudentPlayerProfileId(db, req.actor!.id);
  if (!profileId) {
    res.status(400).json({ error: "Student player profile is required to register." });
    return;
  }

  const [existing] = await db
    .select()
    .from(auctionRegistrations)
    .where(
      and(
        eq(auctionRegistrations.auctionId, auction.id),
        eq(auctionRegistrations.sportId, sport.id),
        eq(auctionRegistrations.playerProfileId, profileId)
      )
    )
    .limit(1);

  if (existing) {
    res.status(409).json({
      error: `You have already registered for ${sport.name} in ${auction.name}.`,
    });
    return;
  }

  // Server-authoritative CLUB vs NON_CLUB classification from club_memberships
  const [club] = await db
    .select()
    .from(sportsClubs)
    .where(eq(sportsClubs.sportId, sport.id))
    .limit(1);

  let isInductedClubMember = false;
  if (club) {
    const [mem] = await db
      .select({ id: clubMemberships.id })
      .from(clubMemberships)
      .where(
        and(
          eq(clubMemberships.clubId, club.id),
          eq(clubMemberships.playerProfileId, profileId),
          eq(clubMemberships.status, "INDUCTED")
        )
      )
      .limit(1);
    isInductedClubMember = Boolean(mem);
  }

  const playerClass = isInductedClubMember ? "CLUB" : "NON_CLUB";
  const sportPrices = getSportEffectiveBasePrices(auction, sport.id);
  const basePrice =
    playerClass === "CLUB" ? sportPrices.clubBasePrice : sportPrices.nonClubBasePrice;

  const [defaultRound] = await db
    .select()
    .from(auctionRounds)
    .where(eq(auctionRounds.auctionId, auction.id))
    .orderBy(asc(auctionRounds.roundOrder), asc(auctionRounds.id))
    .limit(1);

  const uniquePositions = Array.from(
    new Set(parsed.data.positionsJson.map((p) => p.trim()).filter(Boolean))
  );

  const [created] = await db
    .insert(auctionRegistrations)
    .values({
      auctionId: auction.id,
      sportId: sport.id,
      roundId: auction.activeRoundId ?? defaultRound?.id ?? null,
      playerProfileId: profileId,
      positionsJson: uniquePositions,
      playerClass,
      tier: "STANDARD",
      basePrice,
      experience: parsed.data.experience?.trim() || null,
      achievements: parsed.data.achievements?.trim() || null,
      photoUrl: parsed.data.photoUrl ?? null,
      status: "ELIGIBLE",
    })
    .returning();

  await broadcastAuctionUpdate("AUCTION_UPDATED", { sportId: sport.id });
  res.status(201).json({ registration: created });
});

// Captain Watchlist
router.post("/watchlist", requireAuth, async (req, res) => {
  const schema = z.object({
    franchiseId: z.number().int().positive(),
    auctionPlayerId: z.number().int().positive(),
    priorityNote: z.string().max(200).optional().nullable(),
    maxTargetBid: z.number().int().nonnegative().optional().nullable(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid watchlist payload." });
    return;
  }

  const [franchise] = await db
    .select()
    .from(auctionFranchises)
    .where(eq(auctionFranchises.id, parsed.data.franchiseId))
    .limit(1);
  if (!franchise) {
    res.status(404).json({ error: "Franchise not found." });
    return;
  }

  if (franchise.captainUserId !== req.actor!.id && !hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({ error: "Only the franchise captain can manage this watchlist." });
    return;
  }

  const [entry] = await db
    .insert(captainWatchlists)
    .values({
      franchiseId: franchise.id,
      auctionPlayerId: parsed.data.auctionPlayerId,
      priorityNote: parsed.data.priorityNote?.trim() || null,
      maxTargetBid: parsed.data.maxTargetBid ?? null,
    })
    .onConflictDoUpdate({
      target: [captainWatchlists.franchiseId, captainWatchlists.auctionPlayerId],
      set: {
        priorityNote: parsed.data.priorityNote?.trim() || null,
        maxTargetBid: parsed.data.maxTargetBid ?? null,
      },
    })
    .returning();

  res.status(201).json({ watchlistEntry: entry });
});

router.delete("/watchlist/:id", requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const [entry] = await db
    .select()
    .from(captainWatchlists)
    .where(eq(captainWatchlists.id, id))
    .limit(1);
  if (!entry) {
    res.status(404).json({ error: "Watchlist entry not found." });
    return;
  }
  const [franchise] = await db
    .select()
    .from(auctionFranchises)
    .where(eq(auctionFranchises.id, entry.franchiseId))
    .limit(1);
  if (
    !franchise ||
    (franchise.captainUserId !== req.actor!.id && !hasGlobalSportsAuthority(req.actor))
  ) {
    res.status(403).json({ error: "Unauthorized to delete watchlist entry." });
    return;
  }
  await db.delete(captainWatchlists).where(eq(captainWatchlists.id, id));
  res.json({ ok: true });
});

// ============================================================================
// SPORTS SECRETARY / FACULTY ADVISOR CONFIGURATION & POOL MANAGEMENT
// ============================================================================

router.patch("/config", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({ error: "Only Sports Secretary or Faculty Advisor can configure the auction." });
    return;
  }

  const schema = z.object({
    expectedVersion: z.number().int().positive().optional(),
    name: z.string().min(2).max(160).optional(),
    status: z.enum(["DRAFT", "REGISTRATION_OPEN", "FROZEN", "LIVE", "COMPLETED", "PUBLISHED"]).optional(),
    registrationDeadline: z.string().datetime().nullable().optional(),
    clubBasePrice: z.number().int().nonnegative().optional(),
    nonClubBasePrice: z.number().int().nonnegative().optional(),
    sportBasePricesJson: z
      .record(
        z.string(),
        z.object({
          clubBasePrice: z.number().int().nonnegative(),
          nonClubBasePrice: z.number().int().nonnegative(),
        })
      )
      .optional(),
    defaultIncrement: z.number().int().positive().optional(),
    jumpIncrement: z.number().int().positive().optional(),
    bidSlabsJson: z
      .array(
        z.object({
          upTo: z.number().int().positive().nullable(),
          increment: z.number().int().positive(),
        })
      )
      .optional(),
    rtmEnabled: z.boolean().optional(),
    showAuctionInNav: z.boolean().optional(),
    showLiveAuctionInNav: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid auction configuration payload." });
    return;
  }

  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "No auction record found." });
    return;
  }
  if (checkVersionConflict(res, auction, parsed.data.expectedVersion)) return;

  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(auctions)
      .set({
        ...(parsed.data.name ? { name: parsed.data.name.trim() } : {}),
        ...(parsed.data.status ? { status: parsed.data.status } : {}),
        ...(parsed.data.registrationDeadline !== undefined
          ? {
              registrationDeadline: parsed.data.registrationDeadline
                ? new Date(parsed.data.registrationDeadline)
                : null,
            }
          : {}),
        ...(parsed.data.clubBasePrice !== undefined
          ? { clubBasePrice: parsed.data.clubBasePrice }
          : {}),
        ...(parsed.data.nonClubBasePrice !== undefined
          ? { nonClubBasePrice: parsed.data.nonClubBasePrice }
          : {}),
        ...(parsed.data.sportBasePricesJson !== undefined
          ? { sportBasePricesJson: parsed.data.sportBasePricesJson }
          : {}),
        ...(parsed.data.defaultIncrement !== undefined
          ? { defaultIncrement: parsed.data.defaultIncrement }
          : {}),
        ...(parsed.data.jumpIncrement !== undefined
          ? { jumpIncrement: parsed.data.jumpIncrement }
          : {}),
        ...(parsed.data.bidSlabsJson !== undefined
          ? { bidSlabsJson: parsed.data.bidSlabsJson }
          : {}),
        ...(parsed.data.rtmEnabled !== undefined ? { rtmEnabled: parsed.data.rtmEnabled } : {}),
        version: auction.version + 1,
      })
      .where(eq(auctions.id, auction.id))
      .returning();

    if (parsed.data.showAuctionInNav !== undefined) {
      await tx
        .insert(siteSettings)
        .values({ key: "showAuctionInNav", valueJson: parsed.data.showAuctionInNav, updatedBy: req.actor!.id })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: { valueJson: parsed.data.showAuctionInNav, updatedBy: req.actor!.id, updatedAt: new Date() },
        });
    }
    if (parsed.data.showLiveAuctionInNav !== undefined) {
      await tx
        .insert(siteSettings)
        .values({ key: "showLiveAuctionInNav", valueJson: parsed.data.showLiveAuctionInNav, updatedBy: req.actor!.id })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: { valueJson: parsed.data.showLiveAuctionInNav, updatedBy: req.actor!.id, updatedAt: new Date() },
        });
    }

    await recordAuditLog(tx, req.actor!.id, "UPDATE_AUCTION_CONFIG", "auctions", auction.id, {
      status: parsed.data.status,
    });
    return row;
  });

  if (parsed.data.showAuctionInNav !== undefined || parsed.data.showLiveAuctionInNav !== undefined) {
    broadcastSse("NAV_UPDATED", {
      showAuctionInNav: parsed.data.showAuctionInNav,
      showLiveAuctionInNav: parsed.data.showLiveAuctionInNav,
    });
  }
  await broadcastAuctionUpdate("AUCTION_UPDATED");
  res.json({ auction: updated });
});

router.post("/rounds", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({ error: "Only Sports Secretary or Faculty Advisor can manage auction rounds." });
    return;
  }
  const schema = z.object({
    name: z.string().min(2).max(120),
    sportId: z.number().int().positive().nullable().optional(),
    roundOrder: z.number().int().positive().default(1),
    roundType: z.enum(["MAIN", "ACCELERATED", "UNSOLD", "RTM"]).default("MAIN"),
    active: z.boolean().default(false),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid round payload." });
    return;
  }
  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "Auction not found." });
    return;
  }

  const created = await db.transaction(async (tx) => {
    if (parsed.data.active) {
      await tx.update(auctionRounds).set({ active: false }).where(eq(auctionRounds.auctionId, auction.id));
    }
    const [row] = await tx
      .insert(auctionRounds)
      .values({
        auctionId: auction.id,
        sportId: parsed.data.sportId ?? null,
        name: parsed.data.name.trim(),
        roundOrder: parsed.data.roundOrder,
        roundType: parsed.data.roundType,
        active: parsed.data.active,
      })
      .returning();
    if (parsed.data.active) {
      await tx
        .update(auctions)
        .set({ activeRoundId: row.id, version: auction.version + 1 })
        .where(eq(auctions.id, auction.id));
    }
    return row;
  });

  await broadcastAuctionUpdate("AUCTION_UPDATED");
  res.status(201).json({ round: created });
});

router.patch("/rounds/:id", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({ error: "Only Sports Secretary or Faculty Advisor can manage auction rounds." });
    return;
  }
  const roundId = Number(req.params.id);
  const schema = z.object({
    name: z.string().min(2).max(120).optional(),
    roundOrder: z.number().int().positive().optional(),
    roundType: z.enum(["MAIN", "ACCELERATED", "UNSOLD", "RTM"]).optional(),
    active: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid round update payload." });
    return;
  }

  const [existing] = await db.select().from(auctionRounds).where(eq(auctionRounds.id, roundId)).limit(1);
  if (!existing) {
    res.status(404).json({ error: "Round not found." });
    return;
  }

  const updated = await db.transaction(async (tx) => {
    if (parsed.data.active) {
      await tx.update(auctionRounds).set({ active: false }).where(eq(auctionRounds.auctionId, existing.auctionId));
    }
    const [row] = await tx
      .update(auctionRounds)
      .set({
        ...(parsed.data.name ? { name: parsed.data.name.trim() } : {}),
        ...(parsed.data.roundOrder !== undefined ? { roundOrder: parsed.data.roundOrder } : {}),
        ...(parsed.data.roundType ? { roundType: parsed.data.roundType } : {}),
        ...(parsed.data.active !== undefined ? { active: parsed.data.active } : {}),
      })
      .where(eq(auctionRounds.id, roundId))
      .returning();
    if (parsed.data.active) {
      const [auc] = await tx.select().from(auctions).where(eq(auctions.id, existing.auctionId)).limit(1);
      if (auc) {
        await tx
          .update(auctions)
          .set({ activeRoundId: row.id, version: auc.version + 1 })
          .where(eq(auctions.id, auc.id));
      }
    }
    return row;
  });

  await broadcastAuctionUpdate("AUCTION_UPDATED");
  res.json({ round: updated });
});

router.delete("/rounds/:id", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({ error: "Only Sports Secretary or Faculty Advisor can delete rounds." });
    return;
  }
  const roundId = Number(req.params.id);
  await db.delete(auctionRounds).where(eq(auctionRounds.id, roundId));
  await broadcastAuctionUpdate("AUCTION_UPDATED");
  res.json({ ok: true });
});

router.post("/franchises", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({ error: "Only Sports Secretary or Faculty Advisor can create franchises." });
    return;
  }
  const schema = z.object({
    sportId: z.number().int().positive(),
    name: z.string().min(2).max(100),
    shortCode: z.string().min(2).max(6).transform((s) => s.toUpperCase()),
    accentColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).default("#D97706"),
    captainUserId: z.number().int().positive().nullable().optional(),
    startingPurse: z.number().int().positive().default(20000),
    minSquad: z.number().int().positive().default(11),
    maxSquad: z.number().int().positive().default(15),
    minClubQuota: z.number().int().nonnegative().default(3),
    minNonClubQuota: z.number().int().nonnegative().default(4),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid franchise payload." });
    return;
  }
  if (parsed.data.captainUserId) {
    const err = await assertStudentCandidate(parsed.data.captainUserId);
    if (err) {
      res.status(400).json({ error: err });
      return;
    }
  }
  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "Auction not found." });
    return;
  }

  const existingForSport = await db
    .select()
    .from(auctionFranchises)
    .where(and(eq(auctionFranchises.auctionId, auction.id), eq(auctionFranchises.sportId, parsed.data.sportId)));
  const nextSlot =
    existingForSport.reduce((max, f) => Math.max(max, f.slotNumber), 0) + 1;

  const [created] = await db
    .insert(auctionFranchises)
    .values({
      auctionId: auction.id,
      sportId: parsed.data.sportId,
      slotNumber: nextSlot,
      name: parsed.data.name.trim(),
      shortCode: parsed.data.shortCode.trim().toUpperCase(),
      accentColor: parsed.data.accentColor,
      captainUserId: parsed.data.captainUserId ?? null,
      startingPurse: parsed.data.startingPurse,
      remainingPurse: parsed.data.startingPurse,
      minSquad: parsed.data.minSquad,
      maxSquad: Math.max(parsed.data.minSquad, parsed.data.maxSquad),
      minClubQuota: parsed.data.minClubQuota,
      minNonClubQuota: parsed.data.minNonClubQuota,
    })
    .returning();

  await broadcastAuctionUpdate("AUCTION_UPDATED", { sportId: parsed.data.sportId });
  res.status(201).json({ franchise: created });
});

router.patch("/franchises/:id", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({ error: "Only Sports Secretary or Faculty Advisor can update franchises." });
    return;
  }
  const franchiseId = Number(req.params.id);
  const schema = z.object({
    name: z.string().min(2).max(100).optional(),
    shortCode: z.string().min(2).max(6).transform((s) => s.toUpperCase()).optional(),
    accentColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
    captainUserId: z.number().int().positive().nullable().optional(),
    sportId: z.number().int().positive().optional(),
    startingPurse: z.number().int().positive().optional(),
    remainingPurse: z.number().int().nonnegative().optional(),
    minSquad: z.number().int().positive().optional(),
    maxSquad: z.number().int().positive().optional(),
    minClubQuota: z.number().int().nonnegative().optional(),
    minNonClubQuota: z.number().int().nonnegative().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid franchise update payload." });
    return;
  }

  const [existing] = await db
    .select()
    .from(auctionFranchises)
    .where(eq(auctionFranchises.id, franchiseId))
    .limit(1);
  if (!existing) {
    res.status(404).json({ error: "Franchise not found." });
    return;
  }

  if (parsed.data.captainUserId) {
    const err = await assertStudentCandidate(parsed.data.captainUserId);
    if (err) {
      res.status(400).json({ error: err });
      return;
    }
  }

  const spentAmount = Math.max(0, existing.startingPurse - existing.remainingPurse);
  let nextStartingPurse = existing.startingPurse;
  let nextRemainingPurse = existing.remainingPurse;
  if (parsed.data.startingPurse !== undefined) {
    if (parsed.data.startingPurse < spentAmount) {
      res.status(400).json({
        error: `Starting purse cannot be lower than already spent amount (₹${spentAmount}).`,
      });
      return;
    }
    nextStartingPurse = parsed.data.startingPurse;
    nextRemainingPurse =
      parsed.data.remainingPurse ?? parsed.data.startingPurse - spentAmount;
  } else if (parsed.data.remainingPurse !== undefined) {
    nextRemainingPurse = parsed.data.remainingPurse;
  }

  const [updated] = await db
    .update(auctionFranchises)
    .set({
      ...(parsed.data.name ? { name: parsed.data.name.trim() } : {}),
      ...(parsed.data.shortCode ? { shortCode: parsed.data.shortCode.trim().toUpperCase() } : {}),
      ...(parsed.data.accentColor ? { accentColor: parsed.data.accentColor } : {}),
      ...(parsed.data.captainUserId !== undefined ? { captainUserId: parsed.data.captainUserId } : {}),
      ...(parsed.data.sportId ? { sportId: parsed.data.sportId } : {}),
      startingPurse: nextStartingPurse,
      remainingPurse: nextRemainingPurse,
      ...(parsed.data.minSquad !== undefined ? { minSquad: parsed.data.minSquad } : {}),
      ...(parsed.data.maxSquad !== undefined ? { maxSquad: parsed.data.maxSquad } : {}),
      ...(parsed.data.minClubQuota !== undefined ? { minClubQuota: parsed.data.minClubQuota } : {}),
      ...(parsed.data.minNonClubQuota !== undefined
        ? { minNonClubQuota: parsed.data.minNonClubQuota }
        : {}),
    })
    .where(eq(auctionFranchises.id, franchiseId))
    .returning();

  await broadcastAuctionUpdate("AUCTION_UPDATED", { sportId: updated.sportId });
  res.json({ franchise: updated });
});

router.delete("/franchises/:id", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({ error: "Only Sports Secretary or Faculty Advisor can delete franchises." });
    return;
  }
  const franchiseId = Number(req.params.id);
  const [sold] = await db
    .select({ id: auctionRegistrations.id })
    .from(auctionRegistrations)
    .where(
      and(
        eq(auctionRegistrations.soldFranchiseId, franchiseId),
        eq(auctionRegistrations.status, "SOLD")
      )
    )
    .limit(1);
  if (sold) {
    res.status(409).json({ error: "Cannot delete a franchise that already has SOLD players." });
    return;
  }
  await db.delete(auctionFranchises).where(eq(auctionFranchises.id, franchiseId));
  await broadcastAuctionUpdate("AUCTION_UPDATED");
  res.json({ ok: true });
});

router.patch("/registrations/:id", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({ error: "Only Sports Secretary or Faculty Advisor can edit auction registrations." });
    return;
  }
  const regId = Number(req.params.id);
  const schema = z.object({
    positionsJson: z.array(z.string().min(1).max(60)).min(1).max(6).optional(),
    playerClass: z.enum(["CLUB", "NON_CLUB"]).optional(),
    basePrice: z.number().int().nonnegative().optional(),
    tier: z.enum(["MARQUEE", "TIER_1", "STANDARD"]).optional(),
    roundId: z.number().int().positive().nullable().optional(),
    status: z.enum(["REGISTERED", "ELIGIBLE", "IN_AUCTION", "SOLD", "UNSOLD", "INELIGIBLE"]).optional(),
    experience: z.string().max(400).nullable().optional(),
    achievements: z.string().max(400).nullable().optional(),
    photoUrl: z.string().max(300).nullable().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid registration update payload." });
    return;
  }

  const [existing] = await db
    .select()
    .from(auctionRegistrations)
    .where(eq(auctionRegistrations.id, regId))
    .limit(1);
  if (!existing) {
    res.status(404).json({ error: "Auction registration not found." });
    return;
  }

  const [updated] = await db
    .update(auctionRegistrations)
    .set({
      ...(parsed.data.positionsJson ? { positionsJson: parsed.data.positionsJson } : {}),
      ...(parsed.data.playerClass ? { playerClass: parsed.data.playerClass } : {}),
      ...(parsed.data.basePrice !== undefined ? { basePrice: parsed.data.basePrice } : {}),
      ...(parsed.data.tier ? { tier: parsed.data.tier } : {}),
      ...(parsed.data.roundId !== undefined ? { roundId: parsed.data.roundId } : {}),
      ...(parsed.data.status ? { status: parsed.data.status } : {}),
      ...(parsed.data.experience !== undefined ? { experience: parsed.data.experience } : {}),
      ...(parsed.data.achievements !== undefined ? { achievements: parsed.data.achievements } : {}),
      ...(parsed.data.photoUrl !== undefined ? { photoUrl: parsed.data.photoUrl } : {}),
    })
    .where(eq(auctionRegistrations.id, regId))
    .returning();

  await broadcastAuctionUpdate("AUCTION_UPDATED", { sportId: updated.sportId });
  res.json({ registration: updated });
});

router.post("/operators", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({
      error: "Only the Sports Secretary or Faculty Advisor can assign Auction Operators.",
    });
    return;
  }

  const schema = z.object({ userId: z.number().int().positive() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Select a valid student user." });
    return;
  }

  const candidateErr = await assertStudentCandidate(parsed.data.userId);
  if (candidateErr) {
    res.status(400).json({ error: candidateErr });
    return;
  }

  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "Auction not found." });
    return;
  }

  const [existing] = await db
    .select()
    .from(userRoles)
    .where(
      and(
        eq(userRoles.userId, parsed.data.userId),
        inArray(userRoles.roleCode, ["AUCTION_OPERATOR", "AUCTIONEER"]),
        eq(userRoles.active, true),
        or(isNull(userRoles.auctionId), eq(userRoles.auctionId, auction.id))
      )
    )
    .limit(1);

  if (existing) {
    res.status(409).json({ error: "Selected student is already an active Auction Operator." });
    return;
  }

  const [created] = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(userRoles)
      .values({
        userId: parsed.data.userId,
        roleCode: "AUCTION_OPERATOR",
        auctionId: auction.id,
        grantedBy: req.actor!.id,
      })
      .returning();

    await tx.insert(notifications).values({
      userId: parsed.data.userId,
      title: `Auction Operator Assigned: ${auction.name}`,
      message: "You have been granted live stage operator controls on /live-auction.",
      linkUrl: "/live-auction",
    });

    await recordAuditLog(tx, req.actor!.id, "ASSIGN_AUCTION_OPERATOR", "user_roles", row.id, {
      auctionId: auction.id,
      targetUserId: parsed.data.userId,
    });

    return [row];
  });

  broadcastSse("NOTIFICATION", { auctionId: auction.id }, [parsed.data.userId]);
  await broadcastAuctionUpdate("AUCTION_UPDATED", { operatorUserId: parsed.data.userId });
  res.status(201).json({ operator: created });
});

router.delete("/operators/:userId", requireAuth, async (req, res) => {
  if (!hasGlobalSportsAuthority(req.actor)) {
    res.status(403).json({
      error: "Only the Sports Secretary or Faculty Advisor can revoke Auction Operators.",
    });
    return;
  }

  const targetUserId = Number(req.params.userId);
  if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
    res.status(400).json({ error: "Invalid user ID." });
    return;
  }

  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "Auction not found." });
    return;
  }

  const deactivated = await db.transaction(async (tx) => {
    const updatedRows = await tx
      .update(userRoles)
      .set({ active: false })
      .where(
        and(
          eq(userRoles.userId, targetUserId),
          inArray(userRoles.roleCode, ["AUCTION_OPERATOR", "AUCTIONEER"]),
          eq(userRoles.active, true),
          or(isNull(userRoles.auctionId), eq(userRoles.auctionId, auction.id))
        )
      )
      .returning();

    if (updatedRows.length > 0) {
      await tx.insert(notifications).values({
        userId: targetUserId,
        title: `Auction Operator Revoked: ${auction.name}`,
        message: "Your live stage auction operator access has been revoked.",
        linkUrl: "/auction",
      });
      await recordAuditLog(tx, req.actor!.id, "REVOKE_AUCTION_OPERATOR", "users", targetUserId, {
        auctionId: auction.id,
      });
    }
    return updatedRows;
  });

  if (deactivated.length === 0) {
    res.status(404).json({ error: "No active Auction Operator assignment found for this user." });
    return;
  }

  broadcastSse("NOTIFICATION", { auctionId: auction.id }, [targetUserId]);
  await broadcastAuctionUpdate("AUCTION_UPDATED", { revokedUserId: targetUserId });
  res.json({ ok: true });
});

// ============================================================================
// SINGLE-OPERATOR LIVE STAGE COMMANDS (AUCTION_OPERATOR / SPORTS_SECRETARY)
// ============================================================================

router.post("/context", requireAuth, async (req, res) => {
  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "Auction not found." });
    return;
  }
  if (!canOperateAuction(req.actor, auction.id)) {
    res.status(403).json({ error: "Only the Auction Operator or Sports Secretary can switch stage context." });
    return;
  }
  const schema = z.object({
    sportId: z.number().int().positive().optional(),
    roundId: z.number().int().positive().nullable().optional(),
    expectedVersion: z.number().int().positive().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid context payload." });
    return;
  }
  if (checkVersionConflict(res, auction, parsed.data.expectedVersion)) return;

  const switchingSport = parsed.data.sportId && parsed.data.sportId !== auction.activeSportId;

  await db.transaction(async (tx) => {
    if (switchingSport && auction.activePlayerId) {
      await tx
        .update(auctionRegistrations)
        .set({ status: "ELIGIBLE" })
        .where(
          and(
            eq(auctionRegistrations.id, auction.activePlayerId),
            eq(auctionRegistrations.status, "IN_AUCTION")
          )
        );
    }
    if (parsed.data.roundId) {
      await tx.update(auctionRounds).set({ active: false }).where(eq(auctionRounds.auctionId, auction.id));
      await tx.update(auctionRounds).set({ active: true }).where(eq(auctionRounds.id, parsed.data.roundId));
    }

    await tx
      .update(auctions)
      .set({
        ...(parsed.data.sportId ? { activeSportId: parsed.data.sportId } : {}),
        ...(parsed.data.roundId !== undefined ? { activeRoundId: parsed.data.roundId } : {}),
        ...(switchingSport ? { activePlayerId: null, projectorMode: "STAGE" } : {}),
        version: auction.version + 1,
      })
      .where(eq(auctions.id, auction.id));
  });

  await broadcastAuctionUpdate("AUCTION_STAGE", { sportId: parsed.data.sportId ?? auction.activeSportId });
  res.json({ ok: true });
});

router.post("/next-player", requireAuth, async (req, res) => {
  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "Auction not found." });
    return;
  }
  if (!canOperateAuction(req.actor, auction.id)) {
    res.status(403).json({ error: "Only the Auction Operator or Sports Secretary can stage players." });
    return;
  }

  const schema = z.object({
    auctionPlayerId: z.number().int().positive().optional(),
    sportId: z.number().int().positive().optional(),
    expectedVersion: z.number().int().positive().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid next-player payload." });
    return;
  }
  if (checkVersionConflict(res, auction, parsed.data.expectedVersion)) return;

  const targetSportId = parsed.data.sportId ?? auction.activeSportId;
  if (!targetSportId) {
    res.status(400).json({ error: "Select an active sport first." });
    return;
  }

  const [activeRound] = auction.activeRoundId
    ? await db.select().from(auctionRounds).where(eq(auctionRounds.id, auction.activeRoundId)).limit(1)
    : [];

  let nextReg: typeof auctionRegistrations.$inferSelect | undefined;
  if (parsed.data.auctionPlayerId) {
    [nextReg] = await db
      .select()
      .from(auctionRegistrations)
      .where(
        and(
          eq(auctionRegistrations.id, parsed.data.auctionPlayerId),
          eq(auctionRegistrations.auctionId, auction.id),
          eq(auctionRegistrations.sportId, targetSportId)
        )
      )
      .limit(1);
    if (!nextReg || nextReg.status === "SOLD" || nextReg.status === "INELIGIBLE") {
      res.status(400).json({ error: "Selected player cannot be staged (already SOLD or INELIGIBLE)." });
      return;
    }
  } else {
    const eligibleStatuses =
      activeRound?.roundType === "UNSOLD" || activeRound?.roundType === "ACCELERATED"
        ? ["UNSOLD", "ELIGIBLE", "REGISTERED"]
        : ["ELIGIBLE", "REGISTERED"];
    const pool = await db
      .select()
      .from(auctionRegistrations)
      .where(
        and(
          eq(auctionRegistrations.auctionId, auction.id),
          eq(auctionRegistrations.sportId, targetSportId),
          inArray(auctionRegistrations.status, eligibleStatuses)
        )
      )
      .orderBy(asc(auctionRegistrations.id));

    const roundMatched =
      activeRound && pool.some((p) => p.roundId === activeRound.id)
        ? pool.filter((p) => p.roundId === activeRound.id)
        : pool;

    // Prioritize MARQUEE -> TIER_1 -> STANDARD
    const tierOrder: Record<string, number> = { MARQUEE: 0, TIER_1: 1, STANDARD: 2 };
    roundMatched.sort((a, b) => (tierOrder[a.tier] ?? 9) - (tierOrder[b.tier] ?? 9) || a.id - b.id);
    nextReg = roundMatched[0];
  }

  if (!nextReg) {
    res.status(404).json({ error: "No eligible players remaining in this sport pool." });
    return;
  }

  await db.transaction(async (tx) => {
    if (auction.activePlayerId && auction.activePlayerId !== nextReg!.id) {
      await tx
        .update(auctionRegistrations)
        .set({ status: "ELIGIBLE" })
        .where(
          and(
            eq(auctionRegistrations.id, auction.activePlayerId),
            eq(auctionRegistrations.status, "IN_AUCTION")
          )
        );
    }

    await tx
      .update(auctionRegistrations)
      .set({ status: "IN_AUCTION" })
      .where(eq(auctionRegistrations.id, nextReg!.id));

    await tx
      .update(auctions)
      .set({
        activeSportId: targetSportId,
        activePlayerId: nextReg!.id,
        projectorMode: "STAGE",
        projectorPaused: false,
        version: auction.version + 1,
      })
      .where(eq(auctions.id, auction.id));
  });

  await broadcastAuctionUpdate("AUCTION_STAGE", {
    sportId: targetSportId,
    activePlayerId: nextReg.id,
  });
  res.json({ activePlayer: nextReg });
});

router.post("/bid", requireAuth, async (req, res) => {
  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "Auction not found." });
    return;
  }
  if (!canOperateAuction(req.actor, auction.id)) {
    res.status(403).json({ error: "Only the Auction Operator or Sports Secretary can place live stage bids." });
    return;
  }
  if (auction.status !== "LIVE") {
    res.status(400).json({ error: "Auction status must be LIVE to record stage bids." });
    return;
  }
  if (!auction.activePlayerId || !auction.activeSportId) {
    res.status(400).json({ error: "No player currently on the live stage." });
    return;
  }

  const schema = z.object({
    franchiseId: z.number().int().positive(),
    bidType: z.enum(["INCREMENT", "JUMP", "CUSTOM"]).default("INCREMENT"),
    amount: z.number().int().positive().optional(),
    expectedVersion: z.number().int().positive().optional(),
    idempotencyKey: z.string().min(4).max(120).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid bid payload." });
    return;
  }
  if (checkVersionConflict(res, auction, parsed.data.expectedVersion)) return;

  const outcome = await db.transaction(async (tx) => {
    const [player] = await tx
      .select()
      .from(auctionRegistrations)
      .where(eq(auctionRegistrations.id, auction.activePlayerId!))
      .limit(1);
    if (!player || player.status !== "IN_AUCTION") {
      return { ok: false as const, status: 400, error: "Active player is not in live bidding." };
    }

    const [franchise] = await tx
      .select()
      .from(auctionFranchises)
      .where(
        and(
          eq(auctionFranchises.id, parsed.data.franchiseId),
          eq(auctionFranchises.auctionId, auction.id),
          eq(auctionFranchises.sportId, player.sportId)
        )
      )
      .limit(1);
    if (!franchise) {
      return { ok: false as const, status: 404, error: "Franchise not found for the active sport." };
    }

    const [latestBid] = await tx
      .select()
      .from(auctionBids)
      .where(
        and(
          eq(auctionBids.auctionPlayerId, player.id),
          eq(auctionBids.undone, false)
        )
      )
      .orderBy(desc(auctionBids.id))
      .limit(1);

    if (latestBid && latestBid.franchiseId === franchise.id) {
      return { ok: false as const, status: 400, error: `${franchise.shortCode} already holds the highest bid.` };
    }

    let bidAmount: number;
    if (!latestBid) {
      if (parsed.data.bidType === "CUSTOM" && parsed.data.amount !== undefined) {
        bidAmount = parsed.data.amount;
      } else if (parsed.data.bidType === "JUMP") {
        bidAmount = player.basePrice + (parsed.data.amount ?? auction.jumpIncrement);
      } else {
        bidAmount = player.basePrice;
      }
      if (bidAmount < player.basePrice) {
        return {
          ok: false as const,
          status: 400,
          error: `Opening bid must be at least base price (₹${player.basePrice}).`,
        };
      }
    } else {
      const step =
        parsed.data.bidType === "JUMP"
          ? parsed.data.amount ?? auction.jumpIncrement
          : getIncrementalStep(auction, latestBid.amount);
      bidAmount =
        parsed.data.bidType === "CUSTOM" && parsed.data.amount !== undefined
          ? parsed.data.amount
          : latestBid.amount + step;
      if (bidAmount <= latestBid.amount) {
        return {
          ok: false as const,
          status: 400,
          error: `Bid must exceed current highest bid (₹${latestBid.amount}).`,
        };
      }
    }

    const guard = await computeFranchiseGuardrail(
      tx,
      auction,
      franchise,
      player.playerClass === "CLUB" ? "CLUB" : "NON_CLUB"
    );
    if (!guard.eligible || bidAmount > guard.maxAllowedBid) {
      return {
        ok: false as const,
        status: 400,
        error:
          guard.reason && !guard.eligible
            ? `${franchise.shortCode}: ${guard.reason}`
            : `${franchise.shortCode} max legal bid is ₹${guard.maxAllowedBid} (reserve ₹${guard.requiredReserve} required for remaining quota slots).`,
      };
    }

    const [createdBid] = await tx
      .insert(auctionBids)
      .values({
        auctionId: auction.id,
        sportId: player.sportId,
        auctionPlayerId: player.id,
        franchiseId: franchise.id,
        amount: bidAmount,
        bidType: parsed.data.bidType,
        idempotencyKey:
          parsed.data.idempotencyKey ?? `bid-${player.id}-${franchise.id}-${crypto.randomUUID()}`,
        createdBy: req.actor!.id,
      })
      .returning();

    await tx
      .update(auctions)
      .set({ projectorMode: "STAGE", version: auction.version + 1 })
      .where(eq(auctions.id, auction.id));

    return { ok: true as const, bid: createdBid };
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }

  await broadcastAuctionUpdate("AUCTION_BID", {
    bid: outcome.bid,
    sportId: outcome.bid.sportId,
    auctionPlayerId: outcome.bid.auctionPlayerId,
  });
  res.status(201).json({ bid: outcome.bid });
});

router.post("/undo", requireAuth, async (req, res) => {
  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "Auction not found." });
    return;
  }
  if (!canOperateAuction(req.actor, auction.id)) {
    res.status(403).json({ error: "Only the Auction Operator or Sports Secretary can undo bids." });
    return;
  }
  const schema = z.object({ expectedVersion: z.number().int().positive().optional() });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid undo payload." });
    return;
  }
  if (checkVersionConflict(res, auction, parsed.data.expectedVersion)) return;

  if (!auction.activePlayerId) {
    res.status(400).json({ error: "No active player on stage to undo." });
    return;
  }

  const undone = await db.transaction(async (tx) => {
    const [player] = await tx
      .select()
      .from(auctionRegistrations)
      .where(eq(auctionRegistrations.id, auction.activePlayerId!))
      .limit(1);

    // If active player was already SOLD/UNSOLD on stage, revert the outcome cleanly
    if (player && (player.status === "SOLD" || player.status === "UNSOLD")) {
      if (player.status === "SOLD" && player.soldFranchiseId && player.soldPrice) {
        const [franchise] = await tx
          .select()
          .from(auctionFranchises)
          .where(eq(auctionFranchises.id, player.soldFranchiseId))
          .limit(1);
        if (franchise) {
          await tx
            .update(auctionFranchises)
            .set({ remainingPurse: franchise.remainingPurse + player.soldPrice })
            .where(eq(auctionFranchises.id, franchise.id));
          if (franchise.tournamentTeamId) {
            await tx
              .delete(teamRosters)
              .where(
                and(
                  eq(teamRosters.teamId, franchise.tournamentTeamId),
                  eq(teamRosters.playerProfileId, player.playerProfileId)
                )
              );
          }
        }
      }
      await tx
        .update(auctionRegistrations)
        .set({ status: "IN_AUCTION", soldFranchiseId: null, soldPrice: null })
        .where(eq(auctionRegistrations.id, player.id));
      await tx
        .update(auctions)
        .set({ projectorMode: "STAGE", version: auction.version + 1 })
        .where(eq(auctions.id, auction.id));
      return { revertedOutcome: player.status };
    }

    const [latestBid] = await tx
      .select()
      .from(auctionBids)
      .where(
        and(
          eq(auctionBids.auctionPlayerId, auction.activePlayerId!),
          eq(auctionBids.undone, false)
        )
      )
      .orderBy(desc(auctionBids.id))
      .limit(1);

    if (!latestBid) return null;

    await tx
      .update(auctionBids)
      .set({ undone: true })
      .where(eq(auctionBids.id, latestBid.id));
    await tx
      .update(auctions)
      .set({ projectorMode: "STAGE", version: auction.version + 1 })
      .where(eq(auctions.id, auction.id));

    return { undoneBidId: latestBid.id };
  });

  if (!undone) {
    res.status(400).json({ error: "No active bid or outcome to undo for the staged player." });
    return;
  }

  await broadcastAuctionUpdate("AUCTION_BID", { undone });
  res.json({ ok: true, ...undone });
});

async function syncSoldPlayerToTournamentTeam(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  auction: typeof auctions.$inferSelect,
  franchise: typeof auctionFranchises.$inferSelect,
  player: typeof auctionRegistrations.$inferSelect,
  soldPrice: number
) {
  let targetTournamentId = auction.tournamentId;
  if (!targetTournamentId) {
    const [curT] = await tx
      .select()
      .from(tournaments)
      .where(eq(tournaments.isCurrent, true))
      .limit(1);
    targetTournamentId = curT?.id ?? null;
  }
  if (!targetTournamentId) return;

  let teamId = franchise.tournamentTeamId;
  if (!teamId) {
    const [existingTeam] = await tx
      .select()
      .from(teams)
      .where(
        and(
          eq(teams.tournamentId, targetTournamentId),
          eq(teams.sportId, franchise.sportId),
          eq(teams.shortCode, franchise.shortCode)
        )
      )
      .limit(1);
    if (existingTeam) {
      teamId = existingTeam.id;
    } else {
      const [createdTeam] = await tx
        .insert(teams)
        .values({
          tournamentId: targetTournamentId,
          sportId: franchise.sportId,
          name: franchise.name,
          shortCode: franchise.shortCode,
          accentColor: franchise.accentColor,
          captainUserId: franchise.captainUserId,
          franchiseId: franchise.id,
          submissionStatus: "APPROVED",
          reviewedBy: franchise.captainUserId ?? null,
        })
        .returning();
      teamId = createdTeam.id;
    }
    await tx
      .update(auctionFranchises)
      .set({ tournamentTeamId: teamId })
      .where(eq(auctionFranchises.id, franchise.id));
  }

  await tx
    .insert(teamRosters)
    .values({
      teamId,
      playerProfileId: player.playerProfileId,
      playingRole: player.positionsJson[0] ?? null,
      playerClass: player.playerClass,
      soldPrice,
    })
    .onConflictDoUpdate({
      target: [teamRosters.teamId, teamRosters.playerProfileId],
      set: {
        playingRole: player.positionsJson[0] ?? null,
        playerClass: player.playerClass,
        soldPrice,
      },
    });
}

router.post("/outcome", requireAuth, async (req, res) => {
  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "Auction not found." });
    return;
  }
  if (!canOperateAuction(req.actor, auction.id)) {
    res.status(403).json({ error: "Only the Auction Operator or Sports Secretary can mark SOLD / UNSOLD." });
    return;
  }
  if (!auction.activePlayerId) {
    res.status(400).json({ error: "No active player on stage." });
    return;
  }

  const schema = z.object({
    outcome: z.enum(["SOLD", "UNSOLD"]),
    expectedVersion: z.number().int().positive().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid outcome payload." });
    return;
  }
  if (checkVersionConflict(res, auction, parsed.data.expectedVersion)) return;

  const result = await db.transaction(async (tx) => {
    const [player] = await tx
      .select()
      .from(auctionRegistrations)
      .where(eq(auctionRegistrations.id, auction.activePlayerId!))
      .limit(1);
    if (!player || player.status !== "IN_AUCTION") {
      return { ok: false as const, status: 400, error: "Staged player is not currently IN_AUCTION." };
    }

    if (parsed.data.outcome === "UNSOLD") {
      const [updatedReg] = await tx
        .update(auctionRegistrations)
        .set({ status: "UNSOLD", soldFranchiseId: null, soldPrice: null })
        .where(eq(auctionRegistrations.id, player.id))
        .returning();
      await tx
        .update(auctions)
        .set({ projectorMode: "UNSOLD", version: auction.version + 1 })
        .where(eq(auctions.id, auction.id));
      await recordAuditLog(tx, req.actor!.id, "AUCTION_UNSOLD", "auction_registrations", player.id, {});
      return { ok: true as const, registration: updatedReg, soldToUserId: null };
    }

    const [leadingBid] = await tx
      .select()
      .from(auctionBids)
      .where(and(eq(auctionBids.auctionPlayerId, player.id), eq(auctionBids.undone, false)))
      .orderBy(desc(auctionBids.id))
      .limit(1);

    if (!leadingBid || !leadingBid.franchiseId) {
      return { ok: false as const, status: 400, error: "Cannot mark SOLD without at least one valid bid." };
    }

    const [franchise] = await tx
      .select()
      .from(auctionFranchises)
      .where(eq(auctionFranchises.id, leadingBid.franchiseId))
      .limit(1);
    if (!franchise) {
      return { ok: false as const, status: 404, error: "Winning franchise not found." };
    }

    const guard = await computeFranchiseGuardrail(
      tx,
      auction,
      franchise,
      player.playerClass === "CLUB" ? "CLUB" : "NON_CLUB"
    );
    if (!guard.eligible || leadingBid.amount > guard.maxAllowedBid) {
      return { ok: false as const, status: 400, error: "Winning bid exceeds franchise purse/quota guardrail." };
    }

    await tx
      .update(auctionFranchises)
      .set({ remainingPurse: franchise.remainingPurse - leadingBid.amount })
      .where(eq(auctionFranchises.id, franchise.id));

    const [updatedReg] = await tx
      .update(auctionRegistrations)
      .set({
        status: "SOLD",
        soldFranchiseId: franchise.id,
        soldPrice: leadingBid.amount,
      })
      .where(eq(auctionRegistrations.id, player.id))
      .returning();

    await syncSoldPlayerToTournamentTeam(tx, auction, franchise, player, leadingBid.amount);

    await tx
      .update(auctions)
      .set({ projectorMode: "SOLD", version: auction.version + 1 })
      .where(eq(auctions.id, auction.id));

    const [prof] = await tx
      .select({ userId: playerProfiles.userId })
      .from(playerProfiles)
      .where(eq(playerProfiles.id, player.playerProfileId))
      .limit(1);

    if (prof?.userId) {
      await tx.insert(notifications).values({
        userId: prof.userId,
        title: `Auction SOLD: ${franchise.name}`,
        message: `You were signed by ${franchise.name} (${franchise.shortCode}) for ₹${leadingBid.amount}.`,
        linkUrl: "/live-auction",
      });
    }

    await recordAuditLog(tx, req.actor!.id, "AUCTION_SOLD", "auction_registrations", player.id, {
      franchiseId: franchise.id,
      soldPrice: leadingBid.amount,
    });

    return { ok: true as const, registration: updatedReg, soldToUserId: prof?.userId ?? null };
  });

  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  if (result.soldToUserId) {
    broadcastSse("NOTIFICATION", { auctionOutcome: parsed.data.outcome }, [result.soldToUserId]);
  }
  await broadcastAuctionUpdate("AUCTION_OUTCOME", {
    outcome: parsed.data.outcome,
    registration: result.registration,
  });
  res.json({ ok: true, registration: result.registration });
});

router.post("/rtm", requireAuth, async (req, res) => {
  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "Auction not found." });
    return;
  }
  if (!canOperateAuction(req.actor, auction.id)) {
    res.status(403).json({ error: "Only the Auction Operator or Sports Secretary can exercise RTM." });
    return;
  }
  if (!auction.activePlayerId) {
    res.status(400).json({ error: "No active player on stage." });
    return;
  }

  const schema = z.object({
    franchiseId: z.number().int().positive(),
    expectedVersion: z.number().int().positive().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid RTM payload." });
    return;
  }
  if (checkVersionConflict(res, auction, parsed.data.expectedVersion)) return;

  const outcome = await db.transaction(async (tx) => {
    const [player] = await tx
      .select()
      .from(auctionRegistrations)
      .where(eq(auctionRegistrations.id, auction.activePlayerId!))
      .limit(1);
    if (!player) {
      return { ok: false as const, status: 404, error: "Active player not found." };
    }

    const [rtm] = await tx
      .select()
      .from(rtmEligibility)
      .where(
        and(
          eq(rtmEligibility.seasonYear, auction.seasonYear),
          eq(rtmEligibility.sportId, player.sportId),
          eq(rtmEligibility.playerProfileId, player.playerProfileId),
          eq(rtmEligibility.previousFranchiseId, parsed.data.franchiseId),
          eq(rtmEligibility.used, false)
        )
      )
      .limit(1);
    if (!rtm && !auction.rtmEnabled) {
      return { ok: false as const, status: 400, error: "RTM is not eligible for this franchise and player." };
    }

    const [rtmFranchise] = await tx
      .select()
      .from(auctionFranchises)
      .where(
        and(
          eq(auctionFranchises.id, parsed.data.franchiseId),
          eq(auctionFranchises.sportId, player.sportId)
        )
      )
      .limit(1);
    if (!rtmFranchise) {
      return { ok: false as const, status: 404, error: "RTM franchise not found for this sport." };
    }

    const matchPrice =
      player.soldPrice ??
      (
        await tx
          .select()
          .from(auctionBids)
          .where(and(eq(auctionBids.auctionPlayerId, player.id), eq(auctionBids.undone, false)))
          .orderBy(desc(auctionBids.id))
          .limit(1)
      )[0]?.amount ??
      player.basePrice;

    // Refund previous winning franchise if RTM exercised right after SOLD
    if (player.status === "SOLD" && player.soldFranchiseId && player.soldPrice) {
      if (player.soldFranchiseId === rtmFranchise.id) {
        return { ok: false as const, status: 400, error: "Franchise already won the player." };
      }
      const [prevF] = await tx
        .select()
        .from(auctionFranchises)
        .where(eq(auctionFranchises.id, player.soldFranchiseId))
        .limit(1);
      if (prevF) {
        await tx
          .update(auctionFranchises)
          .set({ remainingPurse: prevF.remainingPurse + player.soldPrice })
          .where(eq(auctionFranchises.id, prevF.id));
        if (prevF.tournamentTeamId) {
          await tx
            .delete(teamRosters)
            .where(
              and(
                eq(teamRosters.teamId, prevF.tournamentTeamId),
                eq(teamRosters.playerProfileId, player.playerProfileId)
              )
            );
        }
      }
    }

    const guard = await computeFranchiseGuardrail(
      tx,
      auction,
      rtmFranchise,
      player.playerClass === "CLUB" ? "CLUB" : "NON_CLUB"
    );
    if (!guard.eligible || matchPrice > guard.maxAllowedBid) {
      return { ok: false as const, status: 400, error: "RTM franchise exceeds max allowed bid guardrail." };
    }

    await tx
      .update(auctionFranchises)
      .set({ remainingPurse: rtmFranchise.remainingPurse - matchPrice })
      .where(eq(auctionFranchises.id, rtmFranchise.id));

    await tx.insert(auctionBids).values({
      auctionId: auction.id,
      sportId: player.sportId,
      auctionPlayerId: player.id,
      franchiseId: rtmFranchise.id,
      amount: matchPrice,
      bidType: "RTM",
      idempotencyKey: `rtm-${player.id}-${rtmFranchise.id}-${Date.now()}`,
      createdBy: req.actor!.id,
    });

    const [updatedReg] = await tx
      .update(auctionRegistrations)
      .set({ status: "SOLD", soldFranchiseId: rtmFranchise.id, soldPrice: matchPrice })
      .where(eq(auctionRegistrations.id, player.id))
      .returning();

    if (rtm) {
      await tx.update(rtmEligibility).set({ used: true }).where(eq(rtmEligibility.id, rtm.id));
    }

    await syncSoldPlayerToTournamentTeam(tx, auction, rtmFranchise, player, matchPrice);

    await tx
      .update(auctions)
      .set({ projectorMode: "SOLD", version: auction.version + 1 })
      .where(eq(auctions.id, auction.id));

    return { ok: true as const, registration: updatedReg };
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }

  await broadcastAuctionUpdate("AUCTION_OUTCOME", {
    outcome: "SOLD",
    rtm: true,
    registration: outcome.registration,
  });
  res.json({ ok: true, registration: outcome.registration });
});

router.post("/projector", requireAuth, async (req, res) => {
  const auction = await getActiveOrLatestAuction();
  if (!auction) {
    res.status(404).json({ error: "Auction not found." });
    return;
  }
  if (!canOperateAuction(req.actor, auction.id)) {
    res.status(403).json({ error: "Only the Auction Operator or Sports Secretary can control projector mode." });
    return;
  }

  const schema = z.object({
    mode: z.enum(["STAGE", "SOLD", "UNSOLD", "STANDINGS", "PAUSED"]),
    expectedVersion: z.number().int().positive().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid projector mode payload." });
    return;
  }
  if (checkVersionConflict(res, auction, parsed.data.expectedVersion)) return;

  await db
    .update(auctions)
    .set({
      projectorMode: parsed.data.mode,
      projectorPaused: parsed.data.mode === "PAUSED",
      version: auction.version + 1,
    })
    .where(eq(auctions.id, auction.id));

  await broadcastAuctionUpdate("AUCTION_PROJECTOR", { mode: parsed.data.mode });
  res.json({ ok: true, projectorMode: parsed.data.mode });
});

export default router;
