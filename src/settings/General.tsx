import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorText, type Desktop, type UpdateCheck, type UpdateStatus } from "../shared/api";
import { shiftTime, zoneShift } from "../shared/timezone";
import { type TabProps } from "./Fields";

function UpdateSection() {
  const [check, setCheck] = useState<UpdateCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void api.updateStatus().then(setStatus);
    const sub = listen<UpdateStatus>("update-status", (e) => setStatus(e.payload));
    return () => void sub.then((f) => f());
  }, []);

  const runCheck = async () => {
    setChecking(true);
    setErr(null);
    try {
      setCheck(await api.updateCheck());
    } catch (e) {
      setErr(errorText(e));
    }
    setChecking(false);
  };

  const phase = status?.phase ?? "idle";
  const busy = phase === "downloading" || phase === "installing";
  const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
  const pct = status && status.total ? Math.round((status.done / status.total) * 100) : 0;
  const label =
    phase === "downloading"
      ? `下载中 ${pct}%`
      : phase === "installing"
        ? "正在安装…"
        : phase === "error"
          ? "重试（接着下）"
          : phase === "ready"
            ? "已下载"
            : "下载并安装";
  // 切回来时检查结果没了，但在下载的话照样显示
  const showRelease = check?.newer || phase !== "idle";
  return (
    <section>
      <h3>更新</h3>
      <div className="checks">
        <button disabled={checking || busy} onClick={() => void runCheck()}>
          {checking ? "检查中…" : "检查更新"}
        </button>
        {check && !check.newer && phase === "idle" && (
          <span className="muted small">已经是最新版本（{check.current}）</span>
        )}
      </div>
      {showRelease && (
        <>
          <p>
            {check?.newer
              ? `有新版本 ${check.release.version}（当前 ${check.current}，${mb(check.release.size)} MB）`
              : `新版本 ${status?.version ?? ""}`}
          </p>
          {check?.newer && (
            <pre className="muted small" style={{ whiteSpace: "pre-wrap", maxHeight: 180, overflow: "auto" }}>
              {check.release.notes}
            </pre>
          )}
          <button disabled={busy || phase === "ready"} onClick={() => void api.updateStart()}>
            {label}
          </button>
          {phase === "downloading" && status && status.total > 0 && (
            <span className="muted small" style={{ marginLeft: 8 }}>
              {mb(status.done)} / {mb(status.total)} MB，可以切到别的页面，下载不会中断
            </span>
          )}
          {phase === "error" && status?.error && <div className="error">{status.error}</div>}
        </>
      )}
      <p className="muted small">
        从 GitHub 下载，校验 SHA256 后安装，设置和数据都不变。网络断了会自动重试，从断开的地方接着下。安装时 Perch
        会退出，装完自动打开。只有点按钮时才联网。
      </p>
      {err && <div className="error">{err}</div>}
    </section>
  );
}

/** 时间设置旁边的说明：这些时间按「常规与外观」里的时区算，并给出那个时区现在几点 */
export function zoneNote(zone: string | null): string {
  const name = zone ? (TIMEZONES.find(([id]) => id === zone)?.[1] ?? zone) : "跟随电脑";
  let now = "";
  try {
    now = new Date().toLocaleTimeString("zh-CN", {
      timeZone: zone ?? undefined,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    // 时区名不认识时不显示时间
  }
  return `按「常规与外观」里的时区算：${name}${now ? `，那里现在 ${now}` : ""}`;
}

/** 时区选项：名字给程序用，夏令时由程序按时区自动算 */
const TIMEZONES: [string, string][] = [
  ["Asia/Shanghai", "中国（北京）"],
  ["Asia/Hong_Kong", "中国香港"],
  ["Asia/Taipei", "中国台北"],
  ["Asia/Tokyo", "日本（东京）"],
  ["Asia/Seoul", "韩国（首尔）"],
  ["Asia/Singapore", "新加坡"],
  ["Asia/Bangkok", "泰国（曼谷）"],
  ["Asia/Kolkata", "印度"],
  ["Asia/Dubai", "阿联酋（迪拜）"],
  ["Europe/Moscow", "俄罗斯（莫斯科）"],
  ["Europe/London", "英国（伦敦）"],
  ["Europe/Paris", "法国（巴黎）"],
  ["Europe/Berlin", "德国（柏林）"],
  ["America/New_York", "美国东部（纽约）"],
  ["America/Chicago", "美国中部（芝加哥）"],
  ["America/Denver", "美国山地（丹佛）"],
  ["America/Los_Angeles", "美国西部（洛杉矶）"],
  ["America/Toronto", "加拿大（多伦多）"],
  ["America/Vancouver", "加拿大（温哥华）"],
  ["America/Sao_Paulo", "巴西（圣保罗）"],
  ["Australia/Perth", "澳大利亚（珀斯）"],
  ["Australia/Sydney", "澳大利亚（悉尼）"],
  ["Pacific/Auckland", "新西兰（奥克兰）"],
  ["UTC", "UTC"],
];

/** 常规：开机自启动直接写注册表，立即生效；时区跟着「保存」走 */
export function GeneralTab({ draft, update, skins }: TabProps & { skins: { id: string; name: string }[] }) {
  const [desktop, setDesktop] = useState<Desktop>();
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    const refresh = () => void api.desktopGet().then(setDesktop, (e) => setErr(errorText(e)));
    refresh();
    void api.autostartGet().then(setOn, (e) => setErr(errorText(e)));
    const unlisten = listen("desktop-changed", refresh);
    return () => void unlisten.then((fn) => fn());
  }, []);
  const apply = async (action: string) => {
    setBusy(true);
    setErr(null);
    try {
      await api.desktopAction(action);
    } catch (reason) {
      setErr(errorText(reason));
    } finally {
      await api.desktopGet().then(setDesktop, (e) => setErr(errorText(e)));
      setBusy(false);
    }
  };
  const zone = draft.timezone;
  const preview = new Date().toLocaleString("zh-CN", {
    timeZone: zone ?? undefined,
    dateStyle: "medium",
    timeStyle: "short",
    hour12: false,
  });
  const [shifted, setShifted] = useState<string | null>(null);

  // 换时区时，就寝、免打扰和每日提醒的时刻一起换算，还是原来那个真实时刻（北京 23:00 → 东京 00:00）
  const changeZone = (next: string | null) => {
    const minutes = zoneShift(zone, next);
    const p = draft.proactive;
    const move = (t: string | null) => (t ? shiftTime(t, minutes) : t);
    const has = !!(p.bedtime || p.quiet_start || p.quiet_end || p.daily.length);
    update((d) => ({
      ...d,
      timezone: next,
      proactive: minutes
        ? {
            ...d.proactive,
            bedtime: move(d.proactive.bedtime),
            quiet_start: move(d.proactive.quiet_start),
            quiet_end: move(d.proactive.quiet_end),
            daily: d.proactive.daily.map((x) => ({ ...x, at: shiftTime(x.at, minutes) })),
          }
        : d.proactive,
    }));
    if (!minutes || !has) {
      setShifted(null);
      return;
    }
    const list = [
      p.bedtime && `就寝 ${p.bedtime} → ${shiftTime(p.bedtime, minutes)}`,
      (p.quiet_start || p.quiet_end) &&
        `免打扰 ${p.quiet_start ?? "?"}～${p.quiet_end ?? "?"} → ${move(p.quiet_start) ?? "?"}～${move(p.quiet_end) ?? "?"}`,
      ...p.daily.map((x) => `${x.label || "每日提醒"} ${x.at} → ${shiftTime(x.at, minutes)}`),
    ].filter(Boolean);
    setShifted(`已把设好的时间换算到新时区：${list.join("；")}。`);
  };

  const toggle = async (v: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      await api.autostartSet(v);
    } catch (e) {
      setErr(errorText(e));
    }
    await api.autostartGet().then(setOn, (e) => setErr(errorText(e)));
    setBusy(false);
  };

  return (
    <div className="tab">
      <section>
        <div className="grid2">
          <label htmlFor="theme">窗口外观</label>
          <select
            id="theme"
            value={draft.theme}
            onChange={(e) => update((d) => ({ ...d, theme: e.target.value }))}
          >
            <option value="system">跟随系统</option>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select>
        </div>
        {desktop && (
          <fieldset disabled={busy} className="card">
            <h3>
              桌宠行为 <small>立即生效，与托盘同步</small>
            </h3>
            <div className="grid2">
              <label htmlFor="pet-skin">桌面皮肤</label>
              <select
                id="pet-skin"
                value={desktop.skin ?? ""}
                onChange={(e) => void apply(`skin:${e.target.value}`)}
              >
                {skins.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              <label htmlFor="pet-scale">桌宠大小</label>
              <select
                id="pet-scale"
                value={desktop.scale}
                onChange={(e) => void apply(`scale:${e.target.value}`)}
              >
                {[0.5, 0.75, 1, 1.25, 1.5].map((v) => (
                  <option key={v} value={v}>
                    {v * 100}%
                  </option>
                ))}
              </select>
              <label htmlFor="screen">活动范围</label>
              <select
                id="screen"
                value={desktop.screen ?? ""}
                onChange={(e) => void apply(e.target.value ? `screen:only:${e.target.value}` : "screen:all")}
              >
                <option value="">所有显示器</option>
                {desktop.screens.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
            <div className="checks">
              <label>
                <input type="checkbox" checked={desktop.workMode} onChange={() => void apply("work_mode")} />{" "}
                工作模式
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={desktop.hideFullscreen}
                  onChange={() => void apply("hide_fullscreen")}
                />{" "}
                全屏时隐藏
              </label>
              {desktop.screens.length > 1 && (
                <label>
                  <input
                    type="checkbox"
                    checked={desktop.fullscreenSwitch}
                    onChange={() => void apply("fs_switch")}
                  />{" "}
                  全屏时换屏
                </label>
              )}
            </div>
            <div className="card-actions">
              {desktop.screens.length > 1 &&
                desktop.screens.map(([id, name]) => (
                  <button key={id} onClick={() => void apply(`screen:move:${id}`)}>
                    移到{name}
                  </button>
                ))}
              <button onClick={() => void apply("reset_pos")}>放回任务栏</button>
            </div>
          </fieldset>
        )}
      </section>
      <section>
        <h3>启动</h3>
        <div className="checks">
          <label>
            <input
              type="checkbox"
              checked={!!on}
              disabled={on === null || busy}
              onChange={(e) => void toggle(e.target.checked)}
            />{" "}
            开机时自动启动 Perch
          </label>
        </div>
        <p className="muted small">
          默认关闭。只对当前 Windows 用户生效，改了立即生效；也可以在任务管理器的「启动应用」里管理。
        </p>
        {err && <div className="error">{err}</div>}
      </section>
      <section>
        <h3>时区</h3>
        <select value={zone ?? ""} onChange={(e) => changeZone(e.target.value || null)}>
          <option value="">跟随系统</option>
          {zone && !TIMEZONES.some(([id]) => id === zone) && <option value={zone}>{zone}</option>}
          {TIMEZONES.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <p className="muted small">
          现在是 {preview}
          。定时提醒、就寝、免打扰时段、节日问候，以及告诉模型的当前时间都按这个时区算；夏令时会自动调整。
          换时区时，已经设好的就寝、免打扰和每日提醒的时间会一起换算，还是原来那个时刻。点「保存」后生效。
        </p>
        {shifted && <p className="small">{shifted}</p>}
      </section>
      <UpdateSection />
    </div>
  );
}
