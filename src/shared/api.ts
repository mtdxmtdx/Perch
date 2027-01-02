// 与 Rust 后端 commands.rs 对应的类型和调用

import { invoke } from "@tauri-apps/api/core";

export interface AntigravityStatus {
  path: string;
  verified: boolean;
  message: string;
}

export interface AntigravityModels {
  models: { value: string; name: string }[];
  efforts: { value: string; name: string }[];
  model: string;
  effort: string;
}

export interface Provider {
  kind: "openai_compatible" | "antigravity";
  cli_path: string;
  id: string;
  name: string;
  base_url: string;
  model: string;
  supports_vision: boolean;
  supports_tools: boolean;
  /** "" 不设置 / off / low / medium / high */
  reasoning_effort: string;
  /** openai / openrouter / qwen */
  reasoning_style: string;
}

export interface ProviderView extends Provider {
  hasKey: boolean;
  /** 设置了推理强度但服务不接受，已自动忽略 */
  reasoningIgnored: boolean;
}

export interface Roles {
  chat: string | null;
  vision: string | null;
  aux: string | null;
  image: string | null;
  /** 向量模型（/embeddings），配了就按相关度挑事件记忆 */
  embedding: string | null;
  /** 语音合成（/audio/speech），朗读引擎选"云端"时用 */
  tts: string | null;
}

export interface TtsParams {
  enabled: boolean;
  /** none / cloud / local */
  provider: string;
  voice: string | null;
  speed: number;
  volume: number;
  read_replies: boolean;
  reply_chars: number;
  read_reports: boolean;
  mute_when_quiet: boolean;
  local_url: string;
  local_ref_audio: string | null;
  local_ref_text: string | null;
  local_ref_lang: string;
  local_text_lang: string;
  speak_language: string | null;
  local_autostart: boolean;
  local_start_script: string | null;
  local_lora: string | null;
  local_speaker: string | null;
  split_sentences: boolean;
}

export interface DialogPair {
  user: string;
  assistant: string;
}

export interface Persona {
  id: string;
  name: string;
  system_prompt: string;
  begin_dialogs: DialogPair[];
  provider: string | null;
  temperature: number | null;
  skin: string | null;
  voice: PersonaVoice;
}

/** 人格自己的声音：填了的覆盖「语音」页的设置，没填（null）的跟随 */
export interface PersonaVoice {
  voice: string | null;
  local_lora: string | null;
  local_speaker: string | null;
  local_ref_audio: string | null;
  local_ref_text: string | null;
  local_ref_lang: string | null;
  /** null 跟随；"" 不翻译 */
  speak_language: string | null;
}

export const EMPTY_VOICE: PersonaVoice = {
  voice: null,
  local_lora: null,
  local_speaker: null,
  local_ref_audio: null,
  local_ref_text: null,
  local_ref_lang: null,
  speak_language: null,
};

export interface ChatParams {
  context_tokens: number;
  memory_extract_every: number;
  memory_limit: number;
  memory_limit_retrieval: number;
  memory_top_k: number;
  file_chars: number;
  bubble_chars: number;
  /** 关系数值（好感、信任、熟悉、心情） */
  relationship: boolean;
}

export interface RelationValues {
  affection: number;
  trust: number;
  familiarity: number;
  mood: number;
}

export interface RelationView extends RelationValues {
  persona: string;
  personaName: string;
  /** 给模型看的文字描述 */
  note: string;
}

export interface ToolParams {
  enabled: boolean;
  allowed_dirs: string[];
  max_calls: number;
}

export interface ImageParams {
  daily_limit: number;
  size: string;
}

export interface VoiceParams {
  enabled: boolean;
  hotkey: string;
  auto_send: boolean;
  device: string | null;
  model_dir: string | null;
  runtime_dir: string | null;
}

export interface VoiceStatus {
  runtimeReady: boolean;
  runtimeDir: string | null;
  runtimeLoadedFrom: string | null;
  runtimeDownloadDir: string;
  runtimeSources: { label: string; url: string }[];
  modelReady: boolean;
  missing: string[];
  downloading: boolean;
  downloadDir: string;
  devices: string[];
  hotkeyError: string | null;
}

export interface DownloadProgress {
  file: string;
  downloaded: number;
  total: number;
  source: string;
}

export type VoiceEvent =
  | { state: "recording"; persona: string }
  | { state: "level"; level: number }
  | { state: "partial"; text: string }
  | { state: "recognizing" }
  | { state: "idle" }
  | { state: "result" }
  | { state: "sent"; persona: string; text: string }
  | { state: "error"; error: string };

export interface AgentsParams {
  port: number;
  claude_code: boolean;
  codex: boolean;
  dsh: boolean;
  summarize: boolean;
  notify: boolean;
  min_report_seconds: number;
  status_tag: boolean;
}

export interface DailyReminder {
  /** "HH:MM" */
  at: string;
  label: string;
}

export interface ProactiveParams {
  enabled: boolean;
  use_model: boolean;
  quiet_start: string | null;
  quiet_end: string | null;
  min_interval_minutes: number;
  no_chat_minutes: number | null;
  sedentary_minutes: number | null;
  bedtime: string | null;
  daily: DailyReminder[];
  agent_follow_up: boolean;
  desktop_modes: boolean;
  focus_apps: string[];
  silent_apps: string[];
  /** 看视频时仍提醒的重要触发器 id */
  media_allowed_triggers: string[];
  /** 全屏时仍提醒（系统通知）的重要触发器 id */
  fullscreen_allowed_triggers: string[];
  watching_idle_secs: number;
  watching_hold_secs: number;
  encourage_minutes: number | null;
  welcome_back_minutes: number | null;
  holidays: boolean;
  /** "MM-DD" */
  birthday: string | null;
  anniversaries: { date: string; label: string }[];
}

export type AgentId = "claude-code" | "codex" | "dsh";

/** 首次启动的接入询问里的一项 */
export interface OfferItem {
  agent: AgentId;
  name: string;
  ready: boolean;
  hint: string | null;
}

export interface OnboardResult {
  agent: AgentId;
  name: string;
  error: string | null;
}
export type HookState = "missing" | "ok" | "outdated";
export type SessionStatus = "idle" | "thinking" | "working" | "attention" | "done" | "error";

export interface AgentStatus {
  agent: AgentId;
  name: string;
  detected: boolean;
  enabled: boolean;
  state: HookState;
  note: string | null;
}

export interface SessionView {
  agent: AgentId;
  agentName: string;
  id: string;
  project: string;
  cwd: string;
  status: SessionStatus;
  tool: string | null;
  seconds: number;
  running: boolean;
}

export interface AgentsOverview {
  port: number | null;
  agents: AgentStatus[];
  sessions: SessionView[];
}

export interface SkinEntry {
  id: string;
  name: string;
}


export interface VisionProcessRule {
  process: string;
  title_keyword?: string | null;
}

export interface AwarenessParams {
  vision_tool: boolean;
  vision_authorized: boolean;
  see_screen_long_side: number;
  capture_whitelist_mode: boolean;
  capture_whitelist: string[];
  capture_blocklist_user: string[];
  include_title: boolean;
  proactive_vision: boolean;
  vision_min_interval_minutes: number;
  vision_daily_cap: number;
  vision_process_rules: VisionProcessRule[];
  vision_on_significant_change: boolean;
}

export interface Desktop {
  workMode: boolean;
  hideFullscreen: boolean;
  fullscreenSwitch: boolean;
  screen: string | null;
  scale: number;
  skin: string | null;
  screens: [string, string][];
}

export interface ConversationProfile {
  activePersona: string;
  personas: Pick<Persona, "id" | "name">[];
  voice: boolean;
  relationship: boolean;
  bubbleChars: number;
  drawing: boolean;
  configured: boolean;
  statusTag: boolean;
}

export interface ModelChoice {
  model: string | null;
  source: string;
  hasAux: boolean;
  hasVision: boolean;
  voice: string;
}

export interface SettingsView {
  revision: string;
  theme: string;
  providers: ProviderView[];
  roles: Roles;
  personas: Persona[];
  activePersona: string;
  chat: ChatParams;
  tools: ToolParams;
  image: ImageParams;
  voice: VoiceParams;
  agents: AgentsParams;
  proactive: ProactiveParams;
  awareness: AwarenessParams;
  /** 时区名；null 跟随系统 */
  timezone: string | null;
  captureLockedProcesses: string[];
  captureLockedTitleKeywords: string[];
  tts: TtsParams;
  skins: SkinEntry[];
  picturesDir: string;
}

/** 保存设置（和试听）时发给后端的内容 */
/** 下载和安装在后台进行到哪一步 */
export interface UpdateStatus {
  phase: "idle" | "downloading" | "installing" | "ready" | "error";
  version: string;
  done: number;
  total: number;
  error: string | null;
}

export interface UpdateCheck {
  current: string;
  newer: boolean;
  release: { version: string; notes: string; page: string; size: number };
}

/** 本地 TTS 服务里预置的角色声音 */
export interface LocalVoice {
  lora: string;
  speaker: string | null;
}

export interface SettingsIn {
  theme: string;
  providers: Provider[];
  roles: Roles;
  personas: Persona[];
  activePersona: string;
  chat: ChatParams;
  tools: ToolParams;
  image: ImageParams;
  voice: VoiceParams;
  agents: AgentsParams;
  proactive: ProactiveParams;
  awareness: AwarenessParams;
  timezone: string | null;
  tts: TtsParams;
}

export interface AttachmentMeta {
  /** tool：本轮的工具操作记录（name 是标题，note 是状态，desc 是详情） */
  kind: "image" | "file" | "tool";
  name: string;
  file: string | null;
  desc: string | null;
  note: string | null;
}

export interface Message {
  id: number;
  persona: string;
  role: "user" | "assistant";
  display: string;
  attachments: AttachmentMeta[];
  createdAt: number;
}

export interface Memory {
  id: number;
  kind: "core" | "event";
  content: string;
  createdAt: number;
  updatedAt: number;
}

export interface DraftItem {
  key: string;
  label: string;
  path?: string | null;
  image?: string;
}

export interface Draft {
  version: number;
  text: string;
  items: DraftItem[];
}

export interface ChatRequest {
  id: number;
  persona: string;
  name: string;
  userId: number | null;
  text: string;
  tools: ToolLine[];
}

export interface ChatSnapshot {
  seq: number;
  active: ChatRequest | null;
  failure: { userId: number | null; error: string } | null;
}

export type ChatEvent = { seq: number; requestId: number | null } & (
  | { type: "begin"; persona: string; name: string }
  | { type: "finish"; persona: string; error: string | null }
  | { type: "user"; persona: string; message: Message }
  | { type: "start"; persona: string }
  | { type: "delta"; persona: string; text: string }
  | { type: "done"; persona: string; message: Message }
  | { type: "added"; persona: string; message: Message }
  | { type: "tool"; persona: string; id: string; title: string; status: ToolStatus; detail: string | null }
);

export type ToolStatus = "running" | "ok" | "error" | "denied";

export interface ToolLine {
  id: string;
  title: string;
  status: ToolStatus;
  detail: string | null;
}

export interface ApprovalRequest {
  persona: string;
  requestId: number;
  id: number;
  tool: "write_file" | "edit_file";
  path: string;
  diff: string;
  truncated: boolean;
  added: number;
  removed: number;
  created: boolean;
}

export const api = {
  settingsGet: () => invoke<SettingsView>("settings_get"),
  settingsSave: (settings: SettingsIn, expected: string) => invoke<string | null>("settings_save", { settings, expected }),
  settingsModel: (settings: SettingsIn, persona: string) => invoke<ModelChoice>("settings_model", { settings, persona }),
  conversationProfile: () => invoke<ConversationProfile>("conversation_profile"),
  themeGet: () => invoke<string>("theme_get"),
  desktopGet: () => invoke<Desktop>("desktop_get"),
  desktopAction: (action: string) => invoke<void>("desktop_action", { action }),
  hotkeyRetry: () => invoke<void>("hotkey_retry"),
  providerSetKey: (id: string, key: string) => invoke<void>("provider_set_key", { id, key }),
  antigravityStatus: (provider: Provider) => invoke<AntigravityStatus>("antigravity_status", { provider }),
  antigravityModels: (provider: Provider) => invoke<AntigravityModels>("antigravity_models", { provider }),
  antigravityClear: () => invoke<void>("antigravity_clear"),
  providerTest: (provider: Provider, key?: string, imageOnly?: boolean, embeddingOnly?: boolean) =>
    invoke<string>("provider_test", { provider, key, imageOnly, embeddingOnly }),
  personaActivate: (id: string) => invoke<void>("persona_activate", { id }),
  chatHistory: (before?: number, limit?: number) =>
    invoke<{ persona: string; personaName: string; messages: Message[]; live: ChatSnapshot }>("chat_history", { before, limit }),
  draftGet: (persona: string) => invoke<Draft>("draft_get", { persona }),
  draftPut: (persona: string, draft: Draft) => invoke<[boolean, Draft]>("draft_put", { persona, draft }),
  draftImage: (persona: string, key: string) => invoke<string | null>("draft_image", { persona, key }),
  conversationSwitch: (persona: string, version: number) => invoke<void>("conversation_switch", { persona, version }),
  chatSend: (persona: string, version: number) => invoke<void>("chat_send", { persona, version }),
  chatCancel: (persona: string, requestId: number) => invoke<void>("chat_cancel", { persona, requestId }),
  chatRestore: (persona: string, userId: number) => invoke<void>("chat_restore", { persona, userId }),
  approvalDiff: (id: number) => invoke<string>("approval_diff", { id }),
  pendingApprovals: () => invoke<ApprovalRequest[]>("pending_approvals"),
  toolApprove: (id: number, decision: "allow" | "allowTurn" | "deny") => invoke<void>("tool_approve", { id, decision }),
  chatClear: (persona: string) => invoke<void>("chat_clear", { persona }),
  attachmentImage: (file: string) => invoke<ArrayBuffer>("attachment_image", { file }),
  memoryList: () => invoke<Memory[]>("memory_list"),
  memorySave: (id: number | null, kind: string, content: string) => invoke<void>("memory_save", { id, kind, content }),
  memoryDelete: (id: number) => invoke<void>("memory_delete", { id }),
  updateCheck: () => invoke<UpdateCheck>("update_check"),
  updateStart: () => invoke<void>("update_start"),
  updateStatus: () => invoke<UpdateStatus>("update_status"),
  ttsLocalVoices: (url: string) => invoke<LocalVoice[]>("tts_local_voices", { url }),
  /** 用还没保存的设置试听一句；给了人格就用这个人格的声音 */
  ttsTest: (settings: SettingsIn, text: string, persona?: string) =>
    invoke<void>("tts_test", { settings, text, persona: persona ?? null }),
  skinImport: (path: string, apply = false) => invoke<SkinEntry>("skin_import", { path, apply }),
  modelSetupPending: () => invoke<boolean>("model_setup_pending"),
  modelSetupDismiss: () => invoke<void>("model_setup_dismiss"),
  modelSetupSave: (provider: Provider, key: string) => invoke<string>("model_setup_save", { provider, key }),
  openLink: (url: string) => invoke<void>("open_link", { url }),
  relationGet: (persona: string) => invoke<RelationView>("relation_get", { persona }),
  relationSet: (persona: string, v: RelationValues, reset = false) => invoke<void>("relation_set", { persona, ...v, reset }),
  bubbleOpen: (mode: "input" | "speak") => invoke<void>("bubble_open", { mode }),
  bubbleClose: () => invoke<void>("bubble_close"),
  bubbleResize: (width: number, height: number) => invoke<void>("bubble_resize", { width, height }),
  statusResize: (width: number, height: number) => invoke<void>("status_resize", { width, height }),
  autostartGet: () => invoke<boolean>("autostart_get"),
  autostartSet: (enabled: boolean) => invoke<void>("autostart_set", { enabled }),
  openChat: () => invoke<void>("open_chat"),
  voiceStatus: () => invoke<VoiceStatus>("voice_status"),
  agentsOverview: () => invoke<AgentsOverview>("agents_overview"),
  agentsSet: (agent: AgentId, enabled: boolean) => invoke<void>("agents_set", { agent, enabled }),
  agentsRepair: () => invoke<void>("agents_repair"),
  agentsOffer: () => invoke<OfferItem[] | null>("agents_offer"),
  agentsOnboard: (agents: AgentId[]) => invoke<OnboardResult[]>("agents_onboard", { agents }),
  voiceDownload: () => invoke<void>("voice_download"),
  voiceDownloadCancel: () => invoke<void>("voice_download_cancel"),
  voiceStart: () => invoke<void>("voice_start"),
  voiceStop: (send?: boolean) => invoke<string>("voice_stop", { send }),
  voiceCancel: () => invoke<void>("voice_cancel"),
  openSettings: (tab?: string) => invoke<void>("open_settings", { tab }),
};

export function errorText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}
