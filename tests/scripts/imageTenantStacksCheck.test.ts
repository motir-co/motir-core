import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AWS_TENANT_STACKS_DIR } from '@motir/orchestrator';
import { inspectTenantStacks, main } from '../../scripts/imageTenantStacksCheck.mjs';

// MOTIR-12523: the runtime image's bundles read the AWS tenant stack templates
// from `/app/aws-tenant-stacks`, and the runner stage runs this check over that
// directory so a build that lost the copy stops instead of failing the first AWS
// stack step in production.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tenant-stacks-check-'));
  dirs.push(dir);
  return dir;
}

/** A copy of the real directory, to break one piece of. */
function realCopy(): string {
  const dir = join(tree(), 'aws-tenant-stacks');
  cpSync(AWS_TENANT_STACKS_DIR, dir, { recursive: true });
  return dir;
}

function run(argv: string[]): { code: number; lines: string[] } {
  const lines: string[] = [];
  const code = main(argv, (line) => lines.push(line));
  return { code, lines };
}

describe('imageTenantStacksCheck', () => {
  it('passes the shipped directory, naming every template its manifest lists', () => {
    const { templates, problems } = inspectTenantStacks(AWS_TENANT_STACKS_DIR);
    expect(problems).toEqual([]);
    expect(templates).toEqual([
      'container-release.yaml',
      'database.yaml',
      'function-release.yaml',
      'network.yaml',
      'preview-database.yaml',
      'registry.yaml',
    ]);
  });

  it('exits 0 on a complete directory, and lists what it found', () => {
    const dir = realCopy();
    const { code, lines } = run([dir]);
    expect(code).toBe(0);
    expect(lines[0]).toBe(`image-tenant-stacks-check: 6 template(s) in ${dir}`);
    expect(lines).toContain('  network.yaml');
  });

  it('fails when given no directory', () => {
    const { code, lines } = run([]);
    expect(code).toBe(1);
    expect(lines).toEqual(['usage: node imageTenantStacksCheck.mjs <dir>']);
  });

  it('fails when the directory does not exist, or is a file', () => {
    const missing = join(tree(), 'absent');
    expect(run([missing]).lines).toEqual([
      `image-tenant-stacks-check: not a directory: ${missing}`,
    ]);
    const file = join(tree(), 'file');
    writeFileSync(file, 'x');
    expect(run([file]).code).toBe(1);
  });

  it('fails on a missing, empty or non-file template, listing every one', () => {
    const dir = realCopy();
    rmSync(join(dir, 'network.yaml'));
    writeFileSync(join(dir, 'registry.yaml'), '');
    rmSync(join(dir, 'database.yaml'));
    mkdirSync(join(dir, 'database.yaml'));
    const { code, lines } = run([dir]);
    expect(code).toBe(1);
    expect(lines).toEqual([
      `image-tenant-stacks-check: 3 problem(s) in ${dir}:`,
      `  ${join(dir, 'database.yaml')} is not a file`,
      `  ${join(dir, 'network.yaml')} is missing`,
      `  ${join(dir, 'registry.yaml')} is empty`,
    ]);
  });

  it('fails when the manifest is missing, unreadable or lists nothing', () => {
    const dir = tree();
    expect(inspectTenantStacks(dir).problems).toEqual([
      `${join(dir, 'parameters.json')} is missing`,
    ]);
    writeFileSync(join(dir, 'parameters.json'), '{not json');
    expect(inspectTenantStacks(dir).problems[0]).toMatch(/parameters\.json is not JSON: /);
    for (const body of ['{}', '{"templates":{}}', '{"templates":null}', 'null']) {
      writeFileSync(join(dir, 'parameters.json'), body);
      expect(inspectTenantStacks(dir).problems, body).toEqual([
        `${join(dir, 'parameters.json')} lists no templates`,
      ]);
    }
  });
});
