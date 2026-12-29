import { describe, expect, it } from 'vitest';
import { aggregateResults } from '@/components/video-card';
import type { SearchResultItem } from './types';
import { entryEpisode, pickEntryRow, type EntryRow } from './tv-entry';

const hit = (name: string, sourceKey: string, vodId: string, year?: string): SearchResultItem =>
  ({ name, sourceKey, vodId, year, sourceName: sourceKey, sourceUrl: `https://${sourceKey}.example/api.php/provide/vod` }) as unknown as SearchResultItem;
const rowOf = (title: string, id: string, episodeIndex: number, timestamp: number, over: Partial<EntryRow> = {}): EntryRow => ({
  id,
  title,
  episodeIndex,
  totalEpisodes: 30,
  playbackPosition: 900,
  duration: 2400,
  timestamp,
  ...over,
});
/** OK on this card starts at episode (1-based) */
const okOn = (groups: ReturnType<typeof aggregateResults>, year: string | undefined, rows: EntryRow[]) =>
  entryEpisode(pickEntryRow(groups, groups.find((g) => g.year === year)!, rows)) + 1;

describe('TV: OK on a search card carries on from the history (what the page did already)', () => {
  it('takes the row whose line is on the card, and the next episode when the last one was watched to the end', () => {
    const groups = aggregateResults([hit('狂飙', 'env_1', '1', '2023'), hit('狂飙', 'env_2', '2', '2023')]);
    expect(okOn(groups, '2023', [rowOf('狂飙', 'env_2_2', 4, 1)])).toBe(5);
    expect(okOn(groups, '2023', [rowOf('狂飙', 'env_2_2', 4, 1, { playbackPosition: 2390 })])).toBe(6);
    expect(okOn(groups, '2023', [])).toBe(1);
  });

  it("takes a row of the same title on a line not in the results when no other card has that name (another TV's line)", () => {
    const groups = aggregateResults([hit('狂飙', 'env_1', '1', '2023')]);
    expect(okOn(groups, '2023', [rowOf('狂飙', 'sub_x_9_99', 7, 1), rowOf('繁花', 'env_1_5', 2, 2)])).toBe(8);
  });
});

describe('TV: OK on a search card finds the shared row when same-name cards exist (S2)', () => {
  it('繁花: sources disagree on the year (2023, 2024, none); the row is on the no-year line the race picked', () => {
    const groups = aggregateResults([hit('繁花', 'env_1', '11', '2023'), hit('繁花', 'env_4', '44', '2023'), hit('繁花', 'env_6', '66', '2024'), hit('繁花', 'sub_x_2', '22')]);
    expect(groups.map((g) => `${g.year ?? '-'} ${g.items.length}`).sort()).toEqual(['- 1', '2023 2', '2024 1']);
    const row = rowOf('繁花', 'sub_x_2_22', 4, 2);
    expect(okOn(groups, '2023', [row])).toBe(5);
    expect(okOn(groups, undefined, [row])).toBe(5);
  });

  it('the row came from another TV on a line that is in none of these cards', () => {
    const groups = aggregateResults([hit('繁花', 'env_1', '11', '2023'), hit('繁花', 'env_6', '66', '2024')]);
    expect(okOn(groups, '2023', [rowOf('繁花', 'sub_y_7_70', 8, 3)])).toBe(9);
  });

  it('西游记: a real remake stays apart (the row sits on a line of the card with the other year)', () => {
    const groups = aggregateResults([hit('西游记', 'env_1', '1', '1986'), hit('西游记', 'env_2', '2', '2010'), hit('西游记', 'env_3', '3', '1986')]);
    const row = rowOf('西游记', 'env_3_3', 9, 1, { totalEpisodes: 25, playbackPosition: 100 });
    expect(okOn(groups, '2010', [row])).toBe(1);
    expect(okOn(groups, '1986', [row])).toBe(10);
  });
});
