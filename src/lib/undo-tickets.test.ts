import { describe, expect, it } from 'vitest';
import { undoTickets } from './undo-tickets';

/** 观看历史面板：删掉的每一条各自能撤销一次（N-d、F6） */
describe('one undo per deleted row (N-d, F6)', () => {
  it('two rows deleted within 6 s: the first toast’s 撤销 still restores the first row; each row is restored once', () => {
    const t = undoTickets();
    const first = t.issue();
    const second = t.issue();
    expect(t.redeem(first)).toBe(true);
    // the toast and the row in the list both have 撤销: a second press does nothing
    expect(t.redeem(first)).toBe(false);
    expect(t.redeem(second)).toBe(true);
    expect(t.redeem(second)).toBe(false);
  });

  it('the order of the presses does not matter', () => {
    const t = undoTickets();
    const [a, b, c] = [t.issue(), t.issue(), t.issue()];
    expect([t.redeem(c), t.redeem(a), t.redeem(b), t.redeem(a)]).toEqual([true, true, true, false]);
  });
});
