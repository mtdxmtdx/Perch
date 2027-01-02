import { createRoot } from "react-dom/client";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { listen } from "@tauri-apps/api/event";
import { api } from "./shared/api";
import "./styles.css";

const label = getCurrentWebviewWindow().label;
const html = document.documentElement;
html.dataset.window = label;
const dark = matchMedia("(prefers-color-scheme: dark)");
let theme = "system";
function applyTheme() {
  html.dataset.theme = theme === "system" ? (dark.matches ? "dark" : "light") : theme;
}
applyTheme();
dark.addEventListener("change", applyTheme);
if (label !== "pet" && label !== "status") {
  const sync = async () => {
    theme = await api.themeGet() || "system";
    applyTheme();
  };
  void listen("settings-changed", sync).then(sync);
}

if (label === "pet" || label === "status") {
  window.addEventListener("contextmenu", event => event.preventDefault());
} else if (label !== "bubble") {
  html.classList.add("opaque");
}
window.addEventListener("dragstart", event => {
  if (event.target instanceof HTMLImageElement) event.preventDefault();
});

// 独立加载各窗口。常驻桌宠不解析设置表单和 Markdown。
async function loadView() {
  switch (label) {
    case "bubble": return (await import("./bubble/Bubble")).Bubble;
    case "chat": return (await import("./chat/ChatWindow")).ChatWindow;
    case "status": return (await import("./status/StatusTags")).StatusTags;
    case "settings": return (await import("./settings/Settings")).Settings;
    default: return (await import("./pet/PetView")).PetView;
  }
}

const root = createRoot(document.getElementById("root")!);
void loadView().then(View => root.render(<View />));
