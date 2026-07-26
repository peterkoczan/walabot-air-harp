import { describe, expect, it } from 'vitest';
import { irradianceToAcKw } from '../../src/pv/convert.js';
import { makeSite } from '../helpers.js';

describe('GTI → AC kW conversion (required test 1)', () => {
  const site = makeSite(); // 5.4 kWp, PR 0.85, inverter limit 5.0 kW

  it('1000 W/m² on a 5.4 kWp site with PR 0.85 → 4.59 kW', () => {
    expect(irradianceToAcKw(1000, site)).toBeCloseTo(4.59, 9);
  });

  it('clips at the inverter AC limit', () => {
    // 1200 W/m² → 5.508 kW raw, but the 5.0 kW inverter caps it.
    expect(irradianceToAcKw(1200, site)).toBe(5.0);
    const uncapped = makeSite({ inverterAcLimitKwEffective: 99 });
    expect(irradianceToAcKw(1200, uncapped)).toBeCloseTo(5.508, 9);
  });

  it('is 0 at night (zero or negative irradiance, NaN)', () => {
    expect(irradianceToAcKw(0, site)).toBe(0);
    expect(irradianceToAcKw(-5, site)).toBe(0);
    expect(irradianceToAcKw(Number.NaN, site)).toBe(0);
  });
});
