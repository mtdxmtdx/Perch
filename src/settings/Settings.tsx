import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorText, type SettingsIn, type SettingsView } from "../shared/api";
import { GeneralTab } from "./General";
import { ModelsTab, ParamsTab } from "./Models";
import { PersonasTab, MemoryTab, CompanionTab } from "./Characters";
import { VoiceTab, AwarenessTab } from "./Voice";
import { AgentsTab, ToolsTab } from "./Tools";
import { editable, mergeSettings, same, acceptRemote, type Conflict } from "./merge";
import "./settings.css";

const groups = [
  { title: "常规与外观", tabs: { general: "桌面与启动" } },
  { title: "角色与陪伴", tabs: { personas: "角色详情", companion: "陪伴与提醒", memory: "共享记忆" } },
  { title: "对话与模型", tabs: { models: "模型服务", params: "对话参数" } },
  { title: "语音与感知", tabs: { voice: "录音与朗读", awareness: "看屏与隐私" } },
  { title: "工具与集成", tabs: { tools: "文件与生图", agents: "编程助手" } },
];
const labels: Record<keyof SettingsIn, string> = {
  providers: "模型服务",
  roles: "模型用途",
  activePersona: "当前角色",
  personas: "角色",
  chat: "对话参数",
  tools: "工具",
  image: "生图",
  voice: "录音",
  agents: "编程助手",
  proactive: "陪伴",
  awareness: "看屏",
  timezone: "时区",
  tts: "朗读",
  theme: "外观",
};
interface Form {
  saved: SettingsView;
  draft: SettingsIn;
  conflicts: Conflict[];
}

export function Settings() {
  const [tab, setTab] = useState("models");
  const [form, setForm] = useState<Form>();
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [hotkey, setHotkey] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const ticket = useRef(0);
  const [selection, setSelection] = useState(0);
  const main = useRef<HTMLElement>(null);
  const group = groups.find((group) => Object.hasOwn(group.tabs, tab)) ?? groups[2];
  const load = useCallback(async (reset = false) => {
    const request = ++ticket.current;
    try {
      const saved = await api.settingsGet();
      if (request !== ticket.current) return;
      const remote = editable(saved);
      setForm((prev) => {
        if (!prev || reset) return { saved, draft: remote, conflicts: [] };
        return { saved, ...mergeSettings(editable(prev.saved), prev.draft, remote, prev.conflicts) };
      });
    } catch (reason) {
      setError(errorText(reason));
    }
  }, []);
  useEffect(() => {
    const subs = [
      listen("settings-changed", () => {
        if (!saving.current) void load();
      }),
      listen<string>("settings-tab", ({ payload }) => {
        if (groups.some((g) => Object.hasOwn(g.tabs, payload))) {
          setTab(payload);
          setSelection((n) => n + 1);
        }
      }),
    ];
    void load();
    return () => subs.forEach((sub) => void sub.then((fn) => fn()));
  }, [load]);
  useEffect(() => {
    main.current?.scrollTo(0, 0);
  }, [tab, selection]);
  if (!form)
    return (
      <div role="status">
        {error || "正在读取设置…"}
        {error && <button onClick={() => void load()}>重试</button>}
      </div>
    );
  const { draft, saved, conflicts } = form;
  const original = editable(saved);
  const changes = (Object.keys(labels) as (keyof SettingsIn)[])
    .filter((key) => !same(draft[key], original[key]))
    .map((key) => labels[key]);
  const pendingKeys = draft.providers.filter((p) => p.kind !== "antigravity" && keys[p.id]?.trim());
  const dirty = !!(changes.length || pendingKeys.length);
  const update = (edit: (draft: SettingsIn) => SettingsIn) => {
    setForm((old) => old && { ...old, draft: edit(old.draft) });
    setStatus("");
    setError("");
  };
  const resolve = (conflict: Conflict, remote: boolean) => {
    setForm({
      ...form,
      draft: remote ? acceptRemote(draft, conflict) : draft,
      conflicts: conflicts.filter((c) => c !== conflict),
    });
  };
  const save = async () => {
    if (saving.current || conflicts.length) return;
    setBusy(true);
    saving.current = true;
    setError("");
    const failed: Record<string, string> = {};
    const messages: string[] = [];
    try {
      if (changes.length) {
        const issue = await api.settingsSave(draft, saved.revision);
        if (
          issue ||
          draft.voice.enabled !== original.voice.enabled ||
          draft.voice.hotkey !== original.voice.hotkey
        ) {
          setHotkey(issue ?? "");
        }
      }
      for (const provider of pendingKeys) {
        try {
          await api.providerSetKey(provider.id, keys[provider.id]);
        } catch (reason) {
          failed[provider.id] = keys[provider.id];
          messages.push(`${provider.name} 密钥保存失败，${errorText(reason)}`);
        }
      }
      setKeys(failed);
      setStatus(changes.length ? "配置已保存" : messages.length ? "" : "密钥已保存");
      setError(messages.join("\n"));
      await load(true);
    } catch (reason) {
      setError(errorText(reason));
      await load();
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const props = { draft, update };
  return (
    <div className="settings">
      <nav aria-label="设置分组">
        <strong>设置</strong>
        {groups.map((g) => (
          <button
            key={g.title}
            className={group === g ? "active" : ""}
            onClick={() => setTab(Object.keys(g.tabs)[0])}
          >
            {g.title}
          </button>
        ))}
      </nav>
      <main ref={main}>
        <header className="group-head">
          <h2>{group.title}</h2>
          {Object.keys(group.tabs).length > 1 && (
            <div>
              {Object.entries(group.tabs).map(([id, title]) => (
                <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>
                  {title}
                </button>
              ))}
            </div>
          )}
        </header>
        {conflicts.map((c) => (
          <div key={JSON.stringify(c.path)} className="card conflict" role="alert">
            <strong>
              {labels[c.path[0] as keyof SettingsIn]} {c.path.slice(1).join(" · ")} 在别处也有修改
            </strong>
            <button onClick={() => resolve(c, false)}>保留编辑值 {JSON.stringify(c.local) ?? "已删除"}</button>
            <button onClick={() => resolve(c, true)}>使用外部值 {JSON.stringify(c.remote) ?? "已删除"}</button>
          </div>
        ))}
        {(tab === "voice" || tab === "awareness") && (
          <div className="overview">
            {Object.entries({
              录音: draft.voice.enabled,
              朗读: draft.tts.enabled && draft.tts.provider !== "none",
              按需看屏: draft.awareness.vision_authorized && draft.awareness.vision_tool,
              主动看屏: draft.awareness.vision_authorized && draft.awareness.proactive_vision,
            }).map(([title, on]) => (
              <span key={title}>
                {title} · {on ? "开" : "关"}
              </span>
            ))}
          </div>
        )}
        <fieldset disabled={busy || !!conflicts.length}>
          {tab === "models" && (
            <ModelsTab
              {...props}
              keys={keys}
              setKeys={(k) => {
                setKeys(k);
                setStatus("");
              }}
              hasKey={Object.fromEntries(saved.providers.map((p) => [p.id, p.hasKey]))}
              reasoningIgnored={Object.fromEntries(saved.providers.map((p) => [p.id, p.reasoningIgnored]))}
            />
          )}
          {tab === "personas" && (
            <PersonasTab
              {...props}
              key={selection}
              current={saved.activePersona}
              relationshipEnabled={saved.chat.relationship}
              savedIds={saved.personas.map((p) => p.id)}
              open={setTab}
              skins={saved.skins}
              onSkinImported={() => void load()}
            />
          )}
          {tab === "tools" && <ToolsTab {...props} picturesDir={saved.picturesDir} />}
          {tab === "voice" && <VoiceTab {...props} />}
          {tab === "agents" && <AgentsTab {...props} />}
          {tab === "memory" && <MemoryTab timezone={draft.timezone} />}
          {tab === "params" && <ParamsTab {...props} />}
          {tab === "companion" && <CompanionTab {...props} />}
          {tab === "awareness" && (
            <AwarenessTab
              {...props}
              locked={{ processes: saved.captureLockedProcesses, titles: saved.captureLockedTitleKeywords }}
            />
          )}
          {tab === "general" && <GeneralTab {...props} skins={saved.skins} />}
        </fieldset>
      </main>
      <footer>
        <div role="status" className="save-status">
          {status && <div className="ok">{status}</div>}
          {error && <div className="error">{error}</div>}
          {hotkey && (
            <div className="error">
              快捷键未生效，{hotkey}{" "}
              <button
                onClick={() =>
                  void api.hotkeyRetry().then(
                    () => setHotkey(""),
                    (e) => setHotkey(errorText(e)),
                  )
                }
              >
                重试注册
              </button>
            </div>
          )}
          {conflicts.length > 0 && (
            <button onClick={() => main.current?.scrollTo(0, 0)}>核对 {conflicts.length} 处冲突</button>
          )}
          {dirty && <span>待保存 · {[...changes, ...(pendingKeys.length ? ["密钥"] : [])].join("、")}</span>}
          {!dirty && !status && !error && <span>普通设置保存后生效</span>}
        </div>
        <button
          onClick={() => {
            setForm({ saved, draft: original, conflicts: [] });
            setKeys({});
            setStatus("");
            setError("");
          }}
          disabled={!dirty || busy}
        >
          撤销修改
        </button>
        <button className="primary" onClick={save} disabled={!dirty || busy || !!conflicts.length}>
          {busy ? "保存中…" : !changes.length && error && pendingKeys.length ? "重试密钥" : "保存"}
        </button>
      </footer>
    </div>
  );
}
