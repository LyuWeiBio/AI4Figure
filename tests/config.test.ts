import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { securityHeaders } from '@/lib/security-headers';

describe('local production configuration', () => {
  it('binds the production start command to loopback only', () => {
    const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: { start: string; prestart: string } };
    expect(packageJson.scripts.start).toContain('--hostname 127.0.0.1');
    expect(packageJson.scripts.prestart).toContain('check:node');
    expect(readFileSync(new URL('../.npmrc', import.meta.url), 'utf8')).toContain('engine-strict=true');
  });

  it('keeps npm scripts runnable without a POSIX shell', () => {
    const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };
    for (const [name, command] of Object.entries(packageJson.scripts)) {
      expect(command, name).not.toMatch(/\$\{|\$PPID|\bexec\s|\bexport\s|;/);
    }
  });

  it('does not allow arbitrary WebSocket destinations outside development', () => {
    const csp = securityHeaders.find((header) => header.key === 'Content-Security-Policy')?.value || '';
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toMatch(/connect-src[^;]*(?:ws:|wss:)/);
  });

  it('no longer configures the Cloudflare Workers runtime', () => {
    const viteConfig = readFileSync(new URL('../vite.config.ts', import.meta.url), 'utf8');
    expect(viteConfig).not.toContain('@cloudflare/vite-plugin');
  });
});
