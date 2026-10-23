import { describe, expect, it } from 'vitest';
import { HOLD_H_MS, HOLD_V_MS, shouldPassKey } from './tv-key-repeat';

describe('电视按住方向键节流', () => {
  it('单按一律放行', () => {
    expect(shouldPassKey('ArrowUp', false, 0, { key: 'ArrowUp', at: 0 })).toBe(true);
  });
  it('按住 ↑↓：每行停 HOLD_V_MS 才放下一次', () => {
    const last = { key: 'ArrowDown', at: 1000 };
    expect(shouldPassKey('ArrowDown', true, 1000 + 50, last)).toBe(false);
    expect(shouldPassKey('ArrowDown', true, 1000 + HOLD_V_MS - 1, last)).toBe(false);
    expect(shouldPassKey('ArrowDown', true, 1000 + HOLD_V_MS, last)).toBe(true);
  });
  it('按住 ←→：间隔更短', () => {
    const last = { key: 'ArrowRight', at: 0 };
    expect(HOLD_H_MS).toBeLessThan(HOLD_V_MS);
    expect(shouldPassKey('ArrowRight', true, HOLD_H_MS, last)).toBe(true);
    expect(shouldPassKey('ArrowRight', true, HOLD_H_MS - 1, last)).toBe(false);
  });
  it('换了方向马上放行', () => {
    expect(shouldPassKey('ArrowUp', true, 10, { key: 'ArrowDown', at: 0 })).toBe(true);
  });
  it('其他键不管', () => {
    expect(shouldPassKey('Enter', true, 1, { key: 'Enter', at: 0 })).toBe(true);
  });
});
