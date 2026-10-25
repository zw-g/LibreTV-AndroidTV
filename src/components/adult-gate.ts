/**
 * 18+ 专区的解锁状态（只在这台设备的这次会话里有效）。
 * 用 sessionStorage：关掉 app / 浏览器标签页就锁上；另外 30 分钟后也自动上锁。
 */

export const ADULT_UNLOCK_MS = 30 * 60_000;
const KEY = 'libretv-adult-unlock';

export function readAdultUnlock(): boolean {
  try {
    const at = parseInt(sessionStorage.getItem(KEY) || '0', 10);
    return at > 0 && Date.now() - at < ADULT_UNLOCK_MS;
  } catch {
    return false;
  }
}

export function writeAdultUnlock(): void {
  try {
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    /* 存不了就每次都输密码 */
  }
}

export function clearAdultUnlock(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* 忽略 */
  }
}
