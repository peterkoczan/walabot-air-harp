import { z } from 'zod';

const bool = (def: boolean) =>
  z.preprocess((v) => {
    if (v === undefined || v === null || v === '') return def;
    if (typeof v === 'boolean') return v;
    return ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase());
  }, z.boolean());

const num = (def: number) =>
  z.preprocess((v) => (v === undefined || v === null || v === '' ? def : Number(v)), z.number());

const optionalStr = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());

const envSchema = z.object({
  ENODE_ENVIRONMENT: z.enum(['sandbox', 'production']).default('sandbox'),
  ENODE_CLIENT_ID: optionalStr,
  ENODE_CLIENT_SECRET: optionalStr,
  /** Pinned Enode API version; sent as `Enode-Version` header when non-empty. */
  ENODE_API_VERSION: z.string().default(''),
  ENODE_API_BASE_URL: optionalStr,
  ENODE_OAUTH_TOKEN_URL: optionalStr,
  ENODE_LINK_UI_BASE_URL: optionalStr,

  EXECUTION_MODE: z.enum(['plan', 'schedule', 'direct', 'simulate']).default('plan'),
  /** SAFETY RAIL: true by default; every Enode mutation is logged, not sent. */
  DRY_RUN: bool(true),
  REPLAN_INTERVAL_MINUTES: num(30),
  RECONCILE_INTERVAL_MINUTES: num(15),
  HORIZON_HOURS: num(36),
  MIN_CHARGE_KW: num(1.4),

  HOST: z.string().default('0.0.0.0'),
  PORT: num(3000),
  LOG_LEVEL: z.string().default('info'),

  WEBHOOKS_ENABLED: bool(false),
  ENODE_WEBHOOK_SECRET: optionalStr,

  DATABASE_PATH: z.string().default('./data/solar-charge-relay.db'),
  SITES_FILE: z.string().default('./sites.yaml'),

  PROVIDER_OPEN_METEO_ENABLED: bool(true),
  OPEN_METEO_BASE_URL: z.string().default('https://api.open-meteo.com'),
  OPEN_METEO_MODELS: z.string().default('best_match,knmi_harmonie_arome_netherlands'),

  PROVIDER_FORECAST_SOLAR_ENABLED: bool(true),
  FORECAST_SOLAR_BASE_URL: z.string().default('https://api.forecast.solar'),
  FORECAST_SOLAR_RATE_PER_HOUR: num(12),
  FORECAST_SOLAR_API_KEY: optionalStr,

  SOLCAST_ENABLED: bool(false),
  SOLCAST_API_KEY: optionalStr,
  SOLCAST_BASE_URL: z.string().default('https://api.solcast.com.au'),

  NOWCAST_ENABLED: bool(false),
  OPEN_METEO_SATELLITE_BASE_URL: z.string().default('https://satellite-api.open-meteo.com'),

  ENSEMBLE_DISAGREEMENT_RATIO: num(0.5),
});

export type AppEnv = z.infer<typeof envSchema> & {
  enodeApiBaseUrl: string;
  enodeOauthTokenUrl: string;
  enodeLinkUiBaseUrl: string;
};

export function loadEnv(raw: NodeJS.ProcessEnv = process.env): AppEnv {
  const parsed = envSchema.parse(raw);
  const domain = parsed.ENODE_ENVIRONMENT;
  return {
    ...parsed,
    enodeApiBaseUrl: parsed.ENODE_API_BASE_URL ?? `https://enode-api.${domain}.enode.io`,
    enodeOauthTokenUrl: parsed.ENODE_OAUTH_TOKEN_URL ?? `https://oauth.${domain}.enode.io/oauth2/token`,
    enodeLinkUiBaseUrl: parsed.ENODE_LINK_UI_BASE_URL ?? `https://link.${domain}.enode.io`,
  };
}
