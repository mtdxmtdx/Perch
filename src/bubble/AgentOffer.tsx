import { useEffect, useState } from "react";
import { api, errorText, type AgentId, type OfferItem, type OnboardResult } from "../shared/api";

/** 把接入结果说成一两句话 */
function summary(results: OnboardResult[]): string {
  if (!results.length) return "好的～以后想让我盯着它们，去 设置 → 工具与集成 → 编程助手 打开就行。";
  const ok = results.filter((r) => !r.error);
  const failed = results.filter((r) => r.error);
  const parts: string[] = [];
  if (ok.length) {
    parts.push(`接好啦：${ok.map((r) => r.name).join("、")}。`);
    if (ok.some((r) => r.agent === "codex")) parts.push("记得在 Codex 里输入 /hooks 信任一次。");
    if (ok.some((r) => r.agent === "dsh")) parts.push("重启 DeepSeek Harness 后生效。");
  }
  for (const r of failed) parts.push(`${r.name} 没接上：${r.error}（可以稍后在 设置 → 工具与集成 → 编程助手 重试）`);
  return parts.join("");
}

export function AgentOffer({ onFinished }: { onFinished: (message: string) => void }) {
  const [items, setItems] = useState<OfferItem[] | null>(null);
  const [picked, setPicked] = useState<AgentId[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api.agentsOffer().then(setItems, reason => onFinished(errorText(reason)));
  }, []);
  if (!items) return <p>正在检查本机助手…</p>;
  if (!items.length) return <p>没有待接入的助手。</p>;

  const answer = async (agents: AgentId[]) => {
    setBusy(true);
    try {
      const results = await api.agentsOnboard(agents);
      onFinished(summary(results));
    } catch (e) {
      onFinished(`没接上：${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const toggle = (a: AgentId, on: boolean) => setPicked((p) => (on ? [...p, a] : p.filter((x) => x !== a)));

  return (
    <div className="agent-offer">
      <div className="offer-title">请选择要接入的助手。确认后立即生效。</div>
      <ul>
        {items.map((it) => (
          <li key={it.agent} className={it.ready ? "" : "disabled"}>
            <label>
              <input
                type="checkbox"
                disabled={!it.ready || busy}
                checked={picked.includes(it.agent)}
                onChange={(e) => toggle(it.agent, e.target.checked)}
              />
              <span className="name">{it.name}</span>
            </label>
            {it.hint && <div className="hint">{it.hint}</div>}
          </li>
        ))}
      </ul>
      <div className="offer-note">会在它们的配置里加几条转发事件的 hook（改之前先备份），随时可以在设置里关掉。</div>
      <div className="offer-actions">
        <button disabled={busy} onClick={() => onFinished("未修改接入")}>
          取消
        </button>
        <button className="primary" disabled={busy || !picked.length} onClick={() => void answer(picked)}>
          {busy ? "接入中…" : "接入"}
        </button>
      </div>
    </div>
  );
}
