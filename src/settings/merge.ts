import type { SettingsIn, SettingsView } from "../shared/api";

export function editable(view: SettingsView): SettingsIn {
  const {
    revision,
    captureLockedProcesses,
    captureLockedTitleKeywords,
    skins,
    picturesDir,
    providers,
    ...draft
  } = view;
  return { ...draft, providers: providers.map(({ hasKey, reasoningIgnored, ...provider }) => provider) };
}

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export interface Conflict {
  path: string[];
  local: unknown;
  remote: unknown;
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// 人格与服务商有稳定 id，按 id 合并。没有稳定 id 的有序清单整体核对，避免把两条提醒拼到一起。
export function mergeSettings(base: SettingsIn, local: SettingsIn, remote: SettingsIn, pending: Conflict[] = []) {
  const conflicts: Conflict[] = [];
  function merge(a: unknown, b: unknown, c: unknown, path: string[]): unknown {
    if (same(b, c) || same(a, b)) return c;
    if (record(a) && record(b) && record(c)) {
      const result: Record<string, unknown> = {};
      for (const key of new Set([...Object.keys(c), ...Object.keys(b)])) {
        const value = merge(a[key], b[key], c[key], [...path, key]);
        if (value !== undefined) result[key] = value;
      }
      return result;
    }
    if (
      path.length === 1 &&
      ["providers", "personas"].includes(path[0]) &&
      Array.isArray(a) &&
      Array.isArray(b) &&
      Array.isArray(c)
    ) {
      // 数字形式的 id 在普通对象中会被自动排序。保持已保存的顺序，再追加本地新增项。
      const byId = (list: { id: string }[]) => new Map(list.map((item) => [item.id, item]));
      const original = byId(a);
      const edited = byId(b);
      const incoming = byId(c);
      const result = [];
      for (const id of new Set([...incoming.keys(), ...edited.keys()])) {
        const item = merge(original.get(id), edited.get(id), incoming.get(id), [...path, id]);
        if (item !== undefined) result.push(item);
      }
      return result;
    }
    if (!same(a, c) || pending.some((item) => same(item.path, path)))
      conflicts.push({ path, local: b, remote: c });
    return b;
  }
  const draft = merge(base, local, remote, []) as SettingsIn;
  return { draft, conflicts };
}

export function acceptRemote(draft: SettingsIn, { path, remote }: Conflict): SettingsIn {
  function replace(value: unknown, [key, ...rest]: string[]): unknown {
    if (key === undefined) return remote;
    if (Array.isArray(value)) {
      const index = value.findIndex((item) => item.id === key);
      if (index === -1) return [...value, remote];
      if (remote === undefined && !rest.length) return value.filter((item) => item.id !== key);
      return value.map((item, i) => (i === index ? replace(item, rest) : item));
    }
    if (!record(value)) return value;
    return { ...value, [key]: replace(value[key], rest) };
  }
  return replace(draft, path) as SettingsIn;
}
