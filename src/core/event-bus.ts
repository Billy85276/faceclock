import type { AppEvents, EventBus, Unsub } from '../contracts';

export function createEventBus(): EventBus {
  const map = new Map<string, Set<(p: unknown) => void>>();
  return {
    on<K extends keyof AppEvents>(type: K, cb: (payload: AppEvents[K]) => void): Unsub {
      let set = map.get(type as string);
      if (!set) map.set(type as string, (set = new Set()));
      set.add(cb as (p: unknown) => void);
      return () => set!.delete(cb as (p: unknown) => void);
    },
    emit<K extends keyof AppEvents>(type: K, payload: AppEvents[K]): void {
      const set = map.get(type as string);
      if (!set) return;
      for (const cb of [...set]) {
        try {
          cb(payload);
        } catch (e) {
          console.error('[bus]', type, e);
        }
      }
    }
  };
}
