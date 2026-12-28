import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { amiBuildCommitFrom } from '@/lib/ciFleet/runnerImageSources';

// THE AWS RUNNER AMI's sources, guarded against drift (MOTIR-9272).
//
// The AMI is built in AWS by `.github/workflows/release-ci-runner-ami.yml`, so
// nothing here can boot it — the boot itself is MOTIR-9274's to measure. What
// this file guards is everything checkable from the text, in the style of
// `ciRunnerImage.test.ts` for the Fly image, and above all the two ways the AMI
// can quietly stop being the Fly image's twin: a pin written a second time in
// `infra/ci-runner-aws/`, and a Fly script rewritten instead of copied.

const ROOT = process.cwd();
const AWS_DIR = join(ROOT, 'infra/ci-runner-aws');
const FLY_DIR = join(ROOT, 'infra/ci-runner');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

const dockerfile = read('infra/ci-runner/Dockerfile');
const template = read('infra/ci-runner-aws/packer/runner.pkr.hcl');
const provision = read('infra/ci-runner-aws/provision.sh');
const prepare = read('infra/ci-runner-aws/boot/motir-runner-prepare.sh');
const unit = read('infra/ci-runner-aws/boot/motir-ci-runner.service');
const parser = read('infra/ci-runner-aws/boot/parse-user-data.sh');
const vmEntrypoint = read('infra/ci-runner-aws/boot/motir-vm-entrypoint.sh');
const containerEntrypoint = read('infra/ci-runner-aws/boot/motir-container-entrypoint.sh');
const reportExit = read('infra/ci-runner-aws/boot/motir-runner-report-exit.sh');
const buildAmi = read('infra/ci-runner-aws/build-ami.sh');
const readme = read('infra/ci-runner-aws/README.md');
const workflowSource = read('.github/workflows/release-ci-runner-ami.yml');
const workflow = parse(workflowSource) as {
  on: Record<string, unknown>;
  jobs: Record<string, { if?: string; permissions?: Record<string, string>; steps: Step[] }>;
};
type Step = {
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
};

/** Executable lines only: a comment is free to name what the code must not do. */
function code(source: string): string {
  return source
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .map((l) => l.replace(/\s+#.*$/, ''))
    .filter((l) => l.trim() !== '')
    .join('\n');
}

/** Every file under `infra/ci-runner-aws/`, as repo-relative paths. */
function awsFiles(dir = AWS_DIR): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? awsFiles(full) : [relative(ROOT, full)];
  });
}

/** The value of `ARG <name>=<value>` in the Fly Dockerfile. */
function arg(name: string): string {
  const m = new RegExp(`^ARG ${name}=(\\S+)$`, 'm').exec(dockerfile);
  if (!m) throw new Error(`no ARG ${name} in the Dockerfile`);
  return m[1]!;
}

/** The package names of the Dockerfile's base `apt-get install` block. */
function dockerfileAptPackages(): string[] {
  const block = /apt-get install -y --no-install-recommends \\\n([\s\S]*?)&& rm -rf/.exec(
    dockerfile,
  );
  if (!block) throw new Error('no apt-get install block in the Dockerfile');
  return block[1]!
    .split('\n')
    .map((l) => l.replace(/\\$/, '').trim())
    .filter(Boolean)
    .sort();
}

/** The package names of `provision.sh`'s APT_PACKAGES array. */
function provisionAptPackages(source: string): string[] {
  const block = /^APT_PACKAGES=\(\n([\s\S]*?)^\)/m.exec(source);
  if (!block) throw new Error('no APT_PACKAGES array in provision.sh');
  return block[1]!
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .sort();
}

/** A named HCL block's body, by its opening line (blocks here nest one level). */
function hclBlock(source: string, opening: RegExp): string {
  const start = source.search(opening);
  if (start === -1) throw new Error(`no block matching ${opening}`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') depth -= 1;
    if (depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unterminated block matching ${opening}`);
}

describe('the template — Ubuntu 24.04 x86_64 in us-east-1, with no AMI id written down', () => {
  it('takes its base from Canonical’s SSM public parameter and names no literal ami- id', () => {
    expect(template).toContain('data "amazon-parameterstore" "ubuntu_noble"');
    expect(template).toContain(
      'name   = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"',
    );
    expect(template).toContain('source_ami    = data.amazon-parameterstore.ubuntu_noble.value\n');
    expect(code(template)).not.toMatch(/\bami-[0-9a-f]{8,}/);
  });

  it('builds x86_64 on m6i.large in us-east-1', () => {
    const source = hclBlock(template, /source "amazon-ebs" "runner"/);
    expect(source).toMatch(/region\s+= "us-east-1"/);
    const x86 = hclBlock(template, /source "amazon-ebs\.runner" \{\n\s+name\s+= "runner"\n/);
    expect(x86).toMatch(/instance_type\s+= "m6i\.large"/);
    expect(x86).toContain('source_ami    = data.amazon-parameterstore.ubuntu_noble.value');
    // The parameter is the amd64 one; m6i is an x86_64 family.
    expect(template).toContain('/amd64/');
  });

  it('maps a 30 GB gp3 root and a blank 20 GB gp3 /dev/sdb that dies with the instance', () => {
    const root = hclBlock(template, /launch_block_device_mappings \{/);
    expect(root).toMatch(/device_name\s+= "\/dev\/sda1"/);
    expect(root).toMatch(/volume_size\s+= 30\b/);
    expect(root).toMatch(/volume_type\s+= "gp3"/);
    const data = hclBlock(template, /ami_block_device_mappings \{/);
    expect(data).toMatch(/device_name\s+= "\/dev\/sdb"/);
    expect(data).toMatch(/volume_size\s+= 20\b/);
    expect(data).toMatch(/volume_type\s+= "gp3"/);
    expect(data).toMatch(/delete_on_termination\s+= true/);
    expect(data).not.toContain('snapshot_id');
  });

  it('registers the AMI IMDSv2-only and unencrypted, so it can be shared', () => {
    expect(template).toMatch(/imds_support\s+= "v2\.0"/);
    expect(template).toMatch(/encrypt_boot\s+= false/);
  });

  it('names the AMI motir-ci-runner-<runnerVersion>-<timestamp>-<sha7> and tags it', () => {
    expect(template).toContain(
      'ami_name  = "motir-ci-runner-${var.runner_version}-${local.timestamp}-${substr(var.git_sha, 0, 7)}"',
    );
    expect(template).toContain('formatdate("YYYYMMDDhhmm", timestamp())');
    const tags = hclBlock(template, /tags = \{/);
    for (const tag of ['Name', 'Version', 'RunnerVersion', 'GitSha', 'BaseAmi']) {
      expect(tags).toMatch(new RegExp(`^\\s+${tag}\\s+=`, 'm'));
    }
    expect(template).toMatch(/^\s+tags\s+= local\.tags$/m);
  });

  it('shares with the Organization ARNs it is given, and with nobody by default', () => {
    expect(template).toMatch(/ami_org_arns\s+= var\.org_arns/);
    expect(hclBlock(template, /variable "org_arns"/)).toContain('default     = []');
  });
});

describe('the pins live once, in infra/ci-runner/Dockerfile', () => {
  const PIN_ARGS = [
    'RUNNER_VERSION',
    'RUNNER_SHA256',
    'NODE_VERSION',
    'NODE_SHA256',
    'DOCKER_VERSION',
    'DOCKER_SHA256',
    'AWSCLI_VERSION',
    'AWSCLI_SHA256',
    'PLAYWRIGHT_VERSION',
    'RUNNER_ARM64_SHA256',
    'NODE_ARM64_SHA256',
    'DOCKER_ARM64_SHA256',
    'AWSCLI_ARM64_SHA256',
  ];

  it('no file in infra/ci-runner-aws/ carries a runner, Node, Docker or Playwright pin', () => {
    const files = awsFiles();
    expect(files.length).toBeGreaterThanOrEqual(6);
    for (const file of files) {
      const text = read(file);
      for (const name of PIN_ARGS) {
        expect(text.includes(arg(name)), `${file} repeats ${name}=${arg(name)}`).toBe(false);
      }
      // Any 64-hex string is a checksum written a second time. (The Ubuntu
      // 24.04 in Canonical's parameter path is a release name, not a pin.)
      expect(text, `${file} carries a 64-hex checksum`).not.toMatch(/\b[0-9a-f]{64}\b/);
    }
  });

  it('build-ami.sh reads every pin from the Dockerfile by grep and passes it to Packer', () => {
    expect(buildAmi).toContain('DOCKERFILE="${ROOT}/infra/ci-runner/Dockerfile"');
    expect(buildAmi).toContain('grep -E "^ARG $1=" "${DOCKERFILE}"');
    for (const name of PIN_ARGS) {
      expect(buildAmi).toContain(`-var "${name.toLowerCase()}=$(pin ${name})"`);
      // …and the template hands each one to provision.sh under its own name.
      expect(template).toContain(`"${name}=\${var.${name.toLowerCase()}}"`);
    }
  });

  it('provision.sh installs exactly the Dockerfile’s apt package set', () => {
    expect(provisionAptPackages(provision)).toEqual(dockerfileAptPackages());
  });

  it('the package comparison fails on drift', () => {
    // The control: the same parser over a provision.sh missing one package.
    const drifted = provision.replace(/^ {2}jq\n/m, '');
    expect(drifted).not.toBe(provision);
    expect(provisionAptPackages(drifted)).not.toEqual(dockerfileAptPackages());
  });

  it('provision.sh checksum-verifies every download it makes', () => {
    const body = code(provision);
    const downloads = body.match(/curl -fsSLo/g)?.length ?? 0;
    expect(downloads).toBe(4);
    expect(body.match(/sha256sum -c -/g)?.length ?? 0).toBe(downloads);
  });
});

describe('the AWS CLI is in both images, from one pin (MOTIR-10293)', () => {
  const ZIP = '/tmp/awscliv2.zip';
  const URL = 'https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${AWSCLI_VERSION}.zip';
  // provision.sh serves both architectures (MOTIR-11783): the arch and the
  // checksum are the ones its `uname -m` branch chose from the AWSCLI_* pins.
  const AMI_URL =
    'https://awscli.amazonaws.com/awscli-exe-linux-${AWSCLI_ARCH}-${AWSCLI_VERSION}.zip';

  /** Whether a source installs the CLI from the AWSCLI_* pins and checks the result. */
  function installsAwsCli(source: string): boolean {
    const body = code(source);
    const ami = body.includes(AMI_URL);
    return [
      `curl -fsSLo ${ZIP} "${ami ? AMI_URL : URL}"`,
      ami
        ? `echo "\${AWSCLI_SUM}  ${ZIP}" | sha256sum -c -`
        : `echo "\${AWSCLI_SHA256}  ${ZIP}" | sha256sum -c -`,
      '/tmp/awscliv2/aws/install',
      'aws --version | grep -F "aws-cli/${AWSCLI_VERSION} "',
    ].every((line) => body.includes(line));
  }

  /** The functions `provision.sh`'s main() calls, in order. */
  function provisionSteps(source: string): string[] {
    const main = /^main\(\) \{\n([\s\S]*?)^\}/m.exec(source);
    if (!main) throw new Error('no main() in provision.sh');
    return main[1]!
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^[a-z_]+$/.test(l));
  }

  it('the Fly Dockerfile installs it from its own AWSCLI_VERSION / AWSCLI_SHA256 ARGs', () => {
    expect(arg('AWSCLI_VERSION')).toMatch(/^\d+\.\d+\.\d+$/);
    expect(arg('AWSCLI_SHA256')).toMatch(/^[0-9a-f]{64}$/);
    expect(installsAwsCli(dockerfile)).toBe(true);
  });

  it('provision.sh installs it the same way, after Docker, from the pins it is passed', () => {
    expect(installsAwsCli(provision)).toBe(true);
    const steps = provisionSteps(provision);
    expect(steps).toContain('install_aws_cli');
    expect(steps.indexOf('install_aws_cli')).toBe(steps.indexOf('install_docker') + 1);
    // A missing pin stops the build before anything is downloaded.
    expect(provision).toMatch(/^for pin in .*\bAWSCLI_VERSION AWSCLI_SHA256\b.*; do$/m);
  });

  it('provision.sh fails the AMI build when aws is absent after the install', () => {
    expect(code(provision)).toMatch(
      /aws --version \| grep -F "aws-cli\/\$\{AWSCLI_VERSION\} " \\\n\s+\|\| die /,
    );
    expect(provision).toMatch(/^set -euo pipefail$/m);
  });

  it('fails when either image stops installing it', () => {
    const dropInstall = (source: string) =>
      source.replace(/^.*\/tmp\/awscliv2\/aws\/install.*\n/m, '');
    expect(installsAwsCli(dropInstall(dockerfile))).toBe(false);
    expect(installsAwsCli(dropInstall(provision))).toBe(false);
    // …and when provision.sh still defines the step but main() never calls it.
    const uncalled = provision.replace(/^ {2}install_aws_cli\n/m, '');
    expect(uncalled).not.toBe(provision);
    expect(provisionSteps(uncalled)).not.toContain('install_aws_cli');
  });

  it('fails when the AMI’s version differs from the Dockerfile’s', () => {
    // There is ONE pin: provision.sh downloads by the variable, and build-ami.sh
    // reads that variable from the Dockerfile. A version typed into provision.sh
    // is a second pin, and the check refuses it.
    const pinnedTwice = provision.replace(
      AMI_URL,
      'https://awscli.amazonaws.com/awscli-exe-linux-x86_64-2.0.0.zip',
    );
    expect(pinnedTwice).not.toBe(provision);
    expect(installsAwsCli(pinnedTwice)).toBe(false);
    expect(code(provision)).not.toMatch(/awscli-exe-linux-(x86_64|aarch64)-\d/);
    expect(buildAmi).toContain('-var "awscli_version=$(pin AWSCLI_VERSION)"');
    expect(template).toContain('"AWSCLI_VERSION=${var.awscli_version}"');
  });
});

describe('the Fly scripts are copied, never rewritten', () => {
  const FLY_SCRIPTS = ['entrypoint.sh', 'start-dockerd.sh', 'job-started.sh'];

  it('the template uploads the three scripts from infra/ci-runner/', () => {
    for (const script of FLY_SCRIPTS) {
      expect(template).toContain(`source      = "\${path.root}/../../ci-runner/${script}"`);
      expect(template).toContain(`destination = "/tmp/motir-ci-runner/${script}"`);
    }
  });

  it('provision.sh installs them under the names the Fly image uses', () => {
    // The same destinations as the Dockerfile's COPY lines, so the entrypoint
    // finds `motir-ci-runner-dockerd` and the job-started hook where it looks.
    const installs: Record<string, string> = {
      'entrypoint.sh': '/usr/local/bin/motir-ci-runner-entrypoint',
      'start-dockerd.sh': '/usr/local/bin/motir-ci-runner-dockerd',
      'job-started.sh': '/usr/local/bin/motir-ci-runner-job-started.sh',
    };
    for (const [script, dest] of Object.entries(installs)) {
      expect(provision).toContain(`install -m 0755 "\${STAGING}/${script}" ${dest}`);
      expect(dockerfile).toContain(`${script} ${dest}`);
    }
  });

  it('no file in infra/ci-runner-aws/ carries a second copy of their logic', () => {
    for (const file of awsFiles().filter((f) => !f.endsWith('.md'))) {
      const body = code(read(file));
      expect(body, file).not.toContain('--jitconfig');
      expect(body, file).not.toContain('setpriv');
      expect(body, file).not.toContain('.wh.gone');
      expect(body, file).not.toMatch(/dockerd --host/);
    }
  });

  it('nothing in infra/ci-runner/ refers to the AWS image', () => {
    // This card adds a directory beside the Fly image and edits nothing in it.
    for (const file of ['Dockerfile', ...FLY_SCRIPTS]) {
      expect(readFileSync(join(FLY_DIR, file), 'utf8')).not.toContain('ci-runner-aws');
    }
  });

  it('provision.sh deletes config.sh and config.cmd from the runner', () => {
    expect(provision).toContain('rm -f config.sh config.cmd');
    expect(provision).toContain('test ! -e config.sh');
    // The only executable mentions are the delete and the check after it.
    const offenders = code(provision)
      .split('\n')
      .filter((l) => l.includes('config.sh') && !/rm -f|test ! -e/.test(l));
    expect(offenders).toEqual([]);
  });

  it('provision.sh creates the runner user as the image does: sudo and docker', () => {
    expect(provision).toMatch(/useradd --uid 1001 .*runner/);
    expect(provision).toContain('usermod -aG docker runner');
    expect(provision).toContain("echo 'runner ALL=(ALL) NOPASSWD:ALL'");
    expect(code(provision)).not.toContain('RUNNER_ALLOW_RUNASROOT');
  });

  it('provision.sh installs and enables the boot unit and its hook', () => {
    expect(provision).toContain(
      'install -m 0755 "${STAGING}/motir-runner-prepare.sh" /usr/local/sbin/motir-runner-prepare',
    );
    expect(provision).toContain(
      'install -m 0644 "${STAGING}/motir-ci-runner.service" /etc/systemd/system/motir-ci-runner.service',
    );
    expect(provision).toContain('systemctl enable motir-ci-runner.service');
  });
});

describe('the boot hook — user-data in, the Docker volume mounted, the metadata service closed', () => {
  const body = code(prepare);

  it('reads user-data over IMDSv2: a session token first, then the read with it', () => {
    expect(body).toContain('-X PUT');
    expect(body).toContain("'X-aws-ec2-metadata-token-ttl-seconds: 60'");
    expect(body).toContain('"${IMDS}/latest/api/token"');
    expect(body).toContain('-H "X-aws-ec2-metadata-token: ${token}" "${IMDS}/latest/user-data"');
  });

  it('accepts exactly the four keys of the entrypoint’s contract and refuses any other', () => {
    // The parse lives in parse-user-data.sh since MOTIR-9419; the hook calls it.
    const parse = code(parser);
    expect(parse).toContain(
      'CI_KEYS=(ACTIONS_RUNNER_INPUT_JITCONFIG MOTIR_RUNNER_LABEL MOTIR_INTENT_ID MOTIR_WORKFLOW_JOB_ID)',
    );
    expect(parse).toContain('is_ci_key "${key}" || die');
    expect(body).toContain('PARSER=/usr/local/sbin/motir-parse-user-data');
    expect(body).toContain('"${PARSER}" "${raw}" "${STATE_DIR}"');
    expect(body).not.toContain('KNOWN_KEYS');
    // The four keys are the ones the Fly entrypoint reads.
    const entrypoint = readFileSync(join(FLY_DIR, 'entrypoint.sh'), 'utf8');
    for (const key of [
      'ACTIONS_RUNNER_INPUT_JITCONFIG',
      'MOTIR_RUNNER_LABEL',
      'MOTIR_INTENT_ID',
      'MOTIR_WORKFLOW_JOB_ID',
    ]) {
      expect(entrypoint).toContain(key);
    }
  });

  it('writes the env file 0600, owned by root, before any value goes into it', () => {
    expect(body).toContain('install -d -m 0700 -o root -g root "${ENV_DIR}"');
    expect(body).toMatch(/chmod 0600 "\$\{tmp\}"[\s\S]*cat "\$\{STATE_DIR\}\/env" >>"\$\{tmp\}"/);
    // The parser writes under umask 077 and the raw user-data copy is 0600 first.
    expect(code(parser)).toMatch(/umask 077[\s\S]*TMP_DIR="\$\(mktemp -d/);
    expect(body).toMatch(/chmod 0600 "\$\{raw\}"[\s\S]*printf '%s\\n' "\$\{data\}" >"\$\{raw\}"/);
    expect(body).toContain('chown root:root "${ENV_FILE}"');
    expect(body).toContain('chmod 0600 "${ENV_FILE}"');
    expect(body).toContain('ENV_DIR=/run/motir-ci-runner');
  });

  it('forces overlay2, so the vfs fallback cannot hide a bad disk (MOTIR-8839)', () => {
    expect(body).toContain('printf \'MOTIR_RUNNER_DOCKER_STORAGE=overlay2\\n\' >>"${tmp}"');
  });

  it('mounts the blank data disk at /var/lib/docker, formatting it only when it has no filesystem', () => {
    expect(body).toContain('DOCKER_ROOT=/var/lib/docker');
    expect(body).toContain('blkid -o value -s TYPE "/dev/${disk}"');
    expect(body).toMatch(/if \[ -z "\$\{fstype\}" \]; then[\s\S]*mkfs\.ext4/);
    expect(body).toContain('mount -o noatime /dev/"${disk}" "${DOCKER_ROOT}"');
    // The disk is found by elimination, never by a device name.
    expect(body).toContain('findmnt -no SOURCE /');
    expect(body).not.toMatch(/\/dev\/(sdb|xvdb|nvme1n1)\b/);
  });

  it('closes 169.254.169.254 for uid runner, for every user, and in DOCKER-USER', () => {
    expect(body).toContain('-d 169.254.169.254/32 -m owner --uid-owner runner -j REJECT');
    expect(body).toContain('iptables -w -I OUTPUT 1 -d 169.254.169.254/32 -j REJECT');
    expect(body).toContain('iptables -w -I DOCKER-USER 1 -d 169.254.169.254/32 -j REJECT');
  });

  it('closes it only AFTER user-data is read', () => {
    const main = body.slice(body.indexOf('main() {'));
    expect(main.indexOf('read_user_data')).toBeLessThan(main.indexOf('block_metadata_service'));
  });

  it('deletes cloud-init’s on-disk copies of user-data', () => {
    expect(body).toContain('rm -f /var/lib/cloud/instances/*/user-data.txt');
  });

  it('never powers the VM off itself — the unit does that', () => {
    expect(body).not.toMatch(/poweroff|shutdown|halt/);
  });
});

const boot = {
  'motir-runner-prepare.sh': code(prepare),
  'motir-ci-runner.service': code(unit),
  'parse-user-data.sh': code(parser),
  'motir-vm-entrypoint.sh': code(vmEntrypoint),
  'motir-runner-report-exit.sh': code(reportExit),
};
// Every boot file, the container entrypoint included (it pulls ONE image).
const allBoot = { ...boot, 'motir-container-entrypoint.sh': code(containerEntrypoint) };

describe('the boot files download nothing, trace nothing, print no secret', () => {
  it.each(Object.entries(boot))(
    '%s runs no package manager, pull or runner download',
    (_name, body) => {
      expect(body).not.toMatch(
        /\bapt(-get)?\b|\bdnf\b|\byum\b|\bpip3?\b|\bnpm\b|\bnpx\b|\bsnap install\b/,
      );
      expect(body).not.toMatch(/docker pull|wget|releases\/download|actions-runner-linux/);
    },
  );

  it('the only network calls in the hook go to the metadata service', () => {
    const curls = code(prepare)
      .split('\n')
      .filter((l) => /\bcurl\b/.test(l));
    expect(curls.length).toBe(2);
    // Each curl's URL is on its continuation line and is the IMDS variable.
    expect(code(prepare)).not.toMatch(/https?:\/\/(?!169\.254\.169\.254)/);
  });

  it.each(Object.entries(allBoot))('%s never enables tracing', (_name, body) => {
    expect(body).not.toMatch(/set -[a-z]*x|set -o xtrace|bash -x/);
  });

  it('never prints a user-data value', () => {
    // A value is only ever written to the env file; every log or die line names
    // keys, never `${value}`, `${line}`, `${data}` or the JIT variable.
    const messages = Object.values(allBoot).flatMap((body) =>
      [...body.matchAll(/\b(?:log|die|echo)\s+"([^"]*)"/g)].map((m) => m[1]!),
    );
    expect(messages.length).toBeGreaterThan(15);
    for (const message of messages) {
      expect(message).not.toMatch(
        /\$\{?(value|line|data|user_data|raw|name|ACTIONS_RUNNER_INPUT_JITCONFIG)\b/,
      );
    }
  });

  it('the unit removes the env file once the entrypoint has started', () => {
    expect(unit).toMatch(/^Type=exec$/m);
    expect(unit).toMatch(/^ExecStartPost=\/usr\/bin\/rm -f \/run\/motir-ci-runner\/env$/m);
  });
});

describe('the unit — one job, then the VM powers off', () => {
  it('prepares, then runs the Fly entrypoint with the env file the hook wrote', () => {
    expect(unit).toMatch(/^ExecStartPre=\/usr\/local\/sbin\/motir-runner-prepare$/m);
    expect(unit).toMatch(/^EnvironmentFile=-\/run\/motir-ci-runner\/env$/m);
    expect(unit).toMatch(/^ExecStart=\/usr\/local\/bin\/motir-vm-entrypoint$/m);
    expect(unit).toMatch(/^Restart=no$/m);
  });

  it('powers the VM off when the entrypoint exits, whatever its status', () => {
    // ExecStopPost runs after a clean exit, a failed exit and a failed
    // ExecStartPre alike; `--no-block` so the unit's own stop is not waited on.
    expect(unit).toMatch(/^ExecStopPost=\/usr\/bin\/systemctl --no-block poweroff$/m);
    // The power-off is never `-`-prefixed: a failure to power off is a failure.
    expect(unit).not.toMatch(/^ExecStopPost=-\/usr\/bin\/systemctl/m);
  });

  it('reports the exit first, and nothing it does can stand before the power-off (MOTIR-10706)', () => {
    // systemd runs ExecStopPost lines in order and stops at the first that fails
    // without a `-`. So the report is `-`-prefixed and comes FIRST, and the
    // power-off is the LAST line: no report can ever keep the VM running.
    const stopPost = unit.split('\n').filter((l) => l.startsWith('ExecStopPost='));
    expect(stopPost).toEqual([
      'ExecStopPost=-/usr/local/sbin/motir-runner-report-exit',
      'ExecStopPost=/usr/bin/systemctl --no-block poweroff',
    ]);
  });

  it('is enabled at boot, after cloud-init has read the datasource', () => {
    expect(unit).toMatch(/^After=network-online\.target cloud-init\.service$/m);
    // Not after cloud-final, which is ordered after multi-user.target: a cycle.
    expect(code(unit)).not.toContain('cloud-final');
    expect(unit).toMatch(/^WantedBy=multi-user\.target$/m);
  });
});

describe('build-ami.sh publishes the AMI id as MOTIR_AWS_RUNNER_AMI_ID', () => {
  it('validates with no credentials and builds only on `build`', () => {
    expect(buildAmi).toContain('packer validate "${VARS[@]}" "${TEMPLATE}"');
    expect(buildAmi).toContain('[ "${mode}" = build ] || { log "valid"; return 0; }');
    expect(buildAmi).toContain('packer build -color=false "${VARS[@]}"');
  });

  it('passes the commit and the release as the GitSha and Version tags', () => {
    expect(buildAmi).toContain('-var "git_sha=${sha}"');
    expect(buildAmi).toContain('-var "version=$(release_version "${sha}")"');
    expect(template).toContain('GitSha        = var.git_sha');
    expect(template).toContain('Version       = var.version');
    expect(template).toContain('RunnerVersion = var.runner_version');
  });

  it('shares the AMI with AWS_ORG_ARN when it is set, and only an Organization ARN', () => {
    expect(buildAmi).toContain('if [ -n "${AWS_ORG_ARN:-}" ]; then');
    expect(buildAmi).toContain('org_arns="[\\"${AWS_ORG_ARN}\\"]"');
    expect(buildAmi).toContain('^arn:aws:organizations::[0-9]{12}:organization/o-[a-z0-9]+$');
  });

  it('writes the AMI id and the fly secrets set command to stdout and the job summary', () => {
    expect(buildAmi).toContain('fly secrets set -a motir-core MOTIR_AWS_RUNNER_AMI_ID=${ami_id}');
    expect(buildAmi).toContain('>>"${GITHUB_STEP_SUMMARY}"');
    expect(buildAmi).not.toContain('.builds[-1]');
    expect(buildAmi).toContain('ami_id="$(ami_id_of "${manifest}" runner)"');
  });

  it('the README documents the key, the pins, the secrets and the user-data contract', () => {
    expect(readme).toContain('MOTIR_AWS_RUNNER_AMI_ID');
    expect(readme).toContain('infra/ci-runner/Dockerfile');
    expect(readme).toContain('MOTIR_AWS_AMI_BUILD_ROLE_ARN');
    expect(readme).toContain('MOTIR_AWS_ORG_ARN');
    expect(readme).toContain('ACTIONS_RUNNER_INPUT_JITCONFIG=<the base64 JIT config>');
    expect(readme).toContain('aws ec2 deregister-image');
    expect(readme).toContain('aws ec2 delete-snapshot');
  });
});

describe('the release workflow', () => {
  it('triggers on workflow_dispatch and on a ci-runner-ami-v* tag', () => {
    expect(workflow.on).toHaveProperty('workflow_dispatch');
    expect((workflow.on.push as { tags: string[] }).tags).toEqual(['ci-runner-ami-v*']);
    expect(workflow.on.push).not.toHaveProperty('branches');
  });

  it('validates with no credentials: packer validate and shellcheck over every new script', () => {
    const validate = workflow.jobs.validate!;
    expect(validate.permissions).toBeUndefined();
    const runs = validate.steps.map((s) => s.run ?? '').join('\n');
    expect(runs).toContain('infra/ci-runner-aws/build-ami.sh validate');
    expect(runs).toContain('koalaman/shellcheck');
    for (const script of awsFiles().filter((f) => f.endsWith('.sh'))) {
      expect(runs, `${script} is not shellchecked`).toContain(script);
    }
    expect(validate.steps.some((s) => s.uses?.startsWith('aws-actions/'))).toBe(false);
  });

  it('builds only off a pull request, authenticating by OIDC with the role from a secret', () => {
    const build = workflow.jobs.build!;
    expect(build.if).toBe("github.event_name != 'pull_request'");
    expect(build.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    const creds = build.steps.find((s) =>
      s.uses?.startsWith('aws-actions/configure-aws-credentials@'),
    )!;
    expect(creds.with!['role-to-assume']).toBe('${{ secrets.MOTIR_AWS_AMI_BUILD_ROLE_ARN }}');
    expect(creds.with!['aws-region']).toBe('us-east-1');
    expect(creds.with).not.toHaveProperty('aws-access-key-id');
    expect(creds.with).not.toHaveProperty('aws-secret-access-key');
    expect(build.steps.map((s) => s.run ?? '').join('\n')).toContain(
      'infra/ci-runner-aws/build-ami.sh build',
    );
  });

  it('contains no access key or secret literal', () => {
    expect(workflowSource).not.toMatch(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/);
    expect(workflowSource).not.toMatch(/aws-(access-key-id|secret-access-key|session-token)/);
    expect(workflowSource).not.toMatch(/AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)/);
  });

  it('the scripts the workflow runs are executable', () => {
    for (const script of awsFiles().filter((f) => f.endsWith('.sh'))) {
      expect(statSync(join(ROOT, script)).mode & 0o111, script).toBeGreaterThan(0);
    }
  });
});

describe('the services-account build role (MOTIR-10911) — the build tag at create, a given network', () => {
  const BUILD_TAG = /"motir-shard"\s+= "motir-ami-build"/;
  const source = () => hclBlock(template, /source "amazon-ebs" "runner"/);
  /** The right-hand side of `<name> = …` inside the source block. */
  const assigned = (name: string): string => {
    const m = new RegExp(`^\\s+${name}\\s+= (.+)$`, 'm').exec(code(source()));
    if (!m) throw new Error(`the source block assigns no ${name}`);
    return m[1]!;
  };

  it('defines the build tag once, as motir-infra’s BuildTagKey / BuildTagValue', () => {
    expect(hclBlock(template, /build_tag = \{/)).toMatch(BUILD_TAG);
    expect(code(template).match(/motir-ami-build/g)).toHaveLength(1);
  });

  // The per-architecture builds (MOTIR-11783) each set their own tags, so the
  // rule is held on both nested sources.
  const BUILDS = [
    { name: 'runner', tags: 'local.tags' },
    { name: 'runner-arm64', tags: 'local.arm64_tags' },
  ] as const;
  const assignedIn = (build: string, name: string): string => {
    const block = hclBlock(
      template,
      new RegExp(`source "amazon-ebs\\.runner" \\{\\n\\s+name\\s+= "${build}"\\n`),
    );
    const m = new RegExp(`^\\s+${name}\\s+= (.+)$`, 'm').exec(code(block));
    if (!m) throw new Error(`build ${build} assigns no ${name}`);
    return m[1]!;
  };

  it('puts it on the build VM, its interface and key pair (run_tags) and its volumes (run_volume_tags)', () => {
    for (const build of BUILDS) {
      expect(assignedIn(build.name, 'run_tags')).toMatch(/^merge\(local\.build_tag, \{/);
      expect(assignedIn(build.name, 'run_volume_tags')).toMatch(/^merge\(local\.build_tag, \{/);
    }
  });

  it('puts it on the AMI and its snapshots through CreateImage’s run tags, never a later CreateTags', () => {
    // Packer attaches run_tags to CreateImage (image + snapshot) unless this is set.
    expect(code(template)).not.toContain('skip_ami_run_tags');
    // tags / snapshot_tags go through CreateTags, which the role refuses for the build tag's key.
    for (const build of BUILDS) {
      expect(assignedIn(build.name, 'tags')).toBe(build.tags);
      expect(assignedIn(build.name, 'snapshot_tags')).toBe(build.tags);
    }
    expect(hclBlock(template, /^\s+tags = \{/m)).not.toContain('motir-shard');
    expect(hclBlock(template, /^\s+arm64_tags = \{/m)).not.toContain('motir-shard');
  });

  it('launches into the given security group, so Packer creates none', () => {
    const variable = hclBlock(template, /variable "security_group_id"/);
    expect(variable).toContain('default     = ""');
    expect(variable).toContain('^sg-[0-9a-f]+$');
    expect(assigned('security_group_id')).toBe('var.security_group_id');
    expect(assigned('subnet_id')).toBe('var.subnet_id');
    // Nothing that would make Packer open a group of its own.
    expect(code(source())).not.toMatch(/temporary_security_group_source|security_group_filter/);
  });

  it('uses the SSH communicator over the tagged temporary key pair, and no instance profile', () => {
    expect(assigned('ssh_username')).toBe('"ubuntu"');
    expect(assigned('temporary_key_pair_type')).toBe('"ed25519"');
    // The role has no iam:PassRole and no CopyImage.
    expect(code(source())).not.toMatch(
      /iam_instance_profile|ssh_interface\s+= "session_manager"|ami_regions|kms_key_id/,
    );
  });

  it('the release workflow passes the security group from a repository variable', () => {
    const build = workflow.jobs.build!;
    const step = build.steps.find((s) => s.run === 'infra/ci-runner-aws/build-ami.sh build')!;
    expect(step.env).toMatchObject({
      AMI_BUILD_SUBNET_ID: '${{ vars.MOTIR_AWS_AMI_BUILD_SUBNET_ID }}',
      AMI_BUILD_SECURITY_GROUP_ID: '${{ vars.MOTIR_AWS_AMI_BUILD_SECURITY_GROUP_ID }}',
    });
  });

  /** Runs build-ami.sh validate with a stub packer that records its arguments. */
  function validate(env: Record<string, string>): { status: number; args: string; stderr: string } {
    const dir = mkdtempSync(join(tmpdir(), 'motir-build-ami-'));
    const log = join(dir, 'packer.log');
    writeFileSync(join(dir, 'packer'), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >>"${log}"\n`, {
      mode: 0o755,
    });
    try {
      execFileSync('bash', [join(AWS_DIR, 'build-ami.sh'), 'validate'], {
        env: {
          NODE_ENV: 'test',
          PATH: `${dir}:${process.env['PATH'] ?? '/usr/bin:/bin'}`,
          GITHUB_SHA: 'a'.repeat(40),
          ...env,
        },
        stdio: 'pipe',
      });
      return { status: 0, args: readFileSync(log, 'utf8'), stderr: '' };
    } catch (error) {
      const e = error as { status: number; stderr: Buffer };
      return { status: e.status, args: '', stderr: e.stderr.toString() };
    }
  }

  it('build-ami.sh hands Packer the subnet and the security group it is given', () => {
    const { status, args } = validate({
      AMI_BUILD_SUBNET_ID: 'subnet-0123456789abcdef0',
      AMI_BUILD_SECURITY_GROUP_ID: 'sg-0123456789abcdef0',
    });
    expect(status).toBe(0);
    expect(args).toContain('subnet_id=subnet-0123456789abcdef0\n');
    expect(args).toContain('security_group_id=sg-0123456789abcdef0\n');
  });

  it('build-ami.sh passes an empty group when none is given, so the default VPC still validates', () => {
    const { status, args } = validate({});
    expect(status).toBe(0);
    expect(args).toContain('subnet_id=\n');
    expect(args).toContain('security_group_id=\n');
  });

  it('build-ami.sh refuses a security group with no subnet', () => {
    const { status, stderr } = validate({ AMI_BUILD_SECURITY_GROUP_ID: 'sg-0123456789abcdef0' });
    expect(status).not.toBe(0);
    expect(stderr).toContain('AMI_BUILD_SECURITY_GROUP_ID is set without AMI_BUILD_SUBNET_ID');
  });

  it('the README documents the build tag, both variables and the copy-before-pin rule', () => {
    expect(readme).toContain('motir-shard = motir-ami-build');
    expect(readme).toContain('MOTIR_AWS_AMI_BUILD_SUBNET_ID');
    expect(readme).toContain('MOTIR_AWS_AMI_BUILD_SECURITY_GROUP_ID');
    expect(readme).toContain('aws ec2 copy-image');
    expect(readme).toContain('--launch-permission');
  });
});

describe('container mode (MOTIR-9419) — the same AMI runs ONE digest-pinned image', () => {
  const hook = code(prepare);
  const parse = code(parser);
  const entry = code(containerEntrypoint);
  const dispatch = code(vmEntrypoint);

  it('the hook parses, then writes the env file, mounts the disk and closes metadata, in that order', () => {
    const main = hook.slice(hook.indexOf('main() {'));
    const order = [
      'read_user_data',
      'parse_user_data',
      'write_env_file',
      'mount_docker_disk',
      'block_metadata_service',
    ].map((step) => main.indexOf(step));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // write_env_file adds the storage line whatever the mode: it reads the CI
    // env file only when the parser wrote one.
    const write = hook.slice(
      hook.indexOf('write_env_file() {'),
      hook.indexOf('scrub_cloud_init_copies() {'),
    );
    expect(write).toContain('if [ -f "${STATE_DIR}/env" ]; then');
    expect(write).toContain('printf \'MOTIR_RUNNER_DOCKER_STORAGE=overlay2\\n\' >>"${tmp}"');
    // The metadata block is unconditional: no mode test wraps it.
    expect(hook.slice(hook.indexOf('block_metadata_service() {'))).not.toContain('mode');
  });

  it('the parser makes no network call and never evaluates user-data', () => {
    expect(parse).not.toMatch(/\b(curl|wget|nc|ncat|ssh|docker)\b/);
    expect(parse).not.toMatch(/\beval\b|\bsource\b|^\s*\.\s/m);
    expect(parse).toContain('while IFS= read -r line');
    expect(parse).toContain('key="${line%%=*}"');
  });

  it('the dispatch execs the CI entrypoint for ci, the container entrypoint for container and image-build, and refuses anything else', () => {
    expect(dispatch).toContain('MODE_FILE=/run/motir/mode');
    expect(dispatch).toContain('ci) exec /usr/local/bin/motir-ci-runner-entrypoint ;;');
    expect(dispatch).toContain(
      'container | image-build) exec /usr/local/bin/motir-container-entrypoint "${mode}" ;;',
    );
    expect(dispatch).toContain('*) die "unknown boot mode in ${MODE_FILE}" ;;');
    expect(dispatch).toContain('die() { printf');
    expect(dispatch).toMatch(/exit 1; \}/);
  });

  it('the container entrypoint starts dockerd, pulls by digest, checks RepoDigests, and creates an unprivileged container', () => {
    const steps = [
      '/usr/local/bin/motir-ci-runner-dockerd',
      'docker pull --quiet "${image}"',
      'docker image inspect --format \'{{range .RepoDigests}}{{println .}}{{end}}\' "${image}"',
      'grep -qxF "${repo}@${digest}" <<<"${pulled}"',
      'docker create --rm --env-file "${ENV_FILE}"',
      'rm -f "${ENV_FILE}" "${IMAGE_FILE}"',
      '[ "${MODE}" = image-build ] || exec docker start --attach "${NAME}"',
    ].map((line) => {
      const at = entry.indexOf(line);
      expect(at, line).toBeGreaterThanOrEqual(0);
      return at;
    });
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
    // The one isolation line of the mode an agent run boots in, and the default.
    expect(entry).toContain(
      'container) isolation=(--security-opt no-new-privileges --cap-drop ALL) ;;',
    );
    expect(entry).toContain('MODE="${1:-container}"');
    // Privilege and a mount exist in the image-build arm alone (MOTIR-13510).
    const imageBuildArm =
      "image-build) isolation=(--privileged --mount 'type=volume,destination=/var/lib/docker') ;;";
    expect(entry).toContain(imageBuildArm);
    expect(entry.replace(imageBuildArm, '')).not.toMatch(/--privileged|--mount/);
    expect(entry).not.toMatch(/--network[ =]host|--net[ =]host|\s-v\s|--volume|docker\.sock/);
    expect(entry).toContain('*) die "unknown container mode" ;;');
  });

  it('an image build ends with its container’s status, its log in a file and only the tail on the console', () => {
    // The exit report reads this unit's exit, and EC2 keeps 64 KB of console.
    expect(entry.trim().split('\n').slice(-4)).toEqual([
      'status=0',
      'docker start --attach "${NAME}" >"${BUILD_LOG}" 2>&1 || status=$?',
      'tail -c 8192 "${BUILD_LOG}"',
      'exit "${status}"',
    ]);
  });

  it('no boot file passes a container env value on a command line', () => {
    for (const [name, body] of Object.entries(allBoot)) {
      expect(body, name).not.toMatch(/docker (create|run)[^\n]*\s(-e|--env)\s/);
      expect(body, name).not.toMatch(/\becho\s+"\$\{?value/);
    }
    // The env reaches the container only through --env-file.
    expect(entry.match(/--env-file/g)?.length).toBe(1);
  });

  it('the template copies the three scripts and provision.sh installs them root-owned 0755', () => {
    const installs: Record<string, string> = {
      'parse-user-data.sh': '/usr/local/sbin/motir-parse-user-data',
      'motir-vm-entrypoint.sh': '/usr/local/bin/motir-vm-entrypoint',
      'motir-container-entrypoint.sh': '/usr/local/bin/motir-container-entrypoint',
    };
    for (const [script, dest] of Object.entries(installs)) {
      expect(template).toContain(`source      = "\${path.root}/../boot/${script}"`);
      expect(template).toContain(`destination = "/tmp/motir-ci-runner/${script}"`);
      expect(provision).toContain(
        `install -m 0755 -o root -g root "\${STAGING}/${script}" ${dest}`,
      );
      expect(workflowSource).toContain(`infra/ci-runner-aws/boot/${script}`);
    }
  });

  it('the README documents both image modes’ contract, and nothing in infra/ci-runner/ changed for it', () => {
    for (const term of [
      '## Container mode',
      'MOTIR_BOOT_MODE=container',
      '## Image-build mode',
      'MOTIR_BOOT_MODE=image-build',
      'MOTIR_CONTAINER_IMAGE',
      'MOTIR_ENV_<NAME>',
      'anonymously',
      'MOTIR_AWS_RUNNER_AMI_ID',
    ]) {
      expect(readme).toContain(term);
    }
    for (const file of readdirSync(FLY_DIR).filter((f) => f.endsWith('.sh'))) {
      expect(readFileSync(join(FLY_DIR, file), 'utf8')).not.toMatch(
        /MOTIR_BOOT_MODE|motir-vm-entrypoint/,
      );
    }
  });
});

describe('the exit report — a runner that took no job says so before the VM powers off (MOTIR-10706)', () => {
  /** Run the report against a scratch /run with the result systemd passes to ExecStopPost. */
  function report(state: { mode?: string; marker?: string }, exitStatus = '1'): string {
    const run = mkdtempSync(join(tmpdir(), 'motir-report-exit-'));
    if (state.mode !== undefined) {
      mkdirSync(join(run, 'motir'));
      writeFileSync(join(run, 'motir', 'mode'), `${state.mode}\n`);
    }
    if (state.marker !== undefined) {
      mkdirSync(join(run, 'motir-ci-runner-job'));
      writeFileSync(join(run, 'motir-ci-runner-job', 'started'), `${state.marker}\n`);
    }
    // execFileSync throws on a non-zero exit, so every call below also asserts
    // the script's exit 0 on that path.
    return execFileSync('bash', [join(AWS_DIR, 'boot/motir-runner-report-exit.sh')], {
      // A bare environment, as systemd gives an ExecStopPost: only PATH and the
      // three result variables, plus the scratch /run.
      env: {
        NODE_ENV: 'test',
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        MOTIR_RUNNER_RUN_DIR: run,
        SERVICE_RESULT: exitStatus === '0' ? 'success' : 'exit-code',
        EXIT_CODE: 'exited',
        EXIT_STATUS: exitStatus,
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  it('says FATAL, with the unit result, when a CI-mode runner exits without the job marker', () => {
    const out = report({ mode: 'ci' });
    expect(out).toContain(
      '[motir-runner-exit] FATAL: the runner exited WITHOUT TAKING A JOB (result=exit-code exited=1); the GitHub job is still queued',
    );
    // The line the operator needs next: the deprecated-version case, and where its pin lives.
    expect(out).toContain('"is deprecated and cannot receive messages"');
    expect(out).toContain('RUNNER_VERSION in infra/ci-runner/Dockerfile');
  });

  it('says the runner took its job, with when, when the marker is there', () => {
    const out = report({ mode: 'ci', marker: '2026-11-08T15:40:21Z' }, '0');
    expect(out).toBe(
      '[motir-runner-exit] the runner took its job at 2026-11-08T15:40:21Z and exited (result=success exited=0); powering off\n',
    );
  });

  it('is not a runner report in container mode', () => {
    const out = report({ mode: 'container' }, '0');
    expect(out).toBe(
      '[motir-runner-exit] boot mode container ended (result=success exited=0); powering off\n',
    );
  });

  it('points at the prepare hook when the boot never chose a mode', () => {
    expect(report({})).toContain(
      'the boot ended before it chose a mode (result=exit-code exited=1) — see the motir-runner-prepare FATAL above',
    );
  });

  it('the hook writes the marker into the directory the entrypoint makes for runner, and the report reads it', () => {
    const fly = readFileSync(join(FLY_DIR, 'entrypoint.sh'), 'utf8');
    const hook = readFileSync(join(FLY_DIR, 'job-started.sh'), 'utf8');
    // Made as root, owned by `runner` (the hook's user), before the exec.
    const mkdir = 'install -d -m 0755 -o runner -g runner /run/motir-ci-runner-job';
    expect(code(fly)).toContain(mkdir);
    expect(code(fly).indexOf(mkdir)).toBeLessThan(code(fly).indexOf('exec setpriv'));
    // The hook is informational: its write can never fail a job.
    expect(code(hook)).toContain(
      'date -u +%Y-%m-%dT%H:%M:%SZ >/run/motir-ci-runner-job/started 2>/dev/null || true',
    );
    expect(code(hook).trim().split('\n').at(-1)).toBe('exit 0');
    expect(code(reportExit)).toContain('JOB_MARKER="${RUN_DIR}/motir-ci-runner-job/started"');
    expect(code(reportExit)).toContain('RUN_DIR="${MOTIR_RUNNER_RUN_DIR:-/run}"');
  });

  it('exits 0 on every path and never powers the VM off itself', () => {
    expect(code(reportExit).trim().split('\n').at(-1)).toBe('exit 0');
    expect(code(reportExit)).not.toMatch(/\bexit [1-9]|set -e\b|poweroff|shutdown|halt/);
  });

  it('is uploaded by the template, installed root-owned 0755, and shellchecked by the AMI lane', () => {
    expect(template).toContain('source      = "${path.root}/../boot/motir-runner-report-exit.sh"');
    expect(template).toContain('destination = "/tmp/motir-ci-runner/motir-runner-report-exit.sh"');
    expect(provision).toContain(
      'install -m 0755 -o root -g root "${STAGING}/motir-runner-report-exit.sh" /usr/local/sbin/motir-runner-report-exit',
    );
    expect(workflowSource).toContain('infra/ci-runner-aws/boot/motir-runner-report-exit.sh');
    expect(readme).toContain('`boot/motir-runner-report-exit.sh`');
  });
});

describe('the arm64 Graviton AMI (MOTIR-11783) — built beside the x86_64 one, from the same pins', () => {
  const ARM64_PINS = [
    'RUNNER_ARM64_SHA256',
    'NODE_ARM64_SHA256',
    'DOCKER_ARM64_SHA256',
    'AWSCLI_ARM64_SHA256',
  ];
  const arm64Source = () =>
    hclBlock(template, /source "amazon-ebs\.runner" \{\n\s+name\s+= "runner-arm64"\n/);

  it('takes Canonical’s arm64 Ubuntu 24.04 parameter and builds on m7g.large', () => {
    expect(template).toContain('data "amazon-parameterstore" "ubuntu_noble_arm64"');
    expect(template).toContain(
      'name   = "/aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id"',
    );
    const source = arm64Source();
    expect(source).toContain('source_ami    = data.amazon-parameterstore.ubuntu_noble_arm64.value');
    // m7g is a Graviton3 family, and the instance type the adapter launches arm64 on.
    expect(source).toMatch(/instance_type\s+= "m7g\.large"/);
  });

  it('builds both AMIs in one build, the shared settings written once', () => {
    const build = hclBlock(template, /^build \{/m);
    expect(build.match(/source "amazon-ebs\.runner" \{/g)?.length).toBe(2);
    // No `sources = [...]` list: the top-level source has no base image of its
    // own, so building it bare would fail.
    expect(build).not.toMatch(/^\s+sources\s+=/m);
    const shared = hclBlock(template, /source "amazon-ebs" "runner"/);
    for (const field of ['source_ami', 'instance_type', 'ami_name', 'ami_description', 'tags']) {
      expect(shared, `the shared source sets ${field}`).not.toMatch(
        new RegExp(`^\\s+${field}\\s+=`, 'm'),
      );
    }
    for (const field of ['imds_support', 'encrypt_boot', 'ami_org_arns', 'security_group_id']) {
      expect(shared).toMatch(new RegExp(`^\\s+${field}\\s+=`, 'm'));
    }
  });

  it('names the AMI motir-ci-runner-arm64-<runner>-<timestamp>-<sha7>, and the health check reads its commit', () => {
    expect(template).toContain(
      'arm64_ami_name = "motir-ci-runner-arm64-${var.runner_version}-${local.timestamp}-${substr(var.git_sha, 0, 7)}"',
    );
    const source = arm64Source();
    expect(source).toContain('ami_name = local.arm64_ami_name');
    expect(source).toMatch(
      /ami_description = "Motir CI runner arm64: .*\(commit \$\{var\.git_sha\}\)"/,
    );
    expect(source).toMatch(/^\s+tags\s+= local\.arm64_tags$/m);
    expect(source).toMatch(/^\s+snapshot_tags\s+= local\.arm64_tags$/m);
    // The build tag at create, exactly as the x86_64 build carries it.
    expect(source).toContain(
      'run_tags        = merge(local.build_tag, { Name = "packer-${local.arm64_ami_name}" })',
    );
    expect(source).toContain(
      'run_volume_tags = merge(local.build_tag, { Name = "packer-${local.arm64_ami_name}" })',
    );
    const sha = 'abcdef0123456789abcdef0123456789abcdef01';
    expect(
      amiBuildCommitFrom({
        name: `motir-ci-runner-arm64-2.330.0-202611190400-${sha.slice(0, 7)}`,
        description: `Motir CI runner arm64: Ubuntu 24.04, GitHub runner 2.330.0, Docker on a 20 GB data volume (commit ${sha})`,
      }),
    ).toEqual({ commit: sha, source: 'description' });
    expect(
      amiBuildCommitFrom({
        name: `motir-ci-runner-arm64-2.330.0-202611190400-${sha.slice(0, 7)}`,
        description: null,
      }),
    ).toEqual({ commit: sha.slice(0, 7), source: 'name' });
  });

  it('pins the arm64 checksum of each download in the Dockerfile, and nowhere else', () => {
    for (const name of ARM64_PINS) {
      expect(arg(name)).toMatch(/^[0-9a-f]{64}$/);
      // A different file from the x86_64 one, so never the same checksum.
      expect(arg(name)).not.toBe(arg(name.replace('_ARM64', '')));
    }
  });

  it('provision.sh refuses to start without the arm64 pins', () => {
    const loop = /^for pin in (.*); do$/m.exec(provision)?.[1]?.split(' ') ?? [];
    for (const name of ARM64_PINS) expect(loop).toContain(name);
  });

  /** Runs provision.sh's architecture branch as if `uname -m` printed `machine`. */
  function chooseArch(machine: string): Record<string, string> | { failed: string } {
    const branch = /^case "\$\(uname -m\)" in\n[\s\S]*?^esac$/m.exec(provision)?.[0];
    if (!branch) throw new Error('no uname -m branch in provision.sh');
    const env: Record<string, string> = {};
    for (const name of ['RUNNER', 'NODE', 'DOCKER', 'AWSCLI']) {
      env[`${name}_SHA256`] = `${name.toLowerCase()}-x86`;
      env[`${name}_ARM64_SHA256`] = `${name.toLowerCase()}-arm64`;
    }
    const script = [
      'set -euo pipefail',
      `uname() { echo ${machine}; }`,
      'die() { printf "%s" "$*" >&2; exit 1; }',
      branch,
      'printf "%s\\n" "$NODE_ARCH $RUNNER_ARCH $DOCKER_ARCH $AWSCLI_ARCH" "$RUNNER_SUM $NODE_SUM $DOCKER_SUM $AWSCLI_SUM"',
    ].join('\n');
    try {
      const [arches, sums] = execFileSync('bash', ['-c', script], {
        env: { ...process.env, ...env },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
        .trim()
        .split('\n');
      return { arches: arches!, sums: sums! };
    } catch (error) {
      return { failed: String((error as { stderr?: string }).stderr) };
    }
  }

  it('provision.sh picks x64/x86_64 downloads and the x86_64 checksums on x86_64', () => {
    expect(chooseArch('x86_64')).toEqual({
      arches: 'x64 x64 x86_64 x86_64',
      sums: 'runner-x86 node-x86 docker-x86 awscli-x86',
    });
  });

  it('provision.sh picks arm64/aarch64 downloads and the arm64 checksums on aarch64', () => {
    expect(chooseArch('aarch64')).toEqual({
      arches: 'arm64 arm64 aarch64 aarch64',
      sums: 'runner-arm64 node-arm64 docker-arm64 awscli-arm64',
    });
  });

  it('provision.sh stops on any other architecture', () => {
    const result = chooseArch('riscv64');
    expect(result).toHaveProperty('failed');
    expect((result as { failed: string }).failed).toContain('unsupported architecture riscv64');
  });

  it('provision.sh downloads every file under the chosen architecture and checks it against the chosen sum', () => {
    const body = code(provision);
    for (const url of [
      'node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz',
      'static/stable/${DOCKER_ARCH}/docker-${DOCKER_VERSION}.tgz',
      'awscli-exe-linux-${AWSCLI_ARCH}-${AWSCLI_VERSION}.zip',
      'actions-runner-linux-${RUNNER_ARCH}-${RUNNER_VERSION}.tar.gz',
    ]) {
      expect(body).toContain(url);
    }
    for (const sum of ['NODE_SUM', 'DOCKER_SUM', 'AWSCLI_SUM', 'RUNNER_SUM']) {
      expect(body).toMatch(new RegExp(`echo "\\$\\{${sum}\\}  \\S+" \\| sha256sum -c -`));
    }
    // Node lands in the tool-cache directory actions/setup-node looks in for this arch.
    expect(body).toContain(
      'local tools="/opt/hostedtoolcache/node/${NODE_VERSION}/${NODE_ARCH}" b',
    );
    // No download names one architecture outright any more.
    expect(body).not.toMatch(/linux-x64-\$|static\/stable\/x86_64\/|awscli-exe-linux-x86_64-/);
  });

  describe('build-ami.sh reads each AMI id by its build name', () => {
    /** Runs build-ami.sh's own ami_id_of over a manifest. */
    function amiIdOf(manifest: unknown, build: string): { id?: string; failed?: string } {
      const fn = /^ami_id_of\(\) \{\n[\s\S]*?^\}$/m.exec(buildAmi)?.[0];
      if (!fn) throw new Error('no ami_id_of() in build-ami.sh');
      const dir = mkdtempSync(join(tmpdir(), 'ami-manifest-'));
      const file = join(dir, 'manifest.json');
      writeFileSync(file, JSON.stringify(manifest));
      const script = [
        'set -euo pipefail',
        'die() { printf "%s" "$*" >&2; exit 1; }',
        fn,
        'ami_id_of "$1" "$2"',
      ].join('\n');
      try {
        return {
          id: execFileSync('bash', ['-c', script, 'bash', file, build], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          }),
        };
      } catch (error) {
        return { failed: String((error as { stderr?: string }).stderr) };
      }
    }

    // The manifest Packer 1.14.2 (the workflow's PACKER_VERSION) really writes
    // for this template (MOTIR-11843): both builds come from the one source
    // `amazon-ebs.runner`, so BOTH entries are named `runner`, and only
    // `custom_data.build` tells them apart. The shape is a Packer 1.14.2 run of
    // the same build layout over a `null` source; the ids are release
    // ci-runner-ami-v0.2.0's, read back from EC2 (x86_64 / arm64). Packer
    // appends builds as they FINISH: here the arm64 one finished first.
    const X86_AMI = 'ami-092d74c99b1dea7e1';
    const ARM64_AMI = 'ami-0cb9266463a46a355';
    const entry = (build: string, ami: string) => ({
      name: 'runner',
      builder_type: 'amazon-ebs',
      build_time: 1795128600,
      files: null,
      artifact_id: `us-east-1:${ami}`,
      packer_run_uuid: '605a0555-d14d-d2cd-79c9-d51d008f9a59',
      custom_data: { build },
    });
    const manifest = {
      builds: [entry('runner-arm64', ARM64_AMI), entry('runner', X86_AMI)],
      last_run_uuid: '605a0555-d14d-d2cd-79c9-d51d008f9a59',
    };

    it('takes each id by its build, whatever order the builds finished in', () => {
      expect(amiIdOf(manifest, 'runner')).toEqual({ id: X86_AMI });
      expect(amiIdOf(manifest, 'runner-arm64')).toEqual({ id: ARM64_AMI });
      const reversed = { ...manifest, builds: [...manifest.builds].reverse() };
      expect(amiIdOf(reversed, 'runner')).toEqual({ id: X86_AMI });
      expect(amiIdOf(reversed, 'runner-arm64')).toEqual({ id: ARM64_AMI });
    });

    it('never reads the entry `name`, which Packer writes from the shared source', () => {
      expect(manifest.builds.every((b) => b.name === 'runner')).toBe(true);
      // A manifest with the build only in `name` (the old reading) is refused.
      const byNameOnly = {
        builds: [
          { name: 'runner-arm64', artifact_id: `us-east-1:${ARM64_AMI}` },
          { name: 'runner', artifact_id: `us-east-1:${X86_AMI}` },
        ],
      };
      expect(amiIdOf(byNameOnly, 'runner').failed).toContain('0 manifest entries for build runner');
    });

    it('the template writes each build’s own name into custom_data.build', () => {
      const pp = hclBlock(template, /post-processor "manifest" \{/);
      expect(code(pp)).toMatch(/^\s+custom_data\s+= \{ build = source\.name \}$/m);
      expect(code(pp)).toMatch(/^\s+output\s+= var\.manifest_path$/m);
      expect(code(buildAmi)).not.toMatch(/select\(\.name ==/);
    });

    it('stops when a build is missing, doubled, or its id is not an AMI id', () => {
      const missing = amiIdOf({ builds: [manifest.builds[1]] }, 'runner-arm64');
      expect(missing.failed).toContain('0 manifest entries for build runner-arm64');
      const doubled = amiIdOf(
        { builds: [entry('runner', ARM64_AMI), entry('runner', X86_AMI)] },
        'runner',
      );
      expect(doubled.failed).toContain('2 manifest entries for build runner in ');
      const bad = amiIdOf({ builds: [entry('runner', 'snap-0123')] }, 'runner');
      expect(bad.failed).toContain('no AMI id for build runner');
      const noArtifact = amiIdOf(
        { builds: [{ name: 'runner', custom_data: { build: 'runner' } }] },
        'runner',
      );
      expect(noArtifact.failed).toContain('no AMI id for build runner');
    });

    it('publishes both ids, the arm64 one as MOTIR_AWS_RUNNER_ARM64_AMI_ID', () => {
      expect(buildAmi).toContain('arm64_ami_id="$(ami_id_of "${manifest}" runner-arm64)"');
      expect(buildAmi).toContain(
        'fly secrets set -a motir-core MOTIR_AWS_RUNNER_ARM64_AMI_ID=${arm64_ami_id}',
      );
      expect(readme).toContain('MOTIR_AWS_RUNNER_ARM64_AMI_ID');
    });
  });
});
