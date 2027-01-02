import { ModelSummary } from "./ModelSummary";
import { useState } from "react";
import { api, errorText, type ChatParams, type Provider, type SettingsIn } from "../shared/api";
import { PRESETS, providerFrom } from "../shared/presets";
import { AntigravityCard } from "./AntigravityCard";
import { type TabProps, newId } from "./Fields";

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

export function chatOptions(draft: SettingsIn) {
  return draft.providers.filter((p) => p.kind !== "antigravity" || p.model.trim() !== "");
}

interface ConnectionCheck {
  provider: Provider;
  result?: { ok: boolean; text: string };
}

export function ProviderSelect({
  value,
  onChange,
  providers,
  emptyLabel,
}: {
  value: string | null;
  onChange: (v: string | null) => void;
  providers: Provider[];
  emptyLabel: string;
}) {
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

export function ModelsTab({
  draft,
  update,
  keys,
  setKeys,
  hasKey,
  reasoningIgnored,
}: TabProps & {
  keys: Record<string, string>;
  setKeys: (k: Record<string, string>) => void;
  hasKey: Record<string, boolean>;
  reasoningIgnored: Record<string, boolean>;
}) {
  const httpProviders = draft.providers.filter((p) => p.kind !== "antigravity");
  const [expanded, setExpanded] = useState<string>();
  const [tests, setTests] = useState<Record<string, ConnectionCheck>>({});

  const clearCheck = (id: string) => {
    setTests((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
  };

  const setProvider = (id: string, patch: Partial<Provider>) => {
    clearCheck(id);
    update((d) => ({ ...d, providers: d.providers.map((p) => (p.id === id ? { ...p, ...patch } : p)) }));
  };

  const add = (presetIdx: number) => {
    const pr = PRESETS[presetIdx];
    const p: Provider = providerFrom(pr, newId());
    setExpanded(p.id);
    // CLI 需要先从本机获取模型，再由用户选择用途。
    const role = pr.embedding ? "embedding" : pr.tts ? "tts" : "chat";
    update((d) => ({
      ...d,
      providers: [...d.providers, p],
      roles: p.kind === "antigravity" || d.roles[role] ? d.roles : { ...d.roles, [role]: p.id },
    }));
  };

  const remove = (id: string) => {
    clearCheck(id);
    const next = { ...keys };
    delete next[id];
    setKeys(next);
    update((d) => {
      const clear = (v: string | null) => (v === id ? null : v);
      return {
        ...d,
        providers: d.providers.filter((p) => p.id !== id),
        roles: {
          chat: clear(d.roles.chat),
          vision: clear(d.roles.vision),
          aux: clear(d.roles.aux),
          image: clear(d.roles.image),
          embedding: clear(d.roles.embedding),
          tts: clear(d.roles.tts),
        },
        personas: d.personas.map((p) => ({ ...p, provider: clear(p.provider) })),
      };
    });
  };

  const test = async (p: Provider) => {
    const check: ConnectionCheck = { provider: p };
    setTests((previous) => ({ ...previous, [p.id]: check }));
    const finish = (ok: boolean, text: string) => {
      // 改了密钥或重新发起连接后，旧请求返回的结果不再适用。
      setTests((previous) => {
        if (previous[p.id] !== check) return previous;
        return { ...previous, [p.id]: { provider: p, result: { ok, text } } };
      });
    };
    try {
      const r = draft.roles;
      const chatUse = [r.chat, r.vision, r.aux].includes(p.id) || draft.personas.some((x) => x.provider === p.id);
      // 只用来生图或语音合成的模型不支持对话接口，测试时不能发聊天消息
      const imageOnly = (r.image === p.id || r.tts === p.id) && !chatUse;
      // 只用来算向量的模型也不支持对话接口，直接算一条向量来验证
      const embeddingOnly = r.embedding === p.id && !chatUse && r.image !== p.id;
      const reply = await api.providerTest(p, keys[p.id], imageOnly, embeddingOnly);
      finish(true, reply);
    } catch (e) {
      finish(false, errorText(e));
    }
  };

  return (
    <div className="tab">
      <ModelSummary draft={draft} id={draft.activePersona} />
      <details className="roles">
        <summary>模型用途 · 主对话、视觉、辅助、生图、向量、语音合成</summary>
        <div className="grid2">
          <label>主对话</label>
          <ProviderSelect
            value={draft.roles.chat}
            providers={chatOptions(draft)}
            emptyLabel="（未选择）"
            onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, chat: v } }))}
          />
          <label>视觉（主模型不能看图时用它转述图片）</label>
          <ProviderSelect
            value={draft.roles.vision}
            providers={httpProviders}
            emptyLabel="（不使用）"
            onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, vision: v } }))}
          />
          <label>辅助（记忆提取、总结；可选更便宜的模型）</label>
          <ProviderSelect
            value={draft.roles.aux}
            providers={httpProviders}
            emptyLabel="（跟随主对话；Antigravity 除外）"
            onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, aux: v } }))}
          />
          <label>生图（OpenAI 兼容的 /images/generations）</label>
          <ProviderSelect
            value={draft.roles.image}
            providers={httpProviders}
            emptyLabel="（不使用）"
            onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, image: v } }))}
          />
          <label>向量（OpenAI 兼容的 /embeddings；配了就只把相关的记忆放进提示词）</label>
          <ProviderSelect
            value={draft.roles.embedding}
            providers={httpProviders}
            emptyLabel="（不使用，记忆全部放进提示词）"
            onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, embedding: v } }))}
          />
          <label>
            语音合成（OpenAI 兼容的 /audio/speech；朗读引擎选「云端」时用，在 设置 → 语音与感知 → 录音与朗读
            里开启）
          </label>
          <ProviderSelect
            value={draft.roles.tts}
            providers={httpProviders}
            emptyLabel="（不使用）"
            onChange={(v) => update((d) => ({ ...d, roles: { ...d.roles, tts: v } }))}
          />
        </div>
      </details>

      <section>
        <div className="section-head">
          <h3>模型列表</h3>
          <select
            aria-label="添加模型"
            value=""
            onChange={(e) => e.target.value !== "" && add(Number(e.target.value))}
          >
            <option value="">＋ 添加模型…</option>
            {PRESETS.map((p, i) => (
              <option key={p.label} value={i}>
                {p.label}
              </option>
            ))}
          </select>
        </div>
        {draft.providers.length === 0 && (
          <p className="muted">还没有模型。从右上角添加服务商，按提示配置后保存。</p>
        )}
        <p className="muted small">
          预设里的模型名只是示例，请以厂商文档为准。API Key 保存在 Windows 凭据管理器里，不会写进配置文件。
        </p>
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
          const check = tests[p.id]?.provider === p ? tests[p.id] : undefined;
          const result = check?.result;
          const running = !!check && !result;
          return (
            <details
              className="card provider"
              key={p.id}
              open={expanded === p.id || draft.providers.length === 1}
            >
              <summary>
                {p.name || "新服务商"} · {p.model || "请填写模型名"}
              </summary>
              <div className="grid2">
                <label>名称</label>
                <input
                  aria-label="名称"
                  value={p.name}
                  onChange={(e) => setProvider(p.id, { name: e.target.value })}
                />
                <label>接口地址</label>
                <input
                  aria-label="接口地址"
                  value={p.base_url}
                  onChange={(e) => setProvider(p.id, { base_url: e.target.value })}
                  placeholder="https://…/v1"
                />
                <label>模型名</label>
                <input
                  aria-label="模型名"
                  value={p.model}
                  onChange={(e) => setProvider(p.id, { model: e.target.value })}
                />
                <label>API Key</label>
                <input
                  type="password"
                  aria-label="API Key"
                  value={keys[p.id] ?? ""}
                  placeholder={hasKey[p.id] ? "已保存（留空则不修改）" : "未设置"}
                  onChange={(e) => {
                    clearCheck(p.id);
                    setKeys({ ...keys, [p.id]: e.target.value });
                  }}
                />
              </div>
              <details className="reasoning">
                <summary>推理与模型能力</summary>
                <div className="grid2">
                  <label>推理强度</label>
                  <div className="reasoning-row">
                    <select
                      value={p.reasoning_effort}
                      onChange={(e) => setProvider(p.id, { reasoning_effort: e.target.value })}
                    >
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
                      <span className="warn">
                        这个模型没有接受推理参数，已自动忽略，聊天不受影响。可以换一种参数格式试试。
                      </span>
                    ) : p.reasoning_style === "deepseek" ? (
                      "DeepSeek 新模型默认开启思考（强度相当于“中”）。低 / 中 / 高 对应 low / high / max，选“关闭思考”回答更快。只用于主对话。"
                    ) : (
                      "只对支持推理的模型有效，只用于主对话。服务不接受时会自动忽略，不影响聊天。"
                    )}
                  </div>
                  <label>能力</label>
                  <div className="checks">
                    <label>
                      <input
                        type="checkbox"
                        checked={p.supports_vision}
                        onChange={(e) => setProvider(p.id, { supports_vision: e.target.checked })}
                      />{" "}
                      能看图
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={p.supports_tools}
                        onChange={(e) => setProvider(p.id, { supports_tools: e.target.checked })}
                      />{" "}
                      支持工具调用
                    </label>
                  </div>
                </div>
              </details>
              <div className="card-actions">
                {result && <span className={result.ok ? "ok" : "error"}>{result.text}</span>}
                <button onClick={() => void test(p)} disabled={running}>
                  {running ? "测试中…" : "测试连接"}
                </button>
                <button
                  className="danger"
                  onClick={() => {
                    if (confirm(`移除「${p.name}」？保存后会清除它的密钥与用途引用，已有对话保留。`))
                      remove(p.id);
                  }}
                >
                  删除
                </button>
              </div>
            </details>
          );
        })}
      </section>
    </div>
  );
}

export function ParamsTab({ draft, update }: TabProps) {
  const field = (
    key: Exclude<keyof ChatParams, "relationship">,
    label: string,
    hint: string,
    min: number,
    max: number,
  ) => (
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
        onChange={(e) =>
          update((d) => ({
            ...d,
            chat: { ...d.chat, [key]: Math.max(min, Math.min(max, Number(e.target.value) || min)) },
          }))
        }
      />
    </>
  );
  return (
    <div className="tab">
      <section className="grid2 params">
        {field("context_tokens", "历史消息预算（token）", "超过后最早的一段会被总结成摘要", 2000, 200000)}
        {field("memory_extract_every", "记忆提取间隔（轮）", "每隔几轮用户消息提取一次长期记忆", 1, 50)}
        {field("memory_limit", "记忆条数上限", "超过后让辅助模型合并去重", 10, 500)}
        {field(
          "memory_limit_retrieval",
          "记忆条数上限（配了向量模型时）",
          "只挑相关的放进提示词，可以记得更多",
          10,
          2000,
        )}
        {field("memory_top_k", "每次带上的相关事件记忆", "配了向量模型时生效；另外总会带上最近的 3 条", 1, 50)}
        {field("file_chars", "单个文件最多注入字数", "超出部分截断，并告诉模型被截断了", 1000, 500000)}
        {field("bubble_chars", "气泡最多显示字数", "超出后提示展开看全文", 40, 2000)}
        <label>
          关系数值
          <div className="small muted">
            好感、信任、熟悉、心情影响回复的语气；辅助模型每隔几轮按对话调整（和记忆提取一起）
          </div>
        </label>
        <div className="checks">
          <label>
            <input
              type="checkbox"
              checked={draft.chat.relationship}
              onChange={(e) => update((d) => ({ ...d, chat: { ...d.chat, relationship: e.target.checked } }))}
            />{" "}
            开启
          </label>
        </div>
      </section>
    </div>
  );
}
