import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errorText, type AntigravityModels, type AntigravityStatus, type Provider } from "../shared/api";

interface Props {
  provider: Provider;
  isMain: boolean;
  setMain: () => void;
  update: (patch: Partial<Provider>) => void;
  remove: () => void;
}

export function AntigravityCard({ provider, isMain, setMain, update, remove }: Props) {
  const [status, setStatus] = useState<AntigravityStatus>();
  const [catalog, setCatalog] = useState<AntigravityModels>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let current = true;
    setStatus(undefined);
    setCatalog(undefined);
    setConnected(false);
    setMessage("");
    setError("");
    // 只做本地检查。打开设置不会发起会话，也不触发登录。
    void api.antigravityStatus(provider).then(
      (result) => { if (current) setStatus(result); },
      (reason) => { if (current) setError(errorText(reason)); },
    );
    return () => { current = false; };
  }, [provider.cli_path]);

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      await task();
    } catch (reason) {
      setConnected(false);
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  const browse = async () => {
    const path = await open({ title: "选择官方 agy.exe", filters: [{ name: "Antigravity CLI", extensions: ["exe"] }] });
    if (typeof path === "string") update({ cli_path: path, model: "", reasoning_effort: "" });
  };

  const refresh = async (model: string) => {
    const result = await api.antigravityModels({ ...provider, model });
    if (model && result.model !== model) {
      setCatalog(result);
      update({ model: "", reasoning_effort: "" });
      throw new Error("原模型已不可用，请重新选择。");
    }
    const keepEffort = result.efforts.some((opt) => opt.value === provider.reasoning_effort);
    setCatalog(result);
    setConnected(true);
    update({ model: result.model, reasoning_effort: keepEffort ? provider.reasoning_effort : result.effort });
  };

  const test = async () => {
    const result = await api.providerTest(provider);
    setConnected(true);
    setMessage(result);
  };

  const clear = async () => {
    if (!confirm("清除所有人格的 Antigravity 专属会话、配置和日志？Perch 聊天记录和日常 Antigravity 数据不受影响。此操作不可撤销。")) return;
    await api.antigravityClear();
    setCatalog(undefined);
    setConnected(false);
    setMessage("专属数据已清除。下次对话将开启新会话。");
  };

  const disabled = busy || !status?.verified;
  return (
    <div className="card">
      <div className="section-head">
        <h3>Antigravity CLI</h3>
        {isMain ? (
          <span className="badge">主对话</span>
        ) : (
          <button disabled={disabled || !provider.model} onClick={setMain}>设为主对话</button>
        )}
      </div>
      <div className="grid2">
        <label>名称</label>
        <input value={provider.name} onChange={(e) => update({ name: e.target.value })} />
        <label>CLI 路径</label>
        <div className="checks">
          <input readOnly style={{ minWidth: 0, flex: 1 }} value={provider.cli_path} placeholder={status?.path || "自动检测"} title={status?.path} />
          <button disabled={busy} onClick={() => void run(browse)}>浏览</button>
          {provider.cli_path && <button disabled={busy} onClick={() => update({ cli_path: "", model: "", reasoning_effort: "" })}>自动</button>}
        </div>
        <label>程序签名</label>
        <span className={status?.verified ? "ok" : "warn small"}>{status?.message ?? (error ? "未验证" : "检查中…")}</span>
        <label>登录与会话</label>
        <span className={connected ? "ok" : "muted small"}>
          {connected ? "已连接，已核对专属会话目录" : "刷新模型或测试连接时检查"}
        </span>
        <label>模型</label>
        <select disabled={disabled || !catalog} value={provider.model} onChange={(e) => void run(() => refresh(e.target.value))}>
          {(!catalog || !provider.model) && <option value={provider.model} disabled>{provider.model || "请先刷新模型"}</option>}
          {catalog?.models.map((m) => <option key={m.value} value={m.value}>{m.name}</option>)}
        </select>
        <label>模型可用性</label>
        <span className="small muted">{catalog ? (catalog.models.some(m => m.value === provider.model) ? "当前模型可用" : "请选择可用模型") : "尚未检查，刷新模型后显示"}</span>
        <label>推理强度</label>
        <select disabled={disabled || !catalog?.efforts.length} value={provider.reasoning_effort} onChange={(e) => update({ reasoning_effort: e.target.value })}>
          {!catalog?.efforts.length && <option value={provider.reasoning_effort}>{provider.reasoning_effort || "跟随 CLI"}</option>}
          {catalog?.efforts.map((m) => <option key={m.value} value={m.value}>{m.name}</option>)}
        </select>
      </div>
      {!provider.model && <p className="small">先刷新模型，再设为主对话或在「角色详情」中单独指定。保存后生效。</p>}
      <p className="small muted">仅用于你主动发起的对话，使用当前账号额度。每个人格有独立的本地会话，云端留存由服务商决定。记忆提取和主动陪伴等需要另选辅助模型。</p>
      <div className="card-actions">
        {busy ? <span>处理中…</span> : error ? <span className="error">{error}</span> : message && <span className="ok">{message}</span>}
        <button disabled={disabled} onClick={() => void run(() => refresh(provider.model))}>刷新模型</button>
        <button disabled={disabled || !provider.model} onClick={() => void run(test)}>测试连接</button>
        <button disabled={disabled} className="danger" onClick={() => void run(clear)}>清除专属数据</button>
        <button disabled={busy} className="danger" onClick={remove}>删除配置</button>
      </div>
    </div>
  );
}
