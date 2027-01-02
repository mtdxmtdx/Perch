// Only injected by Playwright in an isolated browser context.
const label = location.hash.slice(1);
const callbacks = new Map();
const events = new Map();
const channel = new BroadcastChannel("perch-fixture");
let next = 0;
const read = (key, fallback) => JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));
function receive({ event, payload, target }) {
  if (target && target !== label) return;
  events.forEach((name, id) => {
    if (name === event) callbacks.get(id)?.({ event, id, payload });
  });
}
function dispatch(event, payload, target) {
  receive({ event, payload, target });
  channel.postMessage({ event, payload, target });
}
channel.onmessage = (e) => receive(e.data);
const persona = (id, name) => ({
  id,
  name,
  voice: {},
  system_prompt: "",
  begin_dialogs: [],
  provider: null,
  skin: null,
});
const provider = {
  id: "local",
  kind: "openai_compatible",
  name: "本地测试",
  model: "perch-test",
  base_url: "http://localhost/v1",
  hasKey: true,
  cli_path: "",
  reasoning_effort: "",
  reasoning_style: "openai",
  supports_vision: true,
  supports_tools: false,
};
const settings = {
  activePersona: "a",
  personas: [persona("a", "栖栖"), persona("b", "青羽")],
  providers: [provider],
  roles: { chat: "local", image: "local" },
  voice: { enabled: true, hotkey: "Alt+R" },
  tts: { provider: "none" },
  agents: { status_tag: true },
  chat: { bubble_chars: 80, relationship: true },
  tools: { allowed_dirs: [] },
  image: {},
  awareness: { vision_process_rules: [], capture_whitelist: [], capture_blocklist_user: [] },
  captureLockedProcesses: [],
  captureLockedTitleKeywords: [],
  proactive: {
    daily: [],
    anniversaries: [],
    focus_apps: [],
    silent_apps: [],
    media_allowed_triggers: [],
    fullscreen_allowed_triggers: [],
  },
  timezone: null,
  skins: [{ id: "builtin:perch-bird", name: "栖栖" }],
  theme: "system",
  picturesDir: "test",
};
const messages = Array.from({ length: 50 }, (_, i) => ({
  id: i + 1,
  persona: "a",
  role: i % 2 ? "assistant" : "user",
  attachments: [],
  createdAt: 1,
  display:
    i === 49
      ? '可以，先核对提醒时间。\n\n```ts\nconst label = "晚间提醒";\n```'
      : i % 2
        ? "晚上十点会提醒你休息。"
        : "帮我梳理一下今天的提醒。",
}));
const task = {
  agent: "codex",
  agentName: "Codex",
  id: "1",
  project: "Perch",
  status: "working",
  seconds: 72,
  running: true,
  tool: "检查文件",
};
const approval = {
  id: 7,
  persona: "a",
  tool: "edit_file",
  path: "test/提醒规则.md",
  added: 1,
  removed: 1,
  diff: "@@ -1 +1 @@\n-21:00\n+22:00",
};
window.fixture = { dispatch, settings, messages, approval, task, calls: [], fail: "", write, read };
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_, id) => events.delete(id) };
window.__TAURI_INTERNALS__ = {
  metadata: { currentWindow: { label }, currentWebview: { label } },
  transformCallback(fn) {
    callbacks.set(++next, fn);
    return next;
  },
  unregisterCallback(id) {
    callbacks.delete(id);
  },
  async invoke(cmd, args = {}) {
    const cfg = read("settings", settings);
    const active = cfg.activePersona;
    if (cmd === "plugin:event|listen") {
      events.set(args.handler, args.event);
      return args.handler;
    }
    if (cmd.startsWith("plugin:event|emit")) return dispatch(args.event, args.payload, args.target?.label);
    if (cmd !== "set_frame") fixture.calls.push(cmd);
    if (cmd === fixture.fail) throw "提醒规则.md 读取失败";
    const id = args.persona ?? active;
    const draft = read("draft-" + id, { version: 0, text: "", items: [] });
    switch (cmd) {
      case "draft_get":
        return draft;
      case "draft_put": {
        if (args.draft.version !== draft.version) return [false, draft];
        const items = args.draft.items.map(({ image, ...item }) => {
          if (image) write(item.key, image);
          return item;
        });
        const result = { ...args.draft, items, version: draft.version + 1 };
        write("draft-" + id, result);
        dispatch("draft-changed", [id, result]);
        return [true, result];
      }
      case "draft_image":
        return read(args.key, null);
      case "pending_approvals":
        return [];
      case "conversation_switch":
        write("transfers", read("transfers", 0) + 1);
        break;
      case "chat_restore":
        dispatch("draft-changed", [id, { version: draft.version + 1, text: "恢复原文", items: [] }]);
        break;
      case "settings_get":
        return cfg;
      case "conversation_profile":
        return {
          activePersona: active,
          personas: cfg.personas,
          voice: cfg.voice.enabled,
          relationship: cfg.chat.relationship,
          bubbleChars: cfg.chat.bubble_chars,
          drawing: !!cfg.roles.image,
          configured: !!cfg.roles.chat,
          statusTag: cfg.agents.status_tag,
        };
      case "theme_get":
        return cfg.theme;
      case "desktop_get":
        return { screens: [["test", "测试显示器"]], scale: 1, workMode: false, hideFullscreen: true };
      case "settings_model":
        return {
          model: args.settings.providers[0]?.model,
          source: "全局主对话",
          hasAux: true,
          hasVision: true,
          voice: "默认",
        };
      case "autostart_get":
        return false;
      case "chat_history":
        return {
          live: read("live", { seq: 0, active: null, failure: null }),
          persona: active,
          personaName: cfg.personas.find((p) => p.id === active).name,
          messages: messages
            .filter((m) => m.persona === active && (!args.before || m.id < args.before))
            .slice(-args.limit),
        };
      case "persona_activate":
        write("settings", { ...cfg, activePersona: args.id });
        dispatch("settings-changed");
        break;
      case "agents_overview":
        return { agents: [], sessions: [task] };
      case "plugin:dialog|open":
        return ["C:/test/提醒规则.md"];
      case "model_setup_pending":
        return !cfg.providers.length;
      case "tool_approve":
        dispatch("tool-approval-done", args.id);
        break;
      case "provider_test":
        return "连接成功";
      case "settings_save":
        write("settings", { ...cfg, ...args.settings });
        dispatch("settings-changed");
        return null;
      case "relation_get":
        return {
          persona: args.persona,
          personaName: cfg.personas.find((p) => p.id === args.persona)?.name,
          affection: 40,
          trust: 50,
          familiarity: 60,
          mood: 70,
          note: "熟悉",
        };
      case "memory_list":
        return [];
      case "voice_status":
        return { devices: [], missing: [], runtimeSources: [] };
      case "update_status":
        return { phase: "idle" };
      default:
        return null;
    }
  },
};
