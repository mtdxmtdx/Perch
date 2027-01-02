import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  api,
  errorText,
  type Persona,
  type VoiceParams,
  type VoiceStatus,
  type DownloadProgress,
  type AwarenessParams,
  type LocalVoice,
  type SettingsIn,
  type PersonaVoice,
  EMPTY_VOICE,
  type VisionProcessRule,
  type TtsParams,
} from "../shared/api";
import { TTS_VOICES } from "../shared/presets";
import { type TabProps, ListInput } from "./Fields";

function fmtMB(n: number) {
  return `${(n / 1048576).toFixed(n > 10 * 1048576 ? 0 : 1)}MB`;
}

export function VoiceTab({ draft, update }: TabProps) {
  const v = draft.voice;
  const setVoice = (patch: Partial<VoiceParams>) => update((d) => ({ ...d, voice: { ...d.voice, ...patch } }));
  const [status, setStatus] = useState<VoiceStatus | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [dlError, setDlError] = useState<string | null>(null);
  const refresh = () => void api.voiceStatus().then(setStatus);

  useEffect(() => {
    refresh();
    const subs = Promise.all([
      listen<DownloadProgress>("voice-download", (e) => setProgress(e.payload)),
      listen<string | null>("voice-download-done", (e) => {
        setProgress(null);
        setDlError(e.payload);
        refresh();
      }),
      listen("settings-changed", refresh),
      listen<string | null>("hotkey-changed", ({ payload }) => {
        setStatus((current) => current && { ...current, hotkeyError: payload });
      }),
    ]);
    return () => void subs.then((fns) => fns.forEach((f) => f()));
  }, []);

  const download = async () => {
    setDlError(null);
    setStatus((s) => (s ? { ...s, downloading: true } : s));
    try {
      await api.voiceDownload();
    } catch (e) {
      setDlError(errorText(e));
    }
    refresh();
  };
  const pickDir = async () => {
    const d = await openDialog({
      directory: true,
      title: "选择 SenseVoice 模型文件夹（里面有 model.int8.onnx 和 tokens.txt）",
    });
    if (typeof d === "string") setVoice({ model_dir: d });
  };
  const pickRuntimeDir = async () => {
    const d = await openDialog({
      directory: true,
      title: "选择语音运行库文件夹（里面有 sherpa-onnx-c-api.dll 和 onnxruntime.dll）",
    });
    if (typeof d === "string") setVoice({ runtime_dir: d });
  };
  const ready = !!status && status.runtimeReady && status.modelReady;
  const needSize = status
    ? [!status.runtimeReady && "运行库约 8MB", !status.modelReady && "模型约 240MB"].filter(Boolean).join(" + ")
    : "";
  const restartNeeded =
    !!status?.runtimeLoadedFrom && !!status.runtimeDir && status.runtimeLoadedFrom !== status.runtimeDir;

  return (
    <div className="tab">
      <section>
        <h3>语音输入</h3>
        <div className="checks">
          <label>
            <input
              type="checkbox"
              checked={v.enabled}
              onChange={(e) => setVoice({ enabled: e.target.checked })}
            />{" "}
            开启语音输入（本地识别，录音不上传）
          </label>
        </div>
        <p className="muted small">
          可选功能，默认关闭。用 SenseVoice（中、英、日、韩、粤语）离线识别，配合 Silero VAD
          去掉静音。需要语音运行库（sherpa-onnx，约 8MB）和识别模型（约
          240MB）：可以一键下载（只需一次，支持断点续传），也可以在下面指定已有的文件夹。关着时不加载这些组件，也不占用快捷键。
        </p>
        {v.enabled && status && !ready && (
          <div className="warn">
            已开启，但还缺{!status.runtimeReady ? "语音运行库" : ""}
            {!status.runtimeReady && !status.modelReady ? "和" : ""}
            {!status.modelReady ? "识别模型" : ""}，下载或指定之后才能用。
          </div>
        )}
      </section>

      <section>
        <h3>语音组件</h3>
        {status && (
          <div className="card">
            {status.runtimeReady ? (
              <div className="ok">
                ✓ 运行库已就绪 <span className="muted small">{status.runtimeDir}</span>
              </div>
            ) : (
              <>
                <div className="warn">
                  还没有语音运行库 <span className="muted small">（下载到 {status.runtimeDownloadDir}）</span>
                </div>
                <details className="small muted">
                  <summary>下载太慢或失败？手动下载</summary>
                  <div>
                    自动下载会依次尝试下面几个来源（国内镜像优先），解压时校验文件。也可以自己下载其中一个：
                  </div>
                  <ul>
                    {status.runtimeSources.map((s) => (
                      <li key={s.url}>
                        <button className="link" onClick={() => void api.openLink(s.url)}>
                          {s.label}
                        </button>
                      </li>
                    ))}
                  </ul>
                  <div>
                    用 7-Zip 等工具解压（.tgz、.nupkg 也能直接打开），把里面的 onnxruntime.dll 和
                    sherpa-onnx-c-api.dll 放进同一个文件夹，再在下面「自己的运行库文件夹」里选它。
                  </div>
                </details>
              </>
            )}
            {restartNeeded && (
              <div className="muted small">
                本次运行已从 {status.runtimeLoadedFrom} 加载运行库，换的文件夹重启后生效。
              </div>
            )}
            {status.modelReady ? (
              <div className="ok">✓ 识别模型已就绪</div>
            ) : (
              <div className="warn">
                还没有识别模型 <span className="muted small">（下载到 {status.downloadDir}）</span>
              </div>
            )}
            {progress && (
              <div className="dl-progress">
                <div className="small">
                  正在下载 {progress.file}：{fmtMB(progress.downloaded)} / {fmtMB(progress.total)}（来自{" "}
                  {progress.source}）
                </div>
                <div className="bar">
                  <span
                    style={{ width: `${progress.total ? (progress.downloaded / progress.total) * 100 : 0}%` }}
                  />
                </div>
              </div>
            )}
            {dlError && dlError !== "已取消" && <div className="error">{dlError}</div>}
            <div className="card-actions">
              {status.downloading || progress ? (
                <button onClick={() => void api.voiceDownloadCancel()}>取消下载</button>
              ) : (
                !ready && (
                  <button className="primary" onClick={() => void download()}>
                    下载语音组件（{needSize}）
                  </button>
                )
              )}
            </div>
          </div>
        )}
        <div className="grid2 params" style={{ marginTop: 10 }}>
          <label>
            自己的运行库文件夹（可选）
            <div className="small muted">
              里面要有 sherpa-onnx v2.0.0 的 sherpa-onnx-c-api.dll 和 onnxruntime.dll；留空用下载的
            </div>
          </label>
          <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto auto" }}>
            <input
              value={v.runtime_dir ?? ""}
              placeholder="（使用下载的运行库）"
              onChange={(e) => setVoice({ runtime_dir: e.target.value || null })}
            />
            <button onClick={() => void pickRuntimeDir()}>选择…</button>
            <button onClick={() => setVoice({ runtime_dir: null })} disabled={!v.runtime_dir}>
              清除
            </button>
          </div>
          <label>
            自己的模型文件夹（可选）
            <div className="small muted">已经有 SenseVoice 模型时可以直接指定，留空用自动下载的</div>
          </label>
          <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto auto" }}>
            <input
              value={v.model_dir ?? ""}
              placeholder="（使用自动下载的模型）"
              onChange={(e) => setVoice({ model_dir: e.target.value || null })}
            />
            <button onClick={() => void pickDir()}>选择…</button>
            <button onClick={() => setVoice({ model_dir: null })} disabled={!v.model_dir}>
              清除
            </button>
          </div>
        </div>
      </section>

      <section>
        <h3>使用</h3>
        <div className="grid2 params">
          <label>
            按住说话的快捷键
            <div className="small muted">
              全局有效，按住说、松开识别；留空不用快捷键。例如 Ctrl+Shift+Space、Alt+Q、F9
            </div>
          </label>
          <div>
            <input
              value={v.hotkey}
              onChange={(e) => setVoice({ hotkey: e.target.value })}
              placeholder="Ctrl+Shift+Space"
            />
            {status?.hotkeyError && <div className="error">{status.hotkeyError}</div>}
          </div>
          <label>识别之后</label>
          <div className="checks">
            <label>
              <input type="radio" checked={v.auto_send} onChange={() => setVoice({ auto_send: true })} /> 直接发送
            </label>
            <label>
              <input type="radio" checked={!v.auto_send} onChange={() => setVoice({ auto_send: false })} />{" "}
              填进输入框，确认后再发
            </label>
          </div>
          <label>麦克风</label>
          <select value={v.device ?? ""} onChange={(e) => setVoice({ device: e.target.value || null })}>
            <option value="">（系统默认）</option>
            {status?.devices.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </div>
        <p className="muted small">也可以在气泡里按住 🎤 说话。录音时按 Esc 取消。</p>
      </section>
      <TtsSection draft={draft} update={update} />
    </div>
  );
}

/** 朗读语言：代码发给语音服务，要和服务支持的对上 */
const SPEAK_LANGUAGES: [string, string][] = [
  ["zh", "中文"],
  ["ja", "日语"],
  ["en", "英语"],
  ["ko", "韩语"],
  ["fr", "法语"],
  ["de", "德语"],
  ["es", "西班牙语"],
  ["it", "意大利语"],
  ["pt", "葡萄牙语"],
  ["ru", "俄语"],
];

/** 本地服务里的角色声音：选择框加「读取列表」按钮 */
function LocalVoicePicker({
  url,
  lora,
  speaker,
  emptyLabel,
  onChange,
}: {
  url: string;
  lora: string | null;
  speaker: string | null;
  emptyLabel: string;
  onChange: (lora: string | null, speaker: string | null) => void;
}) {
  const [list, setList] = useState<LocalVoice[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const load = async () => {
    setMsg("读取中…");
    try {
      const v = await api.ttsLocalVoices(url);
      setList(v);
      setMsg(v.length ? `找到 ${v.length} 个角色声音` : "这个服务没有角色声音，请用参考音频");
    } catch (e) {
      setMsg(errorText(e));
    }
  };
  const key = (l: string | null, s: string | null) => (l ? `${l}|${s ?? ""}` : "");
  const name = (v: LocalVoice) => `${v.lora.replace(/_qwen3tts$/, "")}${v.speaker ? ` / ${v.speaker}` : ""}`;
  const current = key(lora, speaker);
  return (
    <div>
      <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto" }}>
        <select
          value={current}
          onChange={(e) => {
            const [l, s] = e.target.value.split("|");
            onChange(l || null, s || null);
          }}
        >
          <option value="">{emptyLabel}</option>
          {lora && !list.some((v) => key(v.lora, v.speaker) === current) && (
            <option value={current}>{name({ lora, speaker })}</option>
          )}
          {list.map((v) => (
            <option key={key(v.lora, v.speaker)} value={key(v.lora, v.speaker)}>
              {name(v)}
            </option>
          ))}
        </select>
        <button onClick={() => void load()}>读取列表</button>
      </div>
      {msg && <div className="small muted">{msg}</div>}
    </div>
  );
}

/** 人格自己的声音：没填的跟随「录音与朗读」页 */
export function PersonaVoiceSection({
  draft,
  persona,
  onChange,
}: {
  draft: SettingsIn;
  persona: Persona;
  onChange: (v: PersonaVoice) => void;
}) {
  const t = draft.tts;
  const v = persona.voice ?? EMPTY_VOICE;
  const set = (patch: Partial<PersonaVoice>) => onChange({ ...v, ...patch });
  const [sample, setSample] = useState("你好呀，今天也一起加油吧！");
  const [test, setTest] = useState<{ ok: boolean; text: string } | "running" | null>(null);
  const pickRef = async () => {
    const f = await openDialog({
      title: "选择参考音频",
      filters: [{ name: "音频", extensions: ["wav", "mp3", "flac", "ogg", "m4a"] }],
    });
    if (typeof f === "string") set({ local_ref_audio: f, local_lora: null, local_speaker: null });
  };
  const runTest = async () => {
    setTest("running");
    try {
      await api.ttsTest(draft, sample, persona.id);
      setTest({ ok: true, text: "读完了" });
    } catch (e) {
      setTest({ ok: false, text: errorText(e) });
    }
  };
  const lang = v.speak_language === null ? "follow" : v.speak_language;
  const globalLang = SPEAK_LANGUAGES.find(([c]) => c === t.speak_language)?.[1] ?? "不翻译";

  return (
    <>
      <div className="section-head">
        <label>声音</label>
      </div>
      {t.provider === "none" ? (
        <p className="muted small">先在「录音与朗读」页选一个朗读引擎，再给人格设自己的声音。</p>
      ) : (
        <>
          <p className="muted small">没填的跟随「录音与朗读」页的设置。保存后生效。</p>
          <div className="grid2">
            {t.provider === "cloud" && (
              <>
                <label>音色</label>
                <input
                  value={v.voice ?? ""}
                  placeholder={t.voice ? `跟随：${t.voice}` : "跟随「录音与朗读」页"}
                  onChange={(e) => set({ voice: e.target.value || null })}
                />
              </>
            )}
            {t.provider === "local" && (
              <>
                <label>角色声音</label>
                <LocalVoicePicker
                  url={t.local_url}
                  lora={v.local_lora}
                  speaker={v.local_speaker}
                  emptyLabel={v.local_ref_audio ? "不用（用下面的参考音频）" : "跟随「录音与朗读」页"}
                  onChange={(lora, speaker) =>
                    set({
                      local_lora: lora,
                      local_speaker: speaker,
                      ...(lora ? { local_ref_audio: null, local_ref_text: null, local_ref_lang: null } : {}),
                    })
                  }
                />
                {!v.local_lora && (
                  <>
                    <label>
                      参考音频
                      <div className="small muted">选了就用它，不用角色声音</div>
                    </label>
                    <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto" }}>
                      <input
                        value={v.local_ref_audio ?? ""}
                        placeholder="跟随「录音与朗读」页"
                        onChange={(e) => set({ local_ref_audio: e.target.value || null })}
                      />
                      <button onClick={() => void pickRef()}>选择…</button>
                    </div>
                    {v.local_ref_audio && (
                      <>
                        <label>参考音频的文字 / 语言</label>
                        <div className="reasoning-row" style={{ gridTemplateColumns: "1fr 6em" }}>
                          <input
                            value={v.local_ref_text ?? ""}
                            placeholder="可选"
                            onChange={(e) => set({ local_ref_text: e.target.value || null })}
                          />
                          <input
                            list="tts-langs"
                            value={v.local_ref_lang ?? ""}
                            placeholder={t.local_ref_lang}
                            onChange={(e) => set({ local_ref_lang: e.target.value || null })}
                          />
                        </div>
                      </>
                    )}
                  </>
                )}
              </>
            )}
            <label>朗读语言</label>
            <select
              value={lang}
              onChange={(e) => set({ speak_language: e.target.value === "follow" ? null : e.target.value })}
            >
              <option value="follow">跟随「录音与朗读」页（{globalLang}）</option>
              <option value="">和文字相同（不翻译）</option>
              {SPEAK_LANGUAGES.map(([code, name]) => (
                <option key={code} value={code}>
                  {name}
                </option>
              ))}
            </select>
            <label>试听</label>
            <div>
              <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto" }}>
                <input value={sample} onChange={(e) => setSample(e.target.value)} />
                <button disabled={test === "running"} onClick={() => void runTest()}>
                  {test === "running" ? "合成中…" : "试听"}
                </button>
              </div>
              {test && test !== "running" && <div className={test.ok ? "small muted" : "error"}>{test.text}</div>}
            </div>
          </div>
        </>
      )}
    </>
  );
}

/** 语音输出（朗读）：默认不读，选了引擎才读 */
function TtsSection({ draft, update }: TabProps) {
  const t = draft.tts;
  const set = (patch: Partial<TtsParams>) => update((d) => ({ ...d, tts: { ...d.tts, ...patch } }));
  const [sample, setSample] = useState("你好呀，我是你的桌面小伙伴，今天也一起加油吧！");
  const [test, setTest] = useState<{ ok: boolean; text: string } | "running" | null>(null);
  const cloudModel = draft.providers.find((p) => p.id === draft.roles.tts);
  const voices = TTS_VOICES.find(([prefix]) => cloudModel?.model.startsWith(prefix))?.[1] ?? [];

  const pickRef = async () => {
    const f = await openDialog({
      title: "选择参考音频",
      filters: [{ name: "音频", extensions: ["wav", "mp3", "flac", "ogg", "m4a"] }],
    });
    if (typeof f === "string") set({ local_ref_audio: f });
  };
  const pickScript = async () => {
    const f = await openDialog({
      title: "选择启动脚本",
      filters: [{ name: "脚本或程序", extensions: ["bat", "cmd", "exe"] }],
    });
    if (typeof f === "string") set({ local_start_script: f });
  };
  const runTest = async () => {
    setTest("running");
    try {
      await api.ttsTest(draft, sample);
      setTest({ ok: true, text: "读完了" });
    } catch (e) {
      setTest({ ok: false, text: errorText(e) });
    }
  };
  const num = (value: number, min: number, max: number, step: number, onChange: (v: number) => void) => (
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(Math.max(min, Math.min(max, Number(e.target.value) || min)))}
    />
  );

  return (
    <section>
      <h3>语音输出（朗读）</h3>
      <p className="muted small">
        默认不读。选一个朗读引擎后，桌宠会把主动说的话和对话回复的开头读出来。全屏、开会、直播时不出声；要读的文字会发给你选的服务。
        每个人格可以在「角色详情」页设自己的声音，这里是默认的。
      </p>
      <div className="grid2 params">
        <label>朗读引擎</label>
        <select
          value={t.provider}
          onChange={(e) => set({ provider: e.target.value, enabled: e.target.value !== "none" })}
        >
          <option value="none">不朗读</option>
          <option value="cloud">云端（OpenAI 兼容的 /audio/speech）</option>
          <option value="local">本地服务（GPT-SoVITS 风格的接口）</option>
        </select>

        {t.provider === "cloud" && (
          <>
            <label>
              语音合成模型
              <div className="small muted">
                在 设置 → 对话与模型 里添加服务商（有「语音合成」预设），选为「语音合成」用途
              </div>
            </label>
            <div className={cloudModel ? "" : "warn"}>
              {cloudModel ? `${cloudModel.name}（${cloudModel.model}）` : "还没选，先去「对话与模型」页"}
            </div>
            <label>
              音色
              <div className="small muted">按服务商文档填；留空用服务默认的</div>
            </label>
            <div>
              <input
                list="tts-voices"
                style={{ width: "100%" }}
                value={t.voice ?? ""}
                placeholder={voices[0] ?? "比如 alloy"}
                onChange={(e) => set({ voice: e.target.value || null })}
              />
              <datalist id="tts-voices">
                {voices.map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
            </div>
          </>
        )}

        {t.provider === "local" && (
          <>
            <label>
              服务地址
              <div className="small muted">
                GPT-SoVITS 的 api.py、BandoriPet 的 Qwen3TTS 后端等，默认 http://127.0.0.1:9880/
              </div>
            </label>
            <input value={t.local_url} onChange={(e) => set({ local_url: e.target.value })} />
            <label>
              自动启动服务
              <div className="small muted">
                Perch 启动时在后台运行这个脚本，退出时关掉它，下次启动 Perch
                生效。服务已经在运行时不会重复启动，也不会被关掉。只选你信任的脚本
              </div>
            </label>
            <div>
              <div className="checks">
                <label>
                  <input
                    type="checkbox"
                    checked={t.local_autostart}
                    onChange={(e) => set({ local_autostart: e.target.checked })}
                  />{" "}
                  随 Perch 启动
                </label>
              </div>
              {t.local_autostart && (
                <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto", marginTop: 6 }}>
                  <input
                    value={t.local_start_script ?? ""}
                    placeholder="比如 D:\\Qwen3TTS\\start_tts.bat"
                    onChange={(e) => set({ local_start_script: e.target.value || null })}
                  />
                  <button onClick={() => void pickScript()}>选择…</button>
                </div>
              )}
            </div>
            <label>
              角色声音
              <div className="small muted">服务里预置的声音（比如 Qwen3TTS 的 LoRA），选了就不用参考音频</div>
            </label>
            <LocalVoicePicker
              url={t.local_url}
              lora={t.local_lora}
              speaker={t.local_speaker}
              emptyLabel="不用（用参考音频）"
              onChange={(lora, speaker) => set({ local_lora: lora, local_speaker: speaker })}
            />
            {!t.local_lora && (
              <>
                <label>
                  参考音频
                  <div className="small muted">
                    要模仿的声音，3～10 秒的干净人声；路径要是服务那台机器能读到的
                  </div>
                </label>
                <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto" }}>
                  <input
                    value={t.local_ref_audio ?? ""}
                    placeholder="（未选择）"
                    onChange={(e) => set({ local_ref_audio: e.target.value || null })}
                  />
                  <button onClick={() => void pickRef()}>选择…</button>
                </div>
                <label>
                  参考音频的文字
                  <div className="small muted">可选：参考音频里说的话，填了更像</div>
                </label>
                <input
                  value={t.local_ref_text ?? ""}
                  onChange={(e) => set({ local_ref_text: e.target.value || null })}
                />
              </>
            )}
            <label>
              语言
              <div className="small muted">
                {t.local_lora ? "要读的文字的语言代码" : "参考音频 / 要读的文字的语言代码"}
                ，按服务的要求填（GPT-SoVITS 用 zh、ja、en）
              </div>
            </label>
            <div className="reasoning-row" style={{ gridTemplateColumns: t.local_lora ? "1fr" : "1fr 1fr" }}>
              {!t.local_lora && (
                <input
                  list="tts-langs"
                  value={t.local_ref_lang}
                  onChange={(e) => set({ local_ref_lang: e.target.value })}
                />
              )}
              <input
                list="tts-langs"
                value={t.local_text_lang}
                onChange={(e) => set({ local_text_lang: e.target.value })}
              />
              <datalist id="tts-langs">
                {["zh", "ja", "en", "auto", "Chinese", "Japanese", "English"].map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
            </div>
          </>
        )}

        {t.provider !== "none" && (
          <>
            <label>
              语速 / 音量
              {t.provider === "local" && <div className="small muted">语速要服务支持才有效，Qwen3TTS 不支持</div>}
            </label>
            <div className="reasoning-row" style={{ gridTemplateColumns: "1fr 1fr" }}>
              {num(t.speed, 0.5, 2, 0.1, (v) => set({ speed: v }))}
              {num(t.volume, 0, 2, 0.1, (v) => set({ volume: v }))}
            </div>
            <label>
              朗读语言
              <div className="small muted">
                读之前用辅助模型翻译成这种语言，气泡和聊天记录里的文字不变。每句多等一两秒；翻译失败就读原文。声音模型要支持这种语言
              </div>
            </label>
            <select
              value={t.speak_language ?? ""}
              onChange={(e) => set({ speak_language: e.target.value || null })}
            >
              <option value="">和文字相同（不翻译）</option>
              {SPEAK_LANGUAGES.map(([code, name]) => (
                <option key={code} value={code}>
                  {name}
                </option>
              ))}
            </select>
            <label>读什么</label>
            <div className="checks" style={{ flexDirection: "column", alignItems: "flex-start" }}>
              <label>
                <input
                  type="checkbox"
                  checked={t.read_reports}
                  onChange={(e) => set({ read_reports: e.target.checked })}
                />{" "}
                主动说的话（agent 汇报、提醒、闲聊）
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={t.read_replies}
                  onChange={(e) => set({ read_replies: e.target.checked })}
                />{" "}
                对话回复的开头
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={t.mute_when_quiet}
                  onChange={(e) => set({ mute_when_quiet: e.target.checked })}
                />{" "}
                工作模式和免打扰时段不出声
              </label>
            </div>
            <label>
              逐句合成
              <div className="small muted">
                开着：一句句合成，第一句好了就开始读，对话回复还在生成时也开始读（选了朗读语言时要整段翻译，等回复说完再读）。关掉：整段合成后再读，语调更连贯，但要多等
              </div>
            </label>
            <div className="checks">
              <label>
                <input
                  type="checkbox"
                  checked={t.split_sentences}
                  onChange={(e) => set({ split_sentences: e.target.checked })}
                />{" "}
                第一句好了就开始读
              </label>
            </div>
            <label>
              回复最多读多少字
              <div className="small muted">按句子截，剩下的看文字</div>
            </label>
            {num(t.reply_chars, 10, 500, 10, (v) => set({ reply_chars: Math.round(v) }))}
            <label>试听</label>
            <div>
              <div className="reasoning-row" style={{ gridTemplateColumns: "1fr auto" }}>
                <input value={sample} onChange={(e) => setSample(e.target.value)} />
                <button disabled={test === "running"} onClick={() => void runTest()}>
                  {test === "running" ? "合成中…" : "试听"}
                </button>
              </div>
              {test && test !== "running" && <div className={test.ok ? "small muted" : "error"}>{test.text}</div>}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

export function AwarenessTab({
  draft,
  update,
  locked,
}: TabProps & { locked: { processes: string[]; titles: string[] } }) {
  const a = draft.awareness;
  const set = (patch: Partial<AwarenessParams>) =>
    update((d) => ({ ...d, awareness: { ...d.awareness, ...patch } }));
  return (
    <div className="tab">
      <section>
        <h3>按需看屏</h3>
        <p className="muted small">
          授权后，对话模型可以在你明确要求「看看屏幕」时调用 see_screen 截取最近一个不属于 Perch 的前台窗口。
          截图会发给你配置的对话/视觉模型；聊天记录只留长边 320
          的缩略图，原图不落盘。支付、银行、密码管理器等窗口在锁死名单里，无法截取。默认关闭。
          窗口捕获不含独立弹出的右键菜单、下拉框或部分对话框——问这些内容时让模型用整屏（scope: "screen"）。
        </p>
        <div className="checks">
          <label>
            <input
              type="checkbox"
              checked={a.vision_tool}
              onChange={(e) => set({ vision_tool: e.target.checked })}
            />{" "}
            提供看屏工具（see_screen）
          </label>
          <label>
            <input
              type="checkbox"
              checked={a.vision_authorized}
              onChange={(e) => set({ vision_authorized: e.target.checked })}
            />{" "}
            允许看屏（授权一次即可，不逐次弹窗）
          </label>
        </div>
        <div className="grid2 params" style={{ marginTop: 10 }}>
          <label>
            截图长边（像素）
            <div className="small muted">面积平均缩放；0 表示不缩放。常用 1280 / 1600</div>
          </label>
          <input
            type="number"
            min={0}
            max={4096}
            value={a.see_screen_long_side}
            onChange={(e) => set({ see_screen_long_side: Math.max(0, Number(e.target.value) || 0) })}
          />
        </div>
      </section>

      <section>
        <h3>主动看屏（闲聊）</h3>
        <p className="muted small">
          作为闲聊触发器 screen-glance：受主动聊天冷却、免打扰与静默规则约束。最短间隔默认 10 分钟，每天最多 30
          次（按所用模型计费，可调）。
          规则命中或窗口切换后的显著画面变化才会看一眼；走与按需看屏相同的门禁。默认关闭。
          「上传窗口标题」默认关；被门禁拦住的窗口即使打开也不会上传标题。
        </p>
        <div className="checks">
          <label>
            <input
              type="checkbox"
              checked={a.proactive_vision}
              onChange={(e) => set({ proactive_vision: e.target.checked })}
              disabled={!a.vision_authorized}
            />{" "}
            主动聊天可以看屏（需已授权看屏）
          </label>
          <label>
            <input
              type="checkbox"
              checked={a.include_title}
              onChange={(e) => set({ include_title: e.target.checked })}
            />{" "}
            写话时附带前台程序名和窗口标题（最多 140 字；被门禁拦住的不给）
          </label>
          <label>
            <input
              type="checkbox"
              checked={a.vision_on_significant_change}
              onChange={(e) => set({ vision_on_significant_change: e.target.checked })}
              disabled={!a.proactive_vision}
            />{" "}
            窗口/标题变化时比对画面是否显著再看
          </label>
        </div>
        <div className="grid2 params" style={{ marginTop: 10 }}>
          <label>
            最短间隔（分钟）
            <div className="small muted">两次主动看屏至少隔这么久</div>
          </label>
          <input
            type="number"
            min={1}
            max={1440}
            value={a.vision_min_interval_minutes}
            disabled={!a.proactive_vision}
            onChange={(e) => set({ vision_min_interval_minutes: Math.max(1, Number(e.target.value) || 1) })}
          />
          <label>
            每日上限
            <div className="small muted">今天主动看屏次数封顶</div>
          </label>
          <input
            type="number"
            min={1}
            max={200}
            value={a.vision_daily_cap}
            disabled={!a.proactive_vision}
            onChange={(e) => set({ vision_daily_cap: Math.max(1, Number(e.target.value) || 1) })}
          />
        </div>
        <label className="small muted" style={{ marginTop: 8, display: "block" }}>
          进程规则（每行一条：进程名，或「进程名|标题关键字」。例：code、chrome|YouTube）
        </label>
        <RulesInput
          value={a.vision_process_rules}
          disabled={!a.proactive_vision}
          onChange={(v) => set({ vision_process_rules: v })}
        />
      </section>

      <section>
        <h3>截图白名单模式</h3>
        <div className="checks">
          <label>
            <input
              type="checkbox"
              checked={a.capture_whitelist_mode}
              onChange={(e) => set({ capture_whitelist_mode: e.target.checked })}
            />{" "}
            只截白名单里的进程（锁死名单仍优先）
          </label>
        </div>
        <label className="small muted">进程名，不带 .exe，逗号或换行分隔</label>
        <ListInput
          value={a.capture_whitelist}
          disabled={!a.capture_whitelist_mode}
          onChange={(v) => set({ capture_whitelist: v })}
        />
      </section>

      <section>
        <h3>用户拦截名单</h3>
        <p className="muted small">
          进程名或标题关键字（如无痕）。预置了常见聊天应用与无痕关键字，可删可加。拒绝原因不会带上窗口标题。
        </p>
        <ListInput value={a.capture_blocklist_user} onChange={(v) => set({ capture_blocklist_user: v })} />
      </section>

      <section>
        <h3>锁死名单（只读）</h3>
        <p className="muted small">支付 / 银行 / 密码管理器。代码常量，设置无法清空。</p>
        <div className="grid2 params">
          <label>进程</label>
          <textarea rows={4} readOnly value={locked.processes.join(", ")} />
          <label>标题关键字</label>
          <textarea rows={3} readOnly value={locked.titles.join(", ")} />
        </div>
      </section>
    </div>
  );
}

/** 每行一个进程名，可用竖线追加标题关键字。 */
function RulesInput({
  value,
  disabled,
  onChange,
}: {
  value: VisionProcessRule[];
  disabled?: boolean;
  onChange: (v: VisionProcessRule[]) => void;
}) {
  const show = (rules: VisionProcessRule[]) =>
    rules.map((r) => (r.title_keyword ? `${r.process}|${r.title_keyword}` : r.process)).join("\n");
  const [text, setText] = useState(show(value));
  useEffect(() => setText(show(value)), [value]);
  const commit = () =>
    onChange(
      text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [process, ...rest] = line.split("|");
          const kw = rest.join("|").trim();
          return { process: process.trim(), title_keyword: kw || null };
        })
        .filter((r) => r.process),
    );
  return (
    <textarea
      rows={4}
      value={text}
      disabled={disabled}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
    />
  );
}
