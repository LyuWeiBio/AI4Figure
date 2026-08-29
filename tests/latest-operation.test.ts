import { describe, expect, it } from 'vitest';
import { createLatestOperationGate } from '@/lib/client/latest-operation';

describe('latest asynchronous operation gate', () => {
  it('keeps a newer selection pending when an older inspection finishes', () => {
    const gate = createLatestOperationGate();
    const first = gate.begin();
    const second = gate.begin();
    expect(gate.finish(first)).toBe(false);
    expect(gate.isPending()).toBe(true);
    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);
    expect(gate.finish(second)).toBe(true);
    expect(gate.isPending()).toBe(false);
  });

  it('invalidates a pending operation without accepting its late completion', () => {
    const gate = createLatestOperationGate();
    const generation = gate.begin();
    gate.invalidate();
    expect(gate.isPending()).toBe(false);
    expect(gate.finish(generation)).toBe(false);
  });
});
