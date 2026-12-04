/**
 * 檢測模式測試台：真實 recognition service ＋ 假 settings / db ＋ 真實事件匯流排。
 *
 * 網址參數：
 *   mockCam=1       合成鏡頭（預設只有 empty 場景）
 *   mockScene=<id>  預設場景
 *   theme=dark      暗色主題（預設亮）
 *   open=1          載入後自動開啟檢測模式
 *   only=1          自動開啟時為「僅檢測」
 *   cfg=<json>      覆寫設定
 *
 * `window.__det`：給自動化測試驅動；`calls` 記錄 recognition 的關鍵呼叫（還原驗證用），
 * `subs` 是目前仍有效的訂閱數（洩漏驗證用），`punches` 是模擬打卡服務實際寫入的筆數。
 */
import type { AppContext, Employee, FaceMeshSnapshot, MatchResultInfo, PunchRecord, RecognitionEvent, PowerMode, RecognitionService, RecognitionTelemetry } from '../src/contracts';
import { createEventBus } from '../src/core/event-bus';
import { createRecognitionService } from '../src/recognition';
import { createDetectMode } from '../src/ui/detect';
import { detectTab } from '../src/ui/admin/tabs/detect';
import '../src/ui/admin/admin.css';
import { createCollectingLogger, createMemoryRepository, createMemorySettings } from './recognition-fakes';

const q = new URLSearchParams(location.search);
const w = window as unknown as Record<string, unknown>;
let cfg: Record<string, unknown> | undefined;
try {
  const raw = q.get('cfg');
  if (raw) cfg = JSON.parse(raw);
} catch {
  /* ignore */
}
if (q.get('theme') === 'dark') document.documentElement.dataset.theme = 'dark';

const settings = createMemorySettings(cfg as never);
const repo = createMemoryRepository();
const log = createCollectingLogger();
const bus = createEventBus();
const base = createRecognitionService({ settings, db: repo, log });

/** 記錄 recognition 的關鍵呼叫與訂閱數（以 Proxy 包起來，檢測模式拿到的是這個） */
const calls: Array<{ fn: string; arg?: unknown; at: number }> = [];
const subs: Record<string, number> = {};
const SUB_FNS = ['onTelemetry', 'onEvent', 'onRunState', 'onModuleState', 'onMatchResult', 'onMesh'];
const recognition = new Proxy(base, {
  get(target, prop, receiver) {
    const v = Reflect.get(target, prop, receiver);
    if (typeof prop !== 'string' || typeof v !== 'function') return v;
    if (prop === 'setPunchEnabled' || prop === 'setMeshCapture') {
      return (arg: boolean) => {
        calls.push({ fn: prop, arg, at: Date.now() });
        return (v as (a: boolean) => void).call(target, arg);
      };
    }
    if (SUB_FNS.includes(prop)) {
      return (cb: unknown) => {
        const un = (v as (c: unknown) => () => void).call(target, cb);
        subs[prop] = (subs[prop] ?? 0) + 1;
        let done = false;
        return () => {
          if (!done) {
            done = true;
            subs[prop]--;
          }
          un();
        };
      };
    }
    return (v as (...a: unknown[]) => unknown).bind(target);
  }
}) as RecognitionService;

/* ───── 模擬 main.ts 的接線：recognition.onEvent → bus → 假打卡服務 → punch:outcome ───── */
const events: RecognitionEvent[] = [];
const punchRecords: PunchRecord[] = [];
base.onEvent((ev) => {
  events.push(ev);
  bus.emit('recognition:event', ev);
});
bus.on('recognition:event', async (ev) => {
  if (!ev.employeeId) {
    bus.emit('punch:outcome', { outcome: { kind: 'unknown', score: ev.score }, ev });
    return;
  }
  const employee = await repo.getEmployee(ev.employeeId);
  if (!employee) return;
  const rec: PunchRecord = {
    id: crypto.randomUUID(),
    employeeId: employee.id,
    employeeName: employee.name,
    type: punchRecords.length % 2 === 0 ? 'in' : 'out',
    ts: ev.ts,
    source: 'face',
    score: ev.score,
    deviceId: 'harness'
  };
  punchRecords.push(rec);
  bus.emit('punch:outcome', { outcome: { kind: 'punched', record: rec, employee }, ev });
});
const busLog: string[] = [];
bus.on('detect:opened', (p) => busLog.push(`opened:${p.punchEnabled}`));
bus.on('detect:closed', () => busLog.push('closed'));

const detect = createDetectMode({ settings, recognition, db: repo, bus, log });

/* ───── 簡單控制列 ───── */
const bar = document.getElementById('bar')!;
const mk = (text: string, fn: () => void) => {
  const b = document.createElement('button');
  b.textContent = text;
  b.onclick = fn;
  bar.append(b);
};
mk('開啟檢測（打卡）', () => detect.open({ punchEnabled: true }));
mk('開啟檢測（僅檢測）', () => detect.open({ punchEnabled: false }));
mk('關閉', () => detect.close());
mk('模擬後台開啟(punch=false)', () => base.setPunchEnabled(false));
mk('模擬後台關閉(punch=true)', () => base.setPunchEnabled(true));
for (const m of ['active', 'dim', 'sleep'] as PowerMode[]) mk(`power:${m}`, () => bus.emit('power:mode', m));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let lastTelemetryAt = 0;
base.onTelemetry(() => (lastTelemetryAt = Date.now()));

async function saveEmployee(name: string, embeddings: number[][], thumb?: string, alias?: string): Promise<Employee> {
  const now = Date.now();
  const emp: Employee = { id: crypto.randomUUID(), name, alias, active: true, embeddings, embeddingModel: 'faceres', thumb, createdAt: now, updatedAt: now };
  await repo.putEmployee(emp);
  await base.reloadGallery();
  return emp;
}

async function waitFreshFrame(timeoutMs = 20000) {
  const t0 = Date.now();
  const mark = lastTelemetryAt;
  let n = 0;
  const un = base.onTelemetry(() => n++);
  while (n < 2 && Date.now() - t0 < timeoutMs) await sleep(40);
  un();
  return mark;
}

/**
 * 「受控」的檢測模式（給 e2e 做決定性的畫面 / 流程驗證）：
 * 真實的相機畫面與網格（來自 base），但 telemetry 可被覆寫（force）、比對結果可手動注入、
 * 並有自己的 bus 與自己的「打卡開關」狀態（可預設成 false 來模擬「後台開啟中」）。
 */
function makeStub(initialPunch = true) {
  const forced: Partial<RecognitionTelemetry> = {};
  let last: RecognitionTelemetry | null = null;
  const tcbs = new Set<(t: RecognitionTelemetry) => void>();
  const mcbs = new Set<(r: MatchResultInfo) => void>();
  const stubCalls: Array<{ fn: string; arg?: unknown }> = [];
  const stubSubs = { tel: 0, match: 0 };
  let punch = initialPunch;
  let frozen: FaceMeshSnapshot | null = null;
  const bus2 = createEventBus();
  const emitT = () => {
    if (!last) return;
    const t = { ...last, ...forced };
    for (const cb of [...tcbs]) cb(t);
  };
  const un = base.onTelemetry((t) => {
    last = t;
    emitT();
  });
  const rec = new Proxy(base, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (prop === 'onTelemetry')
        return (cb: (t: RecognitionTelemetry) => void) => {
          tcbs.add(cb);
          stubSubs.tel++;
          if (last) cb({ ...last, ...forced });
          return () => {
            if (tcbs.delete(cb)) stubSubs.tel--;
          };
        };
      if (prop === 'onMatchResult')
        return (cb: (r: MatchResultInfo) => void) => {
          mcbs.add(cb);
          stubSubs.match++;
          return () => {
            if (mcbs.delete(cb)) stubSubs.match--;
          };
        };
      if (prop === 'setPunchEnabled')
        return (a: boolean) => {
          stubCalls.push({ fn: 'setPunchEnabled', arg: a });
          punch = a;
        };
      if (prop === 'getPunchEnabled') return () => punch;
      if (prop === 'getLastMesh') return () => frozen ?? base.getLastMesh();
      if (prop === 'setMeshCapture')
        return (a: boolean) => {
          stubCalls.push({ fn: 'setMeshCapture', arg: a });
          base.setMeshCapture?.(a);
        };
      if (typeof v === 'function') return (v as (...a: unknown[]) => unknown).bind(target);
      return v;
    }
  }) as RecognitionService;
  const d = createDetectMode({ settings, recognition: rec, db: repo, bus: bus2, log });
  return {
    detect: d,
    bus: bus2,
    calls: stubCalls,
    subs: stubSubs,
    punch: () => punch,
    force(o: Partial<RecognitionTelemetry>) {
      for (const k of Object.keys(forced)) delete (forced as Record<string, unknown>)[k];
      Object.assign(forced, o);
      emitT();
    },
    push: emitT,
    match(r: Partial<MatchResultInfo> & { employeeId: string | null; score: number }) {
      const full: MatchResultInfo = { ts: Date.now(), emitted: true, ...r };
      for (const cb of [...mcbs]) cb(full);
    },
    setHold: (ms: number) => d.setResultHoldMs(ms),
    /** 把目前的網格複製一份固定下來（效能量測時搭配 service.stop()，排除推論的干擾）；回傳是否成功 */
    freezeMesh() {
      const m = base.getLastMesh();
      if (!m) return false;
      frozen = { ...m, points: Float32Array.from(m.points as ArrayLike<number>), box: { ...m.box }, irisL: m.irisL && { ...m.irisL }, irisR: m.irisR && { ...m.irisR } };
      return true;
    },
    unfreezeMesh() {
      frozen = null;
    },
    dispose() {
      d.close();
      un();
    }
  };
}

/** 在假的後台外殼裡掛載「檢測模式」分頁（模擬主程式：後台關閉 → 打卡還原為啟用） */
const tabCalls: string[] = [];
let tabWrap: HTMLElement | null = null;
let tabUnmount: (() => void) | void = undefined;
function mountTab(darkTheme = false) {
  unmountTab();
  const wrap = document.createElement('div');
  wrap.className = 'sc-admin';
  wrap.setAttribute('data-testid', 'fake-admin');
  const main = document.createElement('div');
  main.className = 'sc-admin-main';
  wrap.append(main);
  document.body.append(wrap);
  tabWrap = wrap;
  if (darkTheme) document.documentElement.dataset.theme = 'dark';
  const ctx = {
    admin: {
      open() {},
      close() {
        tabCalls.push('admin.close');
        wrap.remove();
        base.setPunchEnabled(true);
      },
      isOpen: () => wrap.isConnected,
      peek() {}
    },
    detect
  } as unknown as AppContext;
  tabUnmount = detectTab.mount(main, ctx);
}
function unmountTab() {
  if (typeof tabUnmount === 'function') tabUnmount();
  tabUnmount = undefined;
  tabWrap?.remove();
  tabWrap = null;
}

w.__det = {
  mountTab,
  unmountTab,
  tabCalls,
  makeStub,
  service: base,
  recognition,
  settings,
  repo,
  bus,
  detect,
  log,
  calls,
  subs,
  events,
  punches: punchRecords,
  busLog,
  sleep,
  waitFreshFrame,
  async enrollEmployee(name: string, scenes: string[], alias?: string) {
    const embeddings: number[][] = [];
    let thumb: string | undefined;
    for (const scene of scenes) {
      await base.mock!.setScene(scene);
      let ok = false;
      for (let attempt = 0; attempt < 8 && !ok; attempt++) {
        await waitFreshFrame();
        const cap = await base.captureEnrollment();
        if (cap.ok && cap.embedding) {
          embeddings.push(cap.embedding);
          thumb ??= cap.thumb;
          ok = true;
        }
      }
      if (!ok) throw new Error(`建檔失敗 ${name} / ${scene}`);
    }
    return (await saveEmployee(name, embeddings, thumb, alias)).id;
  }
};

if (q.get('mockCam') === '1') {
  const box = document.getElementById('scenes')!;
  const render = () => {
    box.innerHTML = '';
    for (const id of base.mock?.scenes() ?? []) {
      const b = document.createElement('button');
      b.textContent = id;
      if (id === base.mock!.currentScene()) b.className = 'active';
      b.onclick = async () => {
        await base.mock!.setScene(id);
        render();
      };
      box.append(b);
    }
  };
  base.onRunState((s) => s === 'running' && render());
}
void base.start().then(() => {
  if (q.get('open') === '1') detect.open({ punchEnabled: q.get('only') !== '1' });
});
w.__detReady = true;
