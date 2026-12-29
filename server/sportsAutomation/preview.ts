import { example, time } from "./demo";
import { setTimeout as sleep } from "node:timers/promises";
import { worker, interval } from "./worker";
import { footballData, leagues } from "./footballData";
import { snapshot, reward } from "./engine";
import { readFileSync } from "node:fs";
import { z } from "zod";

// No .env loader, application database or live reward mode.
async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--demo") {
    const { initial, fixtures, settings } = example();
    const tick = worker(
      initial,
      async l => fixtures.filter(f => f.competition.code === l),
      settings
    );
    for (const delta of [0, 15, 30, 45]) {
      const { now, actions, state } = await tick(new Date(time(delta)));
      console.log(
        JSON.stringify({
          mode: "simulation",
          now,
          counts: actions.reduce<Record<string, number>>((a, d) => {
            a[d.action] = (a[d.action] ?? 0) + 1;
            return a;
          }, {}),
          matches: state.matches.length,
          grants: state.grants.length,
          points: state.grants.filter(g => g.reward.kind === "points").length,
          coupons: state.grants.filter(g => g.reward.kind === "coupon").length,
        })
      );
    }
    return;
  }
  const piped = args[0] === "--simulate-pipe";
  const persistent = piped || args[0] === "--simulate";
  const watching = args[0] === "--watch" || persistent;
  if (
    (!watching && (args[0] !== "--preview" || args.length !== 2)) ||
    (watching &&
      (args.length !== (persistent ? 4 : 3) ||
        !/^([1-9]|[1-8][0-9]|9[0-6])$/.test(args[2]))) ||
    !/^20\d\d$/.test(args[1])
  )
    throw new Error("Invalid preview arguments");
  let raw = readFileSync(0, "utf8");
  let token = process.env.FOOTBALL_DATA_TOKEN ?? "";
  if (piped) {
    const nl = raw.indexOf("\n");
    if (nl < 1) throw Error("Missing credential input");
    token = raw.slice(0, nl).trim();
    raw = raw.slice(nl + 1);
  }
  if (!token || raw.includes(token)) throw Error("Invalid simulation input");
  const input = z
    .object({
      initial: snapshot,
      newRewards: z.partialRecord(z.enum(leagues), reward).default({}),
      newCosts: z
        .partialRecord(
          z.enum(leagues),
          z.string().regex(/^\d{1,8}(?:\.\d{1,2})?$/)
        )
        .default({}),
    })
    .strict()
    .parse(JSON.parse(raw));
  for (const code of leagues)
    if (input.newRewards[code] && input.newCosts[code] === undefined)
      throw Error("Missing cost");
  const season = Number(args[1]);
  const read = footballData(token);
  const settings = {
    season,
    newRewards: input.newRewards,
    newCosts: input.newCosts,
  };
  const local = persistent ? await import("./automation") : undefined;
  const db = local?.openSandbox(args[3]);
  try {
    const tick =
      local && db
        ? local.automation(db, input.initial, read, settings)
        : worker(input.initial, read, settings);
    const limit = watching ? Number(args[2]) : 1;
    for (let i = 0; i < limit; i++) {
      if (i > 0) await sleep(interval);
      const run = await tick();
      const { mode, now, errors, catalog, actions, attribution, state } = run;
      const grants = state.grants;
      const output = JSON.stringify({
        mode,
        now,
        attribution,
        errors,
        catalog,
        actions,
        eligibleMatchIds: "active" in run ? run.active : undefined,
        simulatedTotals: {
          points: grants.filter(g => g.reward.kind === "points").length,
          coupons: grants.filter(g => g.reward.kind === "coupon").length,
        },
      });
      if (output.includes(token)) throw Error("Unsafe simulation output");
      console.log(output);
      if (errors.length) process.exitCode = 2;
    }
  } finally {
    db?.close();
  }
}
main(process.argv.slice(2)).catch(() => {
  console.error(
    "Sports preview failed. Check arguments, feed, snapshot and access."
  );
  process.exitCode = 1;
});
