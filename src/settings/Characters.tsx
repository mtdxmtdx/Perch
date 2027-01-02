import { SkinPreview } from "./SkinPreview";
import { ModelSummary } from "./ModelSummary";
import { zoneNote } from "./General";
import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  api,
  errorText,
  type Memory,
  type Persona,
  type SkinEntry,
  type ProactiveParams,
  EMPTY_VOICE,
  type RelationValues,
  type RelationView,
} from "../shared/api";
import { type TabProps, ListInput, newId } from "./Fields";
import { chatOptions, ProviderSelect } from "./Models";
import { PersonaVoiceSection } from "./Voice";

export function PersonasTab({
  draft,
  update,
  skins,
  onSkinImported,
  current,
  savedIds,
  relationshipEnabled,
  open,
}: TabProps & {
  skins: SkinEntry[];
  onSkinImported: (e: SkinEntry) => void;
  current: string;
  savedIds: string[];
  relationshipEnabled: boolean;
  open: (tab: string) => void;
}) {
  const [sel, setSel] = useState(current);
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
    const np: Persona = {
      id: newId(),
      name: "新人格",
      system_prompt: "",
      begin_dialogs: [],
      provider: null,
      temperature: null,
      skin: null,
      voice: { ...EMPTY_VOICE },
    };
    update((d) => ({ ...d, personas: [...d.personas, np] }));
    setSel(np.id);
  };
  const remove = () => {
    if (draft.personas.length <= 1) return;
    if (
      !confirm(
        `从角色列表删除「${p.name}」？保存后生效。对话和关系记录保留，但新建的同名角色不会继承。共享记忆不变。`,
      )
    )
      return;
    update((d) => {
      const personas = d.personas.filter((x) => x.id !== p.id);
      return { ...d, personas, activePersona: d.activePersona === p.id ? personas[0].id : d.activePersona };
    });
    setSel(draft.personas.find((x) => x.id !== p.id)!.id);
  };
  const clearChat = async () => {
    if (!confirm(`立即清空「${p.name}」的对话、摘要和专属会话关联？关系与共享记忆保留。此操作不能撤销。`)) return;
    try {
      await api.chatClear(p.id);
      setImportMsg({ ok: true, text: "已清空对话" });
    } catch (reason) {
      setImportMsg({ ok: false, text: errorText(reason) });
    }
  };

  return (
    <div className="tab personas">
      <aside>
        {draft.personas.map((x) => (
          <button
            key={x.id}
            className={x.id === p.id ? "active" : ""}
            onClick={() => {
              setSel(x.id);
              setImportMsg(null);
            }}
          >
            <SkinPreview id={x.skin} small />
            <span>
              {x.name || "（未命名）"}
              <small>
                {x.voice?.voice ||
                  x.voice?.local_speaker ||
                  x.voice?.local_lora ||
                  (x.voice?.local_ref_audio ? "参考音频" : "跟随全局声音")}
              </small>
            </span>
            {x.id === current && <span className="badge">当前</span>}
          </button>
        ))}
        <button onClick={add}>＋ 新建人格</button>
      </aside>
      <div className="persona-edit">
        <strong>
          正在编辑 · {p.name}
          {current === p.id ? "（桌面当前角色）" : ""}
        </strong>
        {draft.activePersona !== current && (
          <span className="small muted">
            保存后切换到「{draft.personas.find((x) => x.id === draft.activePersona)?.name}」
          </span>
        )}
        <SkinPreview key={`skin-${p.id}`} id={p.skin} />
        <ModelSummary draft={draft} id={p.id} />
        <div className="checks">
          <button onClick={() => open("models")}>配置模型</button>
          <button onClick={() => open("voice")}>朗读设置</button>
        </div>
        <div className="grid2">
          <label>名称</label>
          <input value={p.name} onChange={(e) => set({ name: e.target.value })} />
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
        <details className="card">
          <summary>高级设置 · 模型、温度与声音</summary>
          <div className="grid2">
            <label>主对话模型</label>
            <ProviderSelect
              value={p.provider}
              providers={chatOptions(draft)}
              emptyLabel="（跟随「模型用途」）"
              onChange={(v) => set({ provider: v })}
            />
            <label>温度</label>
            <input
              type="number"
              step="0.1"
              min="0"
              max="2"
              placeholder="跟随模型默认值"
              value={p.temperature ?? ""}
              onChange={(e) => set({ temperature: e.target.value === "" ? null : Number(e.target.value) })}
            />
          </div>
          <PersonaVoiceSection key={p.id} draft={draft} persona={p} onChange={(voice) => set({ voice })} />
        </details>
        <label>系统提示词（人设）</label>
        <textarea rows={8} value={p.system_prompt} onChange={(e) => set({ system_prompt: e.target.value })} />
        <div className="section-head">
          <label>预设对话（用来定口吻，会放在历史消息之前）</label>
          <button onClick={() => set({ begin_dialogs: [...p.begin_dialogs, { user: "", assistant: "" }] })}>
            ＋ 添加一组
          </button>
        </div>
        {p.begin_dialogs.map((d, i) => (
          <div className="dialog-pair" key={i}>
            <input
              placeholder="用户说"
              value={d.user}
              onChange={(e) =>
                set({
                  begin_dialogs: p.begin_dialogs.map((x, j) => (j === i ? { ...x, user: e.target.value } : x)),
                })
              }
            />
            <input
              placeholder="它回答"
              value={d.assistant}
              onChange={(e) =>
                set({
                  begin_dialogs: p.begin_dialogs.map((x, j) =>
                    j === i ? { ...x, assistant: e.target.value } : x,
                  ),
                })
              }
            />
            <button
              className="icon"
              onClick={() => set({ begin_dialogs: p.begin_dialogs.filter((_, j) => j !== i) })}
            >
              ×
            </button>
          </div>
        ))}
        {draft.chat.relationship &&
          (!relationshipEnabled ? (
            <p className="muted">保存设置并开启关系功能后，可编辑这个角色的关系。</p>
          ) : savedIds.includes(p.id) ? (
            <RelationPanel key={`relation-${p.id}`} persona={p.id} />
          ) : (
            <p className="muted">保存角色后可设置独立关系。</p>
          ))}
        <div className="card-actions">
          <button
            onClick={() => update((d) => ({ ...d, activePersona: p.id }))}
            disabled={draft.activePersona === p.id}
          >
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

export function MemoryTab({ timezone }: { timezone: string | null }) {
  const [items, setItems] = useState<Memory[]>([]);
  const [edit, setEdit] = useState<{ id: number | null; kind: string; content: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => void api.memoryList().then(setItems, (reason) => setErr(errorText(reason)));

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
          所有角色共享这些记忆。此处单独保存，删除立即生效。由辅助模型每隔几轮对话自动提取。核心记忆每次都放进提示词；事件记忆在「对话与模型」页配了向量模型时只放和当前话题相关的几条，没配就全部放进去。
        </p>
        <button
          style={{ whiteSpace: "nowrap", flexShrink: 0 }}
          onClick={() => setEdit({ id: null, kind: "core", content: "" })}
        >
          ＋ 手动添加
        </button>
      </div>
      {err && <div className="error">{err}</div>}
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
                  <span className="muted small">
                    {new Date(m.updatedAt * 1000).toLocaleDateString(undefined, {
                      timeZone: timezone ?? undefined,
                    })}
                  </span>
                  <button
                    className="icon"
                    title="编辑"
                    onClick={() => setEdit({ id: m.id, kind: m.kind, content: m.content })}
                  >
                    ✎
                  </button>
                  <button
                    className="icon"
                    title="删除"
                    onClick={() => {
                      if (confirm(`从所有角色的共享记忆中删除「${m.content}」？对话记录保留。`))
                        void api.memoryDelete(m.id).then(load, (e) => setErr(errorText(e)));
                    }}
                  >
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

function RelationPanel({ persona }: { persona: string }) {
  const [view, setView] = useState<RelationView | null>(null);
  const [edits, setEdits] = useState<Partial<RelationValues>>({});
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const result = await api.relationGet(persona);
      if (request !== latest.current) return;
      setView(result);
      setErr(null);
    } catch (reason) {
      if (request === latest.current) setErr(errorText(reason));
    }
  }, [persona]);

  useEffect(() => {
    const subscription = listen<string>("relation-changed", (e) => {
      if (e.payload === persona) void load();
    });
    void subscription.then(load);
    return () => void subscription.then((unlisten) => unlisten());
  }, [persona, load]);

  if (!view) return err ? <div className="muted small">{err}</div> : null;
  // 自动评估只刷新未编辑的数值。当前输入在单独保存前一直保留。
  const { affection, trust, familiarity, mood } = view;
  const vals = { affection, trust, familiarity, mood, ...edits };
  const dirty = RELATION_FIELDS.some(([k]) => Math.round(vals[k]) !== Math.round(view[k]));
  const save = async (reset = false) => {
    if (reset && !confirm(`仅恢复「${view.personaName}」的关系默认值？对话与记忆保留。`)) return;
    setSaving(true);
    try {
      await api.relationSet(persona, vals, reset);
      setEdits({});
      await load();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section>
      <h3>
        和「{view.personaName}」的关系 <small>仅此角色，单独保存</small>
      </h3>
      <div className="grid2 params">
        {RELATION_FIELDS.map(([k, label]) => (
          <div key={k} style={{ display: "contents" }}>
            <label>{label}</label>
            <div className="reasoning-row" style={{ gridTemplateColumns: "1fr 40px" }}>
              <input
                type="range"
                aria-label={label}
                min={0}
                max={100}
                disabled={saving}
                value={Math.round(vals[k])}
                onChange={(e) => {
                  const value = Number(e.target.value);
                  const next = { ...edits };
                  if (value === Math.round(view[k])) delete next[k];
                  else next[k] = value;
                  setEdits(next);
                }}
              />
              <span>{Math.round(vals[k])}</span>
            </div>
          </div>
        ))}
      </div>
      <p className="muted small">
        模型看到的是文字描述：{view.note}。心情过几个小时会慢慢回到平常。每个人格各有一份；聊天里也可以输入{" "}
        <code>@状态</code>、<code>@好感度 80</code>、<code>@记住 …</code>、<code>@忘记 …</code>，输入{" "}
        <code>@帮助</code> 看全部命令。
      </p>
      <div className="section-head" style={{ justifyContent: "flex-start", gap: 8 }}>
        <button disabled={!dirty || saving} onClick={() => void save()}>
          保存关系
        </button>
        <button disabled={saving} onClick={() => void save(true)}>恢复默认</button>
      </div>
      {err && <div className="error">{err}</div>}
    </section>
  );
}

function MemoryEditor({
  edit,
  setEdit,
  save,
}: {
  edit: { id: number | null; kind: string; content: string };
  setEdit: (e: typeof edit | null) => void;
  save: () => void;
}) {
  return (
    <div className="memory editing">
      <select value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value })}>
        <option value="core">核心</option>
        <option value="event">事件</option>
      </select>
      <input
        autoFocus
        value={edit.content}
        onChange={(e) => setEdit({ ...edit, content: e.target.value })}
        onKeyDown={(e) => e.key === "Enter" && save()}
      />
      <button className="primary" onClick={save}>
        保存
      </button>
      <button onClick={() => setEdit(null)}>取消</button>
    </div>
  );
}

/** 所有角色共享的主动聊天与提醒。 */
export function CompanionTab({ draft, update }: TabProps) {
  const p = draft.proactive;
  const set = (patch: Partial<ProactiveParams>) =>
    update((d) => ({ ...d, proactive: { ...d.proactive, ...patch } }));
  // 数字框：0 或空表示关闭
  const minutesField = (value: number | null, onChange: (v: number | null) => void) => (
    <input
      type="number"
      min={0}
      max={1440}
      value={value ?? 0}
      onChange={(e) => onChange(Math.max(0, Number(e.target.value) || 0) || null)}
    />
  );
  const setDaily = (i: number, patch: Partial<{ at: string; label: string }>) =>
    set({ daily: p.daily.map((d, j) => (j === i ? { ...d, ...patch } : d)) });
  const setAnniv = (i: number, patch: Partial<{ date: string; label: string }>) =>
    set({ anniversaries: p.anniversaries.map((d, j) => (j === i ? { ...d, ...patch } : d)) });
  const mdBad = (s: string | null) => !!s && !/^\s*\d{1,2}-\d{1,2}\s*$/.test(s);

  return (
    <div className="tab">
      <p className="muted small">
        所有角色共用下列提醒和免打扰时段，保存后生效。提醒内容会记入当时使用的角色对话。
      </p>
      <section>
        <h3>主动聊天</h3>
        <div className="checks">
          <label>
            <input type="checkbox" checked={p.enabled} onChange={(e) => set({ enabled: e.target.checked })} />{" "}
            让桌宠主动找我说话、提醒我
          </label>
        </div>
        <p className="muted small">
          对话进行中、录音时、气泡开着或手动隐藏时不会开口；开会/通话时一律不提醒。全屏、看视频时只说你勾选的重要提醒（全屏走系统通知）；写代码时和工作模式、免打扰时段只说重要的提醒，不闲聊。主动说的话会记进当前人格的对话，你可以直接接着回。
        </p>
        <div className="checks" style={{ marginTop: 6 }}>
          <label>
            <input type="radio" checked={p.use_model} onChange={() => set({ use_model: true })} />{" "}
            用模型按人格口吻写（会把原因和最近几句对话发给辅助模型）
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
            <div className="small muted">
              到点后还在用电脑就催你睡觉，到早上 5 点为止，一晚最多 3 次。{zoneNote(draft.timezone)}
            </div>
          </label>
          <div className="reasoning-row" style={{ gridTemplateColumns: "140px auto" }}>
            <input
              type="time"
              value={p.bedtime ?? ""}
              onChange={(e) => set({ bedtime: e.target.value || null })}
            />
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
              <input
                type="checkbox"
                checked={p.agent_follow_up}
                onChange={(e) => set({ agent_follow_up: e.target.checked })}
              />{" "}
              再提醒
            </label>
          </div>
          <label>
            离开后回来时打招呼（分钟）
            <div className="small muted">
              离开电脑这么久（包括电脑睡眠）再回来时说句欢迎回来；每天早上第一次见面问早安；0 为关闭
            </div>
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
              <input type="checkbox" checked={p.holidays} onChange={(e) => set({ holidays: e.target.checked })} />{" "}
              开启
            </label>
          </div>
          <label>
            我的生日
            <div className="small muted">月-日，比如 03-08；当天送上祝福</div>
          </label>
          <div className="reasoning-row" style={{ gridTemplateColumns: "120px auto" }}>
            <input
              value={p.birthday ?? ""}
              placeholder="MM-DD"
              onChange={(e) => set({ birthday: e.target.value.trim() || null })}
            />
            {mdBad(p.birthday) && (
              <span className="small" style={{ color: "var(--danger)" }}>
                格式是 月-日
              </span>
            )}
          </div>
          <label>
            纪念日
            <div className="small muted">每年这一天提一句</div>
          </label>
          <div>
            {p.anniversaries.map((d, i) => (
              <div
                key={i}
                className="reasoning-row"
                style={{ gridTemplateColumns: "120px 1fr auto", marginBottom: 6 }}
              >
                <input
                  value={d.date}
                  placeholder="MM-DD"
                  onChange={(e) => setAnniv(i, { date: e.target.value })}
                />
                <input
                  value={d.label}
                  placeholder="什么日子，比如：和栖栖认识的那天"
                  onChange={(e) => setAnniv(i, { label: e.target.value })}
                />
                <button onClick={() => set({ anniversaries: p.anniversaries.filter((_, j) => j !== i) })}>
                  删除
                </button>
              </div>
            ))}
            <button onClick={() => set({ anniversaries: [...p.anniversaries, { date: "", label: "" }] })}>
              添加纪念日
            </button>
          </div>
          <label>
            每日提醒
            <div className="small muted">
              每天到点提醒一次（到点后 30 分钟内，等到可以开口时说）。{zoneNote(draft.timezone)}
            </div>
          </label>
          <div>
            {p.daily.map((d, i) => (
              <div
                key={i}
                className="reasoning-row"
                style={{ gridTemplateColumns: "120px 1fr auto", marginBottom: 6 }}
              >
                <input type="time" value={d.at} onChange={(e) => setDaily(i, { at: e.target.value })} />
                <input
                  value={d.label}
                  placeholder="提醒什么，比如：喝水、下班、吃药"
                  onChange={(e) => setDaily(i, { label: e.target.value })}
                />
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
            <div className="small muted">
              期间只说重要的提醒；可以跨午夜，比如 23:30～07:30。{zoneNote(draft.timezone)}
            </div>
          </label>
          <div className="reasoning-row" style={{ gridTemplateColumns: "120px auto 120px auto" }}>
            <input
              type="time"
              value={p.quiet_start ?? ""}
              onChange={(e) => set({ quiet_start: e.target.value || null })}
            />
            <span className="muted">至</span>
            <input
              type="time"
              value={p.quiet_end ?? ""}
              onChange={(e) => set({ quiet_end: e.target.value || null })}
            />
            <button
              style={{ justifySelf: "start" }}
              onClick={() => set({ quiet_start: null, quiet_end: null })}
              disabled={!p.quiet_start && !p.quiet_end}
            >
              不设
            </button>
          </div>
          <label>
            两次闲聊至少间隔（分钟）
            <div className="small muted">重要的提醒不受这个限制</div>
          </label>
          <input
            type="number"
            min={5}
            max={1440}
            value={p.min_interval_minutes}
            onChange={(e) => set({ min_interval_minutes: Math.max(5, Number(e.target.value) || 5) })}
          />
          <label>
            看我在用什么程序
            <div className="small muted">
              按前台程序和廉价信号判断：写代码时（或者 agent
              在干活）只说重要的和鼓励；开会/通话一律不说；全屏、看视频时按下方白名单放行重要提醒
            </div>
          </label>
          <div className="checks">
            <label>
              <input
                type="checkbox"
                checked={p.desktop_modes}
                onChange={(e) => set({ desktop_modes: e.target.checked })}
              />{" "}
              开启
            </label>
          </div>
          <label>
            算"写代码"的程序
            <div className="small muted">进程名，不带 .exe，用逗号或换行分开</div>
          </label>
          <ListInput value={p.focus_apps} disabled={!p.desktop_modes} onChange={(v) => set({ focus_apps: v })} />
          <label>
            算"别出声"的程序
            <div className="small muted">
              开会、直播录屏等；全屏程序不用加，总是算。麦克风被占用且占用进程仍在跑时也会静默
            </div>
          </label>
          <ListInput
            value={p.silent_apps}
            disabled={!p.desktop_modes}
            onChange={(v) => set({ silent_apps: v })}
          />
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
            <div className="small muted">
              全屏时桌宠会隐藏，勾选的提醒以系统通知送达（Win11
              勿扰常默认开着，可能静默进通知中心）。想强提醒可在托盘关掉「全屏时自动隐藏」，提醒会走气泡。开会、通话时一律不提醒
            </div>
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
          <input
            type="checkbox"
            checked={value.includes(o.id)}
            disabled={disabled}
            onChange={(e) => toggle(o.id, e.target.checked)}
          />{" "}
          {o.label}
        </label>
      ))}
    </div>
  );
}
