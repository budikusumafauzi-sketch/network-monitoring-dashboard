import { describe, it, expect } from 'vitest';

describe('frontend tooling smoke test', () => {
  it('runs in jsdom environment', () => {
    expect(typeof document.createElement).toBe('function');
  });
});
