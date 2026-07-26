import { existsSync, readFileSync } from 'node:fs';
import { Ajv } from 'ajv';

export interface VendoredSpecResult {
  checked: boolean;
  valid?: boolean;
  errors?: string;
  schemaKey?: string;
}

/**
 * When the real Enode OpenAPI 3.1 spec has been vendored (run
 * `npm run generate:enode-types` on a network-open host → writes
 * vendor/enode-openapi.json), validate the schedule payload against the
 * spec's schedule-creation schema. When the spec is absent the caller falls
 * back to the zod mirror in src/enode/schedulePayload.ts and this returns
 * { checked: false } — the schedule-mode test prints a reminder.
 */
export function validateAgainstVendoredSpec(payload: unknown): VendoredSpecResult {
  const specUrl = new URL('../../../vendor/enode-openapi.json', import.meta.url);
  if (!existsSync(specUrl)) return { checked: false };
  const spec = JSON.parse(readFileSync(specUrl, 'utf8')) as {
    components?: { schemas?: Record<string, unknown> };
  };
  const schemas = spec.components?.schemas ?? {};
  const keys = Object.keys(schemas);
  const schemaKey =
    keys.find((k) => /schedule/i.test(k) && /create|new|request|body/i.test(k)) ??
    keys.find((k) => /^schedule$/i.test(k));
  if (!schemaKey) return { checked: false };
  const ajv = new Ajv({ strict: false, validateFormats: false });
  ajv.addSchema(spec as object, 'enode-spec');
  const validate = ajv.compile({ $ref: `enode-spec#/components/schemas/${schemaKey}` });
  const valid = Boolean(validate(payload));
  return { checked: true, valid, errors: JSON.stringify(validate.errors ?? []), schemaKey };
}
