import type { NextRequest } from "next/server";
import { syncActiveLeagueScores } from "@/lib/score-sync";

export const maxDuration = 60;

function isAuthorized(request: NextRequest) {
  const secret = process.env.CRON_SECRET;

  if (!secret) {
    // Lets the endpoint be exercised locally; production always needs the secret.
    if (process.env.NODE_ENV !== "production") return true;
    console.error("CRON_SECRET is not set; refusing to fetch scores");
    return false;
  }

  return request.headers.get("authorization") === `Bearer ${secret}`;
}

/**
 * Score sync for every league. Scheduled hourly through the US game window
 * in vercel.json (Hobby cron jobs can only run once per day, so each hour
 * is its own entry). The job skips ESPN when nothing is live or recently
 * finished.
 */
export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const result = await syncActiveLeagueScores();
  const gamesSynced = result.sports.reduce((sum, sport) => sum + sport.gamesSynced, 0);
  const finalized = result.sports.reduce((sum, sport) => sum + sport.finalized, 0);
  console.log(
    `Score sync: ${gamesSynced} game update(s), ${finalized} weekly result(s) across ${result.leagues} league(s)`
  );

  return Response.json({ ran: true, ...result });
}
