export function createLatestOperationGate() {
  let generation = 0;
  let pending = false;
  return {
    begin() {
      generation += 1;
      pending = true;
      return generation;
    },
    isCurrent(candidate: number) {
      return candidate === generation;
    },
    finish(candidate: number) {
      if (candidate !== generation) return false;
      pending = false;
      return true;
    },
    invalidate() {
      generation += 1;
      pending = false;
    },
    isPending() {
      return pending;
    },
  };
}
