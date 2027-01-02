// Agent 会话列表：每个会话的工具、项目、状态、耗时
import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, type SessionStatus, type SessionView } from "./api";
import "./sessions.css";

const STATUS: Record<SessionStatus, string> = {
  idle: "空闲",
  thinking: "思考中",
  working: "工作中",
  attention: "等你授权",
  done: "完成",
  error: "出错",
};

function fmt(s: number) {
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

export function useSessions(showTime = true) {
  const [snapshot, setSnapshot] = useState({ list: [] as SessionView[], at: Date.now() });
  const [visible, setVisible] = useState(true);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let updated = false;
    const subs = Promise.all([
      listen<SessionView[]>("agents-changed", ({ payload }) => {
        updated = true;
        setSnapshot({ list: payload, at: Date.now() });
      }),
      listen<boolean>("surface-visible", e => setVisible(e.payload)),
    ]);
    void subs.then(() => api.agentsOverview()).then(({ sessions }) => {
      if (!updated) setSnapshot({ list: sessions, at: Date.now() });
    });
    return () => void subs.then(fns => fns.forEach(fn => fn()));
  }, []);
  const ticking = showTime && visible && snapshot.list.some(session => session.status !== "idle");
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  const elapsed = Math.max(0, Math.floor((now - snapshot.at) / 1000));
  return ticking ? snapshot.list.map(s => ({ ...s, seconds: s.seconds + elapsed })) : snapshot.list;
}

export function SessionList({ list }: { list: SessionView[] }) {
  if (!list.length) return <p className="muted small">现在没有正在进行的会话。</p>;
  return (
    <ul className="sessions">
      {list.map((s) => (
        <li key={s.agent + s.id} className={s.status} title={s.cwd}>
          <span className="dot" />
          <span className="who">{s.agentName}</span>
          <span className="proj">{s.project || "（未知项目）"}</span>
          <span className="st">
            {STATUS[s.status]}
            {s.status === "working" && s.tool ? ` · ${s.tool}` : ""}
          </span>
          <span className="time muted">{s.running ? fmt(s.seconds) : `${fmt(s.seconds)}前`}</span>
        </li>
      ))}
    </ul>
  );
}
