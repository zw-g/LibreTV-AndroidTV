/**
 * 观看历史面板的「撤销」：删掉的每一条各自能撤销一次。提示条和列表里各有一个「撤销」，按到哪个都只恢复一次；
 * 连着删几条时，前面那条的提示条照样能撤销（以前只认最后删的那一条）。
 */
export function undoTickets() {
  let last = 0;
  const open = new Set<number>();
  return {
    /** 删了一条：给它一张票 */
    issue(): number {
      last += 1;
      open.add(last);
      return last;
    },
    /** 撤销：这张票还在就收回、返回 true（每张只能用一次） */
    redeem(ticket: number): boolean {
      return open.delete(ticket);
    },
  };
}
