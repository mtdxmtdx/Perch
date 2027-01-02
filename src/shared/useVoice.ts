// 按住说话：按下 🎤 开始录音，松开识别。气泡和聊天窗口共用；快捷键触发的录音也会在这里显示状态。

import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorText, type VoiceEvent } from "./api";

export type VoiceState = "idle" | "recording" | "recognizing";

/** 错误提示停留多久 */
const ERROR_MS = 4000;
/** "🎤 识别到的话"停留多久 */
const HEARD_MS = 6000;

export function useVoice(persona: string) {
  const [state, setState] = useState<VoiceState>("idle");
  const [owner, setOwner] = useState("");
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** 识别出来并已经发送的话，显示一会儿 */
  const [heard, setHeard] = useState<{ persona: string; text: string } | null>(null);
  // 识别预览和草稿分离。最终结果由桌面进程写入一次或直接发送。
  const [preview, setPreview] = useState("");

  useEffect(() => {
    const un = listen<VoiceEvent>("voice", ({ payload: e }) => {
      switch (e.state) {
        case "recording":
          setOwner(e.persona);
          setState("recording");
          setError(null);
          setHeard(null);
          setPreview("");
          break;
        case "level":
          setLevel(e.level);
          break;
        case "partial":
          setPreview(e.text);
          break;
        case "recognizing":
          setState("recognizing");
          setLevel(0);
          break;
        case "idle":
        case "result":
          setState("idle");
          setLevel(0);
          setPreview("");
          break;
        case "sent":
          setHeard({ persona: e.persona, text: e.text });
          break;
        case "error":
          setState("idle");
          setPreview("");
          setError(e.error);
          break;
      }
    });
    return () => void un.then((f) => f());
  }, []);

  // 提示过一会儿自动消失
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), ERROR_MS);
    return () => clearTimeout(t);
  }, [error]);
  useEffect(() => {
    if (!heard) return;
    const t = setTimeout(() => setHeard(null), HEARD_MS);
    return () => clearTimeout(t);
  }, [heard]);

  const start = useCallback(async () => {
    setError(null);
    try {
      await api.voiceStart();
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  const stop = useCallback(() => void api.voiceStop().catch((e) => setError(errorText(e))), []);
  const cancel = useCallback(() => void api.voiceCancel(), []);

  /** 绑到 🎤 按钮上：按住说话，松开识别 */
  const holdProps = {
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      e.currentTarget.setPointerCapture(e.pointerId);
      void start();
    },
    onPointerUp: () => stop(),
    onPointerCancel: () => cancel(),
  };

  return {
    preview: !owner || owner === persona ? preview : "",
    heard: state === "idle" && heard?.persona === persona ? heard.text : null,
    state,
    level,
    error,
    start,
    stop,
    cancel,
    holdProps,
  };
}
