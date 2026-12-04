/**
 * 語音播報（Web Speech API，預設 zh-TW）。
 *  - 等待 `voiceschanged`（Android Chrome 載入 voice 清單是非同步的）後，挑最佳 voice：
 *    ① lang 完全相符 ② 同語系（zh-*）③ 都沒有就不指定 voice，交給系統預設。
 *  - speak 前先 cancel（避免多筆語音排隊、連續打卡時念舊的）。
 *  - behavior.voice === false → 不出聲。
 *  - unlock()：行動瀏覽器要求在「使用者手勢」內至少 speak 一次才解鎖，這裡送出一個靜音的極短 utterance。
 *  - 不支援 speechSynthesis 時 available=false，所有方法安靜 no-op。
 */
import type { Logger, SettingsStore, Speech } from '../contracts';

/** 套用語音模板：`{name}` → 名字、`{type}` → 上班/下班。未知的 {xxx} 原樣保留。 */
export function formatVoiceText(template: string, name: string, typeText: string): string {
  // 單趟替換（用函式回傳值，避免名字內的 $& / {type} 被二次解讀）
  return String(template ?? '')
    .replace(/\{(name|type)\}/g, (_m, key: string) => (key === 'name' ? name : typeText))
    .trim();
}

function normLang(l: string): string {
  return String(l ?? '')
    .replace(/_/g, '-')
    .toLowerCase();
}

/** 從 voices 挑最適合 lang 的一個；沒有合適的回傳 undefined（讓系統用預設） */
export function pickBestVoice(voices: readonly SpeechSynthesisVoice[], lang: string): SpeechSynthesisVoice | undefined {
  if (!voices || voices.length === 0) return undefined;
  const want = normLang(lang);
  const primary = want.split('-')[0];
  const score = (v: SpeechSynthesisVoice): number => {
    const l = normLang(v.lang);
    let s = 0;
    if (l === want) s += 100;
    else if (primary && l.split('-')[0] === primary) s += 50;
    else return -1;
    if (v.localService) s += 5; // 離線可用的優先（現場網路不一定穩）
    if (v.default) s += 1;
    return s;
  };
  let best: SpeechSynthesisVoice | undefined;
  let bestScore = -1;
  for (const v of voices) {
    const s = score(v);
    if (s > bestScore) {
      best = v;
      bestScore = s;
    }
  }
  return bestScore >= 0 ? best : undefined;
}

export interface SpeechDeps {
  settings: SettingsStore;
  log: Logger;
  /** 測試注入；預設 globalThis.speechSynthesis */
  synth?: SpeechSynthesis | null;
  /** 測試注入；預設 globalThis.SpeechSynthesisUtterance */
  Utterance?: typeof SpeechSynthesisUtterance | null;
}

export function createSpeech(deps: SpeechDeps): Speech {
  const { settings, log } = deps;
  const g = globalThis as { speechSynthesis?: SpeechSynthesis; SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance };
  const synth = deps.synth === undefined ? g.speechSynthesis : deps.synth;
  const Utter = deps.Utterance === undefined ? g.SpeechSynthesisUtterance : deps.Utterance;
  const available = !!synth && typeof Utter === 'function' && typeof synth.speak === 'function';

  if (!available) {
    log.info('speech', '此瀏覽器不支援語音播報（speechSynthesis），已停用');
    return { available: false, speak() {}, cancel() {}, unlock() {} };
  }
  const s = synth as SpeechSynthesis;
  const U = Utter as typeof SpeechSynthesisUtterance;

  let voices: SpeechSynthesisVoice[] = [];
  const refreshVoices = (): void => {
    try {
      const list = s.getVoices?.() ?? [];
      if (list.length > 0) voices = list;
    } catch (e) {
      log.warn('speech', '讀取語音清單失敗', { error: String(e) });
    }
  };
  refreshVoices();
  try {
    if (typeof s.addEventListener === 'function') s.addEventListener('voiceschanged', refreshVoices);
    else s.onvoiceschanged = refreshVoices;
  } catch {
    /* 不影響播報，只是 voice 清單不會更新 */
  }

  return {
    available: true,

    speak(text: string): void {
      const cfg = settings.get().behavior;
      if (!cfg.voice) return;
      const t = (text ?? '').trim();
      if (!t) return;
      try {
        if (voices.length === 0) refreshVoices();
        s.cancel();
        const u = new U(t);
        u.lang = cfg.voiceLang;
        const v = pickBestVoice(voices, cfg.voiceLang);
        if (v) u.voice = v;
        u.rate = 1;
        u.pitch = 1;
        u.volume = 1;
        u.onerror = (ev) => {
          const err = (ev as SpeechSynthesisErrorEvent).error;
          // 'canceled' / 'interrupted' 是我們自己 cancel 造成的，不算錯誤
          if (err && err !== 'canceled' && err !== 'interrupted') log.warn('speech', '語音播報失敗', { error: err });
        };
        s.speak(u);
      } catch (e) {
        log.warn('speech', '語音播報丟出例外', { error: e instanceof Error ? e.message : String(e) });
      }
    },

    cancel(): void {
      try {
        s.cancel();
      } catch {
        /* ignore */
      }
    },

    unlock(): void {
      try {
        const u = new U(' ');
        u.volume = 0;
        u.lang = settings.get().behavior.voiceLang;
        s.speak(u);
      } catch (e) {
        log.warn('speech', '語音解鎖失敗', { error: e instanceof Error ? e.message : String(e) });
      }
    }
  };
}
