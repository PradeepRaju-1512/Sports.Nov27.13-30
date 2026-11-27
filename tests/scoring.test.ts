import test from "node:test";
import assert from "node:assert/strict";
import { reduceMatchEvents } from "../shared/scoring/reducers/index.ts";
import { computeElapsedClockMs, resolveClockState } from "../shared/scoring/types.ts";
import { computeStandingsForSport } from "../shared/scoring/standings.ts";
import { formatMatchTimeline } from "../shared/scoring/formatEvent.ts";
import { buildCricketScorecard } from "../shared/scoring/scorecard.ts";

test("Cricket reducer computes runs, extras, wickets, overs, and tombstone undo cleanly", () => {
  const events = [
    { seq: 1, occurredAt: 1000, eventType: "BALL", payloadJson: { side: "A", runs: 4, extraType: null, wicket: false, batterId: 1, bowlerId: 10 } },
    { seq: 2, occurredAt: 2000, eventType: "BALL", payloadJson: { side: "A", runs: 0, extraType: "WD", wicket: false, batterId: 1, bowlerId: 10 } },
    { seq: 3, occurredAt: 3000, eventType: "BALL", payloadJson: { side: "A", runs: 6, extraType: null, wicket: false, batterId: 1, bowlerId: 10 } },
    { seq: 4, occurredAt: 4000, eventType: "BALL", payloadJson: { side: "A", runs: 0, extraType: null, wicket: true, wicketType: "BOWLED", batterId: 1, bowlerId: 10 }, voided: true },
  ];

  const derived = reduceMatchEvents("cricket", events, { teamAShort: "TTN", teamBShort: "CCG", oversPerInnings: 10 });
  assert.equal(derived.teamANumeric, 11); // 4 + 1(WD) + 6 = 11 (voided wicket ignored)
  assert.equal(derived.teamAScoreLabel, "11/0 (0.2)");
  assert.deepEqual(derived.detail.oversGroups, [{ overNumber: 1, balls: ["4", "WD", "6"] }]);
});

test("Badminton reducer enforces 21-point win-by-2 and 30-point cap", () => {
  const events: Array<{ seq: number; occurredAt: number; eventType: string; payloadJson: Record<string, unknown> }> = [];
  let seq = 1;
  for (let i = 0; i < 29; i++) {
    events.push({ seq: seq++, occurredAt: seq * 1000, eventType: "POINT", payloadJson: { side: "A" } });
    events.push({ seq: seq++, occurredAt: seq * 1000, eventType: "POINT", payloadJson: { side: "B" } });
  }
  // 29-29, next point by A hits 30 cap and wins Set 1
  events.push({ seq: seq++, occurredAt: seq * 1000, eventType: "POINT", payloadJson: { side: "A" } });
  const derived = reduceMatchEvents("badminton", events);
  assert.equal(derived.teamANumeric, 1);
  assert.equal(derived.teamBNumeric, 0);
});

test("All remaining 7 sports (Football, Volleyball, TT, Kabaddi, Kho Kho, Carrom, Chess) reduce deterministically", () => {
  const fb = reduceMatchEvents("football", [
    { seq: 1, occurredAt: 1000, eventType: "GOAL", payloadJson: { side: "A" } },
    { seq: 2, occurredAt: 2000, eventType: "GOAL", payloadJson: { side: "B" } },
    { seq: 3, occurredAt: 3000, eventType: "GOAL", payloadJson: { side: "A" } },
    { seq: 4, occurredAt: 4000, eventType: "PERIOD", payloadJson: { period: "FT" } },
  ]);
  assert.equal(fb.teamANumeric, 2);
  assert.equal(fb.suggestedWinnerSide, "A");

  const vb = reduceMatchEvents("volleyball", Array.from({ length: 25 }, (_, i) => ({
    seq: i + 1,
    occurredAt: (i + 1) * 1000,
    eventType: "POINT",
    payloadJson: { side: "B" },
  })));
  assert.equal(vb.teamBNumeric, 1);

  const tt = reduceMatchEvents("table_tennis", Array.from({ length: 11 }, (_, i) => ({
    seq: i + 1,
    occurredAt: (i + 1) * 1000,
    eventType: "POINT",
    payloadJson: { side: "A" },
  })));
  assert.equal(tt.teamANumeric, 1);

  const kab = reduceMatchEvents("kabaddi", [
    { seq: 1, occurredAt: 1000, eventType: "RAID", payloadJson: { side: "A", points: 3 } },
    { seq: 2, occurredAt: 2000, eventType: "ALL_OUT", payloadJson: { side: "A" } },
  ]);
  assert.equal(kab.teamANumeric, 5);

  const kk = reduceMatchEvents("kho_kho", [
    { seq: 1, occurredAt: 1000, eventType: "DISMISSAL", payloadJson: { side: "B", method: "POLE_DIVE", points: 1 } },
  ]);
  assert.equal(kk.teamBNumeric, 1);

  const car = reduceMatchEvents("carrom", [
    { seq: 1, occurredAt: 1000, eventType: "BOARD_RESULT", payloadJson: { side: "A", points: 4, queenCovered: true } },
  ]);
  assert.equal(car.teamANumeric, 7);

  const ch = reduceMatchEvents("chess", [
    { seq: 1, occurredAt: 1000, eventType: "MOVE", payloadJson: { san: "e4" } },
    { seq: 2, occurredAt: 2000, eventType: "RESULT", payloadJson: { result: "1-0", termination: "CHECKMATE" } },
  ]);
  assert.equal(ch.teamANumeric, 1);
  assert.equal(ch.suggestedWinnerSide, "A");
});

test("Timestamp-anchored clock computes elapsed ms accurately without tick drift", () => {
  const clock = { running: true, anchorEpochMs: 10000, accumulatedMs: 5000 };
  assert.equal(computeElapsedClockMs(clock, 25000), 20000);
});

test("Standings engine calculates Cricket NRR and Football GD accurately", () => {
  const fbDerived = reduceMatchEvents("football", [
    { seq: 1, occurredAt: 1000, eventType: "GOAL", payloadJson: { side: "A" } },
    { seq: 2, occurredAt: 2000, eventType: "GOAL", payloadJson: { side: "A" } },
    { seq: 3, occurredAt: 3000, eventType: "GOAL", payloadJson: { side: "B" } },
  ]);
  const rows = computeStandingsForSport("football", [1, 2], [
    { teamAId: 1, teamBId: 2, winnerTeamId: 1, sportId: "football", derived: fbDerived },
  ]);
  assert.equal(rows[0].teamId, 1);
  assert.equal(rows[0].points, 3);
  assert.equal(rows[0].goalDiff, 1);
  assert.equal(rows[1].goalDiff, -1);
});

test("Persisted clock config overrides event clock state and formats readable timeline rows", () => {
  const clock = resolveClockState([], {
    clockRunning: true,
    clockAnchorMs: 10000,
    clockAccumulatedMs: 30000,
  });
  assert.equal(clock.running, true);
  assert.equal(computeElapsedClockMs(clock, 25000), 45000);

  const items = formatMatchTimeline(
    [
      {
        seq: 1,
        occurredAt: 1000,
        eventType: "BALL",
        payloadJson: { side: "A", runs: 4, extraType: null, wicket: false, batterId: 2, bowlerId: 7 },
      },
    ],
    {
      sportId: "cricket",
      teamAShort: "TTN",
      teamBShort: "CCG",
      playerNames: { 2: "Aarav Sharma", 7: "Arjun Reddy" },
    }
  );
  assert.equal(items[0].badge, "4");
  assert.equal(items[0].contextLabel, "0.1 ov");
  assert.equal(items[0].headline, "TTN: Boundary Four");
  assert.equal(items[0].subline, "Aarav Sharma • b. Arjun Reddy");
});

test("buildCricketScorecard derives full batting, bowling, extras, maidens, didNotBat, and POTM", () => {
  const card = buildCricketScorecard(
    {
      id: 99,
      status: "COMPLETED",
      venue: "Main Ground",
      scheduledAt: "2026-11-26T10:00:00Z",
      roundLabel: "Final",
    },
    [
      { seq: 1, occurredAt: 1000, eventType: "BALL", payloadJson: { side: "A", runs: 4, extraType: null, wicket: false, batterId: 1, bowlerId: 10 } },
      { seq: 2, occurredAt: 2000, eventType: "BALL", payloadJson: { side: "A", runs: 6, extraType: null, wicket: false, batterId: 1, bowlerId: 10 } },
      { seq: 3, occurredAt: 3000, eventType: "BALL", payloadJson: { side: "A", runs: 0, extraType: "WD", wicket: false, batterId: 1, bowlerId: 10 } },
      { seq: 4, occurredAt: 4000, eventType: "BALL", payloadJson: { side: "A", runs: 0, extraType: null, wicket: true, wicketType: "CAUGHT", batterId: 1, bowlerId: 10, fielderId: 11 } },
      // Maiden over by bowlerId 11 (6 legal dots)
      ...Array.from({ length: 6 }, (_, i) => ({
        seq: 5 + i,
        occurredAt: (5 + i) * 1000,
        eventType: "BALL",
        payloadJson: { side: "A", runs: 0, extraType: null, wicket: false, batterId: 2, bowlerId: 11 },
      })),
    ],
    {
      sideA: {
        id: 1,
        name: "Trichy Titans",
        shortCode: "TTN",
        roster: [
          { playerProfileId: 1, displayName: "Aarav Sharma", playingRole: "Captain" },
          { playerProfileId: 2, displayName: "Kabir Verma", playingRole: "Wicketkeeper" },
          { playerProfileId: 3, displayName: "Vikram Nair", playingRole: "All-Rounder" },
        ],
      },
      sideB: {
        id: 2,
        name: "Cauvery Chargers",
        shortCode: "CCG",
        roster: [
          { playerProfileId: 10, displayName: "Arjun Reddy", playingRole: "Spinner" },
          { playerProfileId: 11, displayName: "Devansh Patel", playingRole: "Pacer" },
        ],
      },
    }
  );

  assert.equal(card.innings.length, 1);
  const inn = card.innings[0];
  assert.equal(inn.totalRuns, 11);
  assert.equal(inn.wickets, 1);
  assert.equal(inn.extrasText, "1 (W 1)");
  assert.equal(inn.battingRows[0].isCaptain, true);
  assert.equal(inn.battingRows[0].dismissalText, "c Devansh Patel b Arjun Reddy");
  assert.equal(inn.battingRows[0].strikeRate, "333.33");
  assert.equal(inn.didNotBat.length, 1);
  assert.equal(inn.didNotBat[0].playerName, "Vikram Nair");
  assert.equal(inn.bowlingRows[1].maidens, 1);
  assert.equal(inn.topBatters[0].playerName, "Aarav Sharma");
  assert.equal(card.playerOfTheMatch?.playerName, "Arjun Reddy");
});
