import { useEffect, useRef, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorText, type Draft } from "./api";

interface View {
  draft: Draft;
  ready: boolean;
  conflict?: Draft;
  error?: string;
}

// 一个窗口对每个人格至多有一次写入在途，后续按键合并到下一次。
// 切换人格时保留这个队列，迟到的回执只能改动它原来的草稿。
class DraftStore {
  private value: View = { draft: { version: 0, text: "", items: [] }, ready: false };
  private listeners = new Set<() => void>();
  private writing?: Promise<void>;
  private latest?: Draft;
  private dirty = false;
  constructor(readonly persona: string) {}

  read = () => this.value;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(view: View) {
    this.value = view;
    this.listeners.forEach((fn) => fn());
  }
  receive(draft: Draft) {
    if (this.latest && this.latest.version > draft.version) return;
    this.latest = draft;
    if (this.dirty || this.writing) return;
    if (!this.value.ready || draft.version > this.value.draft.version) {
      this.publish({ ...this.value, draft, ready: true, error: undefined });
    }
  }
  async refresh() {
    try {
      this.receive(await api.draftGet(this.persona));
    } catch (reason) {
      // 未同步的输入必须仍然可编辑，否则读取失败后既无法修改也无法重试写入。
      this.publish({ ...this.value, error: errorText(reason), ready: this.dirty || !!this.writing });
    }
  }
  change = (patch: Partial<Draft>) => {
    if (!this.value.ready || this.value.conflict) return;
    this.dirty = true;
    this.publish({ ready: true, draft: { ...this.value.draft, ...patch } });
    void this.flush().catch(() => {});
  };
  resolve = (useMine: boolean) => {
    const { draft, conflict } = this.value;
    this.publish({ draft, ready: true });
    if (useMine && conflict) this.change({ ...conflict, version: draft.version });
  };
  private async write() {
    while (this.dirty) {
      const sent = this.value.draft;
      const [accepted, remote] = await api.draftPut(this.persona, sent);
      this.receive(remote);
      const local = this.value.draft;
      this.dirty = false;
      if (!accepted) {
        this.publish({ ready: true, draft: this.latest!, conflict: local });
        return;
      }
      if (local === sent) {
        this.publish({ ready: true, draft: this.latest! });
      } else {
        // 图片首次写入后只传引用。版本必须沿用自己的回执，不能跨过另一窗口的修改。
        const uploaded = new Set(sent.items.map((item) => item.key));
        const items = local.items.map((item) => (uploaded.has(item.key) ? { ...item, image: undefined } : item));
        this.dirty = true;
        this.publish({ ready: true, draft: { ...local, version: remote.version, items } });
      }
    }
  }
  async flush(): Promise<Draft> {
    while (this.writing || this.dirty) {
      if (!this.writing) {
        this.writing = this.write()
          .catch((reason) => {
            this.publish({ ...this.value, error: errorText(reason) });
            throw reason;
          })
          .finally(() => {
            this.writing = undefined;
            if (this.latest) this.receive(this.latest);
          });
      }
      await this.writing;
    }
    if (!this.value.ready || this.value.conflict) throw new Error("请先核对草稿");
    return this.value.draft;
  }
}

export function useDraft(persona: string) {
  const stores = useRef(new Map<string, DraftStore>());
  if (!stores.current.has(persona)) stores.current.set(persona, new DraftStore(persona));
  const store = stores.current.get(persona)!;
  const view = useSyncExternalStore(store.subscribe, store.read);
  useEffect(() => {
    if (!persona) return;
    const unlisten = listen<[string, Draft]>("draft-changed", ({ payload: [id, draft] }) => {
      stores.current.get(id)?.receive(draft);
    });
    void unlisten.then(() => store.refresh());
    return () => void unlisten.then((fn) => fn());
  }, [store, persona]);
  return { ...view, store };
}
