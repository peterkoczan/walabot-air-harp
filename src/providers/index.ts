import type { AppEnv } from '../config/env.js';
import type { Clock } from '../util/clock.js';
import type { ForecastProvider } from './types.js';
import { OpenMeteoProvider } from './openMeteo.js';
import { ForecastSolarProvider } from './forecastSolar.js';
import { SolcastProvider } from './solcast.js';

export function buildProviders(env: AppEnv, clock?: Clock): ForecastProvider[] {
  const providers: ForecastProvider[] = [];
  if (env.PROVIDER_OPEN_METEO_ENABLED) {
    providers.push(
      new OpenMeteoProvider({
        baseUrl: env.OPEN_METEO_BASE_URL,
        models: env.OPEN_METEO_MODELS.split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      }),
    );
  }
  if (env.PROVIDER_FORECAST_SOLAR_ENABLED) {
    providers.push(
      new ForecastSolarProvider(
        {
          baseUrl: env.FORECAST_SOLAR_BASE_URL,
          ratePerHour: env.FORECAST_SOLAR_RATE_PER_HOUR,
          apiKey: env.FORECAST_SOLAR_API_KEY,
        },
        clock,
      ),
    );
  }
  if (env.SOLCAST_ENABLED && env.SOLCAST_API_KEY) {
    providers.push(new SolcastProvider({ baseUrl: env.SOLCAST_BASE_URL, apiKey: env.SOLCAST_API_KEY }));
  }
  return providers;
}
