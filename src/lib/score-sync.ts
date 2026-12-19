import { LeagueType, Sport } from "@/generated/prisma/client";
import { currentSeasonYear } from "@/lib/constants";
import { syncGamesForLeagueType, syncGamesForLeagueTypeWeek } from "@/lib/espn/sync";
import { getCurrentWeekFromGames, sportForLeague } from "@/lib/games";
import { prisma } from "@/lib/prisma";
import { finalizeWeeklyResults } from "@/lib/weekly-results";

/** Keep refreshing a finished game for a day so a later run still catches the final. */
const RECENT_MS = 24 * 60 * 60 * 1000;
const STARTING_SOON_MS = 20 * 60 * 1000;

type LeagueRow = {
  id: string;
  name: string;
  leagueType: LeagueType;
};

type StoredGame = {
  week: number;
  kickoff: Date;
  status: string;
};

export type ScoreSyncSportResult = {
  sport: Sport;
  weeks: number[];
  gamesSynced: number;
  finalized: number;
  skipped?: string;
  error?: string;
};

export type ScoreSyncResult = {
  season: number;
  leagues: number;
  sports: ScoreSyncSportResult[];
};

function weekNeedsScoreSync(games: StoredGame[], now: Date) {
  if (games.length === 0) return false;

  return games.some((game) => {
    const kickoff = game.kickoff.getTime();
    if (kickoff > now.getTime() + STARTING_SOON_MS) return false;
    if (!game.status.includes("final")) return true;
    return now.getTime() - kickoff < RECENT_MS;
  });
}

function bucketsFor(leagues: LeagueRow[]) {
  const buckets = new Map<Sport, { leagueType: LeagueType; leagues: LeagueRow[] }>();

  for (const league of leagues) {
    const sport = sportForLeague(league.leagueType);
    const bucket = buckets.get(sport);
    if (bucket) {
      bucket.leagues.push(league);
    } else {
      buckets.set(sport, { leagueType: league.leagueType, leagues: [league] });
    }
  }

  return buckets;
}

async function finalizeWeeks(leagues: LeagueRow[], weeks: number[], season: number) {
  let finalized = 0;

  for (const league of leagues) {
    for (const week of weeks) {
      if (await finalizeWeeklyResults(league.id, week, season)) finalized++;
    }
  }

  return finalized;
}

async function syncSport(args: {
  sport: Sport;
  leagueType: LeagueType;
  leagues: LeagueRow[];
  season: number;
  now: Date;
}): Promise<ScoreSyncSportResult> {
  const { sport, leagueType, leagues, season, now } = args;
  const games = await prisma.game.findMany({
    where: { sport, season },
    select: { week: true, kickoff: true, status: true },
  });

  if (games.length === 0) {
    const gamesSynced = await syncGamesForLeagueType(leagueType, season);
    const loaded = await prisma.game.findMany({
      where: { sport, season },
      select: { week: true, kickoff: true },
    });
    const week = getCurrentWeekFromGames(loaded);
    const finalized = await finalizeWeeks(leagues, [week], season);
    return { sport, weeks: [week], gamesSynced, finalized };
  }

  const currentWeek = getCurrentWeekFromGames(games);
  const weeks = [currentWeek - 1, currentWeek].filter((week) => week >= 1);
  const weeksToFetch = weeks.filter((week) =>
    weekNeedsScoreSync(
      games.filter((game) => game.week === week),
      now
    )
  );

  let gamesSynced = 0;
  for (const week of weeksToFetch) {
    gamesSynced += await syncGamesForLeagueTypeWeek(leagueType, season, week);
  }

  const finalized = await finalizeWeeks(leagues, weeks, season);

  return {
    sport,
    weeks: weeksToFetch,
    gamesSynced,
    finalized,
    skipped: weeksToFetch.length === 0 ? "no live or recent games" : undefined,
  };
}

/**
 * Pulls ESPN scores for every sport that has a league this season, then
 * records weekly results once the picked games are final. Quiet hours skip
 * ESPN and only try to finalize weeks that are already complete.
 */
export async function syncActiveLeagueScores(now = new Date()): Promise<ScoreSyncResult> {
  const season = currentSeasonYear();

  await prisma.league.updateMany({
    where: { season: { not: season } },
    data: { season },
  });

  const leagues = await prisma.league.findMany({
    where: { season },
    select: { id: true, name: true, leagueType: true },
    orderBy: { name: "asc" },
  });

  const sports: ScoreSyncSportResult[] = [];

  for (const [sport, bucket] of bucketsFor(leagues)) {
    try {
      sports.push(
        await syncSport({
          sport,
          leagueType: bucket.leagueType,
          leagues: bucket.leagues,
          season,
          now,
        })
      );
    } catch (error) {
      console.error(`Score sync failed for ${sport}:`, error);
      sports.push({
        sport,
        weeks: [],
        gamesSynced: 0,
        finalized: 0,
        error: error instanceof Error ? error.message : "Score sync failed",
      });
    }
  }

  return { season, leagues: leagues.length, sports };
}
