/**
 * Next.js 服务启动钩子：只在 Node 运行时启动直播频道库的后台任务
 * （拉列表、整理、测活都在服务端后台跑，电视打开直播页时直接读结果）。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.LIVE_CATALOG === '0') return;
  const { startLiveCatalog } = await import('./lib/live-catalog');
  startLiveCatalog();
}
