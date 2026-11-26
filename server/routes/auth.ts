import crypto from "crypto";
import { Router } from "express";
import { eq, asc } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/index.ts";
import { users, playerProfiles, userRoles } from "../db/schema.ts";
import {
  clearOAuthStateCookie,
  clearSessionCookie,
  findOrProvisionGoogleUser,
  isDemoSwitcherEnabled,
  isGoogleOAuthConfigured,
  loadActorById,
  OAUTH_STATE_COOKIE_NAME,
  requireAuth,
  setOAuthStateCookie,
  setSessionCookie,
} from "../middleware/auth.ts";

const router = Router();

router.get("/me", async (req, res) => {
  const demoEnabled = isDemoSwitcherEnabled();
  let demoPersonas: Array<{
    id: number;
    name: string;
    email: string;
    batch: string;
    roles: string[];
  }> = [];

  if (demoEnabled) {
    const allUsers = await db.select().from(users).orderBy(asc(users.id));
    const allRoles = await db
      .select()
      .from(userRoles)
      .where(eq(userRoles.active, true));
    demoPersonas = allUsers.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      batch: u.batch,
      roles: allRoles.filter((r) => r.userId === u.id).map((r) => r.roleCode),
    }));
  }

  res.json({
    user: req.actor,
    demoSwitcherEnabled: demoEnabled,
    googleOAuthEnabled: isGoogleOAuthConfigured(),
    demoPersonas,
  });
});

router.post("/demo-switch", async (req, res) => {
  if (!isDemoSwitcherEnabled()) {
    res.status(403).json({ error: "Demo switcher is disabled in this environment." });
    return;
  }

  const parsed = z.object({ userId: z.number().int().positive().nullable() }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid demo switch payload." });
    return;
  }

  if (parsed.data.userId === null) {
    clearSessionCookie(res);
    res.json({ user: null });
    return;
  }

  const actor = await loadActorById(parsed.data.userId);
  if (!actor) {
    res.status(404).json({ error: "Persona user not found." });
    return;
  }

  setSessionCookie(res, actor.id);
  res.json({ user: actor });
});

// Optional Google OAuth2 server-side flow when GOOGLE_CLIENT_ID & GOOGLE_CLIENT_SECRET are set
router.get("/google", (req, res) => {
  if (!isGoogleOAuthConfigured()) {
    res.redirect("/?authError=oauth_unconfigured");
    return;
  }
  const state = crypto.randomBytes(24).toString("hex");
  setOAuthStateCookie(res, state);
  const redirectUri =
    process.env.GOOGLE_REDIRECT_URI?.trim() ||
    `${req.protocol}://${req.get("host")}/api/auth/google/callback`;

  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!.trim(),
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
});

router.get("/google/callback", async (req, res) => {
  if (!isGoogleOAuthConfigured()) {
    res.redirect("/?authError=oauth_unconfigured");
    return;
  }

  const code = String(req.query.code ?? "");
  const state = String(req.query.state ?? "");
  const expectedState = req.cookies?.[OAUTH_STATE_COOKIE_NAME];
  clearOAuthStateCookie(res);

  if (!code || !state || !expectedState || state !== expectedState) {
    res.redirect("/?authError=invalid_state");
    return;
  }

  try {
    const redirectUri =
      process.env.GOOGLE_REDIRECT_URI?.trim() ||
      `${req.protocol}://${req.get("host")}/api/auth/google/callback`;

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: process.env.GOOGLE_CLIENT_ID!.trim(),
        client_secret: process.env.GOOGLE_CLIENT_SECRET!.trim(),
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });

    if (!tokenRes.ok) {
      res.redirect("/?authError=token_exchange_failed");
      return;
    }

    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      res.redirect("/?authError=token_exchange_failed");
      return;
    }

    const infoRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    if (!infoRes.ok) {
      res.redirect("/?authError=userinfo_failed");
      return;
    }

    const info = (await infoRes.json()) as {
      email?: string;
      email_verified?: boolean;
      name?: string;
      picture?: string;
    };

    if (!info.email || info.email_verified === false) {
      res.redirect("/?authError=userinfo_failed");
      return;
    }

    const actor = await findOrProvisionGoogleUser({
      email: info.email,
      name: info.name || info.email.split("@")[0],
      avatarUrl: info.picture ?? null,
    });
    if (!actor) {
      res.redirect("/?authError=domain_not_allowed");
      return;
    }

    setSessionCookie(res, actor.id);
    res.redirect("/");
  } catch {
    res.redirect("/?authError=oauth_failed");
  }
});

// Local/dev convenience sign-in; disabled in production so @iiitt.ac.in cannot be spoofed
router.post("/google", async (req, res) => {
  if (process.env.NODE_ENV === "production") {
    res.status(403).json({
      error: "Direct email sign-in is disabled in production. Use Google OAuth.",
    });
    return;
  }

  const schema = z.object({
    email: z.string().email(),
    name: z.string().min(2).max(120),
    avatarUrl: z.string().url().optional().nullable(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid Google auth payload." });
    return;
  }

  const actor = await findOrProvisionGoogleUser(parsed.data);
  if (!actor) {
    res.status(403).json({
      error: "Access restricted to @iiitt.ac.in Google accounts or provisioned campus staff.",
    });
    return;
  }

  setSessionCookie(res, actor.id);
  res.json({ user: actor });
});

router.post("/onboarding", requireAuth, async (req, res) => {
  const schema = z.object({
    name: z.string().min(2).max(120),
    rollNumber: z.string().min(2).max(32).optional().nullable(),
    batch: z.enum(["1ST", "2ND", "3RD", "4TH", "MTECH"]),
    hostel: z.string().max(80).optional().nullable(),
    avatarUrl: z.string().max(400).optional().nullable(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Please provide valid onboarding fields (Name and Batch)." });
    return;
  }

  const actor = req.actor!;
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({
        name: parsed.data.name.trim(),
        rollNumber: parsed.data.rollNumber?.trim() || actor.rollNumber,
        batch: parsed.data.batch,
        hostel: parsed.data.hostel?.trim() || null,
        avatarUrl: parsed.data.avatarUrl || actor.avatarUrl,
        onboardingComplete: true,
      })
      .where(eq(users.id, actor.id));

    await tx
      .update(playerProfiles)
      .set({
        displayName: parsed.data.name.trim(),
        batch: parsed.data.batch,
        rollNumber: parsed.data.rollNumber?.trim() || actor.rollNumber,
        avatarUrl: parsed.data.avatarUrl || actor.avatarUrl,
      })
      .where(eq(playerProfiles.userId, actor.id));
  });

  const updated = await loadActorById(actor.id);
  res.json({ user: updated });
});

router.post("/logout", (_req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

export default router;
