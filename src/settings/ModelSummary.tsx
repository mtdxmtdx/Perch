import { useEffect, useState } from "react";
import { api, errorText, type ModelChoice, type SettingsIn } from "../shared/api";

export function ModelSummary({ draft, id }: { draft: SettingsIn; id: string }) {
  const [choice, setChoice] = useState<ModelChoice>();
  const [error, setError] = useState("");
  const name = draft.personas.find((p) => p.id === id)?.name;
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      void api.settingsModel(draft, id).then(
        (value) => {
          if (current) {
            setChoice(value);
            setError("");
          }
        },
        (reason) => {
          if (current) setError(errorText(reason));
        },
      );
    }, 90);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [draft, id]);
  if (error) return <div className="error">{error}</div>;
  if (!choice) return null;
  return (
    <section className="model-summary">
      <strong>
        {name} · {choice.model || "还没有对话模型"}
      </strong>
      <div className="small">
        {choice.source} · {choice.voice}
      </div>
      {!choice.hasAux && <div className="small">缺少辅助模型，自动摘要、记忆提取和关系更新将暂停。</div>}
      {!choice.hasVision && <div className="small">要发送图片，请选择支持看图的模型或配置视觉模型。</div>}
    </section>
  );
}
