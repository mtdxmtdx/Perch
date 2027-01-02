import { useEffect, useRef, useState } from "react";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { api, errorText, type Draft, type DraftItem } from "./api";
import { fromPaste, fromPaths, pickFiles } from "./attach";
import { useDraft } from "./useDraft";
import { useVoice } from "./useVoice";
import { Icon } from "./Icon";
import type { Chat } from "./useChat";
import "./conversation.css";

interface Offer {
  id: string;
  persona: string;
  version: number;
  message?: number;
}

export function useComposer(chat: Chat, compact = false) {
  const persona = chat.persona?.id ?? "";
  const view = useDraft(persona);
  const { store } = view;
  const input = useRef<HTMLTextAreaElement>(null);
  const protectFocus = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const [pendingReads, setPendingReads] = useState(0);
  const reading = pendingReads > 0;
  const voice = useVoice(persona);
  const other = compact ? "chat" : "bubble";
  const { setError } = chat;
  const current = useRef(store);
  current.current = store;

  useEffect(() => {
    const drop = getCurrentWebview().onDragDropEvent(({ payload }) => {
      setDragging(payload.type === "over" || payload.type === "enter");
      if (payload.type === "drop") {
        const dest = current.current;
        dest.change({ items: [...dest.read().draft.items, ...fromPaths(payload.paths)] });
      }
    });
    const offer = listen<Offer>("conversation-offer", async ({ payload }) => {
      const dest = current.current;
      if (dest.persona !== payload.persona) return;
      try {
        await dest.refresh();
        const draft = await dest.flush();
        if (draft.version !== payload.version || current.current !== dest) return;
        if (!compact) {
          const message = payload.message && document.getElementById(`message-${payload.message}`);
          const list = document.querySelector(".chat-list");
          if (message) message.scrollIntoView({ block: "center" });
          else if (list) list.scrollTop = list.scrollHeight;
          input.current?.focus({ preventScroll: true });
        }
        await emitTo(other, "conversation-ready", payload.id);
      } catch (reason) {
        setError(errorText(reason));
      }
    });
    return () => {
      void drop.then((fn) => fn());
      void offer.then((fn) => fn());
    };
  }, [other, compact, setError]);

  const transfer = async (message?: number) => {
    if (protectFocus.current || reading) return;
    protectFocus.current = true;
    setTransferring(true);
    let unlisten: (() => void) | undefined;
    let timeout: number | undefined;
    try {
      const { version } = await store.flush();
      const id = crypto.randomUUID();
      let acknowledge: () => void;
      const ready = new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      unlisten = await listen<string>("conversation-ready", (e) => {
        if (e.payload === id) acknowledge();
      });
      await emitTo(other, "conversation-offer", { id, persona, version, message });
      await Promise.race([
        ready,
        new Promise<never>((_, reject) => {
          timeout = window.setTimeout(() => reject(new Error("另一窗口未就绪，草稿已保留，请重试")), 2500);
        }),
      ]);
      if (current.current !== store) return;
      await api.conversationSwitch(persona, version);
      setError(null);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      unlisten?.();
      clearTimeout(timeout);
      protectFocus.current = false;
      setTransferring(false);
    }
  };

  const add = async (files: Promise<DraftItem[]>) => {
    setPendingReads((count) => count + 1);
    try {
      const items = await files;
      if (items.length) store.change({ items: [...store.read().draft.items, ...items] });
    } catch (reason) {
      if (current.current === store) setError(errorText(reason));
    } finally {
      setPendingReads((count) => count - 1);
    }
  };
  const choose = async () => {
    protectFocus.current = true;
    try {
      await add(pickFiles());
    } finally {
      protectFocus.current = false;
      input.current?.focus();
    }
  };
  const submitting = useRef(false);
  const submit = async () => {
    if (
      !view.ready ||
      view.conflict ||
      submitting.current ||
      chat.busy ||
      reading ||
      transferring ||
      voice.state !== "idle"
    )
      return;
    submitting.current = true;
    setError(null);
    try {
      const draft = await store.flush();
      if (current.current !== store || (!draft.text.trim() && !draft.items.length)) return;
      // 等待写入回执时，另一窗口也可能更新草稿。只发送点击时看到的内容。
      const shown = view.draft;
      const sameItems =
        draft.items.length === shown.items.length &&
        draft.items.every((item, index) => item.key === shown.items[index].key);
      if (draft.text !== shown.text || !sameItems) {
        setError("草稿已更改，请核对后再发送");
        return;
      }
      await api.chatSend(persona, draft.version);
    } catch (reason) {
      if (current.current === store) setError(errorText(reason));
    } finally {
      submitting.current = false;
    }
  };
  return {
    ...view,
    voice,
    input,
    compact,
    protectFocus,
    dragging,
    transferring,
    reading,
    transfer,
    choose,
    add,
    submit,
    chat,
  };
}

type ComposerState = ReturnType<typeof useComposer>;

function Preview({ item, persona }: { item: DraftItem; persona: string }) {
  const [image, setImage] = useState(item.image);
  useEffect(() => {
    if (!image && !item.path) void api.draftImage(persona, item.key).then((url) => setImage(url ?? undefined));
  }, [item.key, item.path, image, persona]);
  return image ? <img className="chip-img" src={image} alt="" /> : <Icon name="file" size={15} />;
}

const commands = [
  ["@帮助", "查看命令"],
  ["@记住 ", "添加共享记忆"],
  ["@忘记 ", "删除含关键词的记忆"],
  ["@状态", "查看关系"],
  ["@好感度 ", "0 至 100"],
  ["@信任度 ", "0 至 100"],
  ["@熟悉度 ", "0 至 100"],
  ["@心情 ", "0 至 100"],
  ["/draw ", "描述要画的图"],
];

function summary(draft: Draft) {
  return [draft.text, ...draft.items.map((item) => item.label)].filter(Boolean).join(" · ") || "空草稿";
}

export function Composer({ state, visible = true }: { state: ComposerState; visible?: boolean }) {
  const { chat, input, compact, store, draft, voice, conflict } = state;
  const [hidden, setHidden] = useState("");
  const [selected, setSelected] = useState(0);
  const [composing, setComposing] = useState(false);
  const { text, items } = draft;
  const prefix = text.replace(/^＠/, "@");
  const choices =
    !composing && !items.length && prefix && text !== hidden
      ? commands.filter(([command]) => {
          if (command.startsWith("/")) return !!chat.settings?.drawing && command.startsWith(prefix);
          const available = ["@帮助", "@记住 ", "@忘记 "].includes(command) || chat.settings?.relationship;
          return available && command.startsWith(prefix);
        })
      : [];
  const complete = (command: string) => {
    setHidden(command);
    store.change({ text: command });
    input.current?.focus();
  };
  const locked = !state.ready || state.transferring || !!conflict || (!!chat.own && !chat.own.userId);
  const error = chat.loadError || voice.error || state.error || chat.error || chat.failure?.error;
  const showError = error && (chat.loadError || compact || !chat.failure?.userId || error !== chat.failure.error);
  return (
    <div className="composer">
      {chat.active && !chat.own && (
        <div className="muted small" role="status">
          {chat.active.name} 仍在回复，结束后可发送
        </div>
      )}
      {showError && (
        <div role="alert" className="error">
          <Icon name="warning" size={14} /> {error}
          {chat.loadError && <button onClick={chat.retryLoad}>重新读取对话</button>}
          {!state.ready && state.error && <button onClick={() => void store.refresh()}>重新读取草稿</button>}
          {compact && chat.failure?.userId && (
            <button onClick={() => void state.transfer(chat.failure?.userId ?? undefined)}>查看原消息</button>
          )}
          {chat.settings && !chat.settings.configured && (
            <button onClick={() => void api.openSettings("models")}>配置模型</button>
          )}
        </div>
      )}
      {conflict && (
        <div className="draft-conflict" role="alert">
          <p>另一窗口已更新草稿。此处的输入为「{summary(conflict)}」</p>
          <button onClick={() => store.resolve(false)}>用同步稿</button>
          <button onClick={() => store.resolve(true)}>保留此处输入</button>
        </div>
      )}
      {voice.state !== "idle" && (
        <div role="status">
          <div className="voice-status">
            <span className="dot" />
            {voice.state === "recording" ? "正在听，松开结束" : "正在识别…"}
            <span className="meter">
              <span style={{ width: `${Math.round(voice.level * 100)}%` }} />
            </span>
            <button onClick={voice.cancel}>取消</button>
          </div>
          {voice.preview && <div className="voice-heard">{voice.preview}</div>}
        </div>
      )}
      {voice.heard && compact && <div className="voice-heard muted">已识别并发送 · {voice.heard}</div>}
      {visible && (
        <>
          {items.length > 0 && (
            <div className="chips">
              {items.map((item) => (
                <span
                  key={item.key}
                  className={`chip ${error?.includes(item.label) ? "failed" : ""}`}
                  title={item.path ?? item.label}
                >
                  <Preview item={item} persona={store.persona} />
                  <span>{item.label}</span>
                  <button
                    disabled={locked}
                    aria-label={`移除 ${item.label}`}
                    onClick={() => store.change({ items: items.filter((i) => i.key !== item.key) })}
                  >
                    <Icon name="close" size={14} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {choices.length > 0 && (
            <div className="commands" aria-label="聊天命令">
              {choices.map(([cmd, help], i) => (
                <button key={cmd} className={selected === i ? "current" : ""} onClick={() => complete(cmd)}>
                  {cmd}
                  <span>{help}</span>
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={input}
            aria-label="消息"
            rows={compact ? 1 : 2}
            value={text}
            readOnly={locked}
            placeholder="说点什么…"
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onChange={(e) => {
              setSelected(0);
              setHidden("");
              store.change({ text: e.target.value });
            }}
            onPaste={(event) => {
              if (locked || !Array.from(event.clipboardData.files).some((file) => file.type.startsWith("image/")))
                return;
              event.preventDefault();
              void state.add(fromPaste(event));
            }}
            onKeyDown={(e) => {
              if (composing || e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (choices.length && ["ArrowUp", "ArrowDown"].includes(e.key)) {
                e.preventDefault();
                const index = (selected + (e.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
                setSelected(index);
                e.currentTarget.parentElement
                  ?.querySelectorAll(".commands button")
                  [index]?.scrollIntoView({ block: "nearest" });
              } else if (e.key === "Escape") {
                if (voice.state !== "idle") voice.cancel();
                else if (choices.length) setHidden(text);
                else if (compact) void api.bubbleClose();
              } else if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (choices.length && !choices.some(([cmd]) => cmd === prefix))
                  complete((choices[selected] ?? choices[0])[0]);
                else void state.submit();
              }
            }}
          />
          <div className="composer-actions">
            <button
              disabled={locked || state.reading}
              className="icon"
              title="添加图片或文件"
              aria-label="添加图片或文件"
              onClick={state.choose}
            >
              <Icon name="attach" />
            </button>
            {chat.settings?.voice && (
              <button
                className="icon mic"
                title="按住说话，松开识别"
                aria-label="按住说话，松开识别"
                disabled={chat.busy || voice.state === "recognizing"}
                {...voice.holdProps}
                onKeyDown={(e) => {
                  if (e.key === " " && !e.repeat) void voice.start();
                  if (e.key === "Escape") voice.cancel();
                }}
                onKeyUp={(e) => {
                  if (e.key === " ") voice.stop();
                }}
              >
                <Icon name="mic" />
              </button>
            )}
            {chat.own ? (
              <button className="send" onClick={() => void api.chatCancel(chat.own!.persona, chat.own!.id)}>
                <Icon name="stop" size={14} />
                停止
              </button>
            ) : (
              <button
                className="primary send"
                onClick={state.submit}
                disabled={
                  locked ||
                  state.reading ||
                  chat.busy ||
                  voice.state !== "idle" ||
                  (!text.trim() && !items.length)
                }
              >
                <Icon name="send" size={15} />
                {chat.failure && !chat.failure.userId ? "重试" : "发送"}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
