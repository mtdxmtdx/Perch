import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorText, type ChatEvent, type Message, type ConversationProfile } from "./api";

type History = Awaited<ReturnType<typeof api.chatHistory>>;

function append(messages: Message[], message: Message) {
  return messages.some((m) => m.id === message.id) ? messages : [...messages, message];
}

function applyEvent(history: History, event: ChatEvent): History {
  if (event.seq <= history.live.seq) return history;
  const live = { ...history.live, seq: event.seq };
  const here = event.persona === history.persona;
  let messages = history.messages;
  if (event.type === "added") {
    if (here) messages = append(messages, event.message);
  } else if (event.type === "begin") {
    if (here) live.failure = null;
    live.active = {
      id: event.requestId!,
      persona: event.persona,
      name: event.name,
      userId: null,
      text: "",
      tools: [],
    };
  } else if (live.active && live.active.id === event.requestId && live.active.persona === event.persona) {
    const active = { ...live.active };
    live.active = active;
    switch (event.type) {
      case "user":
        active.userId = event.message.id;
        if (here) messages = append(messages, event.message);
        break;
      case "delta":
        active.text += event.text;
        break;
      case "tool":
        active.tools = active.tools.some((t) => t.id === event.id)
          ? active.tools.map((t) => (t.id === event.id ? event : t))
          : [...active.tools, event];
        break;
      case "done":
        if (here) messages = append(messages, event.message);
        active.text = "";
        active.tools = [];
        break;
      case "finish":
        if (here && event.error) live.failure = { userId: active.userId, error: event.error };
        live.active = null;
        break;
    }
  }
  return { ...history, live, messages };
}

export function useChat(pageSize = 50) {
  const [settings, setSettings] = useState<ConversationProfile>();
  const [history, setHistory] = useState<History>();
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const profileRequest = useRef(0);
  const generation = useRef(0);
  const pending = useRef<ChatEvent[] | null>([]);
  const current = useRef("");
  const paging = useRef(false);

  const reload = useCallback(async () => {
    const ticket = ++generation.current;
    const queue: ChatEvent[] = [];
    pending.current = queue;
    try {
      const result = await api.chatHistory(undefined, pageSize);
      if (generation.current !== ticket) return;
      current.current = result.persona;
      setHistory(queue.reduce(applyEvent, result));
      setHasMore(result.messages.length === pageSize);
      setLoadError(null);
      setError(null);
    } catch (reason) {
      if (generation.current !== ticket) return;
      setHistory((previous) => previous && queue.reduce(applyEvent, previous));
      setLoadError(errorText(reason));
    } finally {
      if (generation.current === ticket) pending.current = null;
    }
  }, [pageSize]);

  const refresh = useCallback(async (force = false) => {
    const ticket = ++profileRequest.current;
    try {
      const result = await api.conversationProfile();
      if (ticket !== profileRequest.current) return;
      setSettings(result);
      if (force || result.activePersona !== current.current || pending.current) await reload();
    } catch (reason) {
      if (ticket === profileRequest.current) setLoadError(errorText(reason));
    }
  }, [reload]);

  useEffect(() => {
    let disposed = false;
    const subscriptions = Promise.all([
      listen<ChatEvent>("chat-event", ({ payload }) => {
        if (payload.type === "begin" && payload.persona === current.current) setError(null);
        if (pending.current) pending.current.push(payload);
        else setHistory((old) => old && applyEvent(old, payload));
      }),
      listen("settings-changed", () => void refresh()),
      listen<string>("chat-cleared", (e) => {
        if (e.payload !== current.current) return;
        setHistory(undefined);
        setHasMore(false);
        void reload();
      }),
    ]);
    void subscriptions.then(() => {
      if (!disposed) void refresh();
    }).catch((e) => setError(errorText(e)));
    return () => {
      disposed = true;
      profileRequest.current++;
      generation.current++;
      void subscriptions.then((fns) => fns.forEach((fn) => fn()));
    };
  }, [refresh, reload]);

  const loadMore = async () => {
    const first = history?.messages[0];
    if (!first || paging.current) return;
    const ticket = generation.current;
    paging.current = true;
    try {
      const older = await api.chatHistory(first.id, pageSize);
      if (ticket !== generation.current || older.persona !== first.persona) return;
      setHistory((h) =>
        h && h.messages[0]?.id === first.id ? { ...h, messages: [...older.messages, ...h.messages] } : h,
      );
      setHasMore(older.messages.length === pageSize);
    } catch (reason) {
      if (ticket === generation.current) setError(errorText(reason));
    } finally {
      paging.current = false;
    }
  };

  const persona = settings?.personas.find((p) => p.id === history?.persona && p.id === settings.activePersona);
  const active = history?.live.active;
  const own = active?.persona === persona?.id ? active : null;
  const failure = persona ? history?.live.failure : null;
  const restore = async () => {
    if (!persona || !failure?.userId) return;
    try {
      await api.chatRestore(persona.id, failure.userId);
      if (current.current === persona.id) setError(null);
    } catch (reason) {
      if (current.current === persona.id) setError(errorText(reason));
    }
  };
  return {
    persona,
    settings,
    messages: persona ? (history?.messages ?? []) : [],
    active,
    own,
    failure,
    streaming: own?.text ?? null,
    tools: own?.tools ?? [],
    busy: !!active,
    error,
    setError,
    loadError,
    retryLoad: () => refresh(true),
    hasMore,
    loadMore,
    restore,
  };
}

export type Chat = ReturnType<typeof useChat>;
