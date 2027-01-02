import { useEffect, useRef, useState } from "react";
import { loadSkinSource, rendererKind } from "../pet/skin/source";
import { loadCodexSkin, type LoadedSkin } from "../pet/skin/codexPet";
import bird from "../../src-tauri/icons/64x64.png";

// 只在本地画布中绘制图集，不注册桌宠的命中掩码、动作监听或第三方代码。
export function SkinPreview({ id, small = false }: { id: string | null; small?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [reason, setReason] = useState("");
  const [action, setAction] = useState("idle");
  const [skin, setSkin] = useState<LoadedSkin>();
  useEffect(() => {
    let disposed = false;
    let loaded: LoadedSkin | undefined;
    setReason("");
    setSkin(undefined);
    const release = () => {
      if (loaded?.sheet instanceof ImageBitmap) loaded.sheet.close();
    };
    const load = async () => {
      const source = await loadSkinSource(id ?? undefined);
      if (disposed) return;
      if (!source.info) throw new Error("未找到皮肤，显示默认形象");
      if (rendererKind(source.info) !== "sprite") throw new Error("第三方渲染器暂不支持预览");
      loaded = await loadCodexSkin(source);
      if (disposed) release();
      else setSkin(loaded);
    };
    void load().catch((reason) => {
      if (!disposed) setReason(reason instanceof Error ? reason.message : "皮肤不可用，显示默认形象");
    });
    return () => {
      disposed = true;
      release();
    };
  }, [id]);

  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!skin || !ctx) return;
    const { cellW, cellH, sheet } = skin;
    const anim = skin.anims[action] ?? skin.anims.idle;
    const ratio = Math.min(ctx.canvas.width / cellW, ctx.canvas.height / cellH);
    const width = cellW * ratio;
    const height = cellH * ratio;
    let timer: number;
    const draw = (frame: number) => {
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      ctx.drawImage(
        sheet,
        cellW * anim.frames[frame],
        anim.row * cellH,
        cellW,
        cellH,
        (ctx.canvas.width - width) / 2,
        (ctx.canvas.height - height) / 2,
        width,
        height,
      );
      if (
        !small &&
        action !== "idle" &&
        frame + 1 < anim.frames.length &&
        !matchMedia("(prefers-reduced-motion: reduce)").matches
      ) {
        timer = window.setTimeout(() => draw(frame + 1), anim.durations[frame]);
      }
    };
    draw(0);
    return () => clearTimeout(timer);
  }, [skin, small, action]);

  return (
    <div className={small ? "skin-mini" : "skin-preview"} title={reason}>
      {skin ? (
        <canvas ref={canvas} width={192} height={208} aria-label="皮肤预览" />
      ) : (
        <img src={bird} alt="默认形象" />
      )}
      {!small &&
        (reason ? (
          <div className="muted small">{reason}</div>
        ) : (
          <div className="preview-actions">
            <label htmlFor="action">动作预览 · 不切换桌面角色</label>
            <select id="action" value={action} onChange={(e) => setAction(e.target.value)}>
              <option value="idle">待机</option>
              <option value="wave">招手</option>
              <option value="walk_right">行走</option>
              <option value="talk">说话</option>
              {skin?.canSit && <option value="sit">坐下</option>}
            </select>
          </div>
        ))}
    </div>
  );
}
