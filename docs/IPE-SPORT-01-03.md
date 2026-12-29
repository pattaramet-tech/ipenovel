# IPE-SPORT-01–03 R2 · Local review

Use Node 24 with the locked dependencies. This isolated simulation has no application DB handle, real reward sink, HTTP route or server scheduler. The only live network operation is a GET to Football-Data.org. There is no production mode.

## Local checks

```sh
node --import tsx server/sportsAutomation/preview.ts --demo
pnpm exec vitest run --maxWorkers=1 --minWorkers=1 --no-file-parallelism server/sportsAutomation
pnpm check
```

Run the integration spec via the project's verified disposable ipenovel_test harness. It projects a SQL fixture into a fresh SQLite simulation, runs across worker restarts, checks the match, vote and reward tables are unchanged and rolls back the fixture.

## Bounded polling

- --demo runs offline. --preview YYYY and --watch YYYY N run an in-memory simulation with FOOTBALL_DATA_TOKEN provided by a trusted parent process. Do not supply credentials as arguments or load application configuration.
- --simulate-pipe YYYY N PROFILE is the recommended private launcher interface. Pipe the provider credential as the first line through anonymous process stdin. Follow with an anonymous JSON seed. Never type the credential in a shell or print the input. --simulate YYYY N PROFILE accepts the same JSON with the credential injected by the parent via FOOTBALL_DATA_TOKEN. Poll 1–96 times, 15 minutes apart, then exit. An upstream failure sets exit 2. Invalid inputs or checkpoint errors set exit 1.
- The local file lives in the user's home under .ipenovel-sport-sim/sim-PROFILE.sqlite. Start from a clean anonymous seed. Pass the same seed and rules on restart. For a changed scenario use a separate profile. Never upload the database or use customer identifiers. Use a single profile per running worker and API key.
- JSON input example for catalog inspection only

```json
{"initial":{"teams":[],"matches":[],"votes":[]},"newRewards":{},"newCosts":{}}
```

Use project(catalog, reviewed) for existing data. Active competition memberships and explicit team IDs authorize a mapping. EPL maps to PL, LL to PD and UCL to CL. SA, BL1 and FL1 use their provider codes. Catalog proposals never create or activate real clubs. Unmapped or ambiguous identities are held. Supply newRewards and newCosts per league. Missing rewards block creation. Omitted costs default to zero in simulations. Existing costs, deadlines and reward policies take precedence.

## Rules and recovery

- Each tick requests six season feeds in series. The shared client caps requests at ten per rolling minute. It honors HTTP 429, rejects redirects and suppresses raw body and transport errors. Provider attribution is “Football data provided by the Football-Data.org API”.
- Only TIMED games with known participants are eligible for creation. Consider the next two stage and matchday groups beyond exact manual coverage. Already managed groups consume a slot on every poll. Open within seven days and stop 30 minutes before kickoff. Only unvoted managed fixtures with an unexpired window may be moved. Existing manual kickoff differences require review. Inspect hold decisions by match and external ID. A later corrected score on a settled match is flagged without reissuing awards.
- The eligibleMatchIds list describes the current simulation tick only. Never infer voting permission from an open label. Missing feeds, holds, deadlines and non-TIMED fixtures block simulated voting. No participant or match data goes to the provider.
- The persistent runner records the first FINISHED observation during exact linking. In-memory legacy demos use a separate linking tick. Require two consistent observations 15–45 minutes apart with matching IDs, score, duration, cost, reward policy, deadline and ballots. Use regulation time for 1X2. Extra time or penalties require explicit regulation scores for CL. Missing data resets confirmation.
- The checkpoint reserves a revision before network I/O. Interrupted polls invalidate observations. Each commit atomically stores the state, audit, simulated results and simulated grants. Uniqueness applies to fixture, match, vote and match plus voter. If a poll fails, wait one interval and resume with the same input. No auto-refunds or retroactive corrections.
- Local evidence uses anonymized prediction counts expanded to synthetic voters. It cannot establish actual user eligibility or authorize payment. Revalidate IDs, existing awards, membership, costs and budgets against a fresh source before staging. Integration of a live scheduler, application storage, UI and the transaction writer requires separate review and authorization.
