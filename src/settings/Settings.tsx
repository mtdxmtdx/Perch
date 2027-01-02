import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  api,
  errorText,
  type ChatParams,
  type ImageParams,
  type Memory,
  type Persona,
  type Provider,
  type Roles,
  type SkinEntry,
  type ToolParams,
  type VoiceParams,
  type VoiceStatus,
  type DownloadProgress,
  type AgentsParams,
  type ProactiveParams,
  type AwarenessParams,
  type LocalVoice,
  type SettingsIn,
  type PersonaVoice,
  EMPTY_VOICE,
  type UpdateCheck,
  type UpdateStatus,
  type VisionProcessRule,
  type AgentsOverview,
  type AgentId,
  type RelationValues,
  type TtsParams,
  type RelationView,
} from "../shared/api";
import { SessionList, useSessions } from "../shared/Sessions";
import { PRESETS, TTS_VOICES, providerFrom } from "../shared/presets";
import { shiftTime, zoneShift } from "../shared/timezone";
import { AntigravityCard } from "./AntigravityCard";
import "./settings.css";

interface Draft {
  providers: Provider[];
  roles: Roles;
  personas: Persona[];
  activePersona: string;
  chat: ChatParams;
  tools: ToolParams;
  image: ImageParams;
  voice: VoiceParams;
  agents: AgentsParams;
  proactive: ProactiveParams;
  awareness: AwarenessParams;
  timezone: string | null;
  tts: TtsParams;
}

const newId = () => crypto.randomUUID().slice(0, 8);


const EFFORTS: [string, string][] = [
  ["", "不设置（默认）"],
  ["off", "关闭思考"],
  ["low", "低"],
  ["medium", "中"],
  ["high", "高"],
];

const STYLES: [string, string][] = [
  ["openai", "OpenAI 格式（reasoning_effort）"],
  ["openrouter", "OpenRouter 格式（reasoning.effort）"],
  ["qwen", "通义千问格式（enable_thinking）"],
  ["deepseek", "DeepSeek 格式（thinking + reasoning_effort）"],
];

type Tab = "models" | "personas" | "tools" | "voice" | "agents" | "companion" | "awareness" | "memory" | "params" | "general";

export function Settings() {
  const [tab, setTab] = useState<Tab>("models");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [locked, setLocked] = useState<{ processes: string[]; titles: string[] }>({ processes: [], titles: [] });
  const [hasKey, setHasKey] = useState<Record<string, boolean>>({});
  const [reasoningIgnored, setReasoningIgnored] = useState<Record<string, boolean>>({});
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [skins, setSkins] = useState<SkinEntry[]>([]);
  const [picturesDir, setPicturesDir] = useState("");
  const [dirty, setDirtyState] = useState(false);
  const dirtyRef = useRef(false);
  const setDirty = (d: boolean) => {
    dirtyRef.current = d;
    setDirtyState(d);
  };
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    const s = await api.settingsGet();
    setDraft({ providers: s.providers.map(({ hasKey: _, reasoningIgnored: __, ...p }) => p), roles: s.roles, personas: s.personas, activePersona: s.activePersona, chat: s.chat, tools: s.tools, image: s.image, voice: s.voice, agents: s.agents, proactive: s.proactive, awareness: s.awareness, timezone: s.timezone, tts: s.tts });
    setLocked({ processes: s.captureLockedProcesses, titles: s.captureLockedTitleKeywords });
    setPicturesDir(s.picturesDir);
    setHasKey(Object.fromEntries(s.providers.map((p) => [p.id, p.hasKey])));
    setReasoningIgnored(Object.fromEntries(s.providers.map((p) => [p.id, p.reasoningIgnored])));
    setSkins(s.skins);
    setKeys({});
    setDirty(false);
  };

  useEffect(() => {
    void load();
    // 别处（托盘、聊天窗口）改了当前人格时同步，但不覆盖未保存的修改
    const un = listen("settings-changed", () => {
      if (!dirtyRef.current) void load();
    });
    return () => void un.then((f) => f());
  }, []);

  if (!draft) return <div className="settings" />;

  const update = (fn: (d: Draft) => Draft) => {
    setDraft((d) => (d ? fn(d) : d));
    setDirty(true);
    setStatus(null);
  };

  const save = async () => {
    try {
      await api.settingsSave(draft);
      for (const [id, key] of Object.entries(keys)) {
        if (key.trim()) await api.providerSetKey(id, key);
      }
      await load();
      setStatus({ ok: true, text: "已保存" });
    } catch (e) {
      setStatus({ ok: false, text: errorText(e) });
    }
  };

  return (
    <div className="settings">
      <nav>
        {(
          [
            ["models", "模型"],
            ["personas", "人格"],
            ["tools", "工具与生图"],
            ["voice", "语音"],
            ["agents", "Agent 接入"],
            ["companion", "陪伴"],
            ["awareness", "桌面感知"],
            ["memory", "记忆"],
            ["params", "对话参数"],
            ["general", "常规"],
          ] as [Tab, string][]
        ).map(([t, label]) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
            {label}
          </button>
        ))}
      </nav>
      <main>
        {tab === "models" && <ModelsTab draft={draft} update={update} keys={keys} setKeys={(k) => { setKeys(k); setDirty(true); }} hasKey={hasKey} reasoningIgnored={reasoningIgnored} />}
        {tab === "personas" && <PersonasTab draft={draft} update={update} skins={skins} onSkinImported={(e) => setSkins((l) => [...l, e])} />}
        {tab === "tools" && <ToolsTab draft={draft} update={update} picturesDir={picturesDir} />}
        {tab === "voice" && <VoiceTab draft={draft} update={update} />}
        {tab === "agents" && <AgentsTab draft={draft} update={update} />}
        {tab === "memory" && <MemoryTab timezone={draft.timezone} />}
        {tab === "params" && <ParamsTab draft={draft} update={update} />}
        {tab === "companion" && <CompanionTab draft={draft} update={update} />}
        {tab === "awareness" && <AwarenessTab draft={draft} update={update} locked={locked} />}
        {tab === "general" && <GeneralTab draft={draft} update={update} />}
      </main>
      {tab !== "memory" && (
        <footer>
          {status && <span className={status.ok ? "ok" : "error"}>{status.text}</span>}
          {dirty && !status && <span className="muted">有未保存的修改</span>}
          <button onClick={() => void load()} disabled={!dirty}>
            撤销修改
          </button>
          <button className="primary" onClick={() => void save()} disabled={!dirty}>
            保存
          </button>
        </footer>
      )}
    </div>
  );
}

type TabProps = { draft: Draft; update: (fn: (d: Draft) => Draft) => void };

function chatOptions(draft: Draft) {
  return draft.providers.filter((p) => p.kind !== "antigravity" || p.model.trim() !== "");
}

function ProviderSelect({ value, onChange, providers, emptyLabel }: { value: string | null; onChange: (v: string | null) => void; providers: Provider[]; emptyLabel: string }) {
  return (
    <select value={value ?? ""} onChange={(e) => onChange(e.target.value || null)}>
      <option value="">{emptyLabel}</option>
      {providers.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name || p.model || p.id}
        </option>
      ))}
    </select>
  );
}

function ModelsTab({
  draft,
  update,
  keys,
  setKeys,
  hasKey,
  reasoningIgnored,
}: TabProps & { keys: Record<string, string>; setKeys: (k: Record<string, string>) => void; hasKey: Record<string, boolean>; reasoningIgnored: Record<string, boolean> }) {
  const httpProviders = draft.providers.filter((p) => p.kind !== "antigravity");
  const [tests, setTests] = useState<Record<string, { ok: boolean; text: string } | "running">>({});

  const setProvider = (id: string, patch: Partial<Provider>) =>
    update((d) => ({ ...d, providers: d.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)) }));

  const add = (presetIdx: number) => {
    const pr = PRESETS[presetIdx];
    const p: Provider = providerFrom(pr, newId());
    // CLI 需要先从本机获取模型，再由用户选择用途。
    const role = pr.embedding ? "embedding" : pr.tts ? "tts" : "chat";
    update((d) => ({
      ...d,
      providers: [...d.providers, p],
      roles: p.kind === "antigravity" || d.roles[role] ? d.roles : { ...d.roles, [role]: p.id },
    }));
  };

  const remove = (id: string) =>
    update((d) => {
      const clear = (v: string | null) => (v === id ? null : v);
      return {
        ...d,
        providers: d.providers.filter((p) => p.id !== id),
        roles: { chat: clear(d.roles.chat), vision: clear(d.roles.vision), aux: clear(d.roles.aux), image: clear(d.roles.image), embedding: clear(d.roles.embedding), tts: clear(d.roles.tts) },
        personas: d.personas.map((p) => ({ ...p, provider: clear(p.provider) })),
      };
    });

  const test = async (p: Provider) => {
    setTests((t) => ({ ...t, [p.id]: "running" }));
    try {
      // 只用来生图的模型不支持对话接口，测试时不能发聊天消息
      const r = draft.roles;
      const chatUse = [r.chat, r.vision, r.aux].includes(p.id) || draft.personas.some((x) => x.provider === p.id);
      // 只用来生图或语音合成的模型不支持对话接口，测试时不能发聊天消息
      const imageOnly = (r.image === p.id || r.tts === p.id) && !chatUse;
      // 只用来算向量的模型也不支持对话接口，直接算一条向量来验证
      const embeddingOnly = r.embedding === p.id && !chatUse && r.image !== p.id;
      const reply = await api.providerTest(p, keys[p.id], imageOnly, embeddingOnly);
      setTests((t) => ({ ...t, [p.id]: { ok: true, text: reply } }));
    } catch (e) {
      setTests((t) => ({ ...t, [p.id]: { ok: false, text: errorText(e) } }));
    }
  };

  return (
    <div className="tab">
      <section>
        <h3>模型用途</h3>
        <div className="grid2">
          <label>主对话</label>
          <ProviderSelect value={draft.roles.chat} providers={chatOptions(draft)} emptyLabel="（未选择）" onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, chat: v } }))} />
          <label>视觉（主模型不能看图时用它转述图片）</label>
          <ProviderSelect value={draft.roles.vision} providers={httpProviders} emptyLabel="（不使用）" onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, vision: v } }))} />
          <label>辅助（记忆提取、总结；可选更便宜的模型）</label>
          <ProviderSelect value={draft.roles.aux} providers={httpProviders} emptyLabel="（跟随主对话；Antigravity 除外）" onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, aux: v } }))} />
          <label>生图（OpenAI 兼容的 /images/generations）</label>
          <ProviderSelect value={draft.roles.image} providers={httpProviders} emptyLabel="（不使用）" onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, image: v } }))} />
          <label>向量（OpenAI 兼容的 /embeddings；配了就只把相关的记忆放进提示词）</label>
          <ProviderSelect value={draft.roles.embedding} providers={httpProviders} emptyLabel="（不使用，记忆全部放进提示词）" onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, embedding: v } }))} />
          <label>语音合成（OpenAI 兼容的 /audio/speech；朗读引擎选「云端」时用，在 设置 → 语音 里开启）</label>
          <ProviderSelect value={draft.roles.tts} providers={httpProviders} emptyLabel="（不使用）" onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, tts: v } }))} />
        </div>
      </section>

      <section>
        <div className="section-head">
          <h3>模型列表</h3>
          <select value="" onChange={(e) => e.target.value !== "" && add(Number(e.target.value))}>
            <option value="">＋ 添加模型…</option>
            {PRESETS.map((p, i) => (
              <option key={p.label} value={i}>
                {p.label}
              </option>
            ))}
          </select>
        </div>
        {draft.providers.length === 0 && <p className="muted">还没有模型。从右上角添加服务商，按提示配置后保存。</p>}
        <p className="muted small">预设里的模型名只是示例，请以厂商文档为准。API Key 保存在 Windows 凭据管理器里，不会写进配置文件。</p>
        {draft.providers.map((p) => {
          if (p.kind === "antigravity") {
            return (
              <AntigravityCard
                key={p.id}
                provider={p}
                isMain={draft.roles.chat === p.id}
                setMain={() => update((d) => ({ ...d, roles: { ...d.roles, chat: p.id } }))}
                update={(patch) => setProvider(p.id, patch)}
                remove={() => remove(p.id)}
              />
            );
          }
          const t = tests[p.id];
          return (
            <div className="card" key={p.id}>
              <div className="grid2">
                <label>名称</label>
                <input value={p.name} onChange={(e) => setProvider(p.id, { name: e.target.value })} />
                <label>接口地址</label>
                <input value={p.base_url} onChange={(e) => setProvider(p.id, { base_url: e.target.value })} placeholder="https://…/v1" />
                <label>模型名</label>
                <input value={p.model} onChange={(e) => setProvider(p.id, { model: e.target.value })} />
                <label>API Key</label>
                <input
                  type="password"
                  value={keys[p.id] ?? ""}
                  placeholder={hasKey[p.id] ? "已保存（留空则不修改）" : "未设置"}
                  onChange={(e) => setKeys({ ...keys, [p.id]: e.target.value })}
                />
                <label>推理强度</label>
                <div className="reasoning-row">
                  <select value={p.reasoning_effort} onChange={(e) => setProvider(p.id, { reasoning_effort: e.target.value })}>
                    {EFFORTS.map(([v, l]) => (
                      <option key={v} value={v}>
                        {l}
                      </option>
                    ))}
                  </select>
                  <select
                    value={p.reasoning_style}
                    disabled={!p.reasoning_effort}
                    title="不同服务传推理参数的写法不同"
                    onChange={(e) => setProvider(p.id, { reasoning_style: e.target.value })}
                  >
                    {STYLES.map(([v, l]) => (
                      <option key={v} value={v}>
                        {l}
                      </option>
                    ))}
                  </select>
                </div>
                <span />
                <div className="small muted">
                  {reasoningIgnored[p.id] && p.reasoning_effort ? (
                    <span className="warn">这个模型没有接受推理参数，已自动忽略，聊天不受影响。可以换一种参数格式试试。</span>
                  ) : (
                    p.reasoning_style === "deepseek"
                      ? "DeepSeek 新模型默认开启思考（强度相当于“中”）。低 / 中 / 高 对应 low / high / max，选“关闭思考”回答更快。只用于主对话。"
                      : "只对支持推理的模型有效，只用于主对话。服务不接受时会自动忽略，不影响聊天。"
                  )}
                </div>
                <label>能力</label>
                <div className="checks">
                  <label>
                    <input type="checkbox" checked={p.supports_vision} onChange={(e) => setProvider(p.id, { supports_vision: e.target.checked })} /> 能看图
                  </label>
                  <label>
                    <input type="checkbox" checked={p.supports_tools} onChange={(e) => setProvider(p.id, { supports_tools: e.target.checked })} /> 支持工具调用
                  </label>
                </div>
              </div>
              <div className="card-actions">
                {t && t !== "running" && <span className={t.ok ? "ok" : "error"}>{t.text}</span>}
                <button onClick={() => void test(p)} disabled={t === "running"}>
                  {t === "running" ? "测试中…" : "测试连接"}
                </button>
                <button className="danger" onClick={() => remove(p.id)}>
                  删除
                </button>
              </div>
            </div>
          );
        })}
      </section>
    </div>
  );
}

function PersonasTab({ draft, update, skins, onSkinImported }: TabProps & { skins: SkinEntry[]; onSkinImported: (e: SkinEntry) => void }) {
  const [sel, setSel] = useState(draft.activePersona);
  const [importMsg, setImportMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const p = draft.personas.find((x) => x.id === sel) ?? draft.personas[0];
  const set = (patch: Partial<Persona>) =>
    update((d) => ({ ...d, personas: d.personas.map((x) => (x.id === p.id ? { ...x, ...patch } : x)) }));

  // 导入 zip 皮肤，并绑定到当前人格（保存后生效）
  const importSkin = async () => {
    const path = await openDialog({ title: "导入皮肤", filters: [{ name: "皮肤压缩包", extensions: ["zip"] }] });
    if (typeof path !== "string") return;
    try {
      const e = await api.skinImport(path);
      onSkinImported(e);
      set({ skin: e.id });
      setImportMsg({ ok: true, text: `已导入「${e.name}」并绑定到这个人格，保存后生效。` });
    } catch (err) {
      setImportMsg({ ok: false, text: `导入失败：${errorText(err)}` });
    }
  };

  const add = () => {
    const np: Persona = { id: newId(), name: "新人格", system_prompt: "", begin_dialogs: [], provider: null, temperature: null, skin: null, voice: { ...EMPTY_VOICE } };
    update((d) => ({ ...d, personas: [...d.personas, np] }));
    setSel(np.id);
  };
  const remove = () => {
    if (draft.personas.length <= 1) return;
    update((d) => {
      const personas = d.personas.filter((x) => x.id !== p.id);
      return { ...d, personas, activePersona: d.activePersona === p.id ? personas[0].id : d.activePersona };
    });
    setSel(draft.personas.find((x) => x.id !== p.id)!.id);
  };
  const clearChat = async () => {
    if (confirm(`清空「${p.name}」的全部对话和摘要？长期记忆不受影响。此操作不能撤销。`)) await api.chatClear(p.id);
  };

  return (
    <div className="tab personas">
      <aside>
        {draft.personas.map((x) => (
          <button key={x.id} className={x.id === p.id ? "active" : ""} onClick={() => setSel(x.id)}>
            {x.name || "（未命名）"}
            {x.id === draft.activePersona && <span className="badge">当前</span>}
          </button>
        ))}
        <button onClick={add}>＋ 新建人格</button>
      </aside>
      <div className="persona-edit">
        <div className="grid2">
          <label>名称</label>
          <input value={p.name} onChange={(e) => set({ name: e.target.value })} />
          <label>主对话模型</label>
          <ProviderSelect value={p.provider} providers={chatOptions(draft)} emptyLabel="（跟随「模型用途」）" onChange={(v) => set({ provider: v })} />
          <label>温度</label>
          <input
            type="number"
            step="0.1"
            min="0"
            max="2"
            placeholder="默认"
            value={p.temperature ?? ""}
            onChange={(e) => set({ temperature: e.target.value === "" ? null : Number(e.target.value) })}
          />
          <label>绑定皮肤</label>
          <div>
            <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto" }}>
              <select value={p.skin ?? ""} onChange={(e) => set({ skin: e.target.value || null })}>
                <option value="">（不绑定）</option>
                {skins.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              <button onClick={() => void importSkin()}>导入皮肤…</button>
            </div>
            {importMsg && <div className={importMsg.ok ? "small muted" : "error"}>{importMsg.text}</div>}
          </div>
        </div>
        <PersonaVoiceSection key={p.id} draft={draft} persona={p} onChange={(voice) => set({ voice })} />
        <label>系统提示词（人设）</label>
        <textarea rows={8} value={p.system_prompt} onChange={(e) => set({ system_prompt: e.target.value })} />
        <div className="section-head">
          <label>预设对话（用来定口吻，会放在历史消息之前）</label>
          <button onClick={() => set({ begin_dialogs: [...p.begin_dialogs, { user: "", assistant: "" }] })}>＋ 添加一组</button>
        </div>
        {p.begin_dialogs.map((d, i) => (
          <div className="dialog-pair" key={i}>
            <input placeholder="用户说" value={d.user} onChange={(e) => set({ begin_dialogs: p.begin_dialogs.map((x, j) => (j === i ? { ...x, user: e.target.value } : x)) })} />
            <input placeholder="它回答" value={d.assistant} onChange={(e) => set({ begin_dialogs: p.begin_dialogs.map((x, j) => (j === i ? { ...x, assistant: e.target.value } : x)) })} />
            <button className="icon" onClick={() => set({ begin_dialogs: p.begin_dialogs.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <div className="card-actions">
          <button onClick={() => update((d) => ({ ...d, activePersona: p.id }))} disabled={draft.activePersona === p.id}>
            设为当前人格
          </button>
          <button className="danger" onClick={() => void clearChat()}>
            清空它的对话
          </button>
          <button className="danger" onClick={remove} disabled={draft.personas.length <= 1}>
            删除人格
          </button>
        </div>
      </div>
    </div>
  );
}

function ToolsTab({ draft, update, picturesDir }: TabProps & { picturesDir: string }) {
  const t = draft.tools;
  const setTools = (patch: Partial<ToolParams>) => update((d) => ({ ...d, tools: { ...d.tools, ...patch } }));
  const addDir = async () => {
    const picked = await openDialog({ directory: true, multiple: true, title: "选择允许桌宠读写的文件夹" });
    const dirs = picked ? (Array.isArray(picked) ? picked : [picked]) : [];
    const fresh = dirs.filter((d) => !t.allowed_dirs.includes(d));
    if (fresh.length) setTools({ allowed_dirs: [...t.allowed_dirs, ...fresh] });
  };
  const imageProvider = draft.providers.find((p) => p.id === draft.roles.image);

  return (
    <div className="tab">
      <section>
        <h3>文件工具（读文件、写文件、修改文件）</h3>
        <p className="muted small">
          模型支持工具调用时，桌宠可以读写下面这些文件夹里的文件（不能执行命令）。读取不需要确认；写入和修改会弹出确认框，显示改动内容。读到的文件内容会发给云端模型。
        </p>
        <div className="checks" style={{ margin: "6px 0 10px" }}>
          <label>
            <input type="checkbox" checked={t.enabled} onChange={(e) => setTools({ enabled: e.target.checked })} /> 启用文件工具和生图工具
          </label>
        </div>
        <div className="section-head">
          <label>允许访问的文件夹（包含子文件夹）</label>
          <button onClick={() => void addDir()}>＋ 添加文件夹</button>
        </div>
        {t.allowed_dirs.length === 0 && <p className="muted small">还没有添加。不添加的话，文件工具不会提供给模型。</p>}
        {t.allowed_dirs.map((d) => (
          <div className="memory" key={d} style={{ gridTemplateColumns: "1fr auto" }}>
            <span>📁 {d}</span>
            <button className="icon" title="移除" onClick={() => setTools({ allowed_dirs: t.allowed_dirs.filter((x) => x !== d) })}>
              ×
            </button>
          </div>
        ))}
        <div className="grid2 params" style={{ marginTop: 10 }}>
          <label>
            每轮最多调用工具次数
            <div className="small muted">防止模型陷入循环</div>
          </label>
          <input type="number" min={1} max={100} value={t.max_calls} onChange={(e) => setTools({ max_calls: Math.max(1, Math.min(100, Number(e.target.value) || 1)) })} />
        </div>
      </section>

      <section>
        <h3>生图</h3>
        <p className="muted small">
          {imageProvider ? `当前生图模型：${imageProvider.name || imageProvider.model}（在"模型"页的模型用途里修改）。` : "还没有选择生图模型，请到\"模型\"页的模型用途里选择。"}
          聊天里输入 <code>/draw 描述</code> 直接画图；对模型说"画一张……"时它也会调用生图。图片会另存到 {picturesDir}。
        </p>
        <div className="grid2 params">
          <label>
            每天最多生成几张
            <div className="small muted">按次计费，防止花超</div>
          </label>
          <input type="number" min={0} max={1000} value={draft.image.daily_limit} onChange={(e) => update((d) => ({ ...d, image: { ...d.image, daily_limit: Math.max(0, Number(e.target.value) || 0) } }))} />
          <label>
            图片尺寸
            <div className="small muted">传给接口的 size，不同服务支持的值不同</div>
          </label>
          <input value={draft.image.size} onChange={(e) => update((d) => ({ ...d, image: { ...d.image, size: e.target.value } }))} placeholder="1024x1024" />
        </div>
      </section>
    </div>
  );
}

function fmtMB(n: number) {
  return `${(n / 1048576).toFixed(n > 10 * 1048576 ? 0 : 1)}MB`;
}

function VoiceTab({ draft, update }: TabProps) {
  const v = draft.voice;
  const setVoice = (patch: Partial<VoiceParams>) => update((d) => ({ ...d, voice: { ...d.voice, ...patch } }));
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [dlError, setDlError] = useState<string | null>(null);
  const refresh = () => void api.voiceStatus().then(setStatus);

  useEffect(() => {
    refresh();
    const subs = Promise.all([
      listen<DownloadProgress>("voice-download", (e) => setProgress(e.payload)),
      listen<string | null>("voice-download-done", (e) => {
        setProgress(null);
        setDlError(e.payload);
        refresh();
      }),
      listen("settings-changed", refresh),
    ]);
    return () => void subs.then((fns) => fns.forEach((f) => f()));
  }, []);

  const download = async () => {
    setDlError(null);
    setStatus((s) => (s ? { ...s, downloading: true } : s));
    try {
      await api.voiceDownload();
    } catch (e) {
      setDlError(errorText(e));
    }
    refresh();
  };
  const pickDir = async () => {
    const d = await openDialog({ directory: true, title: "选择 SenseVoice 模型文件夹（里面有 model.int8.onnx 和 tokens.txt）" });
    if (typeof d === "string") setVoice({ model_dir: d });
  };
  const pickRuntimeDir = async () => {
    const d = await openDialog({ directory: true, title: "选择语音运行库文件夹（里面有 sherpa-onnx-c-api.dll 和 onnxruntime.dll）" });
    if (typeof d === "string") setVoice({ runtime_dir: d });
  };
  const ready = !!status && status.runtimeReady && status.modelReady;
  const needSize = status ? [!status.runtimeReady && "运行库约 8MB", !status.modelReady && "模型约 240MB"].filter(Boolean).join(" + ") : "";
  const restartNeeded = !!status?.runtimeLoadedFrom && !!status.runtimeDir && status.runtimeLoadedFrom !== status.runtimeDir;

  return (
    <div className="tab">
      <section>
        <h3>语音输入</h3>
        <div className="checks">
          <label>
            <input type="checkbox" checked={v.enabled} onChange={(e) => setVoice({ enabled: e.target.checked })} /> 开启语音输入（本地识别，录音不上传）
          </label>
        </div>
        <p className="muted small">
          可选功能，默认关闭。用 SenseVoice（中、英、日、韩、粤语）离线识别，配合 Silero VAD 去掉静音。需要语音运行库（sherpa-onnx，约 8MB）和识别模型（约
          240MB）：可以一键下载（只需一次，支持断点续传），也可以在下面指定已有的文件夹。关着时不加载这些组件，也不占用快捷键。
        </p>
        {v.enabled && status && !ready && <div className="warn">已开启，但还缺{!status.runtimeReady ? "语音运行库" : ""}{!status.runtimeReady && !status.modelReady ? "和" : ""}{!status.modelReady ? "识别模型" : ""}，下载或指定之后才能用。</div>}
      </section>

      <section>
        <h3>语音组件</h3>
        {status && (
          <div className="card">
            {status.runtimeReady ? (
              <div className="ok">✓ 运行库已就绪 <span className="muted small">{status.runtimeDir}</span></div>
            ) : (
              <>
                <div className="warn">还没有语音运行库 <span className="muted small">（下载到 {status.runtimeDownloadDir}）</span></div>
                <details className="small muted">
                  <summary>下载太慢或失败？手动下载</summary>
                  <div>自动下载会依次尝试下面几个来源（国内镜像优先），解压时校验文件。也可以自己下载其中一个：</div>
                  <ul>
                    {status.runtimeSources.map((s) => (
                      <li key={s.url}>
                        <button className="link" onClick={() => void api.openLink(s.url)}>
                          {s.label}
                        </button>
                      </li>
                    ))}
                  </ul>
                  <div>
                    用 7-Zip 等工具解压（.tgz、.nupkg 也能直接打开），把里面的 onnxruntime.dll 和 sherpa-onnx-c-api.dll 放进同一个文件夹，再在下面「自己的运行库文件夹」里选它。
                  </div>
                </details>
              </>
            )}
            {restartNeeded && <div className="muted small">本次运行已从 {status.runtimeLoadedFrom} 加载运行库，换的文件夹重启后生效。</div>}
            {status.modelReady ? (
              <div className="ok">✓ 识别模型已就绪</div>
            ) : (
              <div className="warn">还没有识别模型 <span className="muted small">（下载到 {status.downloadDir}）</span></div>
            )}
            {progress && (
              <div className="dl-progress">
                <div className="small">
                  正在下载 {progress.file}：{fmtMB(progress.downloaded)} / {fmtMB(progress.total)}（来自 {progress.source}）
                </div>
                <div className="bar">
                  <span style={{ width: `${progress.total ? (progress.downloaded / progress.total) * 100 : 0}%` }} />
                </div>
              </div>
            )}
            {dlError && dlError !== "已取消" && <div className="error">{dlError}</div>}
            <div className="card-actions">
              {status.downloading || progress ? (
                <button onClick={() => void api.voiceDownloadCancel()}>取消下载</button>
              ) : (
                !ready && (
                  <button className="primary" onClick={() => void download()}>
                    下载语音组件（{needSize}）
                  </button>
                )
              )}
            </div>
          </div>
        )}
        <div className="grid2 params" style={{ marginTop: 10 }}>
          <label>
            自己的运行库文件夹（可选）
            <div className="small muted">里面要有 sherpa-onnx v2.0.0 的 sherpa-onnx-c-api.dll 和 onnxruntime.dll；留空用下载的</div>
          </label>
          <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto auto" }}>
            <input value={v.runtime_dir ?? ""} placeholder="（使用下载的运行库）" onChange={(e) => setVoice({ runtime_dir: e.target.value || null })} />
            <button onClick={() => void pickRuntimeDir()}>选择…</button>
            <button onClick={() => setVoice({ runtime_dir: null })} disabled={!v.runtime_dir}>
              清除
            </button>
          </div>
          <label>
            自己的模型文件夹（可选）
            <div className="small muted">已经有 SenseVoice 模型时可以直接指定，留空用自动下载的</div>
          </label>
          <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto auto" }}>
            <input value={v.model_dir ?? ""} placeholder="（使用自动下载的模型）" onChange={(e) => setVoice({ model_dir: e.target.value || null })} />
            <button onClick={() => void pickDir()}>选择…</button>
            <button onClick={() => setVoice({ model_dir: null })} disabled={!v.model_dir}>
              清除
            </button>
          </div>
        </div>
      </section>

      <section>
        <h3>使用</h3>
        <div className="grid2 params">
          <label>
            按住说话的快捷键
            <div className="small muted">全局有效，按住说、松开识别；留空不用快捷键。例如 Ctrl+Shift+Space、Alt+Q、F9</div>
          </label>
          <div>
            <input value={v.hotkey} onChange={(e) => setVoice({ hotkey: e.target.value })} placeholder="Ctrl+Shift+Space" />
            {status?.hotkeyError && <div className="error">{status.hotkeyError}</div>}
          </div>
          <label>识别之后</label>
          <div className="checks">
            <label>
              <input type="radio" checked={v.auto_send} onChange={() => setVoice({ auto_send: true })} /> 直接发送
            </label>
            <label>
              <input type="radio" checked={!v.auto_send} onChange={() => setVoice({ auto_send: false })} /> 填进输入框，确认后再发
            </label>
          </div>
          <label>麦克风</label>
          <select value={v.device ?? ""} onChange={(e) => setVoice({ device: e.target.value || null })}>
            <option value="">（系统默认）</option>
            {status?.devices.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </div>
        <p className="muted small">也可以在气泡里按住 🎤 说话。录音时按 Esc 取消。</p>
      </section>
      <TtsSection draft={draft} update={update} />
    </div>
  );
}

/** 朗读语言：代码发给语音服务，要和服务支持的对上 */
const SPEAK_LANGUAGES: [string, string][] = [
  ["zh", "中文"],
  ["ja", "日语"],
  ["en", "英语"],
  ["ko", "韩语"],
  ["fr", "法语"],
  ["de", "德语"],
  ["es", "西班牙语"],
  ["it", "意大利语"],
  ["pt", "葡萄牙语"],
  ["ru", "俄语"],
];

/** 本地服务里的角色声音：选择框加「读取列表」按钮 */
function LocalVoicePicker({
  url,
  lora,
  speaker,
  emptyLabel,
  onChange,
}: {
  url: string;
  lora: string | null;
  speaker: string | null;
  emptyLabel: string;
  onChange: (lora: string | null, speaker: string | null) => void;
}) {
  const [list, setList] = useState<LocalVoice[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const load = async () => {
    setMsg("读取中…");
    try {
      const v = await api.ttsLocalVoices(url);
      setList(v);
      setMsg(v.length ? `找到 ${v.length} 个角色声音` : "这个服务没有角色声音，请用参考音频");
    } catch (e) {
      setMsg(errorText(e));
    }
  };
  const key = (l: string | null, s: string | null) => (l ? `${l}|${s ?? ""}` : "");
  const name = (v: LocalVoice) => `${v.lora.replace(/_qwen3tts$/, "")}${v.speaker ? ` / ${v.speaker}` : ""}`;
  const current = key(lora, speaker);
  return (
    <div>
      <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto" }}>
        <select
          value={current}
          onChange={(e) => {
            const [l, s] = e.target.value.split("|");
            onChange(l || null, s || null);
          }}
        >
          <option value="">{emptyLabel}</option>
          {lora && !list.some((v) => key(v.lora, v.speaker) === current) && <option value={current}>{name({ lora, speaker })}</option>}
          {list.map((v) => (
            <option key={key(v.lora, v.speaker)} value={key(v.lora, v.speaker)}>
              {name(v)}
            </option>
          ))}
        </select>
        <button onClick={() => void load()}>读取列表</button>
      </div>
      {msg && <div className="small muted">{msg}</div>}
    </div>
  );
}

/** 人格自己的声音：没填的跟随「语音」页 */
function PersonaVoiceSection({ draft, persona, onChange }: { draft: SettingsIn; persona: Persona; onChange: (v: PersonaVoice) => void }) {
  const t = draft.tts;
  const v = persona.voice ?? EMPTY_VOICE;
  const set = (patch: Partial<PersonaVoice>) => onChange({ ...v, ...patch });
  const [sample, setSample] = useState("你好呀，今天也一起加油吧！");
  const [test, setTest] = useState<{ ok: boolean; text: string } | "running" | null>(null);
  const pickRef = async () => {
    const f = await openDialog({ title: "选择参考音频", filters: [{ name: "音频", extensions: ["wav", "mp3", "flac", "ogg", "m4a"] }] });
    if (typeof f === "string") set({ local_ref_audio: f, local_lora: null, local_speaker: null });
  };
  const runTest = async () => {
    setTest("running");
    try {
      await api.ttsTest(draft, sample, persona.id);
      setTest({ ok: true, text: "读完了" });
    } catch (e) {
      setTest({ ok: false, text: errorText(e) });
    }
  };
  const lang = v.speak_language === null ? "follow" : v.speak_language;
  const globalLang = SPEAK_LANGUAGES.find(([c]) => c === t.speak_language)?.[1] ?? "不翻译";

  return (
    <>
      <div className="section-head">
        <label>声音</label>
      </div>
      {t.provider === "none" ? (
        <p className="muted small">先在「语音」页选一个朗读引擎，再给人格设自己的声音。</p>
      ) : (
        <>
          <p className="muted small">没填的跟随「语音」页的设置。保存后生效。</p>
          <div className="grid2">
            {t.provider === "cloud" && (
              <>
                <label>音色</label>
                <input value={v.voice ?? ""} placeholder={t.voice ? `跟随：${t.voice}` : "跟随「语音」页"} onChange={(e) => set({ voice: e.target.value || null })} />
              </>
            )}
            {t.provider === "local" && (
              <>
                <label>角色声音</label>
                <LocalVoicePicker
                  url={t.local_url}
                  lora={v.local_lora}
                  speaker={v.local_speaker}
                  emptyLabel={v.local_ref_audio ? "不用（用下面的参考音频）" : "跟随「语音」页"}
                  onChange={(lora, speaker) => set({ local_lora: lora, local_speaker: speaker, ...(lora ? { local_ref_audio: null, local_ref_text: null, local_ref_lang: null } : {}) })}
                />
                {!v.local_lora && (
                  <>
                    <label>
                      参考音频
                      <div className="small muted">选了就用它，不用角色声音</div>
                    </label>
                    <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto" }}>
                      <input value={v.local_ref_audio ?? ""} placeholder="跟随「语音」页" onChange={(e) => set({ local_ref_audio: e.target.value || null })} />
                      <button onClick={() => void pickRef()}>选择…</button>
                    </div>
                    {v.local_ref_audio && (
                      <>
                        <label>参考音频的文字 / 语言</label>
                        <div className="reasoning-row" style={{ gridTemplateColumns: "1fr 6em" }}>
                          <input value={v.local_ref_text ?? ""} placeholder="可选" onChange={(e) => set({ local_ref_text: e.target.value || null })} />
                          <input list="tts-langs" value={v.local_ref_lang ?? ""} placeholder={t.local_ref_lang} onChange={(e) => set({ local_ref_lang: e.target.value || null })} />
                        </div>
                      </>
                    )}
                  </>
                )}
              </>
            )}
            <label>朗读语言</label>
            <select value={lang} onChange={(e) => set({ speak_language: e.target.value === "follow" ? null : e.target.value })}>
              <option value="follow">跟随「语音」页（{globalLang}）</option>
              <option value="">和文字相同（不翻译）</option>
              {SPEAK_LANGUAGES.map(([code, name]) => (
                <option key={code} value={code}>
                  {name}
                </option>
              ))}
            </select>
            <label>试听</label>
            <div>
              <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto" }}>
                <input value={sample} onChange={(e) => setSample(e.target.value)} />
                <button disabled={test === "running"} onClick={() => void runTest()}>
                  {test === "running" ? "合成中…" : "试听"}
                </button>
              </div>
              {test && test !== "running" && <div className={test.ok ? "small muted" : "error"}>{test.text}</div>}
            </div>
          </div>
        </>
      )}
    </>
  );
}

/** 语音输出（朗读）：默认不读，选了引擎才读 */
function TtsSection({ draft, update }: TabProps) {
  const t = draft.tts;
  const set = (patch: Partial<TtsParams>) => update((d) => ({ ...d, tts: { ...d.tts, ...patch } }));
  const [sample, setSample] = useState("你好呀，我是你的桌面小伙伴，今天也一起加油吧！");
  const [test, setTest] = useState<{ ok: boolean; text: string } | "running" | null>(null);
  const cloudModel = draft.providers.find((p) => p.id === draft.roles.tts);
  const voices = TTS_VOICES.find(([prefix]) => cloudModel?.model.startsWith(prefix))?.[1] ?? [];

  const pickRef = async () => {
    const f = await openDialog({ title: "选择参考音频", filters: [{ name: "音频", extensions: ["wav", "mp3", "flac", "ogg", "m4a"] }] });
    if (typeof f === "string") set({ local_ref_audio: f });
  };
  const pickScript = async () => {
    const f = await openDialog({ title: "选择启动脚本", filters: [{ name: "脚本或程序", extensions: ["bat", "cmd", "exe"] }] });
    if (typeof f === "string") set({ local_start_script: f });
  };
  const runTest = async () => {
    setTest("running");
    try {
      await api.ttsTest(draft, sample);
      setTest({ ok: true, text: "读完了" });
    } catch (e) {
      setTest({ ok: false, text: errorText(e) });
    }
  };
  const num = (value: number, min: number, max: number, step: number, onChange: (v: number) => void) => (
    <input type="number" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Math.max(min, Math.min(max, Number(e.target.value) || min)))} />
  );

  return (
    <section>
      <h3>语音输出（朗读）</h3>
      <p className="muted small">
        默认不读。选一个朗读引擎后，桌宠会把主动说的话和对话回复的开头读出来。全屏、开会、直播时不出声；要读的文字会发给你选的服务。
        每个人格可以在「人格」页设自己的声音，这里是默认的。
      </p>
      <div className="grid2 params">
        <label>朗读引擎</label>
        <select value={t.provider} onChange={(e) => set({ provider: e.target.value, enabled: e.target.value !== "none" })}>
          <option value="none">不朗读</option>
          <option value="cloud">云端（OpenAI 兼容的 /audio/speech）</option>
          <option value="local">本地服务（GPT-SoVITS 风格的接口）</option>
        </select>

        {t.provider === "cloud" && (
          <>
            <label>
              语音合成模型
              <div className="small muted">在 设置 → 模型 里添加服务商（有「语音合成」预设），选为「语音合成」用途</div>
            </label>
            <div className={cloudModel ? "" : "warn"}>{cloudModel ? `${cloudModel.name}（${cloudModel.model}）` : "还没选，先去「模型」页"}</div>
            <label>
              音色
              <div className="small muted">按服务商文档填；留空用服务默认的</div>
            </label>
            <div>
              <input list="tts-voices" style={{ width: "100%" }} value={t.voice ?? ""} placeholder={voices[0] ?? "比如 alloy"} onChange={(e) => set({ voice: e.target.value || null })} />
              <datalist id="tts-voices">
                {voices.map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
            </div>
          </>
        )}

        {t.provider === "local" && (
          <>
            <label>
              服务地址
              <div className="small muted">GPT-SoVITS 的 api.py、BandoriPet 的 Qwen3TTS 后端等，默认 http://127.0.0.1:9880/</div>
            </label>
            <input value={t.local_url} onChange={(e) => set({ local_url: e.target.value })} />
            <label>
              自动启动服务
              <div className="small muted">Perch 启动时在后台运行这个脚本，退出时关掉它，下次启动 Perch 生效。服务已经在运行时不会重复启动，也不会被关掉。只选你信任的脚本</div>
            </label>
            <div>
              <div className="checks">
                <label>
                  <input type="checkbox" checked={t.local_autostart} onChange={(e) => set({ local_autostart: e.target.checked })} /> 随 Perch 启动
                </label>
              </div>
              {t.local_autostart && (
                <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto", marginTop: 6 }}>
                  <input value={t.local_start_script ?? ""} placeholder="比如 D:\\Qwen3TTS\\start_tts.bat" onChange={(e) => set({ local_start_script: e.target.value || null })} />
                  <button onClick={() => void pickScript()}>选择…</button>
                </div>
              )}
            </div>
            <label>
              角色声音
              <div className="small muted">服务里预置的声音（比如 Qwen3TTS 的 LoRA），选了就不用参考音频</div>
            </label>
            <LocalVoicePicker
              url={t.local_url}
              lora={t.local_lora}
              speaker={t.local_speaker}
              emptyLabel="不用（用参考音频）"
              onChange={(lora, speaker) => set({ local_lora: lora, local_speaker: speaker })}
            />
            {!t.local_lora && (
              <>
            <label>
              参考音频
              <div className="small muted">要模仿的声音，3～10 秒的干净人声；路径要是服务那台机器能读到的</div>
            </label>
            <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto" }}>
              <input value={t.local_ref_audio ?? ""} placeholder="（未选择）" onChange={(e) => set({ local_ref_audio: e.target.value || null })} />
              <button onClick={() => void pickRef()}>选择…</button>
            </div>
            <label>
              参考音频的文字
              <div className="small muted">可选：参考音频里说的话，填了更像</div>
            </label>
            <input value={t.local_ref_text ?? ""} onChange={(e) => set({ local_ref_text: e.target.value || null })} />
              </>
            )}
            <label>
              语言
              <div className="small muted">{t.local_lora ? "要读的文字的语言代码" : "参考音频 / 要读的文字的语言代码"}，按服务的要求填（GPT-SoVITS 用 zh、ja、en）</div>
            </label>
            <div className="reasoning-row" style={{ gridTemplateColumns: t.local_lora ? "1fr" : "1fr 1fr" }}>
              {!t.local_lora && <input list="tts-langs" value={t.local_ref_lang} onChange={(e) => set({ local_ref_lang: e.target.value })} />}
              <input list="tts-langs" value={t.local_text_lang} onChange={(e) => set({ local_text_lang: e.target.value })} />
              <datalist id="tts-langs">
                {["zh", "ja", "en", "auto", "Chinese", "Japanese", "English"].map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
            </div>
          </>
        )}

        {t.provider !== "none" && (
          <>
            <label>
              语速 / 音量
              {t.provider === "local" && <div className="small muted">语速要服务支持才有效，Qwen3TTS 不支持</div>}
            </label>
            <div className="reasoning-row" style={{ gridTemplateColumns: "1fr 1fr" }}>
              {num(t.speed, 0.5, 2, 0.1, (v) => set({ speed: v }))}
              {num(t.volume, 0, 2, 0.1, (v) => set({ volume: v }))}
            </div>
            <label>
              朗读语言
              <div className="small muted">读之前用辅助模型翻译成这种语言，气泡和聊天记录里的文字不变。每句多等一两秒；翻译失败就读原文。声音模型要支持这种语言</div>
            </label>
            <select value={t.speak_language ?? ""} onChange={(e) => set({ speak_language: e.target.value || null })}>
              <option value="">和文字相同（不翻译）</option>
              {SPEAK_LANGUAGES.map(([code, name]) => (
                <option key={code} value={code}>
                  {name}
                </option>
              ))}
            </select>
            <label>读什么</label>
            <div className="checks" style={{ flexDirection: "column", alignItems: "flex-start" }}>
              <label>
                <input type="checkbox" checked={t.read_reports} onChange={(e) => set({ read_reports: e.target.checked })} /> 主动说的话（agent 汇报、提醒、闲聊）
              </label>
              <label>
                <input type="checkbox" checked={t.read_replies} onChange={(e) => set({ read_replies: e.target.checked })} /> 对话回复的开头
              </label>
              <label>
                <input type="checkbox" checked={t.mute_when_quiet} onChange={(e) => set({ mute_when_quiet: e.target.checked })} /> 工作模式和免打扰时段不出声
              </label>
            </div>
            <label>
              逐句合成
              <div className="small muted">
                开着：一句句合成，第一句好了就开始读，对话回复还在生成时也开始读（选了朗读语言时要整段翻译，等回复说完再读）。关掉：整段合成后再读，语调更连贯，但要多等
              </div>
            </label>
            <div className="checks">
              <label>
                <input type="checkbox" checked={t.split_sentences} onChange={(e) => set({ split_sentences: e.target.checked })} /> 第一句好了就开始读
              </label>
            </div>
            <label>
              回复最多读多少字
              <div className="small muted">按句子截，剩下的看文字</div>
            </label>
            {num(t.reply_chars, 10, 500, 10, (v) => set({ reply_chars: Math.round(v) }))}
            <label>试听</label>
            <div>
              <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto" }}>
                <input value={sample} onChange={(e) => setSample(e.target.value)} />
                <button disabled={test === "running"} onClick={() => void runTest()}>
                  {test === "running" ? "合成中…" : "试听"}
                </button>
              </div>
              {test && test !== "running" && <div className={test.ok ? "small muted" : "error"}>{test.text}</div>}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

function AgentsTab({ draft, update }: TabProps) {
  const a = draft.agents;
  const setA = (patch: Partial<AgentsParams>) => update((d) => ({ ...d, agents: { ...d.agents, ...patch } }));
  const [ov, setOv] = useState<AgentsOverview | null>(null);
  const [busy, setBusy] = useState<AgentId | "repair" | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const sessions = useSessions();
  const refresh = () => void api.agentsOverview().then(setOv);

  useEffect(refresh, []);

  const toggle = async (agent: AgentId, on: boolean) => {
    setBusy(agent);
    setMsg(null);
    try {
      await api.agentsSet(agent, on);
      setMsg({ ok: true, text: on ? "已接入" : "已移除，原来的配置保持不变" });
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
    }
    setBusy(null);
    refresh();
  };
  const repair = async () => {
    setBusy("repair");
    setMsg(null);
    try {
      await api.agentsRepair();
      setMsg({ ok: true, text: "已修复" });
    } catch (e) {
      setMsg({ ok: false, text: errorText(e) });
    }
    setBusy(null);
    refresh();
  };
  const needRepair = ov?.agents.some((x) => x.enabled && x.state !== "ok");

  return (
    <div className="tab">
      <section>
        <h3>接入的工具</h3>
        <p className="muted small">
          开启后，桌宠会在对应工具的配置里写入 hooks（写之前先备份，关闭时只移除桌宠自己加的部分）。只汇报状态、不接管授权，桌宠没运行时这些工具照常工作。
          {ov?.port ? ` 本地事件服务：127.0.0.1:${ov.port}` : ""}
        </p>
        {ov?.agents.map((x) => (
          <div className="card agent-row" key={x.agent}>
            <div className="agent-head">
              <strong>{x.name}</strong>
              <span className={`badge-state ${!x.enabled ? "off" : x.state === "ok" ? "ok" : "outdated"}`}>
                {!x.detected && !x.enabled ? "本机没检测到" : !x.enabled ? "未开启" : x.state === "ok" ? "已接入" : "需要修复"}
              </span>
              <span style={{ flex: 1 }} />
              <button className={x.enabled ? "" : "primary"} disabled={busy !== null} onClick={() => void toggle(x.agent, !x.enabled)}>
                {busy === x.agent ? "处理中…" : x.enabled ? "关闭" : "开启"}
              </button>
            </div>
            {x.note && <div className="muted small">{x.note}</div>}
          </div>
        ))}
        {msg && <div className={msg.ok ? "ok" : "error"} style={{ marginTop: 8 }}>{msg.text}</div>}
        {needRepair && (
          <div className="card-actions">
            <span className="warn">有接入没装好，或者配置过期了（端口、令牌、程序位置变了）。</span>
            <button className="primary" disabled={busy !== null} onClick={() => void repair()}>
              {busy === "repair" ? "修复中…" : "修复"}
            </button>
          </div>
        )}
      </section>

      <section>
        <h3>汇报方式</h3>
        <div className="grid2 params">
          <label>
            完成时用人格口吻总结
            <div className="small muted">把它最后的回复交给辅助模型，说成一两句话（内容会发给云端模型）；关掉则只说"干完活啦"</div>
          </label>
          <div className="checks">
            <label>
              <input type="checkbox" checked={a.summarize} onChange={(e) => setA({ summarize: e.target.checked })} /> 开启
            </label>
          </div>
          <label>
            状态标签
            <div className="small muted">在桌宠身边显示"Claude Code · 思考中"这样的小标签</div>
          </label>
          <div className="checks">
            <label>
              <input type="checkbox" checked={a.status_tag} onChange={(e) => setA({ status_tag: e.target.checked })} /> 显示
            </label>
          </div>
          <label>Windows 通知</label>
          <div className="checks">
            <label>
              <input type="checkbox" checked={a.notify} onChange={(e) => setA({ notify: e.target.checked })} /> 完成、等你授权、出错时发通知
            </label>
          </div>
          <label>
            至少运行多久才汇报完成（秒）
            <div className="small muted">对话式使用时每句回复都算一轮，太短的只播动画、不弹气泡</div>
          </label>
          <input type="number" min={0} max={3600} value={a.min_report_seconds} onChange={(e) => setA({ min_report_seconds: Math.max(0, Number(e.target.value) || 0) })} />
          <label>
            本地端口
            <div className="small muted">改了要重启桌宠，再点「修复」</div>
          </label>
          <input type="number" min={1024} max={65535} value={a.port} onChange={(e) => setA({ port: Number(e.target.value) || 47821 })} />
        </div>
      </section>

      <section>
        <h3>当前会话</h3>
        <SessionList list={sessions} />
      </section>
    </div>
  );
}

function MemoryTab({ timezone }: { timezone: string | null }) {
  const [items, setItems] = useState<Memory[]>([]);
  const [edit, setEdit] = useState<{ id: number | null; kind: string; content: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => void api.memoryList().then(setItems);

  useEffect(() => {
    load();
    const un = listen("memories-changed", load);
    return () => void un.then((f) => f());
  }, []);

  const save = async () => {
    if (!edit) return;
    try {
      await api.memorySave(edit.id, edit.kind, edit.content);
      setEdit(null);
      setErr(null);
      load();
    } catch (e) {
      setErr(errorText(e));
    }
  };

  const groups: [string, string][] = [
    ["core", "核心记忆（身份、喜好、习惯、长期计划）"],
    ["event", "事件记忆（有时间意义的具体事情）"],
  ];

  return (
    <div className="tab">
      <div className="section-head">
        <p className="muted small">
          所有人格共享这些记忆，由辅助模型每隔几轮对话自动提取。核心记忆每次都放进提示词；事件记忆在「模型」页配了向量模型时只放和当前话题相关的几条，没配就全部放进去。
        </p>
        <button style={{ whiteSpace: "nowrap", flexShrink: 0 }} onClick={() => setEdit({ id: null, kind: "core", content: "" })}>
          ＋ 手动添加
        </button>
      </div>
      {err && <div className="error">{err}</div>}
      <RelationPanel />
      {edit && edit.id === null && <MemoryEditor edit={edit} setEdit={setEdit} save={save} />}
      {groups.map(([kind, title]) => (
        <section key={kind}>
          <h3>{title}</h3>
          {items.filter((m) => m.kind === kind).length === 0 && <p className="muted small">暂无</p>}
          {items
            .filter((m) => m.kind === kind)
            .map((m) =>
              edit?.id === m.id ? (
                <MemoryEditor key={m.id} edit={edit} setEdit={setEdit} save={save} />
              ) : (
                <div className="memory" key={m.id}>
                  <span>{m.content}</span>
                  <span className="muted small">{new Date(m.updatedAt * 1000).toLocaleDateString(undefined, { timeZone: timezone ?? undefined })}</span>
                  <button className="icon" title="编辑" onClick={() => setEdit({ id: m.id, kind: m.kind, content: m.content })}>
                    ✎
                  </button>
                  <button className="icon" title="删除" onClick={() => void api.memoryDelete(m.id).then(load)}>
                    ×
                  </button>
                </div>
              ),
            )}
        </section>
      ))}
    </div>
  );
}

const RELATION_FIELDS: [keyof RelationValues, string][] = [
  ["affection", "好感度"],
  ["trust", "信任度"],
  ["familiarity", "熟悉度"],
  ["mood", "心情"],
];

/** 和当前人格的关系：可以直接拖动调整，改完点保存 */
function RelationPanel() {
  const [view, setView] = useState<RelationView | null>(null);
  const [vals, setVals] = useState<RelationValues | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () =>
    void api.relationGet().then((v) => {
      setView(v);
      setVals({ affection: v.affection, trust: v.trust, familiarity: v.familiarity, mood: v.mood });
    });

  useEffect(() => {
    load();
    const uns = [listen("relation-changed", load), listen("settings-changed", load)];
    return () => uns.forEach((u) => void u.then((f) => f()));
  }, []);

  if (!view || !vals) return null;
  const dirty = RELATION_FIELDS.some(([k]) => Math.round(vals[k]) !== Math.round(view[k]));
  const save = async (reset = false) => {
    try {
      await api.relationSet(vals, reset);
      setErr(null);
      load();
    } catch (e) {
      setErr(errorText(e));
    }
  };

  return (
    <section>
      <h3>和「{view.personaName}」的关系</h3>
      <div className="grid2 params">
        {RELATION_FIELDS.map(([k, label]) => (
          <div key={k} style={{ display: "contents" }}>
            <label>{label}</label>
            <div className="reasoning-row" style={{ gridTemplateColumns: "1fr 40px" }}>
              <input type="range" min={0} max={100} value={Math.round(vals[k])} onChange={(e) => setVals({ ...vals, [k]: Number(e.target.value) })} />
              <span>{Math.round(vals[k])}</span>
            </div>
          </div>
        ))}
      </div>
      <p className="muted small">
        模型看到的是文字描述：{view.note}。心情过几个小时会慢慢回到平常。每个人格各有一份；聊天里也可以输入 <code>@状态</code>、<code>@好感度 80</code>、<code>@记住 …</code>、<code>@忘记 …</code>，输入 <code>@帮助</code> 看全部命令。
      </p>
      <div className="section-head" style={{ justifyContent: "flex-start", gap: 8 }}>
        <button disabled={!dirty} onClick={() => void save()}>
          保存
        </button>
        <button onClick={() => void save(true)}>恢复默认</button>
      </div>
      {err && <div className="error">{err}</div>}
    </section>
  );
}

function MemoryEditor({ edit, setEdit, save }: { edit: { id: number | null; kind: string; content: string }; setEdit: (e: typeof edit | null) => void; save: () => void }) {
  return (
    <div className="memory editing">
      <select value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value })}>
        <option value="core">核心</option>
        <option value="event">事件</option>
      </select>
      <input autoFocus value={edit.content} onChange={(e) => setEdit({ ...edit, content: e.target.value })} onKeyDown={(e) => e.key === "Enter" && save()} />
      <button className="primary" onClick={save}>
        保存
      </button>
      <button onClick={() => setEdit(null)}>取消</button>
    </div>
  );
}


/** 桌面感知：按需看屏授权与名单 */
function AwarenessTab({ draft, update, locked }: TabProps & { locked: { processes: string[]; titles: string[] } }) {
  const a = draft.awareness;
  const set = (patch: Partial<AwarenessParams>) => update((d) => ({ ...d, awareness: { ...d.awareness, ...patch } }));
  return (
    <div className="tab">
      <section>
        <h3>按需看屏</h3>
        <p className="muted small">
          授权后，对话模型可以在你明确要求「看看屏幕」时调用 see_screen 截取最近一个不属于 Perch 的前台窗口。
          截图会发给你配置的对话/视觉模型；聊天记录只留长边 320 的缩略图，原图不落盘。支付、银行、密码管理器等窗口在锁死名单里，无法截取。默认关闭。
          窗口捕获不含独立弹出的右键菜单、下拉框或部分对话框——问这些内容时让模型用整屏（scope: "screen"）。
        </p>
        <div className="checks">
          <label>
            <input type="checkbox" checked={a.vision_tool} onChange={(e) => set({ vision_tool: e.target.checked })} /> 提供看屏工具（see_screen）
          </label>
          <label>
            <input type="checkbox" checked={a.vision_authorized} onChange={(e) => set({ vision_authorized: e.target.checked })} /> 允许看屏（授权一次即可，不逐次弹窗）
          </label>
        </div>
        <div className="grid2 params" style={{ marginTop: 10 }}>
          <label>
            截图长边（像素）
            <div className="small muted">面积平均缩放；0 表示不缩放。常用 1280 / 1600</div>
          </label>
          <input
            type="number"
            min={0}
            max={4096}
            value={a.see_screen_long_side}
            onChange={(e) => set({ see_screen_long_side: Math.max(0, Number(e.target.value) || 0) })}
          />
        </div>
      </section>

      <section>
        <h3>主动看屏（闲聊）</h3>
        <p className="muted small">
          作为闲聊触发器 screen-glance：受主动聊天冷却、免打扰与静默规则约束。最短间隔默认 10 分钟，每天最多 30 次（按所用模型计费，可调）。
          规则命中或窗口切换后的显著画面变化才会看一眼；走与按需看屏相同的门禁。默认关闭。
          「上传窗口标题」默认关；被门禁拦住的窗口即使打开也不会上传标题。
        </p>
        <div className="checks">
          <label>
            <input
              type="checkbox"
              checked={a.proactive_vision}
              onChange={(e) => set({ proactive_vision: e.target.checked })}
              disabled={!a.vision_authorized}
            />{" "}
            主动聊天可以看屏（需已授权看屏）
          </label>
          <label>
            <input type="checkbox" checked={a.include_title} onChange={(e) => set({ include_title: e.target.checked })} />{" "}
            写话时附带前台程序名和窗口标题（最多 140 字；被门禁拦住的不给）
          </label>
          <label>
            <input
              type="checkbox"
              checked={a.vision_on_significant_change}
              onChange={(e) => set({ vision_on_significant_change: e.target.checked })}
              disabled={!a.proactive_vision}
            />{" "}
            窗口/标题变化时比对画面是否显著再看
          </label>
        </div>
        <div className="grid2 params" style={{ marginTop: 10 }}>
          <label>
            最短间隔（分钟）
            <div className="small muted">两次主动看屏至少隔这么久</div>
          </label>
          <input
            type="number"
            min={1}
            max={1440}
            value={a.vision_min_interval_minutes}
            disabled={!a.proactive_vision}
            onChange={(e) => set({ vision_min_interval_minutes: Math.max(1, Number(e.target.value) || 1) })}
          />
          <label>
            每日上限
            <div className="small muted">今天主动看屏次数封顶</div>
          </label>
          <input
            type="number"
            min={1}
            max={200}
            value={a.vision_daily_cap}
            disabled={!a.proactive_vision}
            onChange={(e) => set({ vision_daily_cap: Math.max(1, Number(e.target.value) || 1) })}
          />
        </div>
        <label className="small muted" style={{ marginTop: 8, display: "block" }}>
          进程规则（每行一条：进程名，或「进程名|标题关键字」。例：code、chrome|YouTube）
        </label>
        <RulesInput value={a.vision_process_rules} disabled={!a.proactive_vision} onChange={(v) => set({ vision_process_rules: v })} />
      </section>

      <section>
        <h3>截图白名单模式</h3>
        <div className="checks">
          <label>
            <input
              type="checkbox"
              checked={a.capture_whitelist_mode}
              onChange={(e) => set({ capture_whitelist_mode: e.target.checked })}
            />{" "}
            只截白名单里的进程（锁死名单仍优先）
          </label>
        </div>
        <label className="small muted">进程名，不带 .exe，逗号或换行分隔</label>
        <ListInput value={a.capture_whitelist} disabled={!a.capture_whitelist_mode} onChange={(v) => set({ capture_whitelist: v })} />
      </section>

      <section>
        <h3>用户拦截名单</h3>
        <p className="muted small">进程名或标题关键字（如无痕）。预置了常见聊天应用与无痕关键字，可删可加。拒绝原因不会带上窗口标题。</p>
        <ListInput value={a.capture_blocklist_user} onChange={(v) => set({ capture_blocklist_user: v })} />
      </section>

      <section>
        <h3>锁死名单（只读）</h3>
        <p className="muted small">支付 / 银行 / 密码管理器。代码常量，设置无法清空。</p>
        <div className="grid2 params">
          <label>进程</label>
          <textarea rows={4} readOnly value={locked.processes.join(", ")} />
          <label>标题关键字</label>
          <textarea rows={3} readOnly value={locked.titles.join(", ")} />
        </div>
      </section>
    </div>
  );
}

/** 陪伴：主动聊天和提醒 */
function CompanionTab({ draft, update }: TabProps) {
  const p = draft.proactive;
  const set = (patch: Partial<ProactiveParams>) => update((d) => ({ ...d, proactive: { ...d.proactive, ...patch } }));
  // 数字框：0 或空表示关闭
  const minutesField = (value: number | null, onChange: (v: number | null) => void) => (
    <input type="number" min={0} max={1440} value={value ?? 0} onChange={(e) => onChange(Math.max(0, Number(e.target.value) || 0) || null)} />
  );
  const setDaily = (i: number, patch: Partial<{ at: string; label: string }>) =>
    set({ daily: p.daily.map((d, j) => (j === i ? { ...d, ...patch } : d)) });
  const setAnniv = (i: number, patch: Partial<{ date: string; label: string }>) =>
    set({ anniversaries: p.anniversaries.map((d, j) => (j === i ? { ...d, ...patch } : d)) });
  const mdBad = (s: string | null) => !!s && !/^\s*\d{1,2}-\d{1,2}\s*$/.test(s);

  return (
    <div className="tab">
      <section>
        <h3>主动聊天</h3>
        <div className="checks">
          <label>
            <input type="checkbox" checked={p.enabled} onChange={(e) => set({ enabled: e.target.checked })} /> 让桌宠主动找我说话、提醒我
          </label>
        </div>
        <p className="muted small">
          对话进行中、录音时、气泡开着或手动隐藏时不会开口；开会/通话时一律不提醒。全屏、看视频时只说你勾选的重要提醒（全屏走系统通知）；写代码时和工作模式、免打扰时段只说重要的提醒，不闲聊。主动说的话会记进当前人格的对话，你可以直接接着回。
        </p>
        <div className="checks" style={{ marginTop: 6 }}>
          <label>
            <input type="radio" checked={p.use_model} onChange={() => set({ use_model: true })} /> 用模型按人格口吻写（会把原因和最近几句对话发给辅助模型）
          </label>
          <label>
            <input type="radio" checked={!p.use_model} onChange={() => set({ use_model: false })} /> 只用固定话术
          </label>
        </div>
      </section>

      <section>
        <h3>什么时候说</h3>
        <div className="grid2 params">
          <label>
            很久没聊天时找我聊（分钟）
            <div className="small muted">人在电脑前、但这么久没和它说话；0 为关闭</div>
          </label>
          {minutesField(p.no_chat_minutes, (v) => set({ no_chat_minutes: v }))}
          <label>
            久坐提醒（分钟）
            <div className="small muted">连续用电脑这么久没休息就提醒活动；离开超过 5 分钟重新计时；0 为关闭</div>
          </label>
          {minutesField(p.sedentary_minutes, (v) => set({ sedentary_minutes: v }))}
          <label>
            就寝提醒
            <div className="small muted">到点后还在用电脑就催你睡觉，到早上 5 点为止，一晚最多 3 次。{zoneNote(draft.timezone)}</div>
          </label>
          <div className="reasoning-row" style={{ gridTemplateColumns: "140px auto" }}>
            <input type="time" value={p.bedtime ?? ""} onChange={(e) => set({ bedtime: e.target.value || null })} />
            <button style={{ justifySelf: "start" }} onClick={() => set({ bedtime: null })} disabled={!p.bedtime}>
              关闭
            </button>
          </div>
          <label>
            Agent 一直等我授权
            <div className="small muted">报告过之后超过 5 分钟还没处理，再提醒一次</div>
          </label>
          <div className="checks">
            <label>
              <input type="checkbox" checked={p.agent_follow_up} onChange={(e) => set({ agent_follow_up: e.target.checked })} /> 再提醒
            </label>
          </div>
          <label>
            离开后回来时打招呼（分钟）
            <div className="small muted">离开电脑这么久（包括电脑睡眠）再回来时说句欢迎回来；每天早上第一次见面问早安；0 为关闭</div>
          </label>
          {minutesField(p.welcome_back_minutes, (v) => set({ welcome_back_minutes: v }))}
          <label>
            专注时鼓励（分钟）
            <div className="small muted">写代码（或者 agent 在干活）连续这么久，说句打气的话；0 为关闭</div>
          </label>
          {minutesField(p.encourage_minutes, (v) => set({ encourage_minutes: v }))}
          <label>
            节日问候
            <div className="small muted">元旦、春节、元宵、端午、七夕、中秋、国庆、圣诞等当天问候一次</div>
          </label>
          <div className="checks">
            <label>
              <input type="checkbox" checked={p.holidays} onChange={(e) => set({ holidays: e.target.checked })} /> 开启
            </label>
          </div>
          <label>
            我的生日
            <div className="small muted">月-日，比如 03-08；当天送上祝福</div>
          </label>
          <div className="reasoning-row" style={{ gridTemplateColumns: "120px auto" }}>
            <input value={p.birthday ?? ""} placeholder="MM-DD" onChange={(e) => set({ birthday: e.target.value.trim() || null })} />
            {mdBad(p.birthday) && <span className="small" style={{ color: "var(--danger)" }}>格式是 月-日</span>}
          </div>
          <label>
            纪念日
            <div className="small muted">每年这一天提一句</div>
          </label>
          <div>
            {p.anniversaries.map((d, i) => (
              <div key={i} className="reasoning-row" style={{ gridTemplateColumns: "120px 1fr auto", marginBottom: 6 }}>
                <input value={d.date} placeholder="MM-DD" onChange={(e) => setAnniv(i, { date: e.target.value })} />
                <input value={d.label} placeholder="什么日子，比如：和栖栖认识的那天" onChange={(e) => setAnniv(i, { label: e.target.value })} />
                <button onClick={() => set({ anniversaries: p.anniversaries.filter((_, j) => j !== i) })}>删除</button>
              </div>
            ))}
            <button onClick={() => set({ anniversaries: [...p.anniversaries, { date: "", label: "" }] })}>添加纪念日</button>
          </div>
          <label>
            每日提醒
            <div className="small muted">每天到点提醒一次（到点后 30 分钟内，等到可以开口时说）。{zoneNote(draft.timezone)}</div>
          </label>
          <div>
            {p.daily.map((d, i) => (
              <div key={i} className="reasoning-row" style={{ gridTemplateColumns: "120px 1fr auto", marginBottom: 6 }}>
                <input type="time" value={d.at} onChange={(e) => setDaily(i, { at: e.target.value })} />
                <input value={d.label} placeholder="提醒什么，比如：喝水、下班、吃药" onChange={(e) => setDaily(i, { label: e.target.value })} />
                <button onClick={() => set({ daily: p.daily.filter((_, j) => j !== i) })}>删除</button>
              </div>
            ))}
            <button onClick={() => set({ daily: [...p.daily, { at: "12:00", label: "" }] })}>添加提醒</button>
          </div>
        </div>
      </section>

      <section>
        <h3>别打扰我</h3>
        <div className="grid2 params">
          <label>
            免打扰时段
            <div className="small muted">期间只说重要的提醒；可以跨午夜，比如 23:30～07:30。{zoneNote(draft.timezone)}</div>
          </label>
          <div className="reasoning-row" style={{ gridTemplateColumns: "120px auto 120px auto" }}>
            <input type="time" value={p.quiet_start ?? ""} onChange={(e) => set({ quiet_start: e.target.value || null })} />
            <span className="muted">至</span>
            <input type="time" value={p.quiet_end ?? ""} onChange={(e) => set({ quiet_end: e.target.value || null })} />
            <button style={{ justifySelf: "start" }} onClick={() => set({ quiet_start: null, quiet_end: null })} disabled={!p.quiet_start && !p.quiet_end}>
              不设
            </button>
          </div>
          <label>
            两次闲聊至少间隔（分钟）
            <div className="small muted">重要的提醒不受这个限制</div>
          </label>
          <input type="number" min={5} max={1440} value={p.min_interval_minutes} onChange={(e) => set({ min_interval_minutes: Math.max(5, Number(e.target.value) || 5) })} />
          <label>
            看我在用什么程序
            <div className="small muted">按前台程序和廉价信号判断：写代码时（或者 agent 在干活）只说重要的和鼓励；开会/通话一律不说；全屏、看视频时按下方白名单放行重要提醒</div>
          </label>
          <div className="checks">
            <label>
              <input type="checkbox" checked={p.desktop_modes} onChange={(e) => set({ desktop_modes: e.target.checked })} /> 开启
            </label>
          </div>
          <label>
            算"写代码"的程序
            <div className="small muted">进程名，不带 .exe，用逗号或换行分开</div>
          </label>
          <ListInput value={p.focus_apps} disabled={!p.desktop_modes} onChange={(v) => set({ focus_apps: v })} />
          <label>
            算"别出声"的程序
            <div className="small muted">开会、直播录屏等；全屏程序不用加，总是算。麦克风被占用且占用进程仍在跑时也会静默</div>
          </label>
          <ListInput value={p.silent_apps} disabled={!p.desktop_modes} onChange={(v) => set({ silent_apps: v })} />
          <label>
            看视频时仍提醒
            <div className="small muted">窗口化播放且一段时间没操作时算「在看」。开会、通话时一律不提醒</div>
          </label>
          <TriggerChecklist
            options={IMPORTANT_TRIGGERS}
            value={p.media_allowed_triggers}
            disabled={!p.desktop_modes}
            onChange={(v) => set({ media_allowed_triggers: v })}
          />
          <label>
            全屏时仍提醒（系统通知）
            <div className="small muted">全屏时桌宠会隐藏，勾选的提醒以系统通知送达（Win11 勿扰常默认开着，可能静默进通知中心）。想强提醒可在托盘关掉「全屏时自动隐藏」，提醒会走气泡。开会、通话时一律不提醒</div>
          </label>
          <TriggerChecklist
            options={IMPORTANT_TRIGGERS}
            value={p.fullscreen_allowed_triggers}
            disabled={!p.desktop_modes}
            onChange={(v) => set({ fullscreen_allowed_triggers: v })}
          />
        </div>
      </section>
    </div>
  );
}

/** 可勾进白名单的重要触发器（闲聊永远不放行） */
const IMPORTANT_TRIGGERS: { id: string; label: string }[] = [
  { id: "sedentary", label: "久坐提醒" },
  { id: "daily-at", label: "定时提醒" },
  { id: "bedtime", label: "就寝提醒" },
  { id: "agent-follow-up", label: "agent 等你授权" },
  { id: "special-day", label: "节日和生日" },
];

function TriggerChecklist({
  options,
  value,
  disabled,
  onChange,
}: {
  options: { id: string; label: string }[];
  value: string[];
  disabled?: boolean;
  onChange: (v: string[]) => void;
}) {
  const toggle = (id: string, on: boolean) => {
    if (on) onChange([...value.filter((x) => x !== id), id]);
    else onChange(value.filter((x) => x !== id));
  };
  return (
    <div className="checks" style={{ flexDirection: "column", alignItems: "flex-start" }}>
      {options.map((o) => (
        <label key={o.id}>
          <input type="checkbox" checked={value.includes(o.id)} disabled={disabled} onChange={(e) => toggle(o.id, e.target.checked)} /> {o.label}
        </label>
      ))}
    </div>
  );
}

/** 主动看屏规则：每行「进程名」或「进程名|标题关键字」；失去焦点时才解析，免得换行和 | 被吞掉 */
function RulesInput({ value, disabled, onChange }: { value: VisionProcessRule[]; disabled?: boolean; onChange: (v: VisionProcessRule[]) => void }) {
  const show = (rules: VisionProcessRule[]) => rules.map((r) => (r.title_keyword ? `${r.process}|${r.title_keyword}` : r.process)).join("\n");
  const [text, setText] = useState(show(value));
  useEffect(() => setText(show(value)), [value]);
  const commit = () =>
    onChange(
      text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [process, ...rest] = line.split("|");
          const kw = rest.join("|").trim();
          return { process: process.trim(), title_keyword: kw || null };
        })
        .filter((r) => r.process),
    );
  return <textarea rows={4} value={text} disabled={disabled} onChange={(e) => setText(e.target.value)} onBlur={commit} />;
}

/** 用逗号或换行分开的名字列表；失去焦点时才拆分，免得打逗号时被吞掉 */
function ListInput({ value, disabled, onChange }: { value: string[]; disabled?: boolean; onChange: (v: string[]) => void }) {
  const [text, setText] = useState(value.join(", "));
  useEffect(() => setText(value.join(", ")), [value]);
  const commit = () =>
    onChange(
      text
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
  return <textarea rows={3} value={text} disabled={disabled} onChange={(e) => setText(e.target.value)} onBlur={commit} />;
}

/** 检查更新：只有点按钮时才联网。下载在后台进行，切到别的标签页或关掉设置不会中断；断了会自动接着下。
 * 下载后校验 SHA256，安装时 Perch 会退出，装完自动打开 */
function UpdateSection() {
  const [check, setCheck] = useState<UpdateCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void api.updateStatus().then(setStatus);
    const sub = listen<UpdateStatus>("update-status", (e) => setStatus(e.payload));
    return () => void sub.then((f) => f());
  }, []);

  const runCheck = async () => {
    setChecking(true);
    setErr(null);
    try {
      setCheck(await api.updateCheck());
    } catch (e) {
      setErr(errorText(e));
    }
    setChecking(false);
  };

  const phase = status?.phase ?? "idle";
  const busy = phase === "downloading" || phase === "installing";
  const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
  const pct = status && status.total ? Math.round((status.done / status.total) * 100) : 0;
  const label =
    phase === "downloading" ? `下载中 ${pct}%` : phase === "installing" ? "正在安装…" : phase === "error" ? "重试（接着下）" : phase === "ready" ? "已下载" : "下载并安装";
  // 切回来时检查结果没了，但在下载的话照样显示
  const showRelease = check?.newer || phase !== "idle";
  return (
    <section>
      <h3>更新</h3>
      <div className="checks">
        <button disabled={checking || busy} onClick={() => void runCheck()}>
          {checking ? "检查中…" : "检查更新"}
        </button>
        {check && !check.newer && phase === "idle" && <span className="muted small">已经是最新版本（{check.current}）</span>}
      </div>
      {showRelease && (
        <>
          <p>
            {check?.newer ? `有新版本 ${check.release.version}（当前 ${check.current}，${mb(check.release.size)} MB）` : `新版本 ${status?.version ?? ""}`}
          </p>
          {check?.newer && (
            <pre className="muted small" style={{ whiteSpace: "pre-wrap", maxHeight: 180, overflow: "auto" }}>
              {check.release.notes}
            </pre>
          )}
          <button disabled={busy || phase === "ready"} onClick={() => void api.updateStart()}>
            {label}
          </button>
          {phase === "downloading" && status && status.total > 0 && (
            <span className="muted small" style={{ marginLeft: 8 }}>
              {mb(status.done)} / {mb(status.total)} MB，可以切到别的页面，下载不会中断
            </span>
          )}
          {phase === "error" && status?.error && <div className="error">{status.error}</div>}
        </>
      )}
      <p className="muted small">
        从 GitHub 下载，校验 SHA256 后安装，设置和数据都不变。网络断了会自动重试，从断开的地方接着下。安装时 Perch 会退出，装完自动打开。只有点按钮时才联网。
      </p>
      {err && <div className="error">{err}</div>}
    </section>
  );
}

/** 时间设置旁边的说明：这些时间按「常规」里的时区算，并给出那个时区现在几点 */
function zoneNote(zone: string | null): string {
  const name = zone ? (TIMEZONES.find(([id]) => id === zone)?.[1] ?? zone) : "跟随电脑";
  let now = "";
  try {
    now = new Date().toLocaleTimeString("zh-CN", { timeZone: zone ?? undefined, hour: "2-digit", minute: "2-digit", hour12: false });
  } catch {
    // 时区名不认识时不显示时间
  }
  return `按「常规」里的时区算：${name}${now ? `，那里现在 ${now}` : ""}`;
}

/** 时区选项：名字给程序用，夏令时由程序按时区自动算 */
const TIMEZONES: [string, string][] = [
  ["Asia/Shanghai", "中国（北京）"],
  ["Asia/Hong_Kong", "中国香港"],
  ["Asia/Taipei", "中国台北"],
  ["Asia/Tokyo", "日本（东京）"],
  ["Asia/Seoul", "韩国（首尔）"],
  ["Asia/Singapore", "新加坡"],
  ["Asia/Bangkok", "泰国（曼谷）"],
  ["Asia/Kolkata", "印度"],
  ["Asia/Dubai", "阿联酋（迪拜）"],
  ["Europe/Moscow", "俄罗斯（莫斯科）"],
  ["Europe/London", "英国（伦敦）"],
  ["Europe/Paris", "法国（巴黎）"],
  ["Europe/Berlin", "德国（柏林）"],
  ["America/New_York", "美国东部（纽约）"],
  ["America/Chicago", "美国中部（芝加哥）"],
  ["America/Denver", "美国山地（丹佛）"],
  ["America/Los_Angeles", "美国西部（洛杉矶）"],
  ["America/Toronto", "加拿大（多伦多）"],
  ["America/Vancouver", "加拿大（温哥华）"],
  ["America/Sao_Paulo", "巴西（圣保罗）"],
  ["Australia/Perth", "澳大利亚（珀斯）"],
  ["Australia/Sydney", "澳大利亚（悉尼）"],
  ["Pacific/Auckland", "新西兰（奥克兰）"],
  ["UTC", "UTC"],
];

/** 常规：开机自启动直接写注册表，立即生效；时区跟着「保存」走 */
function GeneralTab({ draft, update }: TabProps) {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => void api.autostartGet().then(setOn), []);
  const zone = draft.timezone;
  const preview = new Date().toLocaleString("zh-CN", { timeZone: zone ?? undefined, dateStyle: "medium", timeStyle: "short", hour12: false });
  const [shifted, setShifted] = useState<string | null>(null);

  // 换时区时，就寝、免打扰和每日提醒的时刻一起换算，还是原来那个真实时刻（北京 23:00 → 东京 00:00）
  const changeZone = (next: string | null) => {
    const minutes = zoneShift(zone, next);
    const p = draft.proactive;
    const move = (t: string | null) => (t ? shiftTime(t, minutes) : t);
    const has = !!(p.bedtime || p.quiet_start || p.quiet_end || p.daily.length);
    update((d) => ({
      ...d,
      timezone: next,
      proactive: minutes
        ? { ...d.proactive, bedtime: move(d.proactive.bedtime), quiet_start: move(d.proactive.quiet_start), quiet_end: move(d.proactive.quiet_end), daily: d.proactive.daily.map((x) => ({ ...x, at: shiftTime(x.at, minutes) })) }
        : d.proactive,
    }));
    if (!minutes || !has) {
      setShifted(null);
      return;
    }
    const list = [
      p.bedtime && `就寝 ${p.bedtime} → ${shiftTime(p.bedtime, minutes)}`,
      (p.quiet_start || p.quiet_end) && `免打扰 ${p.quiet_start ?? "?"}～${p.quiet_end ?? "?"} → ${move(p.quiet_start) ?? "?"}～${move(p.quiet_end) ?? "?"}`,
      ...p.daily.map((x) => `${x.label || "每日提醒"} ${x.at} → ${shiftTime(x.at, minutes)}`),
    ].filter(Boolean);
    setShifted(`已把设好的时间换算到新时区：${list.join("；")}。`);
  };

  const toggle = async (v: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      await api.autostartSet(v);
    } catch (e) {
      setErr(errorText(e));
    }
    setOn(await api.autostartGet());
    setBusy(false);
  };

  return (
    <div className="tab">
      <section>
        <h3>启动</h3>
        <div className="checks">
          <label>
            <input type="checkbox" checked={!!on} disabled={on === null || busy} onChange={(e) => void toggle(e.target.checked)} /> 开机时自动启动 Perch
          </label>
        </div>
        <p className="muted small">默认关闭。只对当前 Windows 用户生效，改了立即生效；也可以在任务管理器的「启动应用」里管理。</p>
        {err && <div className="error">{err}</div>}
      </section>
      <section>
        <h3>时区</h3>
        <select value={zone ?? ""} onChange={(e) => changeZone(e.target.value || null)}>
          <option value="">跟随系统</option>
          {zone && !TIMEZONES.some(([id]) => id === zone) && <option value={zone}>{zone}</option>}
          {TIMEZONES.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <p className="muted small">
          现在是 {preview}。定时提醒、就寝、免打扰时段、节日问候，以及告诉模型的当前时间都按这个时区算；夏令时会自动调整。
          换时区时，已经设好的就寝、免打扰和每日提醒的时间会一起换算，还是原来那个时刻。点「保存」后生效。
        </p>
        {shifted && <p className="small">{shifted}</p>}
      </section>
      <UpdateSection />
    </div>
  );
}

function ParamsTab({ draft, update }: TabProps) {
  const field = (key: Exclude<keyof ChatParams, "relationship">, label: string, hint: string, min: number, max: number) => (
    <>
      <label>
        {label}
        <div className="small muted">{hint}</div>
      </label>
      <input
        type="number"
        min={min}
        max={max}
        value={draft.chat[key]}
        onChange={(e) => update((d) => ({ ...d, chat: { ...d.chat, [key]: Math.max(min, Math.min(max, Number(e.target.value) || min)) } }))}
      />
    </>
  );
  return (
    <div className="tab">
      <section className="grid2 params">
        {field("context_tokens", "历史消息预算（token）", "超过后最早的一段会被总结成摘要", 2000, 200000)}
        {field("memory_extract_every", "记忆提取间隔（轮）", "每隔几轮用户消息提取一次长期记忆", 1, 50)}
        {field("memory_limit", "记忆条数上限", "超过后让辅助模型合并去重", 10, 500)}
        {field("memory_limit_retrieval", "记忆条数上限（配了向量模型时）", "只挑相关的放进提示词，可以记得更多", 10, 2000)}
        {field("memory_top_k", "每次带上的相关事件记忆", "配了向量模型时生效；另外总会带上最近的 3 条", 1, 50)}
        {field("file_chars", "单个文件最多注入字数", "超出部分截断，并告诉模型被截断了", 1000, 500000)}
        {field("bubble_chars", "气泡最多显示字数", "超出后提示展开看全文", 40, 2000)}
        <label>
          关系数值
          <div className="small muted">好感、信任、熟悉、心情影响回复的语气；辅助模型每隔几轮按对话调整（和记忆提取一起）</div>
        </label>
        <div className="checks">
          <label>
            <input type="checkbox" checked={draft.chat.relationship} onChange={(e) => update((d) => ({ ...d, chat: { ...d.chat, relationship: e.target.checked } }))} /> 开启
          </label>
        </div>
      </section>
    </div>
  );
}
