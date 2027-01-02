import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "../shared/api";
import { useChat } from "../shared/useChat";
import { Composer, useComposer } from "../shared/Composer";
import { Icon } from "../shared/Icon";
import { ToolLines } from "../shared/ToolLines";
import { ApprovalDialog } from "../chat/ApprovalDialog";
import { ModelSetup } from "./ModelSetup";
import bird from "../../src-tauri/icons/64x64.png";
import "./bubble.css";

/** 气泡里的小缩略图，点了打开聊天窗口看大图 */
function MiniThumb({ file, title, open }: { file: string; title: string; open: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let u: string | null = null;
    let disposed = false;
    void api
      .attachmentImage(file)
      .then((buf) => {
        if (disposed) return;
        u = URL.createObjectURL(new Blob([buf]));
        setUrl(u);
      })
      .catch(() => setUrl(null));
    return () => {
      disposed = true;
      if (u) URL.revokeObjectURL(u);
    };
  }, [file]);
  return url ? (
    <img className="mini-thumb" src={url} alt={title} title={`${title}（点击在聊天窗口查看）`} onClick={open} />
  ) : null;
}

const WIDTH = 320;
const TAIL = 10;

interface Anchor {
  placement: "above" | "side";
  tailRatio: number;
}

export function Bubble() {
  const chat = useChat(20);
  const composer = useComposer(chat, true);
  const [mode, setMode] = useState<"input" | "speak">("input");
  const [anchor, setAnchor] = useState<Anchor>({ placement: "above", tailRatio: 0.5 });

  const [sessionFrom, setSessionFrom] = useState(Number.MAX_SAFE_INTEGER);
  const maxChars = chat.settings?.bubbleChars ?? 160;
  // 桌宠主动说的话（agent 汇报等）
  const [said, setSaid] = useState<string | null>(null);
  const [hover, setHover] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = composer.input;
  const replyRef = useRef<HTMLDivElement>(null);
  // 打开文件对话框时气泡会失焦，这段时间不要自动关闭
  const suppressBlur = composer.protectFocus;
  // 有待确认的修改时，点别处也不收起气泡
  const approvalPending = useRef(false);
  const onPendingChange = useCallback((p: boolean) => {
    approvalPending.current = p;
    setConfirming(p);
  }, []);
  // 首次连接模型时不因切换焦点丢掉配置。
  const setupPending = useRef(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const readingAloud = useRef(false);
  const saidAt = useRef(0);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    setSaid(null);
    setSessionFrom(Date.now() / 1000 - 1);
  }, [chat.settings?.activePersona]);
  const onSetupPending = useCallback((p: boolean) => {
    setupPending.current = p;
    setSetupOpen(p);
  }, []);

  useEffect(() => {
    const subs = Promise.all([
      listen<"input" | "speak">("bubble-mode", (e) => {
        setMode(e.payload);
        // 用户主动打开输入气泡时，清掉之前的汇报
        if (e.payload === "input") setSaid(null);
        // 每次打开都是新的一轮，只显示这次之后的回复
        setSessionFrom(Date.now() / 1000 - 1);
        chat.setError(null);
        if (e.payload === "input") setTimeout(() => inputRef.current?.focus(), 60);
      }),
      listen<Anchor>("bubble-anchor", (e) => setAnchor(e.payload)),
      listen<string>("bubble-say", (e) => {
        saidAt.current = Date.now();
        setSaid(e.payload);
      }),
      listen<boolean>("tts-speaking", (e) => {
        readingAloud.current = e.payload;
        setSpeaking(e.payload);
      }),
      getCurrentWindow().onFocusChanged(({ payload: focused }) => {
        if (
          !focused &&
          !readingAloud.current &&
          !suppressBlur.current &&
          !approvalPending.current &&
          !setupPending.current
        )
          void api.bubbleClose();
      }),
    ]);
    return () => void subs.then((fns) => fns.forEach((f) => f()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 按内容高度调整窗口大小
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const report = () => void api.bubbleResize(WIDTH, Math.ceil(el.getBoundingClientRect().height));
    const ro = new ResizeObserver(report);
    ro.observe(el);
    report();
    return () => ro.disconnect();
  }, []);

  // 桌宠主动说的话也会记进对话，但它已经显示在上面的"说的话"里了，不要再当回复显示一遍
  const lastReply = useMemo(
    () =>
      [...chat.messages]
        .reverse()
        .find((m) => m.role === "assistant" && m.createdAt >= sessionFrom && m.display !== said) ?? null,
    [chat.messages, sessionFrom, said],
  );
  const reply =
    chat.streaming !== null ? chat.streaming || (chat.tools.length ? null : "…") : (lastReply?.display ?? null);
  const images =
    chat.streaming === null ? (lastReply?.attachments ?? []).filter((a) => a.kind === "image" && a.file) : [];

  const shown = reply && reply.length > maxChars ? reply.slice(0, maxChars) + "…" : reply;

  // 回复超出气泡高度时跟着滚到最新的字
  useLayoutEffect(() => {
    const el = replyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [shown]);
  const truncated = !!reply && reply.length > maxChars;

  // 说话模式：至少显示 8 秒后自动收起。朗读没结束、鼠标停在气泡上或接入询问还没回答时不收；读完再留 2 秒
  useEffect(() => {
    if (mode !== "speak" || !said || hover || setupOpen || confirming || speaking) return;
    const t = setTimeout(() => void api.bubbleClose(), Math.max(2000, saidAt.current + 8000 - Date.now()));
    return () => clearTimeout(t);
  }, [mode, said, hover, setupOpen, confirming, speaking]);

  return (
    <div
      className={`bubble-wrap ${anchor.placement}`}
      ref={wrapRef}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <div className={`bubble ${composer.dragging ? "dragging" : ""}`}>
        <div className="bubble-head">
          <img className="avatar" src={bird} alt="" />
          <strong>{chat.persona?.name}</strong>
          <button
            className="icon"
            title="展开成聊天窗口"
            aria-label="展开成聊天窗口"
            disabled={composer.transferring || composer.reading}
            onClick={() => void composer.transfer()}
          >
            <Icon name="expand" />
          </button>
          <button className="icon" title="收起" aria-label="收起" onClick={() => void api.bubbleClose()}>
            <Icon name="close" />
          </button>
        </div>

        {said && (
          <div
            className="bubble-said"
            title={mode === "speak" ? "点一下回复" : undefined}
            onClick={() => {
              if (mode === "speak") void api.bubbleOpen("input");
            }}
          >
            <span
              role={mode === "speak" ? "button" : undefined}
              tabIndex={mode === "speak" ? 0 : undefined}
              onKeyDown={(e) => {
                if (mode === "speak" && e.key === "Enter") void api.bubbleOpen("input");
              }}
            >
              {said}
            </span>
            <button
              className="icon"
              title="知道了"
              onClick={(e) => {
                e.stopPropagation();
                setSaid(null);
                if (mode === "speak") void api.bubbleClose();
              }}
            >
              ×
            </button>
          </div>
        )}
        {shown && (
          <div ref={replyRef} className={`bubble-reply ${chat.streaming !== null ? "streaming" : ""}`}>
            {shown}
            {truncated && (
              <button
                className="link"
                onClick={() => void composer.transfer(chat.own ? undefined : lastReply?.id)}
              >
                展开看全文
              </button>
            )}
          </div>
        )}
        {chat.streaming !== null && <ToolLines lines={chat.tools} compact />}
        {images.length > 0 && (
          <div className="mini-thumbs">
            {images.map((a) => (
              <MiniThumb
                key={a.file!}
                file={a.file!}
                title={a.name}
                open={() => void composer.transfer(lastReply?.id)}
              />
            ))}
          </div>
        )}
        <ApprovalDialog
          owner={chat.active}
          inline
          onPendingChange={onPendingChange}
          onExpand={() => void composer.transfer()}
        />
        <ModelSetup onPendingChange={onSetupPending} onFinished={setSaid} />
        {!setupOpen && <Composer state={composer} visible={mode === "input"} />}
      </div>
      {anchor.placement === "above" && (
        <div className="bubble-tail" style={{ left: `calc(${anchor.tailRatio * 100}% - ${TAIL}px)` }} />
      )}
    </div>
  );
}
