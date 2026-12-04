// 測試資源節流（使用者要求：測試不能把電腦效能吃滿）
//  1) 全域互斥鎖：同一時間只允許 1 個無頭瀏覽器在跑（同時跑多個 e2e 會互相排隊）
//  2) 低優先權 + 限制 CPU 核心：把瀏覽器整個行程樹降到「低於正常」，且只准用最後 ~25% 的邏輯核心
// 以環境變數 FACECLOCK_NO_THROTTLE=1 可關閉（不建議）。
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';

const LOCK_DIR = join(tmpdir(), 'faceclock-e2e-lock');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 取得全域鎖（最多等 30 分鐘）；回傳釋放函式 */
export async function acquireBrowserSlot(label = '') {
  if (process.env.FACECLOCK_NO_THROTTLE === '1') return () => {};
  const t0 = Date.now();
  for (;;) {
    try {
      mkdirSync(LOCK_DIR);
      writeFileSync(join(LOCK_DIR, 'owner'), JSON.stringify({ pid: process.pid, label, at: Date.now() }));
      break;
    } catch {
      // 已被占用：檢查持有者是否還活著，死了就清掉
      try {
        const o = JSON.parse(readFileSync(join(LOCK_DIR, 'owner'), 'utf8'));
        if (!pidAlive(o.pid) || Date.now() - o.at > 25 * 60_000) rmSync(LOCK_DIR, { recursive: true, force: true });
      } catch {
        if (!existsSync(join(LOCK_DIR, 'owner')) && Date.now() - t0 > 3000) rmSync(LOCK_DIR, { recursive: true, force: true });
      }
      if (Date.now() - t0 > 30 * 60_000) throw new Error('等待瀏覽器名額逾時（30 分鐘）');
      await sleep(1500);
    }
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { rmSync(LOCK_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  process.once('exit', release);
  process.once('SIGINT', () => { release(); process.exit(130); });
  return release;
}

/** 以 PowerShell 把 rootPid 及其所有子孫行程降為低優先權並限制核心 */
function sweep(rootPid) {
  const total = cpus().length;
  const use = Math.max(2, Math.floor(total / 4));
  // 用最後 use 顆邏輯核心（混合架構 CPU 上通常是 E 核心）
  let mask = 0n;
  for (let i = total - use; i < total; i++) mask |= 1n << BigInt(i);
  const ps = `
$root=${rootPid}; $mask=[int64]${mask.toString()};
$all=Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId;
$ids=New-Object System.Collections.Generic.HashSet[int]; [void]$ids.Add($root);
do { $n=0; foreach($p in $all){ if($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)){ [void]$ids.Add([int]$p.ProcessId); $n++ } } } while($n -gt 0);
foreach($i in $ids){ try{ $pr=Get-Process -Id $i -ErrorAction Stop; $pr.PriorityClass='BelowNormal'; $pr.ProcessorAffinity=[IntPtr]$mask }catch{} }`;
  execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true }, () => {});
}

/** 啟動後定期降權（新產生的 renderer / GPU 行程也會被抓到） */
export function throttleProcessTree(rootPid) {
  if (process.env.FACECLOCK_NO_THROTTLE === '1' || !rootPid) return () => {};
  sweep(rootPid);
  const iv = setInterval(() => sweep(rootPid), 5000);
  iv.unref?.();
  return () => clearInterval(iv);
}
