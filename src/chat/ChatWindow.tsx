import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, type AttachmentMeta, type Message, type ToolStatus } from "../shared/api";
import { useChat } from "../shared/useChat";
import { Composer, useComposer } from "../shared/Composer";
import { Icon } from "../shared/Icon";
import bird from "../../src-tauri/icons/64x64.png";
import { ToolLines } from "../shared/ToolLines";
import { ApprovalDialog } from "./ApprovalDialog";
import { SessionList, useSessions } from "../shared/Sessions";
import "./chat.css";

/** 点图片放大看 */
let showLightbox: (url: string, caption: string) => void = () => {};

function Lightbox() {
  const [img, setImg] = useState<{ url: string; caption: string } | null>(null);
  showLightbox = (url, caption) => setImg({ url, caption });
  useEffect(() => {
    if (!img) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") setImg(null);
    };
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [img]);
  if (!img) return null;
  return (
    <div role="dialog" aria-label="查看图片" className="lightbox" onClick={() => setImg(null)} title="点击关闭">
      <img src={img.url} alt={img.caption} />
      <div className="caption">{img.caption}</div>
    </div>
  );
}

function ImageThumb({ file, name, caption }: { file: string; name: string; caption?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let revoked: string | null = null;
    let disposed = false;
    api
      .attachmentImage(file)
      .then((buf) => {
        if (disposed) return;
        revoked = URL.createObjectURL(new Blob([buf]));
        setUrl(revoked);
      })
      .catch(() => setUrl(null));
    return () => {
      disposed = true;
      if (revoked) URL.revokeObjectURL(revoked);
    };
  }, [file]);
  return url ? (
    <button className="image-link" onClick={() => showLightbox(url, caption ?? name)} aria-label={`放大 ${name}`}>
      <img className="thumb" src={url} alt={name} title={caption ?? name} />
    </button>
  ) : (
    <span className="chip">
      <Icon name="file" size={14} />
      <span>{name}</span>
    </span>
  );
}

function Attachments({ items }: { items: AttachmentMeta[] }) {
  const files = items.filter((a) => a.kind !== "tool");
  if (!files.length) return null;
  return (
    <div className="msg-atts">
      {files.map((a, i) =>
        a.kind === "image" && a.file ? (
          // 生成的图片 note 里是另存路径
          <ImageThumb
            key={i}
            file={a.file}
            name={a.name}
            caption={a.note ? `${a.name}\n已保存到 ${a.note}` : undefined}
          />
        ) : (
          <span key={i} className="chip" title={a.note ?? a.name}>
            <Icon name="file" size={14} />
            <span>
              {a.name}
              {a.note ? "（已截断）" : ""}
            </span>
          </span>
        ),
      )}
    </div>
  );
}

function Copy({ text, code = false }: { text: () => string; code?: boolean }) {
  const [result, setResult] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text());
      setResult("已复制");
    } catch {
      setResult("请手动复制");
    }
    setTimeout(() => setResult(""), 1800);
  };
  return (
    <button
      className="icon copy"
      aria-label={code ? "复制代码" : "复制消息"}
      title={code ? "复制代码" : "复制消息"}
      onClick={copy}
    >
      <Icon name="copy" size={14} />
      {code ? result || "复制代码" : null}
      {!code && result && <span role="status">{result}</span>}
    </button>
  );
}

function CodeBlock({ children }: { children?: React.ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  return (
    <div className="code-block">
      <Copy code text={() => ref.current?.textContent ?? ""} />
      <pre ref={ref}>{children}</pre>
    </div>
  );
}

const markdown = { pre: CodeBlock };
const Bubble = memo(function Bubble({ m }: { m: Message }) {
  const toolLines = m.attachments
    .filter((a) => a.kind === "tool")
    .map((a, i) => ({ id: String(i), title: a.name, status: (a.note ?? "ok") as ToolStatus, detail: a.desc }));
  return (
    <div id={`message-${m.id}`} className={`msg ${m.role}`}>
      <ToolLines lines={toolLines} />
      {/* 用户消息：附件在上；回复：先文字后图片 */}
      {m.role === "user" && <Attachments items={m.attachments} />}
      {m.display &&
        (m.role === "assistant" ? (
          <div className="md">
            <Markdown components={markdown} remarkPlugins={[remarkGfm]}>
              {m.display}
            </Markdown>
          </div>
        ) : (
          <div className="plain">{m.display}</div>
        ))}
      {m.role === "assistant" && <Attachments items={m.attachments} />}
      {m.display && <Copy text={() => m.display} />}
    </div>
  );
});

export function ChatWindow() {
  const chat = useChat(50);
  const composer = useComposer(chat);
  const personas = chat.settings?.personas ?? [];
  const [away, setAway] = useState(false);
  const [showSessions, setShowSessions] = useState(false);
  const sessions = useSessions(showSessions);
  const active = sessions.filter((x) => x.running || x.status === "attention").length;
  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const anchor = useRef<{ id: number; top: number } | null>(null);
  const earlier = async () => {
    const first = chat.messages[0];
    const element = first && document.getElementById(`message-${first.id}`);
    if (element) {
      stick.current = false;
      anchor.current = { id: first.id, top: element.getBoundingClientRect().top };
    }
    await chat.loadMore();
  };
  useLayoutEffect(() => {
    if (!anchor.current || !listRef.current) return;
    const { id, top } = anchor.current;
    const element = document.getElementById(`message-${id}`);
    if (element) listRef.current.scrollTop += element.getBoundingClientRect().top - top;
    anchor.current = null;
  }, [chat.messages[0]?.id, chat.hasMore]);
  // 最近一次用户主动滚动（滚轮、拖滚动条、按键）的时间。
  // 程序滚到底时也会触发 scroll 事件，而且晚一帧才到，那时内容可能又变高了，不能据此认为用户往上翻了。
  const userScrollAt = useRef(0);
  const markUserScroll = () => {
    userScrollAt.current = Date.now();
  };

  useLayoutEffect(() => {
    anchor.current = null;
    stick.current = true;
    setAway(false);
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [chat.persona?.id]);

  // 内容变高时（新消息、流式输出、图片加载完、窗口从隐藏变可见）保持在底部；用户往上翻着看历史时不打扰
  useLayoutEffect(() => {
    const list = listRef.current;
    const content = contentRef.current;
    if (!list || !content) return;
    const toBottom = () => {
      if (stick.current) list.scrollTop = list.scrollHeight;
    };
    const ro = new ResizeObserver(toBottom);
    ro.observe(content);
    ro.observe(list);
    toBottom();
    return () => ro.disconnect();
  }, []);

  return (
    <div className={`chat ${composer.dragging ? "dragging" : ""}`}>
      <header className="chat-head">
        <button
          className="icon portrait"
          title="角色详情"
          aria-label="角色详情"
          onClick={() => void api.openSettings("personas")}
        >
          <img src={bird} alt="" />
        </button>
        <select
          aria-label="切换人格"
          value={chat.persona?.id ?? ""}
          onChange={(e) => void api.personaActivate(e.target.value)}
        >
          {personas.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <button
          className={`icon tasks ${showSessions ? "on" : ""}`}
          aria-expanded={showSessions}
          onClick={() => setShowSessions((v) => !v)}
        >
          <Icon name="tasks" />
          任务{active > 0 && <span>{active}</span>}
        </button>
        <button className="icon" title="设置" aria-label="设置" onClick={() => void api.openSettings()}>
          <Icon name="settings" />
        </button>
        <button
          className="icon"
          title="收回气泡"
          aria-label="收回气泡"
          disabled={composer.transferring || composer.reading}
          onClick={() => void composer.transfer()}
        >
          <Icon name="shrink" />
        </button>
      </header>
      <div className="chat-body">
        {showSessions && (
          <aside className="sessions-panel">
            <strong>项目进度</strong>
            <SessionList list={sessions} />
            {sessions.some((s) => s.status === "attention") && (
              <p className="muted small">请回到对应工具处理授权。</p>
            )}
          </aside>
        )}
        <div className="conversation">
          <div
            className="chat-list"
            ref={listRef}
            tabIndex={0}
            aria-label="聊天记录"
            onWheel={markUserScroll}
            onPointerDown={markUserScroll}
            onKeyDown={markUserScroll}
            onScroll={(e) => {
              const el = e.currentTarget;
              if (el.scrollHeight - el.scrollTop - el.clientHeight < 40) stick.current = true;
              else if (Date.now() - userScrollAt.current < 1000) stick.current = false;
              setAway(!stick.current);
            }}
          >
            <div className="chat-content" ref={contentRef}>
              {chat.hasMore && (
                <button className="more" onClick={() => void earlier()}>
                  加载更早的消息
                </button>
              )}
              {chat.messages.length === 0 && chat.streaming === null && (
                <div className="empty muted">还没有聊过天。说点什么吧，图片和文件可以直接拖进来。</div>
              )}
              {chat.messages.map((m) => (
                <div className="entry" key={m.id}>
                  <Bubble m={m} />
                  {chat.failure?.userId === m.id && (
                    <div className="recovery" role="alert">
                      <span className="error">{chat.failure.error}</span>
                      <button title="只恢复内容，不会自动发送或执行工具" onClick={chat.restore}>
                        恢复到输入框
                      </button>
                    </div>
                  )}
                </div>
              ))}
              {chat.streaming !== null && (
                <div className="msg assistant">
                  <ToolLines lines={chat.tools} />
                  <div className="md streaming">
                    {chat.streaming ? (
                      <Markdown components={markdown} remarkPlugins={[remarkGfm]}>
                        {chat.streaming}
                      </Markdown>
                    ) : (
                      <span className="muted">思考中…</span>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {away && (
            <button
              className="back-bottom"
              onClick={() => {
                stick.current = true;
                const list = listRef.current;
                if (list) list.scrollTop = list.scrollHeight;
                setAway(false);
              }}
            >
              <Icon name="down" size={14} />
              回到最新
            </button>
          )}
          <footer className="chat-input">
            <Composer state={composer} />
          </footer>
        </div>
      </div>
      <ApprovalDialog owner={chat.active} />
      <Lightbox key={chat.persona?.id} />
    </div>
  );
}
