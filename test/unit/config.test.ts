import { describe, expect, it } from 'vitest';
import { parseSites } from '../../src/config/sites.js';
import { loadEnv } from '../../src/config/env.js';

const BASE_YAML = `
sites:
  - name: home
    lat: 52.2734
    lon: 5.1606
    tiltDeg: 35
    azimuth: south
    kwp: 5.4
    inverterAcLimitKw: 5.0
    enode:
      userId: peter
`;

describe('sites.yaml parsing', () => {
  it('falls back to site coordinates when no panelLocation is set', () => {
    const [site] = parseSites(BASE_YAML);
    expect(site!.forecastLocation).toEqual({ lat: 52.2734, lon: 5.1606 });
    expect(site!.panelLocation).toBeUndefined();
    expect(site!.azimuthDegFromNorth).toBe(180);
    expect(site!.ev.readyBy).toBe('07:00'); // defaults applied
  });

  it('uses the optional panelLocation for forecasts when present', () => {
    const yaml = BASE_YAML + `    panelLocation:\n      lat: 51.9\n      lon: 4.4\n`;
    const [site] = parseSites(yaml);
    expect(site!.panelLocation).toEqual({ lat: 51.9, lon: 4.4 });
    expect(site!.forecastLocation).toEqual({ lat: 51.9, lon: 4.4 });
    // Site coordinates stay untouched for everything non-forecast.
    expect(site!.lat).toBe(52.2734);
  });

  it('rejects duplicate site names and bad readyBy times', () => {
    expect(() => parseSites(BASE_YAML + BASE_YAML.replace('sites:\n', ''))).toThrow(/duplicate/);
    expect(() => parseSites(BASE_YAML + `    ev:\n      readyBy: "7am"\n`)).toThrow();
  });
});

describe('env config', () => {
  it('applies safe defaults (DRY_RUN on, sandbox URLs derived)', () => {
    const env = loadEnv({} as NodeJS.ProcessEnv);
    expect(env.DRY_RUN).toBe(true);
    expect(env.EXECUTION_MODE).toBe('plan');
    expect(env.enodeApiBaseUrl).toBe('https://enode-api.sandbox.enode.io');
    expect(env.enodeOauthTokenUrl).toBe('https://oauth.sandbox.enode.io/oauth2/token');
    expect(env.enodeLinkUiBaseUrl).toBe('https://link.sandbox.enode.io');
  });

  it('parses booleans and production URLs', () => {
    const env = loadEnv({ DRY_RUN: 'false', ENODE_ENVIRONMENT: 'production' } as NodeJS.ProcessEnv);
    expect(env.DRY_RUN).toBe(false);
    expect(env.enodeApiBaseUrl).toBe('https://enode-api.production.enode.io');
  });
});
