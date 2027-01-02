// 新用户引导。Antigravity 由本机 CLI 处理登录，其他服务商需要 API Key。

import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorText } from "../shared/api";
import { CHAT_PRESETS, providerFrom } from "../shared/presets";

export function ModelSetup({ onPendingChange, onFinished }: { onPendingChange: (p: boolean) => void; onFinished: (msg: string) => void }) {
  const [open, setOpen] = useState(false);
  const [idx, setIdx] = useState(0);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void api.modelSetupPending().then(setOpen);
    const uns = [
      listen("model-setup", () => {
        setOpen(true);
        setErr(null);
      }),
      // 在设置页里配好了模型：卡片自己收起
      listen("settings-changed", () => void api.modelSetupPending().then((p) => !p && setOpen(false))),
    ];
    return () => uns.forEach((u) => void u.then((f) => f()));
  }, []);

  useEffect(() => onPendingChange(open), [open, onPendingChange]);

  if (!open) return null;
  const preset = CHAT_PRESETS[idx];
  const usesCli = preset.kind === "antigravity";

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.modelSetupSave(providerFrom(preset, ""), usesCli ? "" : key);
      setOpen(false);
      setKey("");
      onFinished(`接好啦（${preset.label}）！现在可以跟我聊天了～模型名、推理强度这些以后可以在 设置 → 对话与模型 里改。`);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const later = () => {
    void api.modelSetupDismiss();
    setOpen(false);
    onFinished("好的～想聊天的时候，在 设置 → 对话与模型 里添加一个就行。");
  };

  return (
    <div className="agent-offer model-setup">
      <div className="offer-title">选择一个对话服务商，连接后就能聊天了。</div>
      <select value={idx} disabled={busy} onChange={(e) => {
        setIdx(Number(e.target.value));
        setErr(null);
        setKey("");
      }}>
        {CHAT_PRESETS.map((p, i) => (
          <option key={p.label} value={i}>
            {p.label}
          </option>
        ))}
      </select>
      {preset.hint && <div className="offer-note">{preset.hint}</div>}
      {!usesCli && (
        <input
          type="password"
          value={key}
          disabled={busy}
          placeholder="粘贴 API Key"
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && key.trim()) void save();
          }}
        />
      )}
      <div className="offer-note">
        {preset.keyUrl && (
          <>
            <button className="link" onClick={() => void api.openLink(preset.keyUrl!)}>
              去哪里拿 Key？
            </button>{" "}
          </>
        )}
        {usesCli ? "如需指定 agy.exe 路径或模型，请打开" : "Key 只存在 Windows 凭据管理器里。更多服务商见"}
        <button className="link" onClick={() => void api.openSettings("models")}>
          设置
        </button>。
      </div>
      {err && <div className="error">{err}</div>}
      <div className="offer-actions">
        <button disabled={busy} onClick={later}>
          以后再说
        </button>
        <button className="primary" disabled={busy || (!usesCli && !key.trim())} onClick={() => void save()}>
          {busy ? "测试中…" : "连接"}
        </button>
      </div>
    </div>
  );
}
