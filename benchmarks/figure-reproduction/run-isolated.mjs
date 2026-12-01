// Evaluate one candidate using a trusted, preinstalled local Docker image.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const directory = fileURLToPath(new URL('.', import.meta.url));
const maxOutput = 2_000_000;
const usage = 'Usage: node run-isolated.mjs <python|r> <local-image> <candidate-script>';

function localDockerHost(run) {
  let host = process.env.DOCKER_CONTEXT ? '' : process.env.DOCKER_HOST;
  if (!host) {
    const result = run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
      encoding: 'utf8', timeout: 5_000, maxBuffer: 4096,
    });
    if (result.status !== 0) throw new Error('A local Docker engine is required.');
    host = result.stdout.trim();
  }
  if (!/^unix:\/\/\/[^\r\n]+$/.test(host)) throw new Error('Select a local Unix-socket Docker engine.');
  return host;
}

function renderCandidate({ run, host, image, source, filename, command, scratch, dataset }) {
  const name = `ai4figure-benchmark-${randomUUID()}`;
  const inputs = join(scratch, dataset);
  mkdirSync(inputs);
  copyFileSync(source, join(inputs, filename));
  copyFileSync(join(directory, dataset), join(inputs, 'data.csv'));
  for (const file of [filename, 'data.csv']) chmodSync(join(inputs, file), 0o444);
  chmodSync(inputs, 0o755);
  try {
    const rendered = run('docker', [
      '--host', host, 'run', '--pull=never', '--rm', '--name', name,
      '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges=true',
      '--user=65534:65534', '--pids-limit=64', '--cpus=1', '--memory=512m', '--memory-swap=512m',
      '--ulimit', `fsize=${maxOutput}:${maxOutput}`, '--log-driver=none',
      '--mount', `type=bind,source=${inputs},target=/input,readonly`,
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777', '--workdir=/tmp',
      '--env=HOME=/tmp', '--env=MPLCONFIGDIR=/tmp/matplotlib', '--env=OPENBLAS_NUM_THREADS=1',
      '--env=OMP_NUM_THREADS=1', '--entrypoint=/bin/sh', image, '-ec',
      'timeout -k 2 45 "$@" >/dev/null 2>&1; test -f /tmp/figure.svg; cat /tmp/figure.svg',
      'render', ...command, `/input/${filename}`, '/input/data.csv', '/tmp/figure.svg',
    ], { timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: maxOutput });
    if (rendered.status !== 0 || rendered.error || !rendered.stdout.length || rendered.stdout.length > maxOutput) {
      throw new Error(`Rendering failed for ${dataset}. Check the local image, script arguments, SVG export, time and size limits.`);
    }
    const candidate = join(scratch, `${dataset}.svg`);
    writeFileSync(candidate, rendered.stdout, { mode: 0o600, flag: 'wx' });
    return candidate;
  } finally {
    // A disconnected or timed-out Docker CLI can leave its container running.
    run('docker', ['--host', host, 'rm', '--force', name], { stdio: 'ignore', timeout: 5_000 });
  }
}

export function evaluateCandidate(args, run = spawnSync) {
  const [language, image, script] = args;
  if (args.length !== 3 || !['python', 'r'].includes(language) || !image || image.startsWith('-') || !script) throw new Error(usage);
  const command = language === 'python' ? ['python3', '-I', '-B'] : ['Rscript', '--vanilla'];
  const input = statSync(script);
  if (!input.isFile() || input.size > 256 * 1024) throw new Error('The candidate must be a file of at most 256 KiB.');
  const host = localDockerHost(run);
  const scratch = mkdtempSync(join(tmpdir(), 'ai4figure-candidate-'));
  const filename = language === 'python' ? 'candidate.py' : 'candidate.R';
  try {
    if (scratch.includes(',')) throw new Error('Use a temporary directory with no comma in its path.');
    // Run the same script twice. Each fresh container sees just its own read-only CSV and script.
    const source = join(scratch, filename);
    copyFileSync(script, source);
    const options = { run, host, image, source, filename, command, scratch };
    const reference = renderCandidate({ ...options, dataset: 'data.csv' });
    const variation = renderCandidate({ ...options, dataset: 'data-variation.csv' });
    const checked = run('python3', ['-I', join(directory, 'check.py'), reference, '--variation', variation], {
      stdio: 'inherit', timeout: 20_000, killSignal: 'SIGKILL',
    });
    if (checked.error) throw new Error('SVG evaluation could not finish. Check Python 3 and the output complexity.');
    return checked.status ?? 2;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.exitCode = evaluateCandidate(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
