import { z } from "zod";

export const competitions = {
  PL: "Premier League",
  PD: "La Liga",
  BL1: "Bundesliga",
  SA: "Serie A",
  FL1: "Ligue 1",
  CL: "UEFA Champions League",
} as const;
export type League = keyof typeof competitions;
export const leagues = Object.keys(competitions) as League[];
export const attribution =
  "Football data provided by the Football-Data.org API";
export function leagueOf(code: string): League | undefined {
  const id = code.trim().toUpperCase();
  if (id === "EPL") return "PL";
  if (id === "LL") return "PD";
  if (id === "UCL") return "CL";
  return Object.hasOwn(competitions, id) ? (id as League) : undefined;
}

const positive = z.number().int().positive();
const team = z.object({
  id: positive.nullish(),
  name: z.string().trim().min(1).max(255).nullish(),
});
const pair = z.object({
  home: z.number().int().min(0).max(99).nullable(),
  away: z.number().int().min(0).max(99).nullable(),
});
export const fixture = z.object({
  id: positive,
  competition: z.object({
    code: z.enum(["PL", "PD", "BL1", "SA", "FL1", "CL"]),
  }),
  season: z.object({ startDate: z.iso.date() }),
  stage: z.string().trim().min(1).max(64),
  matchday: positive.nullable(),
  utcDate: z.iso.datetime(),
  status: z.string().min(1).max(40),
  homeTeam: team,
  awayTeam: team,
  score: z.object({
    duration: z.string().nullable(),
    fullTime: pair,
    regularTime: pair.nullish(),
    winner: z.string().nullish(),
  }),
});
export type Fixture = z.infer<typeof fixture>;
const responseSchema = z.object({
  matches: z.array(fixture).max(1000),
  resultSet: z.object({ count: z.number().int().nonnegative() }).optional(),
});

export function parseSeason(data: unknown, league: League, season: number) {
  const parsed = responseSchema.safeParse(data);
  if (!parsed.success) throw new Error("Malformed football feed");
  const { matches, resultSet } = parsed.data;
  if (
    (resultSet && resultSet.count !== matches.length) ||
    matches.some(
      m =>
        m.competition.code !== league ||
        Number(m.season.startDate.slice(0, 4)) !== season
    )
  )
    throw new Error("Unexpected competition, season or count");
  return matches;
}

// One shared instance per worker. No retry storms, redirects, token in URL or raw error bodies.
export function footballData(
  token: string,
  request: typeof fetch = fetch,
  clock = Date.now
) {
  const calls: number[] = [];
  let waitUntil = 0;
  if (!token.trim() || /[\r\n]/.test(token))
    throw new Error("Missing or invalid API key");
  return async (league: League, season: number): Promise<Fixture[]> => {
    if (
      !leagues.includes(league) ||
      !Number.isInteger(season) ||
      season < 2000 ||
      season > 2100
    )
      throw new Error("Invalid competition or season");
    const now = clock();
    while (calls.length && now - calls[0] >= 60000) calls.shift();
    if (now < waitUntil || calls.length >= 10) throw new Error("Rate limited");
    calls.push(now);
    let res: Response;
    try {
      res = await request(
        "https://api.football-data.org/v4/competitions/" +
          league +
          "/matches?season=" +
          season,
        {
          headers: { "X-Auth-Token": token, Accept: "application/json" },
          signal: AbortSignal.timeout(12000),
          redirect: "error",
          cache: "no-store",
        }
      );
    } catch {
      throw new Error("Football data unavailable");
    }
    if (res.status === 429) {
      const raw = res.headers.get("Retry-After");
      const seconds = Number(raw);
      waitUntil = Math.max(
        now + 60000,
        Number.isFinite(seconds)
          ? now + seconds * 1000
          : Date.parse(raw ?? "") || 0
      );
    }
    if (!res.ok) throw new Error("Football data HTTP " + res.status);
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new Error("Malformed football feed");
    }
    // Feed fields may enter the preview report. Reject reflected credentials.
    if (JSON.stringify(data).includes(token))
      throw new Error("Malformed football feed");
    return parseSeason(data, league, season);
  };
}
