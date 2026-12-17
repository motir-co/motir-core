// MOTIR-10132 — the edge's release wiring fails closed: a published digest or
// nothing, and the app's config never builds or names an image.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..');
const workflow = readFileSync(join(root, '.github/workflows/hosting-edge-deploy.yml'), 'utf8');
const flyToml = readFileSync(join(root, 'packages/hosting-edge/fly.toml'), 'utf8');
const code = (text: string) =>
  text
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');

describe('hosting-edge-deploy workflow', () => {
  const body = code(workflow);

  it('is dispatch-only with a required digest input', () => {
    expect(body).toMatch(/workflow_dispatch:\s+inputs:\s+digest:[\s\S]*?required: true/);
    expect(body).not.toMatch(/\n\s*(push|pull_request|schedule):/);
  });

  it('checks the digest shape and reads the manifest before deploying', () => {
    expect(body).toContain('^sha256:[0-9a-f]{64}$');
    expect(body.indexOf('docker manifest inspect')).toBeGreaterThan(-1);
    expect(body.indexOf('docker manifest inspect')).toBeLessThan(body.indexOf('flyctl deploy'));
  });

  it('deploys the image by digest, builds nothing and mints no credential', () => {
    expect(body).toContain('--image "${IMAGE}@${DIGEST}"');
    expect(body).toContain('registry.fly.io/motir-hosting-edge');
    expect(body).toContain('FLY_API_TOKEN: ${{ secrets.FLY_EDGE_TOKEN }}');
    expect(body).not.toMatch(/build-push-action|flyctl tokens|--remote-only|--local-only/);
  });
});

describe('packages/hosting-edge/fly.toml', () => {
  const body = code(flyToml);

  it('is the motir-edge app on 8080, https forced, one machine that never stops, iad', () => {
    expect(body).toContain("app = 'motir-edge'");
    expect(body).toContain("primary_region = 'iad'");
    expect(body).toContain('internal_port = 8080');
    expect(body).toContain('force_https = true');
    expect(body).toContain("auto_stop_machines = 'off'");
    expect(body).toContain('min_machines_running = 1');
  });

  it('has no build block, image reference, health check or deploy strategy', () => {
    expect(body).not.toMatch(/\[build\]|^\s*image\s*=|checks|\[deploy\]|strategy/m);
  });
});
