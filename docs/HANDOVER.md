# HANDOVER — using this engine inside Enode

This project is a **proposed sunshine-prediction integration for Enode**: a
versatile, ready-to-plug **prediction aggregation engine** that turns multiple
public irradiance/PV forecast sources into one calibrated
**expected-PV-output signal per location**, which Enode's prediction engine
can use to optimise power output — adjusting EV charging and other power
consumption — at specific locations.

It was built **without access to Enode's code or systems**. Everything that
would touch Enode internals is therefore isolated behind small interfaces,
and the parts that talk to Enode's *public* API (sandbox) exist as a
**reference execution adapter** proving the signal closes the loop
end-to-end. Swap-out points are listed below.

## The signal

One payload shape everywhere (HTTP and library), `ForecastPayload` in
`src/executor/planner.ts`:

```jsonc
{
  "site": "adhoc:52.28,5.162",
  "generatedAt": "2026-07-21T08:00:00.000Z",
  "horizonHours": 36,
  "location": { "lat": 52.28, "lon": 5.162 },      // panel location
  "panel": { "tiltDeg": 35, "azimuthDegFromNorth": 180, "kwp": 5.4,
             "inverterAcLimitKw": 5.0, "performanceRatio": 0.85 },
  "slots": [                                        // 15-minute grid
    { "start": "2026-07-21T08:00:00.000Z", "end": "2026-07-21T08:15:00.000Z",
      "expectedPvKw": 1.53,     // aggregated expected AC output
      "confidence": 0.85,       // 0..1, drops when providers disagree
      "spreadKw": 0.22,         // max−min across providers (uncertainty band)
      "sources": ["open-meteo:best_match", "open-meteo:knmi_harmonie_arome_netherlands", "forecast-solar"] }
  ],
  "warnings": []
}
```

Semantics worth knowing:

- **Aggregation**: weighted mean per slot; weight = per-provider skill weight
  (auto-tuned by inverse-MAE backtesting against actual production) × the
  provider's own confidence. Disagreement beyond a configurable ratio halves
  slot confidence — the consumer sees *how much* to trust each slot, not just
  a number.
- **`kwp` omitted on ad-hoc queries → `kwp=1`**, making `expectedPvKw` a
  **normalised kW-per-kWp signal** that a downstream engine can scale by any
  installation size it knows about.
- Slots a provider has no data for are excluded from the mean (confidence 0),
  never silently read as "zero production".

## Three integration patterns

### 1. HTTP sidecar (zero code changes)

Run the container (`docker compose up`) and query:

```
GET /forecast?site=home[&horizonHours=1..72]        # configured sites (sites.yaml)
GET /forecast/adhoc?lat=52.28&lon=5.162             # any location, any panel
      [&tiltDeg=35][&azimuth=south|225][&kwp=8.2]
      [&inverterAcLimitKw=8][&performanceRatio=0.85]
      [&timezone=Europe/Amsterdam][&horizonHours=36]
```

Configured sites persist their provider series (feeding the self-tuning
backtest); ad-hoc queries don't. Provider rate limits (Forecast.Solar
~12 req/h) are enforced internally with graceful stale-cache degradation —
put a short cache (e.g. 5–15 min per location) in front if you fan out.

### 2. TypeScript library (embed in your services)

The engine is plain ESM with no framework coupling:

```ts
import { computeForecast, serializeForecast } from './executor/planner.js';
import { buildProviders } from './providers/index.js';
import { adhocSite } from './config/sites.js';

const site = adhocSite({ lat: 52.28, lon: 5.162, kwp: 8.2, azimuth: 'sw' });
const signal = await computeForecast({ env, site, providers: buildProviders(env),
  store, log, clock: Date.now, fetchImpl: fetch, horizonHours: 36 });
```

Add internal forecast sources by implementing `ForecastProvider`
(`src/providers/types.ts`) — one `fetch(site, horizonHours, ctx) → Slot[]`
method — and registering it; the ensemble, skill-weighting and confidence
machinery apply to it automatically.

### 3. Reference execution loop (what the signal is for)

`optimizer/` + `executor/` demonstrate turning the signal into action:
a greedy solar-surplus/price charge plan with a hard `readyBy` guarantee,
executed through Enode's **public sandbox API** as either a Schedule or a
direct START/STOP reconcile loop, with all the safety rails (DRY_RUN default,
SoC floor, action verification, Enode-Controlled-Entity deference, pacing).
Inside Enode this layer is the natural swap: keep the optimizer if useful,
replace `EnodeClient` with the internal control plane.

## Swap-out points

| Component | Interface | Replace with |
|---|---|---|
| Execution (`src/enode/client.ts`, `src/executor/direct.ts`, `scheduleMode.ts`) | plain classes/functions | Enode's internal device control |
| Prices (`src/prices/fixedProfile.ts`) | `PriceProvider` | Enode's tariff/price feeds |
| Persistence (`src/store/db.ts`) | one class, SQLite | any store (it's ~15 focused methods) |
| Forecast sources (`src/providers/*`) | `ForecastProvider` | keep + add internal sources |
| Vehicle/consumption state | `VehicleState` in `src/types.ts` | internal telemetry |

## Before wiring into production

Work through the verification checklist in [DECISIONS.md](DECISIONS.md) —
the build environment could not reach the provider/Enode docs, so azimuth
conventions and the Enode Schedule payload shape are documented-but-unverified,
each with a ready-made script (`npm run verify:conventions`,
`npm run generate:enode-types`, `npm run smoke:sandbox`).
