import { AgentOffer } from "../bubble/AgentOffer";
import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  api,
  errorText,
  type ToolParams,
  type AgentsParams,
  type AgentsOverview,
  type AgentId,
} from "../shared/api";
import { SessionList, useSessions } from "../shared/Sessions";
import { type TabProps } from "./Fields";

export function ToolsTab({ draft, update, picturesDir }: TabProps & { picturesDir: string }) {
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
            <input
              type="checkbox"
              checked={t.enabled}
              onChange={(e) => setTools({ enabled: e.target.checked })}
            />{" "}
            启用文件工具和生图工具
          </label>
        </div>
        <div className="section-head">
          <label>允许访问的文件夹（包含子文件夹）</label>
          <button onClick={() => void addDir()}>＋ 添加文件夹</button>
        </div>
        {t.allowed_dirs.length === 0 && (
          <p className="muted small">还没有添加。不添加的话，文件工具不会提供给模型。</p>
        )}
        {t.allowed_dirs.map((d) => (
          <div className="memory" key={d} style={{ gridTemplateColumns: "1fr auto" }}>
            <span>📁 {d}</span>
            <button
              className="icon"
              title="移除"
              onClick={() => setTools({ allowed_dirs: t.allowed_dirs.filter((x) => x !== d) })}
            >
              ×
            </button>
          </div>
        ))}
        <div className="grid2 params" style={{ marginTop: 10 }}>
          <label>
            每轮最多调用工具次数
            <div className="small muted">防止模型陷入循环</div>
          </label>
          <input
            type="number"
            min={1}
            max={100}
            value={t.max_calls}
            onChange={(e) => setTools({ max_calls: Math.max(1, Math.min(100, Number(e.target.value) || 1)) })}
          />
        </div>
      </section>

      <section>
        <h3>生图</h3>
        <p className="muted small">
          {imageProvider
            ? `当前生图模型：${imageProvider.name || imageProvider.model}（在"模型"页的模型用途里修改）。`
            : '还没有选择生图模型，请到"模型"页的模型用途里选择。'}
          聊天里输入 <code>/draw 描述</code> 直接画图；对模型说"画一张……"时它也会调用生图。图片会另存到{" "}
          {picturesDir}。
        </p>
        <div className="grid2 params">
          <label>
            每天最多生成几张
            <div className="small muted">按次计费，防止花超</div>
          </label>
          <input
            type="number"
            min={0}
            max={1000}
            value={draft.image.daily_limit}
            onChange={(e) =>
              update((d) => ({
                ...d,
                image: { ...d.image, daily_limit: Math.max(0, Number(e.target.value) || 0) },
              }))
            }
          />
          <label>
            图片尺寸
            <div className="small muted">传给接口的 size，不同服务支持的值不同</div>
          </label>
          <input
            value={draft.image.size}
            onChange={(e) => update((d) => ({ ...d, image: { ...d.image, size: e.target.value } }))}
            placeholder="1024x1024"
          />
        </div>
      </section>
    </div>
  );
}

export function AgentsTab({ draft, update }: TabProps) {
  const a = draft.agents;
  const setA = (patch: Partial<AgentsParams>) => update((d) => ({ ...d, agents: { ...d.agents, ...patch } }));
  const [ov, setOv] = useState<AgentsOverview | null>(null);
  const [busy, setBusy] = useState<AgentId | "repair" | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const sessions = useSessions();
  const [batch, setBatch] = useState(false);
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
        <h3>
          接入的工具 <small>开启、关闭与修复立即生效</small>
        </h3>
        <p className="muted small">
          开启后，桌宠会在对应工具的配置里写入
          hooks（写之前先备份，关闭时只移除桌宠自己加的部分）。只汇报状态、不接管授权，桌宠没运行时这些工具照常工作。
          {ov?.port ? ` 本地事件服务：127.0.0.1:${ov.port}` : ""}
        </p>
        {batch ? (
          <AgentOffer
            onFinished={(text) => {
              setBatch(false);
              setMsg({ ok: !text.includes("没接上"), text });
              refresh();
            }}
          />
        ) : (
          <button onClick={() => setBatch(true)}>批量选择本机助手</button>
        )}
        {ov?.agents.map((x) => (
          <div className="card agent-row" key={x.agent}>
            <div className="agent-head">
              <strong>{x.name}</strong>
              <span className={`badge-state ${!x.enabled ? "off" : x.state === "ok" ? "ok" : "outdated"}`}>
                {!x.detected && !x.enabled
                  ? "本机没检测到"
                  : !x.enabled
                    ? "未开启"
                    : x.state === "ok"
                      ? "已接入"
                      : "需要修复"}
              </span>
              <span style={{ flex: 1 }} />
              <button
                className={x.enabled ? "" : "primary"}
                disabled={busy !== null}
                onClick={() => void toggle(x.agent, !x.enabled)}
              >
                {busy === x.agent ? "处理中…" : x.enabled ? "关闭" : "开启"}
              </button>
            </div>
            {x.note && <div className="muted small">{x.note}</div>}
          </div>
        ))}
        {msg && (
          <div className={msg.ok ? "ok" : "error"} style={{ marginTop: 8 }}>
            {msg.text}
          </div>
        )}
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
            <div className="small muted">
              把它最后的回复交给辅助模型，说成一两句话（内容会发给云端模型）；关掉则只说"干完活啦"
            </div>
          </label>
          <div className="checks">
            <label>
              <input
                type="checkbox"
                checked={a.summarize}
                onChange={(e) => setA({ summarize: e.target.checked })}
              />{" "}
              开启
            </label>
          </div>
          <label>
            状态标签
            <div className="small muted">在桌宠身边显示"Claude Code · 思考中"这样的小标签</div>
          </label>
          <div className="checks">
            <label>
              <input
                type="checkbox"
                checked={a.status_tag}
                onChange={(e) => setA({ status_tag: e.target.checked })}
              />{" "}
              显示
            </label>
          </div>
          <label>Windows 通知</label>
          <div className="checks">
            <label>
              <input type="checkbox" checked={a.notify} onChange={(e) => setA({ notify: e.target.checked })} />{" "}
              完成、等你授权、出错时发通知
            </label>
          </div>
          <label>
            至少运行多久才汇报完成（秒）
            <div className="small muted">对话式使用时每句回复都算一轮，太短的只播动画、不弹气泡</div>
          </label>
          <input
            type="number"
            min={0}
            max={3600}
            value={a.min_report_seconds}
            onChange={(e) => setA({ min_report_seconds: Math.max(0, Number(e.target.value) || 0) })}
          />
          <label>
            本地端口
            <div className="small muted">改了要重启桌宠，再点「修复」</div>
          </label>
          <input
            type="number"
            min={1024}
            max={65535}
            value={a.port}
            onChange={(e) => setA({ port: Number(e.target.value) || 47821 })}
          />
        </div>
      </section>

      <section>
        <h3>当前会话</h3>
        <SessionList list={sessions} />
      </section>
    </div>
  );
}
