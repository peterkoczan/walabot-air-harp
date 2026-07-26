# solar-charge-relay

A **sunshine-prediction integration and aggregation engine, proposed for
handover to [Enode](https://developers.enode.com)**: it merges multiple
irradiance/PV forecast sources into a single calibrated
**expected-PV-output signal per location** that a prediction engine can use
to optimise power output — adjusting EV charging and other consumption — at
specific sites. The signal is served over HTTP (`/forecast`,
`/forecast/adhoc`) and as a plain TypeScript library; a complete **reference
execution loop** (solar-surplus charge optimizer + Enode sandbox executor
with hard safety rails) proves the signal closes the loop end-to-end.
Built without access to Enode's internals — every internal touchpoint is an
explicit swap-out interface. **Start with
[docs/HANDOVER.md](docs/HANDOVER.md)** for the integration patterns.

Runs in Docker on a small Linux host. No cloud dependencies.

```
forecast providers ──▶ ensemble ─┬─▶ /forecast API   ◀── prediction engines
 open-meteo (N models)   weighted │    (per site or ad-hoc location)
 forecast.solar          mean +   │
 solcast (optional)      spread   └─▶ optimizer ──▶ executor ──▶ Enode API
                                       solar-surplus   plan | schedule |    (reference
                                       greedy + price  direct | simulate    adapter,
                                       top-up          (DRY_RUN default)    sandbox)
```

> ⚠️ **Before first real use** read [docs/DECISIONS.md](docs/DECISIONS.md) and
> run the verification checklist there — the build environment could not reach
> the provider/Enode docs, so a handful of externally-derived facts (azimuth
> conventions, the Enode Schedule payload shape) are documented-but-unverified
> and each has a ready-made verification script.

## Stack

TypeScript on Node.js 22 (ESM) · Fastify · pino · better-sqlite3 · zod ·
vitest + msw · openapi-typescript · Docker Compose.

## Quickstart

```bash
git clone <this repo> && cd solar-charge-relay
npm ci
cp .env.example .env            # fill in Enode sandbox credentials (see below)
cp sites.example.yaml sites.yaml # adjust coordinates, panel and EV settings
npm run build
node dist/cli.js plan --site home
```

`plan` prints a human-readable table — slot, source of energy, kW, cumulative
kWh, confidence:

```
Charge plan for site "home"
  need: 15 kWh (SoC 50% → 80%)
  ready by: 07-22 07:00 Europe/Amsterdam — deadline met
  slot (local)       source  kW    cum kWh  conf
  -----------------  ------  ----  -------  ----
  07-21 10:00–14:00  solar   3.70  14.80    85%
  07-21 14:00–14:15  solar   1.40  15.15    85%
```

### Enode sandbox credentials

1. Create self-service sandbox credentials at
   <https://developers.enode.com/dashboard> (production requires a sales
   agreement and is out of scope).
2. Put `ENODE_CLIENT_ID` / `ENODE_CLIENT_SECRET` in `.env`
   (`ENODE_ENVIRONMENT=sandbox`).
3. Pin the API version: check the current `Enode-Version` in the dashboard and
   set `ENODE_API_VERSION`.
4. Link a **mock vendor vehicle**: `npm run smoke:sandbox` prints a Link UI
   URL, waits for you to complete the flow, then exercises the whole loop
   (vehicles → dry-run plan → Schedule create/status/delete) and prints a
   PASS/FAIL table.

### Docker

```bash
docker compose up -d
curl localhost:3000/healthz     # {"status":"ok"}
curl localhost:3000/status      # sites, plans, provider health, device flags
```

The compose file mounts `./data` (SQLite) and `./sites.yaml` (read-only) and
reads `.env`.

## Configuration

Environment (`.env.example` documents every variable):

| Variable | Default | Meaning |
|---|---|---|
| `EXECUTION_MODE` | `plan` | `plan` \| `schedule` \| `direct` \| `simulate` |
| `DRY_RUN` | **`true`** | Safety rail: every Enode mutation is logged + persisted, **not sent**, until you explicitly set `false` |
| `ENODE_ENVIRONMENT` | `sandbox` | derives API/OAuth/Link URLs |
| `ENODE_API_VERSION` | `2024-10-01` | pinned `Enode-Version` header |
| `REPLAN_INTERVAL_MINUTES` / `RECONCILE_INTERVAL_MINUTES` | 30 / 15 | loop cadence |
| `HORIZON_HOURS` | 36 | forecast/planning horizon (15-min grid) |
| `MIN_CHARGE_KW` | 1.4 | never schedule below this power (avoids flapping) |
| `WEBHOOKS_ENABLED` | `false` | default is pure polling — no inbound ports needed |
| `PROVIDER_*`, `SOLCAST_*`, `NOWCAST_ENABLED` | see file | forecast providers on/off |

Sites (`sites.example.yaml`): coordinates, `timezone`, `tiltDeg`, `azimuth`
(compass word or degrees clockwise from north), `kwp`, `inverterAcLimitKw`,
`performanceRatio`, 24-value `baselineLoadKw`, optional 24-value
`priceProfileEurKwh`, Enode `userId`/`vehicleId` (null → discovered at
runtime), EV settings (`targetSocPct`, `minSocFloorPct`, `readyBy`,
`maxChargeKw`, `chargeEfficiency`).

### Optional panel location

If the panels are not at the site coordinates (barn roof, garage, field),
set the optional `panelLocation` — **all irradiance/PV forecasts are then
requested for the panels' location** while the household baseline, EV and
tariffs stay tied to the site:

```yaml
sites:
  - name: home
    lat: 52.2734        # household / grid connection
    lon: 5.1606
    panelLocation:      # optional — where the panels actually are
      lat: 52.2741
      lon: 5.1622
```

## Execution modes

- **`plan`** — compute, persist and print plans only. No Enode mutations.
- **`schedule`** — translate the plan into an Enode **Schedule** for the
  vehicle and keep it updated: re-plans **update** the existing schedule
  (never duplicate); an empty plan deletes it.
- **`direct`** — reconcile loop every 15 min: inside a charge slot and
  `PLUGGED_IN:STOPPED` → START; outside slots and `PLUGGED_IN:CHARGING`
  (above the SoC floor) → STOP. Every command is verified via the Enode
  Action state (PENDING → CONFIRMED/FAILED); one retry on FAILED, then the
  plan parks.
- **`simulate`** — no Enode calls at all: a synthetic vehicle (scenario file)
  and optionally a synthetic clear-sky PV curve run the whole pipeline
  offline. `node dist/cli.js simulate --scenario scenario.yaml`
  (see `scenario.example.yaml`).

## Safety rails (hard guarantees)

- `DRY_RUN=true` **by default** — mutations are logged-not-sent until you
  disable it explicitly.
- STOP is **never** issued below `minSocFloorPct` (default 30 %).
- `readyBy` is always honoured: solar shortfall tops up from the cheapest
  pre-deadline grid slots; if physically impossible the plan floods all slots
  and flags `meetsDeadline: false`.
- **"Enode Controlled Entity"** → the device is flagged, `direct` commands
  for it are permanently blocked (surfaced in `/status`), and the relay never
  fights Enode's own control.
- All mutations are idempotent (state-checked first) and rate-limited
  (≥60 s between charge commands per device; ≥15 min between charge-rate
  changes per device).

## HTTP surface

| Route | Purpose |
|---|---|
| `GET /healthz` | liveness |
| `GET /status` | mode, dryRun, per-site plan summary, provider health, device flags, parked plans |
| `GET /forecast?site=home[&horizonHours=24]` | **the aggregated expected-PV signal** for a configured site (15-min slots: kW, confidence, spread, sources) |
| `GET /forecast/adhoc?lat=..&lon=..[&tiltDeg][&azimuth][&kwp]…` | the same signal for **any location** — with `kwp` omitted it's a normalised per-kWp signal |
| `GET /plan?site=home` | latest persisted plan |
| `POST /plan {"site":"home"}` | recompute now |
| `POST /webhooks/enode` | optional (`WEBHOOKS_ENABLED=true`): signature-checked; `user:vehicle:updated` plug-in events trigger an immediate re-plan |

The two `/forecast` routes are the **prediction integration surface** — see
[docs/HANDOVER.md](docs/HANDOVER.md) for payload semantics, the library-embed
pattern, and the swap-out points for running inside Enode.

## CLI

```bash
node dist/cli.js forecast --site home [--hours 36] [--json]   # the aggregated signal only
node dist/cli.js plan --site home [--json]
node dist/cli.js run
node dist/cli.js simulate --scenario scenario.yaml [--json]
node dist/cli.js backtest --site home --days 7
```

`backtest` compares persisted provider forecasts against actual inverter
production (pulled from Enode inverter statistics during `run`) and updates
per-provider ensemble weights by inverse MAE.

## Tests

```bash
npm test                  # unit (fast, no sockets)
npm run test:integration  # msw-mocked full cycles + committed fixtures
npm run smoke:sandbox     # live sandbox smoke — auto-skips without credentials
```

Mapping to the commissioning test plan:

| # | Requirement | Where |
|---|---|---|
| 1 | GTI→kW conversion (4.59 kW check, clipping, night) | `test/unit/pv.test.ts` |
| 2 | Azimuth convention guard (due-south noon → max GTI) | `test/unit/azimuth.test.ts` |
| 3 | Ensemble agree/disagree/gaps | `test/unit/ensemble.test.ts` |
| 4–8 | Optimizer: sunny, cloudy, tight deadline, at-target, unplugged | `test/unit/optimizer.test.ts` |
| 9 | Token cache + no stampede | `test/unit/enode-auth.test.ts` |
| 10 | 429 `Retry-After: 7` honoured (fake timers) | `test/unit/enode-retry.test.ts` |
| 11 | RFC7807 "Enode Controlled Entity" → flag, block, no retry storm | `test/unit/enode-problems.test.ts` |
| 12 | Safety rails: SoC-floor STOP suppression, DRY_RUN | `test/unit/safety.test.ts` |
| 13 | Simulate full cycle, fixtures → snapshot plan | `test/integration/simulate.test.ts` |
| 14 | Schedule payload schema-valid; re-plan updates, never duplicates | `test/integration/schedule-mode.test.ts` |
| 15 | Direct reconcile: START→CONFIRMED; FAILED→1 retry→park | `test/integration/direct-mode.test.ts` |
| 16 | Live sandbox smoke with PASS/FAIL table | `scripts/smoke-sandbox.ts` |

## Verification & maintenance scripts

```bash
npm run verify:conventions   # empirically confirm provider azimuth conventions (live APIs)
npm run generate:enode-types # vendor the Enode OpenAPI 3.1 spec + generate types
```

Both exist because the build environment could not reach the live docs — see
[docs/DECISIONS.md](docs/DECISIONS.md) for exactly what is pinned vs. assumed.

## Extension points (v1 keeps them clean, not implemented)

- `ForecastProvider` (`src/providers/types.ts`) — add a source by
  implementing `fetch(site, horizonHours, ctx)` and registering it in
  `src/providers/index.ts`.
- `PriceProvider` (`src/prices/types.ts`) — v1 ships a fixed 24-hour profile;
  an ENTSO-E day-ahead implementation slots in behind the same interface.

Out of scope by design: UI, multi-tenant auth, production Enode.
