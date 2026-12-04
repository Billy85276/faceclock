import { describe, expect, it, vi } from 'vitest';
import { createSpeech, formatVoiceText, pickBestVoice } from '../../src/core/speech';
import { createTestLogger, makeSettings } from './_data-layer-helpers';

/* ───────── 假的 Web Speech ───────── */
class FakeUtterance {
  text: string;
  lang = '';
  voice: unknown = null;
  rate = 1;
  pitch = 1;
  volume = 1;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(text: string) {
    this.text = text;
  }
}
class FakeSynth extends EventTarget {
  voices: Array<{ name: string; lang: string; localService?: boolean; default?: boolean }> = [];
  calls: string[] = [];
  spoken: FakeUtterance[] = [];
  throwOnSpeak = false;
  getVoices() {
    return this.voices;
  }
  speak(u: FakeUtterance) {
    if (this.throwOnSpeak) throw new Error('speak failed');
    this.calls.push('speak');
    this.spoken.push(u);
  }
  cancel() {
    this.calls.push('cancel');
  }
}
const v = (name: string, lang: string, extra: { localService?: boolean; default?: boolean } = {}) => ({ name, lang, ...extra }) as unknown as SpeechSynthesisVoice;

function make(opts: { voices?: ReturnType<typeof v>[]; settings?: Parameters<typeof makeSettings>[0] } = {}) {
  const synth = new FakeSynth();
  synth.voices = (opts.voices ?? []) as never;
  // 預設語音是關的（behavior.voice=false）；播報相關測試預設先打開，要測「關閉」的情況請明確傳 voice:false
  const settings = makeSettings({ behavior: { voice: true }, ...opts.settings } as never);
  const log = createTestLogger();
  const speech = createSpeech({ settings, log, synth: synth as unknown as SpeechSynthesis, Utterance: FakeUtterance as unknown as typeof SpeechSynthesisUtterance });
  return { synth, settings, log, speech };
}

describe('formatVoiceText', () => {
  it('套用 {name} 與 {type}', () => {
    expect(formatVoiceText('{name}，{type}', '阿明', '上班')).toBe('阿明，上班');
    expect(formatVoiceText('{type}，{name}', '阿明', '下班')).toBe('下班，阿明');
  });
  it('同一個佔位符出現多次都會替換；沒有佔位符就原樣', () => {
    expect(formatVoiceText('{name}{name} {type}', 'A', 'x')).toBe('AA x');
    expect(formatVoiceText('打卡成功', '阿明', '上班')).toBe('打卡成功');
    expect(formatVoiceText('', '阿明', '上班')).toBe('');
  });
  it('不認得的 {xxx} 原樣保留；去除前後空白', () => {
    expect(formatVoiceText('  {name} {other}  ', 'B', 'x')).toBe('B {other}');
  });
  it('名字內含特殊字元（$&、$1、{type}）不會被二次解讀', () => {
    expect(formatVoiceText('{name}，{type}', '$&$1', '上班')).toBe('$&$1，上班');
    expect(formatVoiceText('{name}，{type}', '{type}', '上班')).toBe('{type}，上班');
  });
  it('預設模板 + 徽章文字 = 簡短播報', () => {
    expect(formatVoiceText(makeSettings().get().behavior.voiceTemplate, '阿明', '上班')).toBe('阿明，上班');
  });
});

describe('pickBestVoice', () => {
  it('lang 完全相符優先；其次同語系 zh-*；都沒有 → undefined', () => {
    const voices = [v('en', 'en-US'), v('cn', 'zh-CN'), v('hk', 'zh-HK'), v('tw', 'zh-TW')];
    expect(pickBestVoice(voices, 'zh-TW')?.name).toBe('tw');
    expect(pickBestVoice(voices.filter((x) => x.name !== 'tw'), 'zh-TW')?.name).toBe('cn'); // 同語系，取第一個
    expect(pickBestVoice([v('en', 'en-US'), v('ja', 'ja-JP')], 'zh-TW')).toBeUndefined();
    expect(pickBestVoice([], 'zh-TW')).toBeUndefined();
  });
  it('不分大小寫、底線與連字號視為相同', () => {
    expect(pickBestVoice([v('a', 'zh_tw')], 'zh-TW')?.name).toBe('a');
    expect(pickBestVoice([v('a', 'ZH-tw'), v('b', 'zh-CN')], 'zh_TW')?.name).toBe('a');
  });
  it('同等條件下偏好離線可用（localService）的 voice', () => {
    expect(pickBestVoice([v('online', 'zh-TW'), v('local', 'zh-TW', { localService: true })], 'zh-TW')?.name).toBe('local');
    // 但「語言相符」仍比「離線」重要
    expect(pickBestVoice([v('cn-local', 'zh-CN', { localService: true }), v('tw-online', 'zh-TW')], 'zh-TW')?.name).toBe('tw-online');
  });
  it('指定其他語言', () => {
    expect(pickBestVoice([v('us', 'en-US'), v('tw', 'zh-TW')], 'en-GB')?.name).toBe('us');
  });
});

describe('createSpeech：不支援', () => {
  it('沒有 speechSynthesis → available=false，所有方法安靜 no-op', () => {
    const log = createTestLogger();
    const s = createSpeech({ settings: makeSettings(), log, synth: null, Utterance: null });
    expect(s.available).toBe(false);
    expect(() => {
      s.speak('hi');
      s.cancel();
      s.unlock();
    }).not.toThrow();
  });
  it('有 synth 但沒有 Utterance 建構式 → 也視為不支援', () => {
    const s = createSpeech({ settings: makeSettings(), log: createTestLogger(), synth: new FakeSynth() as never, Utterance: undefined as never }); // undefined = 用全域（node 沒有）
    expect(s.available).toBe(false);
    s.speak('x');
  });
});

describe('createSpeech：播報', () => {
  it('speak 前先 cancel，再以設定的 voiceLang 與最佳 voice 播報', () => {
    const { synth, speech } = make({ voices: [v('en', 'en-US'), v('tw', 'zh-TW')] });
    expect(speech.available).toBe(true);
    speech.speak('阿明，上班');
    expect(synth.calls).toEqual(['cancel', 'speak']);
    const u = synth.spoken[0];
    expect(u.text).toBe('阿明，上班');
    expect(u.lang).toBe('zh-TW');
    expect((u.voice as { name: string }).name).toBe('tw');
    expect(u.volume).toBe(1);
  });

  it('連續兩次 speak：每次都先 cancel（不排隊念舊的）', () => {
    const { synth, speech } = make({ voices: [v('tw', 'zh-TW')] });
    speech.speak('一');
    speech.speak('二');
    expect(synth.calls).toEqual(['cancel', 'speak', 'cancel', 'speak']);
  });

  it('behavior.voice === false → 完全不出聲（連 cancel 都不呼叫）；即時生效', () => {
    const { synth, speech, settings } = make({ voices: [v('tw', 'zh-TW')], settings: { behavior: { voice: false } } });
    speech.speak('不該出聲');
    expect(synth.calls).toEqual([]);
    settings.set({ behavior: { voice: true } });
    speech.speak('可以出聲');
    expect(synth.spoken.map((u) => u.text)).toEqual(['可以出聲']);
  });

  it('預設設定（behavior.voice 預設 false）→ 不出聲；到後台打開後才出聲', () => {
    const synth = new FakeSynth();
    synth.voices = [v('tw', 'zh-TW')] as never;
    const settings = makeSettings(); // 不 patch：吃預設值
    expect(settings.get().behavior.voice).toBe(false);
    const speech = createSpeech({ settings, log: createTestLogger(), synth: synth as unknown as SpeechSynthesis, Utterance: FakeUtterance as unknown as typeof SpeechSynthesisUtterance });
    speech.speak('預設不該出聲');
    expect(synth.calls).toEqual([]);
    settings.set({ behavior: { voice: true } });
    speech.speak('打開後出聲');
    expect(synth.spoken.map((u) => u.text)).toEqual(['打開後出聲']);
  });

  it('空字串 / 只有空白不播', () => {
    const { synth, speech } = make();
    speech.speak('');
    speech.speak('   ');
    expect(synth.calls).toEqual([]);
  });

  it('等待 voiceschanged：一開始沒有 voice 清單 → 不指定 voice（用系統預設）；事件後挑最佳', () => {
    const { synth, speech } = make({ voices: [] });
    speech.speak('第一次');
    expect(synth.spoken[0].voice).toBeNull();
    expect(synth.spoken[0].lang).toBe('zh-TW'); // 仍設定 lang，讓系統自己選
    synth.voices = [v('cn', 'zh-CN'), v('tw', 'zh-TW')] as never;
    synth.dispatchEvent(new Event('voiceschanged'));
    speech.speak('第二次');
    expect((synth.spoken[1].voice as { name: string }).name).toBe('tw');
  });

  it('即使沒收到 voiceschanged，speak 時發現清單已有內容也會採用', () => {
    const { synth, speech } = make({ voices: [] });
    synth.voices = [v('tw', 'zh-TW')] as never;
    speech.speak('x');
    expect((synth.spoken[0].voice as { name: string }).name).toBe('tw');
  });

  it('沒有符合語言的 voice → 不指定 voice', () => {
    const { synth, speech } = make({ voices: [v('en', 'en-US')] });
    speech.speak('x');
    expect(synth.spoken[0].voice).toBeNull();
  });

  it('依目前設定的 voiceLang 選 voice（設定即時生效）', () => {
    const { synth, speech, settings } = make({ voices: [v('tw', 'zh-TW'), v('us', 'en-US')] });
    settings.set({ behavior: { voiceLang: 'en-US' } });
    speech.speak('hello');
    expect(synth.spoken[0].lang).toBe('en-US');
    expect((synth.spoken[0].voice as { name: string }).name).toBe('us');
  });

  it('cancel() 轉呼叫 synth.cancel；synth 丟例外也不外洩', () => {
    const { synth, speech } = make();
    speech.cancel();
    expect(synth.calls).toEqual(['cancel']);
    synth.cancel = () => {
      throw new Error('x');
    };
    expect(() => speech.cancel()).not.toThrow();
  });

  it('speak 丟例外：不外洩，記錄 warn', () => {
    const { synth, speech, log } = make({ voices: [v('tw', 'zh-TW')] });
    synth.throwOnSpeak = true;
    expect(() => speech.speak('x')).not.toThrow();
    expect(log.entries.some((e) => e.level === 'warn' && e.tag === 'speech')).toBe(true);
  });

  it('播報錯誤事件：canceled / interrupted 不算錯，其餘記 warn', () => {
    const { synth, speech, log } = make({ voices: [v('tw', 'zh-TW')] });
    speech.speak('x');
    const u = synth.spoken[0];
    u.onerror?.({ error: 'canceled' });
    u.onerror?.({ error: 'interrupted' });
    expect(log.entries.filter((e) => e.level === 'warn')).toHaveLength(0);
    u.onerror?.({ error: 'synthesis-failed' });
    expect(log.entries.filter((e) => e.level === 'warn')).toHaveLength(1);
  });

  it('unlock()：送出一個靜音的極短 utterance，且不 cancel（不會打斷正在播的語音）；即使 voice 關閉也可解鎖', () => {
    const { synth, speech } = make({ settings: { behavior: { voice: false } } });
    speech.unlock();
    expect(synth.calls).toEqual(['speak']);
    expect(synth.spoken[0].volume).toBe(0);
    expect(synth.spoken[0].text.length).toBeLessThanOrEqual(1);
  });

  it('unlock() 丟例外不外洩', () => {
    const { synth, speech } = make();
    synth.throwOnSpeak = true;
    expect(() => speech.unlock()).not.toThrow();
  });

  it('沒有 addEventListener 的舊式 synth 改用 onvoiceschanged', () => {
    const settings = makeSettings({ behavior: { voice: true } });
    const synth = { voices: [] as unknown[], getVoices() { return this.voices; }, speak: vi.fn(), cancel: vi.fn(), onvoiceschanged: null as null | (() => void) };
    const s = createSpeech({ settings, log: createTestLogger(), synth: synth as never, Utterance: FakeUtterance as never });
    expect(typeof synth.onvoiceschanged).toBe('function');
    synth.voices = [v('tw', 'zh-TW')];
    synth.onvoiceschanged?.();
    s.speak('x');
    expect((synth.speak.mock.calls[0][0] as FakeUtterance).voice).toMatchObject({ name: 'tw' });
  });
});
