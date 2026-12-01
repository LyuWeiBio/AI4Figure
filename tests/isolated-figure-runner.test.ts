import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SpawnSyncOptions, spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateCandidate } from '../benchmarks/figure-reproduction/run-isolated.mjs';

let root: string;
let script: string;
const socket = 'unix:///tmp/test-engine.sock';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'figure-runner-test-'));
  script = join(root, 'candidate with spaces.py');
  writeFileSync(script, 'candidate contents');
  vi.stubEnv('DOCKER_HOST', socket);
  vi.stubEnv('DOCKER_CONTEXT', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

type RendererReply = { status: number | null; stdout: Buffer; error?: Error };

function engine(reply: RendererReply, evaluatorStatus = 0) {
  let container = '';
  let inputs = '';
  const datasets: string[] = [];
  const containers = new Set<string>();
  let cleaned = 0;
  let evaluated = false;
  const run = vi.fn((command: string, args: string[], options: SpawnSyncOptions) => {
    if (command === 'python3') {
      expect(args[0]).toBe('-I');
      expect(args[1]).toMatch(/check\.py$/);
      expect(dirname(args[2])).toBe(dirname(inputs));
      expect(args[3]).toBe('--variation');
      expect(args[4]).not.toBe(args[2]);
      expect(dirname(args[4])).toBe(dirname(inputs));
      expect(readFileSync(args[2])).toEqual(reply.stdout);
      expect(readFileSync(args[4])).toEqual(reply.stdout);
      evaluated = true;
      return { status: evaluatorStatus };
    }
    expect(command).toBe('docker');
    expect(args.slice(0, 2)).toEqual(['--host', socket]);
    if (args[2] === 'rm') {
      expect(args.slice(3)).toEqual(['--force', container]);
      cleaned++;
      return { status: 0 };
    }
    expect(args[2]).toBe('run');
    expect(args).toEqual(expect.arrayContaining([
      '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges=true',
      '--user=65534:65534', '--pids-limit=64', '--memory=512m', '--cpus=1', '--entrypoint=/bin/sh',
    ]));
    expect(options).toMatchObject({ timeout: 60_000, maxBuffer: 2_000_000, killSignal: 'SIGKILL' });
    container = args[args.indexOf('--name') + 1];
    expect(containers.has(container)).toBe(false);
    containers.add(container);
    const mount = args[args.indexOf('--mount') + 1];
    inputs = /^type=bind,source=(.+),target=\/input,readonly$/.exec(mount)![1];
    const filename = args.includes('python3') ? 'candidate.py' : 'candidate.R';
    expect(readdirSync(inputs).sort()).toEqual([filename, 'data.csv']);
    expect(readFileSync(join(inputs, filename), 'utf8')).toBe('candidate contents');
    expect(statSync(join(inputs, filename)).mode & 0o222).toBe(0);
    expect(statSync(join(inputs, 'data.csv')).mode & 0o222).toBe(0);
    datasets.push(readFileSync(join(inputs, 'data.csv'), 'utf8'));
    expect(args.slice(-3)).toEqual([`/input/${filename}`, '/input/data.csv', '/tmp/figure.svg']);
    return reply;
  });
  return {
    run: run as unknown as typeof spawnSync,
    datasets,
    outcome: () => ({ cleaned, evaluated, scratchExists: existsSync(inputs) }),
  };
}

describe('isolated plotting benchmark', () => {
  it.each([['python', 0], ['r', 1]] as const)('uses a local, bounded %s image and returns the evaluator status', (language, status) => {
    const docker = engine({ status: 0, stdout: Buffer.from('<svg/>') }, status);
    expect(evaluateCandidate([language, 'local-image', script], docker.run)).toBe(status);
    expect(docker.outcome()).toEqual({ cleaned: 2, evaluated: true, scratchExists: false });
    expect(docker.datasets).toHaveLength(2);
    expect(docker.datasets[0]).toContain('Control,1,2');
    expect(docker.datasets[1]).toContain('Control,1.25,9');
  });

  it.each([
    { status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), stdout: Buffer.alloc(0) },
    { status: 124, stdout: Buffer.from('partial') },
    { status: 0, stdout: Buffer.alloc(2_000_001) },
  ])('removes the named container and temp files after timeout, failure or oversized output', (reply) => {
    const docker = engine(reply);
    expect(() => evaluateCandidate(['python', 'local-image', script], docker.run)).toThrow('Rendering failed');
    expect(docker.outcome()).toEqual({ cleaned: 1, evaluated: false, scratchExists: false });
  });

  it('rejects remote engines, image option injection, oversized scripts and directories before spawning Docker', () => {
    const run = vi.fn();
    vi.stubEnv('DOCKER_HOST', 'tcp://example.invalid:2375');
    expect(() => evaluateCandidate(['r', 'local-image', script], run)).toThrow('local Unix-socket');
    expect(() => evaluateCandidate(['r', '--volume', script], run)).toThrow('Usage');
    expect(() => evaluateCandidate(['r', 'local-image', root], run)).toThrow('256 KiB');
    writeFileSync(script, Buffer.alloc(256 * 1024 + 1));
    expect(() => evaluateCandidate(['r', 'local-image', script], run)).toThrow('256 KiB');
    expect(run).not.toHaveBeenCalled();
  });
});
