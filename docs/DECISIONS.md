# DECISIONS

Build date: 2026-07-26. Positioning: this project is a **proposed
sunshine-prediction integration for handover to Enode** (see
[HANDOVER.md](HANDOVER.md)) — the aggregation engine and its `/forecast`
surface are the core asset; the Enode-API executor is a reference adapter
built against their *public* sandbox, since no access to Enode's internal
code or systems was available. This file records the externally-derived
facts the relay depends on, their verification status, and the deliberate
design decisions. **The build environment had no outbound network access to
developers.enode.com, open-meteo.com or forecast.solar** (all egress except
GitHub/npm was blocked by policy), so several facts are marked
**ASSUMED-UNVERIFIED**: they follow the documented behaviour the service was
specified against, are isolated in single modules, and each has a concrete
verification path below. Run the verification steps once on a network-open
host before pointing the relay at real hardware.

## Verification checklist (run on a network-open host)

| # | What | How | Fixes go to |
|---|------|-----|-------------|
| 1 | Open-Meteo azimuth convention | `npm run verify:conventions` | `src/config/azimuth.ts` (`toOpenMeteoAzimuth`) |
| 2 | Forecast.Solar path + azimuth convention | `npm run verify:conventions` | `src/config/azimuth.ts` (`toForecastSolarAzimuth`), `src/providers/forecastSolar.ts` |
| 3 | Enode OpenAPI spec (esp. Schedules) | `npm run generate:enode-types` | `src/enode/schedulePayload.ts`, `src/enode/client.ts` |
| 4 | Enode-Version header value | Enode dashboard / docs | `.env` `ENODE_API_VERSION` |
| 5 | Webhook signature format | Enode webhook docs | `src/server/app.ts` (`verifyWebhookSignature`) |
| 6 | End-to-end sandbox behaviour | `npm run smoke:sandbox` | — |

## Azimuth conventions

**Internal canonical convention: degrees clockwise from north**
(0 = north, 90 = east, 180 = south, 270 = west). `sites.yaml` accepts compass
words (`south`, `sw`, …) or numbers in this convention. Every provider
translation lives in `src/config/azimuth.ts` and nowhere else, pinned by
`test/unit/azimuth.test.ts` — a unit test feeds a synthetic clear-sky response
in which peak GTI is only returned for the assumed south-encoding, so a
convention flip fails the suite loudly.

| Provider | Convention used | Status |
|----------|-----------------|--------|
| Open-Meteo `azimuth` param (`global_tilted_irradiance`) | 0 = south, −90 = east, +90 = west, ±180 = north | **ASSUMED-UNVERIFIED** — Open-Meteo's convention has differed between endpoints/eras (0 = north variants exist). `npm run verify:conventions` settles it empirically: a vertical due-south plane must vastly out-collect a vertical due-north plane at midday. |
| Forecast.Solar `/estimate/{lat}/{lon}/{dec}/{az}/{kwp}` `az` segment | 0 = south, −90 = east, +90 = west, 180 = north; `dec` = tilt 0–90 | **ASSUMED-UNVERIFIED** — matches https://doc.forecast.solar's documented historical convention; same empirical check applies. |
| Solcast rooftop | none needed — tilt/azimuth/kWp live in the Solcast dashboard per resource id | n/a |

## Open-Meteo

- Endpoint: `GET {OPEN_METEO_BASE_URL}/v1/forecast` with
  `hourly=global_tilted_irradiance,shortwave_radiation,cloud_cover,temperature_2m`,
  `tilt`, `azimuth`, `models`, `timezone=UTC`.
- Two models requested by default: `best_match` and
  `knmi_harmonie_arome_netherlands`, returned as suffixed arrays
  (`global_tilted_irradiance_best_match`, …). The parser accepts both suffixed
  and plain names. **KNMI supplies only global radiation; Open-Meteo derives
  direct/diffuse via a separation model**, so KNMI-derived GTI gets
  confidence 0.8 vs 0.9 for best_match.
- Hourly radiation values are treated as **means over the preceding hour**
  (per Open-Meteo's documented radiation semantics), so samples are centred
  30 min before their timestamp before resampling to the 15-min grid.
  ASSUMED-UNVERIFIED; a wrong assumption shifts curves by ≤30 min.

## Forecast.Solar

- Public tier, no key: ~**12 requests/hour** enforced client-side with a
  continuous-refill token bucket; when the budget is spent the last good
  series is served with confidence lowered to 0.6 (never a hard failure).
  With `FORECAST_SOLAR_API_KEY` set, the key prefixes the path
  (`/{apikey}/estimate/...`).
- Watt values are used **as-is** (no performanceRatio scaling — their model
  already accounts for system losses), clipped only to the inverter AC limit.
- Response `result.watts` keys are wall-clock timestamps in the location's
  timezone; the parser uses `message.info.timezone` from the response itself
  (falling back to the site timezone). ASSUMED-UNVERIFIED.

## Solcast (optional, off by default)

`SOLCAST_ENABLED=true` + `SOLCAST_API_KEY` + per-site `solcastResourceId`.
`GET /rooftop_sites/{resourceId}/forecasts?format=json&hours=N` with
`Authorization: Bearer`; `pv_estimate` is kW per PT30M period ending at
`period_end`. **ASSUMED-UNVERIFIED** response shape.

## Enode

- Environments are isolated. Sandbox: API `https://enode-api.sandbox.enode.io`,
  OAuth token `https://oauth.sandbox.enode.io/oauth2/token`, Link UI
  `https://link.sandbox.enode.io`; production uses the same pattern with
  `production`. URLs are derived from `ENODE_ENVIRONMENT` in
  `src/config/env.ts` (overridable for tests). Sandbox vendors/vehicles are
  mocked; sandbox credentials are self-service at
  https://developers.enode.com/dashboard. Production requires a sales
  agreement — out of scope.
- Auth: OAuth2 client_credentials, HTTP basic (`client_id:client_secret`)
  against the token URL; `expires_in` ≈ 3599 s. Cached with a 60 s refresh
  margin and single-flight refresh (no stampede) — `src/enode/auth.ts`.
- **Version pinning**: `Enode-Version: {ENODE_API_VERSION}` is sent on every
  request when the variable is non-empty. `.env.example` pins `2024-10-01` as
  a placeholder — **check the current version in the Enode dashboard and pin
  it deliberately**.
- Error handling: responses are RFC 7807 problem+json.
  - `429` → `Retry-After` honoured exactly (delta-seconds or HTTP-date), then
    retried; capped retries.
  - **"Enode Controlled Entity"** (matched case-insensitively in problem
    `title`/`type`) → the device is managed by Enode Smart Charging or a
    Schedule and rejects manual commands. The relay flags the device in
    SQLite, permanently disables `direct` commands for it (visible in
    `/status`), and never retries — it must not fight Enode. Exact live
    problem `type` URI should be confirmed from the spec (checklist #3).
  - `424`/`405`/`408` vendor failures → jittered exponential backoff
    (default 3 retries, base 1 s, cap 30 s), then the plan is **parked**
    (status `parked`, surfaced in `/status`).
- Command pacing: charging START/STOP ≥ 60 s apart per device; charge-rate
  limit changes ≥ 15 min apart per device (pacer wired in the client;
  rate-limit endpoint itself not used in v1). Start/stop confirmations can
  take 20 s–5 min: every action is polled (`PENDING → CONFIRMED/FAILED/
  CANCELLED`) with a 5-min timeout; success is never assumed. A FAILED action
  gets exactly one retry, then the plan parks. A confirmation TIMEOUT parks
  without retry (avoids double commands while state is unknown).
- **Schedules payload — ASSUMED SCHEMA, the single biggest thing to verify.**
  `src/enode/schedulePayload.ts` builds
  `{ vehicleId, isEnabled, timezone, defaultPolicy: { isCharging }, rules: [{ hourMinute: { from: {hour,minute}, to: {hour,minute} }, policy: { isCharging } }] }`
  and `PUT /schedules/{id}` for updates. This is written from documented
  knowledge, mirrored by a zod schema used in integration test 14. After
  `npm run generate:enode-types` vendors the real spec, test 14 automatically
  validates against it (ajv); reconcile differences in that one file and
  record them here. `GET /vehicles/actions/{actionId}` for action polling is
  likewise assumed.
- Webhooks (`WEBHOOKS_ENABLED=false` default — pure polling needs no inbound
  ports): `user:vehicle:updated` triggers an immediate re-plan.
  `X-Enode-Signature` is verified as HMAC-SHA256 hex of the raw body
  (optional `sha256=` prefix accepted) — format ASSUMED-UNVERIFIED
  (checklist #5).

## Optional panel location (added requirement)

Per the commissioning request, each site accepts an **optional
`panelLocation: { lat, lon }`** describing where the panels physically are
(barn, garage, nearby field) when that differs from the site coordinates.
When present, **all** irradiance/PV forecast queries (Open-Meteo,
Forecast.Solar, satellite nowcast) use `panelLocation`; baseline load, EV
settings and tariffs stay tied to the site. Fallback is the site's own
`lat`/`lon` (`SiteConfig.forecastLocation`). Covered by unit tests
(URL assertions) and the simulate integration test (fixture site uses a
distinct panel location).

## Other design decisions

- **15-min grid, 36 h horizon** everywhere; hourly sources are resampled by
  linear interpolation at slot midpoints; slots outside a provider's data
  range get confidence 0 (ignored by the ensemble) instead of a fake 0 kW.
- **Ensemble**: weighted mean with weight = skillWeight × providerConfidence;
  relative spread (max−min)/mean above `ENSEMBLE_DISAGREEMENT_RATIO`
  (default 0.5) halves slot confidence and records a warning. Every provider
  series is persisted so `backtest` can compare forecast vs. Enode inverter
  actuals and auto-tune weights (inverse-MAE, normalised to max 1).
- **Optimizer v1** is deliberately greedy and testable: solar-surplus slots
  best-first at `min(maxChargeKw, surplus)`, then cheapest pre-deadline grid
  top-up at `maxChargeKw`, never below `minChargeKw` per active slot, last
  slot trimmed, adjacent equal slots merged. `readyBy` is always honoured;
  when physically impossible the plan uses every slot and flags
  `meetsDeadline: false`.
- **DRY_RUN=true by default**: the Enode client's mutation guard logs and
  persists every intended mutation without sending it; charging actions
  return synthetic CONFIRMED actions so the pipeline is exercised end-to-end.
  Link-session creation is exempt (onboarding only, touches no device).
- **Satellite nowcast** (`NOWCAST_ENABLED`, default off, experimental):
  scales the next 0–3 h by clamped (satellite-derived PV ÷ forecast mean),
  decaying linearly; endpoint shape ASSUMED-UNVERIFIED.
- Where the live spec and the commissioning prompt disagree, **the live spec
  wins** — record the discrepancy here when reconciling.

## Deviations from the commissioning prompt

- Live-docs verification at build time was impossible (network policy); the
  compensations are the verification scripts, the single-module isolation of
  every assumed fact, and this file.
- `openapi-typescript` type generation is wired (`npm run
  generate:enode-types`) but the generated file is absent until the spec can
  be fetched; the client meanwhile uses hand-written narrow interfaces with
  index signatures.
