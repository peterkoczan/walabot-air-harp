#!/usr/bin/env tsx
/**
 * Download the Enode OpenAPI 3.1 spec (linked from
 * https://developers.enode.com/api) and generate TypeScript types.
 *
 * Outputs:
 *   vendor/enode-openapi.json        — pinned raw spec (used by integration
 *                                      test 14 to validate Schedule payloads)
 *   src/enode/generated/enode.d.ts   — generated types
 *
 * The spec URL occasionally moves; when every candidate fails, open the docs
 * page in a browser, find the OpenAPI download link, and re-run with
 * ENODE_OPENAPI_URL=<url>.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import openapiTS, { astToString } from 'openapi-typescript';

const CANDIDATES = [
  process.env['ENODE_OPENAPI_URL'],
  'https://developers.enode.com/api/openapi.json',
  'https://developers.enode.com/openapi.json',
  'https://developers.enode.com/api/openapi.yaml',
].filter((u): u is string => Boolean(u));

async function fetchSpec(): Promise<{ url: string; text: string }> {
  for (const url of CANDIDATES) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json, application/yaml, */*' } });
      if (!res.ok) {
        console.warn(`  ${url} → HTTP ${res.status}`);
        continue;
      }
      const text = await res.text();
      if (text.includes('openapi')) return { url, text };
      console.warn(`  ${url} → response does not look like an OpenAPI document`);
    } catch (err) {
      console.warn(`  ${url} → ${String(err)}`);
    }
  }
  throw new Error(
    'Could not download the Enode OpenAPI spec from any candidate URL. ' +
      'Find the spec link on https://developers.enode.com/api and re-run with ENODE_OPENAPI_URL=<url>.',
  );
}

async function main(): Promise<void> {
  console.log('Fetching Enode OpenAPI spec…');
  const { url, text } = await fetchSpec();
  mkdirSync('vendor', { recursive: true });

  const isJson = text.trim().startsWith('{');
  if (isJson) {
    writeFileSync('vendor/enode-openapi.json', text);
    console.log(`Spec (JSON) from ${url} → vendor/enode-openapi.json`);
  } else {
    writeFileSync('vendor/enode-openapi.yaml', text);
    console.log(
      `Spec (YAML) from ${url} → vendor/enode-openapi.yaml\n` +
        'NOTE: integration test 14 reads vendor/enode-openapi.json — convert the YAML to JSON to enable it.',
    );
  }

  const ast = await openapiTS(new URL(url));
  mkdirSync('src/enode/generated', { recursive: true });
  writeFileSync('src/enode/generated/enode.d.ts', astToString(ast));
  console.log('Types → src/enode/generated/enode.d.ts');

  if (isJson) {
    const spec = JSON.parse(text) as { components?: { schemas?: Record<string, unknown> } };
    const scheduleKeys = Object.keys(spec.components?.schemas ?? {}).filter((k) => /schedule/i.test(k));
    console.log(`Schedule-related schemas in the spec: ${scheduleKeys.join(', ') || '(none found)'}`);
    console.log(
      'Reconcile src/enode/schedulePayload.ts (single translation point) with the spec and record ' +
        'any discrepancy in docs/DECISIONS.md — the spec wins.',
    );
  }
}

main().catch((err) => {
  console.error(String(err));
  process.exitCode = 1;
});
