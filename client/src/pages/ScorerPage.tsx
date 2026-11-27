import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  Clock,
  Code2,
  Lock,
  Pause,
  Play,
  Radio,
  RotateCcw,
  RotateCw,
  Users,
  X,
} from "lucide-react";
import { useApp } from "../context/AppContext.tsx";
import { apiFetch } from "../lib/api.ts";
import {
  computeElapsedClockMs,
  formatClockMs,
  type DerivedMatchState,
  type SportId,
} from "../../../shared/scoring/types.ts";
import {
  formatMatchTimeline,
  type FormattedTimelineItem,
} from "../../../shared/scoring/formatEvent.ts";

interface MatchSummary {
  id: number;
  status: string;
  roundLabel: string;
  scoreSummary: string | null;
  sport: { name: string; slug: SportId } | null;
  teamA: { id: number; name: string; shortCode: string } | null;
  teamB: { id: number; name: string; shortCode: string } | null;
}

interface HydratedScorerMatch {
  match: {
    id: number;
    status: "UPCOMING" | "LIVE" | "COMPLETED";
    roundLabel: string;
    venue: string;
    version: number;
    lineupAJson: number[];
    lineupBJson: number[];
  };
  sport: { name: string; slug: SportId };
  teamA: {
    id: number;
    name: string;
    shortCode: string;
    roster: Array<{ playerProfileId: number; displayName: string; playingRole: string | null }>;
  };
  teamB: {
    id: number;
    name: string;
    shortCode: string;
    roster: Array<{ playerProfileId: number; displayName: string; playingRole: string | null }>;
  };
  scorerUser: { id: number; name: string } | null;
  playerNames?: Record<number, string>;
  events: Array<{
    seq: number;
    occurredAt: string;
    matchClockMs?: number | null;
    eventType: string;
    payloadJson: Record<string, unknown>;
    voided: boolean;
  }>;
  derived: DerivedMatchState;
  clock?: {
    clockRunning: boolean;
    clockAnchorMs: number | null;
    clockAccumulatedMs: number;
  };
  permissions: { canScore: boolean; canVerify: boolean };
}

const OFFLINE_QUEUE_KEY = "iiitt_scorer_offline_queue_v1";

export function ScorerPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { user, hasGlobalSportsAuthority, sseVersion, lastSseEvent, notifyToast } = useApp();

  const [allMatches, setAllMatches] = useState<MatchSummary[]>([]);
  const [activeMatch, setActiveMatch] = useState<HydratedScorerMatch | null>(null);
  const [clockDisplay, setClockDisplay] = useState("00:00");
  const [mobileDrawer, setMobileDrawer] = useState<"NONE" | "ROSTERS" | "TIMELINE">("NONE");
  const [busy, setBusy] = useState(false);
  const [offlineCount, setOfflineCount] = useState(0);
  const [inspectItem, setInspectItem] = useState<FormattedTimelineItem | null>(null);

  // Cricket player selectors
  const [batterId, setBatterId] = useState<number>(0);
  const [bowlerId, setBowlerId] = useState<number>(0);
  const [activeSide, setActiveSide] = useState<"A" | "B">("A");
  const [chessSan, setChessSan] = useState("e4");

  const requestedId = Number(searchParams.get("matchId") ?? 0);

  const loadList = useCallback(async () => {
    try {
      const res = await apiFetch<{
        liveMatches: MatchSummary[];
        upcomingMatches: MatchSummary[];
        completedMatches: MatchSummary[];
      }>("/api/matches");
      const combined = [...res.liveMatches, ...res.upcomingMatches, ...res.completedMatches];
      setAllMatches(combined);
      if (!requestedId && combined.length > 0) {
        setSearchParams({ matchId: String(combined[0].id) }, { replace: true });
      }
    } catch {
      // handled
    }
  }, [requestedId, setSearchParams]);

  const loadMatch = useCallback(async () => {
    if (!requestedId) return;
    try {
      const res = await apiFetch<HydratedScorerMatch>(`/api/matches/${requestedId}`);
      setActiveMatch(res);
      if (res.teamA.roster.length > 0 && batterId === 0) {
        setBatterId(res.teamA.roster[0].playerProfileId);
      }
      if (res.teamB.roster.length > 0 && bowlerId === 0) {
        setBowlerId(res.teamB.roster[0].playerProfileId);
      }
    } catch (err) {
      notifyToast("error", (err as Error).message);
    }
  }, [requestedId, notifyToast, batterId, bowlerId]);

  useEffect(() => {
    loadList();
  }, [loadList, sseVersion]);

  useEffect(() => {
    loadMatch();
  }, [loadMatch, sseVersion, user?.id]);

  // Apply real-time clock delta cleanly if MATCH_CLOCK arrives
  useEffect(() => {
    if (!lastSseEvent || lastSseEvent.type !== "MATCH_CLOCK" || !activeMatch) return;
    const d = lastSseEvent.data;
    if (Number(d.matchId) !== activeMatch.match.id) return;
    setActiveMatch((prev) =>
      prev
        ? {
            ...prev,
            derived: {
              ...prev.derived,
              clock: {
                running: Boolean(d.clockRunning),
                anchorEpochMs: d.clockAnchorMs ? Number(d.clockAnchorMs) : null,
                accumulatedMs: Number(d.clockAccumulatedMs ?? 0),
              },
            },
          }
        : prev
    );
  }, [lastSseEvent, activeMatch?.match.id]);

  // Timestamp-anchored clock ticker (computes from persisted clockAnchorMs + clockAccumulatedMs)
  useEffect(() => {
    if (!activeMatch) return;
    const updateClock = () => {
      const ms = computeElapsedClockMs(activeMatch.derived.clock);
      setClockDisplay(formatClockMs(ms));
    };
    updateClock();
    const timer = setInterval(updateClock, 250);
    return () => clearInterval(timer);
  }, [activeMatch]);

  useEffect(() => {
    const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
    const queued: Array<{ matchId: number; eventType: string; payloadJson: Record<string, unknown> }> = raw
      ? JSON.parse(raw)
      : [];
    setOfflineCount(queued.length);
  }, [sseVersion]);

  const timelineItems = useMemo(() => {
    if (!activeMatch) return [];
    const playerNames: Record<number, string> = { ...(activeMatch.playerNames ?? {}) };
    for (const p of [...activeMatch.teamA.roster, ...activeMatch.teamB.roster]) {
      playerNames[p.playerProfileId] = p.displayName;
    }
    return formatMatchTimeline(activeMatch.events, {
      sportId: activeMatch.sport.slug,
      teamAShort: activeMatch.teamA.shortCode,
      teamBShort: activeMatch.teamB.shortCode,
      playerNames,
    });
  }, [activeMatch]);

  const canActuallyScore = Boolean(
    user &&
      activeMatch &&
      activeMatch.permissions.canScore &&
      (hasGlobalSportsAuthority || activeMatch.scorerUser?.id === user.id)
  );

  const sendClockAction = async (action: "START" | "PAUSE" | "RESET") => {
    if (!activeMatch || !canActuallyScore) return;
    setBusy(true);
    try {
      const res = await apiFetch<{
        clockRunning: boolean;
        clockAnchorMs: number | null;
        clockAccumulatedMs: number;
        version: number;
      }>(`/api/matches/${activeMatch.match.id}/clock`, {
        method: "POST",
        body: JSON.stringify({ action }),
      });
      setActiveMatch((prev) =>
        prev
          ? {
              ...prev,
              match: { ...prev.match, version: res.version },
              derived: {
                ...prev.derived,
                clock: {
                  running: res.clockRunning,
                  anchorEpochMs: res.clockAnchorMs,
                  accumulatedMs: res.clockAccumulatedMs,
                },
              },
            }
          : prev
      );
    } catch (err) {
      notifyToast("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const sendEvent = async (eventType: string, payloadJson: Record<string, unknown>) => {
    if (!activeMatch || !canActuallyScore) return;
    setBusy(true);
    try {
      const elapsed = computeElapsedClockMs(activeMatch.derived.clock);
      const res = await apiFetch<{
        derived: DerivedMatchState;
        version: number;
        clock?: { clockRunning: boolean; clockAnchorMs: number | null; clockAccumulatedMs: number } | null;
      }>(`/api/matches/${activeMatch.match.id}/events`, {
        method: "POST",
        body: JSON.stringify({ eventType, payloadJson, matchClockMs: elapsed }),
      });
      if (res.clock) {
        setActiveMatch((prev) =>
          prev
            ? {
                ...prev,
                match: { ...prev.match, version: res.version },
                derived: res.derived,
              }
            : prev
        );
      }
      await loadMatch();
    } catch (err) {
      if (err instanceof TypeError) {
        const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
        const q = raw ? JSON.parse(raw) : [];
        q.push({ matchId: activeMatch.match.id, eventType, payloadJson });
        localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(q));
        setOfflineCount(q.length);
        notifyToast("info", "Network offline — event queued in localStorage.");
      } else {
        notifyToast("error", (err as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUndo = async () => {
    if (!activeMatch || !canActuallyScore) return;
    const activeEvs = activeMatch.events.filter((e) => !e.voided);
    const lastEv = activeEvs[activeEvs.length - 1];
    if (!lastEv) return;
    setBusy(true);
    try {
      await apiFetch(`/api/matches/${activeMatch.match.id}/events/${lastEv.seq}/void`, {
        method: "POST",
      });
      await loadMatch();
      notifyToast("info", `Undid event #${lastEv.seq}.`);
    } catch (err) {
      notifyToast("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleTransition = async (nextStatus: "LIVE" | "COMPLETED") => {
    if (!activeMatch || !canActuallyScore) return;
    setBusy(true);
    try {
      await apiFetch(`/api/matches/${activeMatch.match.id}/transition`, {
        method: "POST",
        body: JSON.stringify({
          nextStatus,
          expectedVersion: activeMatch.match.version,
        }),
      });
      await loadMatch();
      notifyToast("success", `Match transitioned to ${nextStatus}.`);
    } catch (err) {
      notifyToast("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const flushOfflineQueue = async () => {
    if (!canActuallyScore) return;
    const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
    if (!raw) return;
    const q: Array<{ matchId: number; eventType: string; payloadJson: Record<string, unknown> }> = JSON.parse(raw);
    const remaining: typeof q = [];
    for (const item of q) {
      try {
        await apiFetch(`/api/matches/${item.matchId}/events`, {
          method: "POST",
          body: JSON.stringify({ eventType: item.eventType, payloadJson: item.payloadJson }),
        });
      } catch {
        remaining.push(item);
      }
    }
    localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(remaining));
    setOfflineCount(remaining.length);
    await loadMatch();
    notifyToast("success", "Synced queued offline events.");
  };

  const badgeClass = (tone: FormattedTimelineItem["badgeTone"]) => {
    switch (tone) {
      case "crimson":
        return "bg-[#DC2626] text-white border-[#DC2626]";
      case "ochre":
        return "bg-[#D97706]/25 text-[#F59E0B] border-[#D97706]";
      case "emerald":
        return "bg-[#10B981]/20 text-[#10B981] border-[#10B981]/60";
      default:
        return "bg-[#141418] text-[#D6CFC2] border-white/15";
    }
  };

  const renderTimelineRows = () => (
    <div className="max-h-[440px] overflow-y-auto space-y-2 pr-1">
      {timelineItems.length === 0 ? (
        <p className="text-xs text-[#8B8680] py-4 text-center">No scoring events logged yet.</p>
      ) : (
        timelineItems.map((item) => (
          <div
            key={item.seq}
            className={`p-2.5 rounded border flex items-center justify-between gap-2.5 min-w-0 ${
              item.voided
                ? "bg-[#0D0D0F]/50 border-white/5 opacity-45 line-through"
                : "bg-[#0D0D0F] border-white/10"
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <div className="flex flex-col items-center shrink-0 w-11">
                <span className="font-mono text-[10px] text-[#8B8680]">#{item.seq}</span>
                <span className="font-mono text-[10px] text-[#D97706] truncate max-w-full">
                  {item.contextLabel}
                </span>
              </div>
              <span
                className={`px-2 py-0.5 rounded border font-mono text-[11px] font-bold shrink-0 ${badgeClass(
                  item.badgeTone
                )}`}
              >
                {item.badge}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold text-[#F5F2EB] truncate">
                  {item.headline}
                </div>
                <div className="text-[11px] text-[#8B8680] truncate">{item.subline}</div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setInspectItem(item)}
              title="Inspect Raw Event"
              className="p-1.5 rounded bg-[#161618] border border-white/10 hover:border-[#D97706]/60 text-[#8B8680] hover:text-[#F5F2EB] shrink-0"
            >
              <Code2 className="w-3.5 h-3.5" />
            </button>
          </div>
        ))
      )}
    </div>
  );

  const renderSportPad = () => {
    if (!activeMatch || !canActuallyScore || activeMatch.match.status !== "LIVE") {
      return null;
    }

    const sport = activeMatch.sport.slug;

    if (sport === "cricket") {
      const battingRoster = activeSide === "A" ? activeMatch.teamA.roster : activeMatch.teamB.roster;
      const bowlingRoster = activeSide === "A" ? activeMatch.teamB.roster : activeMatch.teamA.roster;
      return (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div>
              <label className="text-[10px] text-[#8B8680] uppercase block mb-1">Striker</label>
              <select
                value={batterId}
                onChange={(e) => setBatterId(Number(e.target.value))}
                className="w-full bg-[#0D0D0F] border border-white/15 rounded px-2 py-1.5"
              >
                {battingRoster.map((p) => (
                  <option key={p.playerProfileId} value={p.playerProfileId}>{p.displayName}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-[10px] text-[#8B8680] uppercase block mb-1">Bowler</label>
              <select
                value={bowlerId}
                onChange={(e) => setBowlerId(Number(e.target.value))}
                className="w-full bg-[#0D0D0F] border border-white/15 rounded px-2 py-1.5"
              >
                {bowlingRoster.map((p) => (
                  <option key={p.playerProfileId} value={p.playerProfileId}>{p.displayName}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-4 gap-2">
            {[0, 1, 2, 3, 4, 6].map((runs) => (
              <button
                key={runs}
                disabled={busy}
                onClick={() =>
                  sendEvent("BALL", { side: activeSide, runs, extraType: null, wicket: false, batterId, bowlerId })
                }
                className={`py-3 rounded font-editorial text-2xl border transition ${
                  runs === 4 || runs === 6
                    ? "bg-[#D97706]/25 border-[#D97706] text-[#F59E0B]"
                    : "bg-[#161618] border-white/15 hover:border-[#F5F2EB]"
                }`}
              >
                {runs}
              </button>
            ))}
            <button
              disabled={busy}
              onClick={() =>
                sendEvent("BALL", { side: activeSide, runs: 0, extraType: "WD", wicket: false, batterId, bowlerId })
              }
              className="py-3 rounded font-bold text-xs bg-[#161618] border border-white/15 hover:border-[#D97706]"
            >
              WIDE +1
            </button>
            <button
              disabled={busy}
              onClick={() =>
                sendEvent("BALL", { side: activeSide, runs: 0, extraType: "NB", wicket: false, batterId, bowlerId })
              }
              className="py-3 rounded font-bold text-xs bg-[#161618] border border-white/15 hover:border-[#D97706]"
            >
              NO BALL
            </button>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <button
              disabled={busy}
              onClick={() =>
                sendEvent("BALL", {
                  side: activeSide,
                  runs: 0,
                  extraType: null,
                  wicket: true,
                  wicketType: "BOWLED",
                  batterId,
                  bowlerId,
                })
              }
              className="py-2.5 rounded bg-[#B91C1C] hover:bg-[#DC2626] font-bold text-xs uppercase"
            >
              Wicket
            </button>
            <button
              disabled={busy}
              onClick={() =>
                sendEvent("BALL", { side: activeSide, runs: 1, extraType: "LB", wicket: false, batterId, bowlerId })
              }
              className="py-2.5 rounded bg-[#161618] border border-white/15 text-xs font-semibold"
            >
              Leg Bye +1
            </button>
            <button
              disabled={busy}
              onClick={() => {
                const next = activeSide === "A" ? "B" : "A";
                setActiveSide(next);
                sendEvent("INNINGS_SWITCH", { battingSide: next });
              }}
              className="py-2.5 rounded bg-[#161618] border border-[#D97706]/50 text-[#D97706] text-xs font-bold uppercase"
            >
              Switch Innings
            </button>
          </div>
        </div>
      );
    }

    if (sport === "volleyball" || sport === "throwball" || sport === "badminton" || sport === "table_tennis") {
      return (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <button
              disabled={busy}
              onClick={() => sendEvent("POINT", { side: "A" })}
              className="py-5 rounded bg-[#B91C1C] hover:bg-[#DC2626] font-editorial text-2xl"
            >
              +1 {activeMatch.teamA.shortCode}
            </button>
            <button
              disabled={busy}
              onClick={() => sendEvent("POINT", { side: "B" })}
              className="py-5 rounded bg-[#D97706] hover:bg-[#F59E0B] text-[#08080A] font-editorial text-2xl"
            >
              +1 {activeMatch.teamB.shortCode}
            </button>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <button
              disabled={busy}
              onClick={() => sendEvent("TIMEOUT", { side: "A" })}
              className="py-2 rounded bg-[#161618] border border-white/15 text-xs"
            >
              Timeout {activeMatch.teamA.shortCode}
            </button>
            <button
              disabled={busy}
              onClick={() => sendEvent("TIMEOUT", { side: "B" })}
              className="py-2 rounded bg-[#161618] border border-white/15 text-xs"
            >
              Timeout {activeMatch.teamB.shortCode}
            </button>
          </div>
        </div>
      );
    }

    if (sport === "football") {
      return (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <button
              disabled={busy}
              onClick={() => sendEvent("GOAL", { side: "A" })}
              className="py-4 rounded bg-[#B91C1C] font-editorial text-2xl"
            >
              GOAL {activeMatch.teamA.shortCode}
            </button>
            <button
              disabled={busy}
              onClick={() => sendEvent("GOAL", { side: "B" })}
              className="py-4 rounded bg-[#D97706] text-[#08080A] font-editorial text-2xl"
            >
              GOAL {activeMatch.teamB.shortCode}
            </button>
          </div>
          <div className="grid grid-cols-4 gap-2 text-xs">
            <button onClick={() => sendEvent("CARD", { side: "A", card: "YELLOW" })} className="py-2 rounded bg-[#D97706]/20 border border-[#D97706]">YC {activeMatch.teamA.shortCode}</button>
            <button onClick={() => sendEvent("CARD", { side: "B", card: "YELLOW" })} className="py-2 rounded bg-[#D97706]/20 border border-[#D97706]">YC {activeMatch.teamB.shortCode}</button>
            <button onClick={() => sendEvent("PERIOD", { period: "2H" })} className="py-2 rounded bg-[#161618] border border-white/15">2nd Half</button>
            <button onClick={() => sendEvent("PERIOD", { period: "FT" })} className="py-2 rounded bg-[#161618] border border-white/15">Full Time</button>
          </div>
        </div>
      );
    }

    if (sport === "kabaddi") {
      return (
        <div className="grid grid-cols-2 gap-2 text-xs">
          <button onClick={() => sendEvent("RAID", { side: "A", points: 1 })} className="py-3 rounded bg-[#B91C1C] font-bold">Raid +1 ({activeMatch.teamA.shortCode})</button>
          <button onClick={() => sendEvent("RAID", { side: "B", points: 1 })} className="py-3 rounded bg-[#D97706] text-[#08080A] font-bold">Raid +1 ({activeMatch.teamB.shortCode})</button>
          <button onClick={() => sendEvent("RAID", { side: "A", points: 3 })} className="py-2 rounded bg-[#161618] border border-[#D97706]">Super Raid +3 ({activeMatch.teamA.shortCode})</button>
          <button onClick={() => sendEvent("RAID", { side: "B", points: 3 })} className="py-2 rounded bg-[#161618] border border-[#D97706]">Super Raid +3 ({activeMatch.teamB.shortCode})</button>
          <button onClick={() => sendEvent("TACKLE", { side: "A", superTackle: true })} className="py-2 rounded bg-[#161618] border border-white/15">Super Tackle +2 ({activeMatch.teamA.shortCode})</button>
          <button onClick={() => sendEvent("ALL_OUT", { side: "B" })} className="py-2 rounded bg-[#161618] border border-white/15">All-Out +2 ({activeMatch.teamB.shortCode})</button>
        </div>
      );
    }

    if (sport === "kho_kho") {
      return (
        <div className="grid grid-cols-2 gap-2 text-xs">
          <button onClick={() => sendEvent("DISMISSAL", { side: "A", method: "TOUCH", points: 1 })} className="py-3 rounded bg-[#B91C1C] font-bold">Touch Out +1 ({activeMatch.teamA.shortCode})</button>
          <button onClick={() => sendEvent("DISMISSAL", { side: "B", method: "POLE_DIVE", points: 1 })} className="py-3 rounded bg-[#D97706] text-[#08080A] font-bold">Pole Dive +1 ({activeMatch.teamB.shortCode})</button>
          <button onClick={() => sendEvent("TURN_SWITCH", {})} className="col-span-2 py-2 rounded bg-[#161618] border border-white/15">Switch Innings / Turn</button>
        </div>
      );
    }

    if (sport === "carrom") {
      return (
        <div className="grid grid-cols-2 gap-2 text-xs">
          <button onClick={() => sendEvent("BOARD_RESULT", { side: "A", points: 4, queenCovered: false })} className="py-3 rounded bg-[#B91C1C] font-bold">Board Win +4 ({activeMatch.teamA.shortCode})</button>
          <button onClick={() => sendEvent("BOARD_RESULT", { side: "B", points: 4, queenCovered: true })} className="py-3 rounded bg-[#D97706] text-[#08080A] font-bold">Board + Queen (+7) ({activeMatch.teamB.shortCode})</button>
          <button onClick={() => sendEvent("FOUL", { side: "A" })} className="py-2 rounded bg-[#161618] border border-white/15">Foul -1 ({activeMatch.teamA.shortCode})</button>
          <button onClick={() => sendEvent("FOUL", { side: "B" })} className="py-2 rounded bg-[#161618] border border-white/15">Foul -1 ({activeMatch.teamB.shortCode})</button>
        </div>
      );
    }

    // Chess
    return (
      <div className="space-y-2 text-xs">
        <div className="flex gap-2">
          <input value={chessSan} onChange={(e) => setChessSan(e.target.value)} placeholder="Move SAN (e.g. Nf3)" className="flex-1 bg-[#0D0D0F] border border-white/15 rounded px-2.5 py-2" />
          <button onClick={() => sendEvent("MOVE", { san: chessSan })} className="px-4 py-2 rounded bg-[#161618] border border-[#D97706] font-bold">Log Move</button>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <button onClick={() => sendEvent("RESULT", { result: "1-0", termination: "CHECKMATE" })} className="py-2 rounded bg-[#B91C1C] font-bold">1-0 White</button>
          <button onClick={() => sendEvent("RESULT", { result: "1/2-1/2", termination: "DRAW" })} className="py-2 rounded bg-white/15 font-bold">1/2 Draw</button>
          <button onClick={() => sendEvent("RESULT", { result: "0-1", termination: "RESIGNATION" })} className="py-2 rounded bg-[#D97706] text-[#08080A] font-bold">0-1 Black</button>
        </div>
      </div>
    );
  };

  return (
    <div className="max-w-[1440px] mx-auto px-3 sm:px-5 py-6 space-y-4">
      {/* Match Selector Top Bar */}
      <div className="rdr-panel rounded-lg p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Radio className="w-4 h-4 text-[#DC2626]" />
          <select
            value={requestedId || ""}
            onChange={(e) => setSearchParams({ matchId: e.target.value })}
            className="bg-[#0D0D0F] border border-white/15 rounded px-3 py-1.5 text-xs font-semibold"
          >
            {allMatches.map((m) => (
              <option key={m.id} value={m.id}>
                [{m.status}] {m.sport?.name}: {m.teamA?.shortCode} vs {m.teamB?.shortCode} ({m.roundLabel})
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2 text-xs">
          {canActuallyScore && offlineCount > 0 && (
            <button onClick={flushOfflineQueue} className="px-2.5 py-1 rounded bg-[#D97706] text-[#08080A] font-bold">
              Sync {offlineCount} Offline Events
            </button>
          )}
          {activeMatch && !canActuallyScore && (
            <span className="px-3 py-1 rounded bg-[#161618] border border-[#D97706]/40 text-[#D97706] font-semibold flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5 shrink-0" />
              {!user
                ? "Read-Only: Sign in as the assigned Match Scorer or Sports Secretary to score."
                : `Read-Only: Assigned to ${activeMatch.scorerUser?.name ?? "Sports Secretary"} only.`}
            </span>
          )}
        </div>
      </div>

      {!activeMatch ? (
        <div className="rdr-panel rounded-lg p-8 text-center text-sm text-[#8B8680]">
          Select a match to open the multi-sport scoring console.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* LEFT COLUMN (Desktop): Rosters & Match Context */}
          <aside className="hidden lg:block lg:col-span-3 rdr-panel rounded-lg p-4 space-y-4">
            <h2 className="font-editorial text-xl text-[#D97706] border-b border-white/10 pb-2">
              Lineups &amp; Context
            </h2>
            <div className="text-xs text-[#8B8680]">
              Scorer: <span className="text-[#F5F2EB]">{activeMatch.scorerUser?.name ?? "Unassigned"}</span>
            </div>
            {[activeMatch.teamA, activeMatch.teamB].map((t) => (
              <div key={t.id} className="space-y-1">
                <div className="font-editorial text-sm text-[#F5F2EB]">{t.name}</div>
                {t.roster.map((p) => (
                  <Link
                    key={p.playerProfileId}
                    to={`/players/${p.playerProfileId}`}
                    className="block text-xs text-[#D6CFC2] hover:text-[#D97706] py-0.5"
                  >
                    &bull; {p.displayName}
                  </Link>
                ))}
              </div>
            ))}
          </aside>

          {/* CENTER COLUMN: Live Scoreboard + Persistent Clocks + Sport Scoring Pad */}
          <section className="lg:col-span-5 rdr-panel rdr-border-crimson rounded-lg p-5 space-y-5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-editorial text-base text-[#D97706]">
                {activeMatch.sport.name} &bull; {activeMatch.match.roundLabel}
              </span>
              <span className="font-mono tabular-score flex items-center gap-1.5 text-sm font-bold text-[#F5F2EB]">
                <Clock className={`w-3.5 h-3.5 ${activeMatch.derived.clock.running ? "text-[#10B981]" : "text-[#D97706]"}`} />
                {clockDisplay}
              </span>
            </div>

            <div className="grid grid-cols-3 items-center text-center bg-[#0D0D0F] p-4 rounded border border-white/10">
              <div>
                <div className="font-editorial text-3xl text-[#F5F2EB]">{activeMatch.teamA.shortCode}</div>
                <div className="font-mono tabular-score text-xl text-[#F59E0B] mt-1">
                  {activeMatch.derived.teamAScoreLabel}
                </div>
              </div>
              <div className="text-xs text-[#8B8680] space-y-1">
                <div className="font-bold text-[#F5F2EB] uppercase">{activeMatch.match.status}</div>
                <div>{activeMatch.derived.periodLabel}</div>
              </div>
              <div>
                <div className="font-editorial text-3xl text-[#F5F2EB]">{activeMatch.teamB.shortCode}</div>
                <div className="font-mono tabular-score text-xl text-[#F59E0B] mt-1">
                  {activeMatch.derived.teamBScoreLabel}
                </div>
              </div>
            </div>

            {/* Single-Row Horizontally Scrollable Cricket Strip Grouped by Over */}
            {activeMatch.sport.slug === "cricket" &&
              Array.isArray(activeMatch.derived.detail.oversGroups) &&
              (activeMatch.derived.detail.oversGroups as Array<{ overNumber: number; balls: string[] }>).length > 0 && (
                <div className="flex items-center gap-2 overflow-x-auto whitespace-nowrap pb-1">
                  {(activeMatch.derived.detail.oversGroups as Array<{ overNumber: number; balls: string[] }>)
                    .slice()
                    .reverse()
                    .map((ov, ovIdx) => (
                      <div
                        key={ov.overNumber}
                        className={`inline-flex items-center gap-1 px-2 py-1 rounded border shrink-0 ${
                          ovIdx === 0
                            ? "bg-[#161618] border-[#D97706]/50"
                            : "bg-[#0D0D0F] border-white/10 opacity-75"
                        }`}
                      >
                        <span className="font-mono text-[10px] font-bold text-[#D97706] mr-0.5">
                          OV {ov.overNumber}
                        </span>
                        {ov.balls.map((b, i) => (
                          <span
                            key={i}
                            className={`px-1.5 py-0.5 rounded font-mono tabular-score text-[11px] border ${
                              b === "W"
                                ? "bg-[#DC2626] border-[#DC2626] text-white font-bold"
                                : b === "4" || b === "6"
                                ? "bg-[#D97706]/30 border-[#D97706] text-[#F59E0B] font-bold"
                                : "bg-[#111113] border-white/15"
                            }`}
                          >
                            {b}
                          </span>
                        ))}
                      </div>
                    ))}
                </div>
              )}

            {/* Authorized Scorer Controls ONLY */}
            {canActuallyScore ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-white/10">
                  <div className="flex flex-wrap gap-2">
                    {activeMatch.match.status === "UPCOMING" && (
                      <button
                        disabled={busy}
                        onClick={() => handleTransition("LIVE")}
                        className="px-3 py-1.5 rounded bg-[#10B981] text-[#08080A] text-xs font-bold uppercase"
                      >
                        Go Live
                      </button>
                    )}
                    {activeMatch.match.status === "LIVE" && (
                      <>
                        <button
                          disabled={busy}
                          onClick={() =>
                            sendClockAction(activeMatch.derived.clock.running ? "PAUSE" : "START")
                          }
                          className="px-2.5 py-1.5 rounded bg-[#161618] border border-white/15 hover:border-[#10B981]/60 text-xs flex items-center gap-1"
                        >
                          {activeMatch.derived.clock.running ? (
                            <>
                              <Pause className="w-3.5 h-3.5 text-[#D97706]" /> Pause Clock
                            </>
                          ) : (
                            <>
                              <Play className="w-3.5 h-3.5 text-[#10B981]" /> Start Clock
                            </>
                          )}
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => sendClockAction("RESET")}
                          title="Reset Clock"
                          className="px-2.5 py-1.5 rounded bg-[#161618] border border-white/15 text-xs flex items-center gap-1 text-[#8B8680] hover:text-[#F5F2EB]"
                        >
                          <RotateCw className="w-3 h-3" /> Reset
                        </button>
                        <button
                          disabled={busy}
                          onClick={() => handleTransition("COMPLETED")}
                          className="px-3 py-1.5 rounded bg-[#D97706] text-[#08080A] text-xs font-bold uppercase"
                        >
                          End Match
                        </button>
                      </>
                    )}
                  </div>
                  {activeMatch.match.status === "LIVE" && (
                    <button
                      disabled={busy}
                      onClick={handleUndo}
                      className="px-2.5 py-1.5 rounded bg-[#161618] border border-[#DC2626]/50 text-[#DC2626] text-xs font-semibold flex items-center gap-1"
                    >
                      <RotateCcw className="w-3.5 h-3.5" /> Undo Last
                    </button>
                  )}
                </div>

                {renderSportPad()}
              </div>
            ) : null}

            {/* Mobile Drawer Toggles (<= 900px) */}
            <div className="lg:hidden grid grid-cols-2 gap-2 pt-2 border-t border-white/10">
              <button
                type="button"
                onClick={() => setMobileDrawer((d) => (d === "ROSTERS" ? "NONE" : "ROSTERS"))}
                className="py-2 rounded bg-[#161618] border border-white/15 text-xs font-semibold flex items-center justify-center gap-1"
              >
                <Users className="w-3.5 h-3.5" /> Rosters
              </button>
              <button
                type="button"
                onClick={() => setMobileDrawer((d) => (d === "TIMELINE" ? "NONE" : "TIMELINE"))}
                className="py-2 rounded bg-[#161618] border border-white/15 text-xs font-semibold"
              >
                Timeline ({timelineItems.filter((e) => !e.voided).length})
              </button>
            </div>
          </section>

          {/* RIGHT COLUMN (Desktop) or Mobile Drawer: Readable Timeline */}
          <aside
            className={`${
              mobileDrawer === "TIMELINE" ? "block" : "hidden lg:block"
            } lg:col-span-4 rdr-panel rounded-lg p-4 space-y-3 min-w-0`}
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-2">
              <h2 className="font-editorial text-xl text-[#F5F2EB]">
                Live Event Timeline
              </h2>
              <span className="font-mono text-[10px] text-[#8B8680]">
                {timelineItems.filter((i) => !i.voided).length} EVENTS
              </span>
            </div>
            {renderTimelineRows()}
          </aside>

          {/* Mobile Rosters Drawer */}
          {mobileDrawer === "ROSTERS" && (
            <div className="lg:hidden rdr-panel rounded-lg p-4 space-y-3">
              <h3 className="font-editorial text-xl text-[#D97706]">Team Rosters</h3>
              {[activeMatch.teamA, activeMatch.teamB].map((t) => (
                <div key={t.id} className="space-y-1">
                  <div className="text-xs font-bold">{t.name}</div>
                  {t.roster.map((p) => (
                    <div key={p.playerProfileId} className="text-xs text-[#D6CFC2]">
                      &bull; {p.displayName}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Optional Raw Event Inspect Modal */}
      {inspectItem && (
        <div className="fixed inset-0 z-[85] bg-black/80 flex items-center justify-center p-4">
          <div className="rdr-panel rdr-border-crimson rounded-lg max-w-md w-full p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-white/10 pb-2">
              <h3 className="font-editorial text-xl text-[#F5F2EB]">
                Inspect Event #{inspectItem.seq}
              </h3>
              <button
                type="button"
                onClick={() => setInspectItem(null)}
                className="text-[#8B8680] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="text-xs text-[#D6CFC2]">{inspectItem.headline}</div>
            <pre className="bg-[#0D0D0F] border border-white/10 rounded p-3 text-[11px] font-mono text-[#F59E0B] overflow-x-auto">
              {JSON.stringify(inspectItem.rawEvent, null, 2)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
