// 附件的收集：拖入的文件、对话框选择的文件、粘贴的图片

import { open } from "@tauri-apps/plugin-dialog";
import type { DraftItem } from "./api";

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;

export function fromPaths(paths: string[]): DraftItem[] {
  return paths.map((path) => ({ key: crypto.randomUUID(), label: baseName(path), path }));
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

/** 从粘贴事件里取出图片 */
export async function fromPaste(e: React.ClipboardEvent): Promise<DraftItem[]> {
  const out: DraftItem[] = [];
  // 剪贴板对象只在 paste 回调内可读，先取得全部文件再异步读取。
  const files = Array.from(e.clipboardData.files).filter(file => file.type.startsWith("image/"));
  for (const file of files) {
    if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} 超过 20 MB`);
    const url = await readAsDataUrl(file);
    const name = file.name && file.name !== "image.png" ? file.name : `粘贴的图片.${file.type.split("/")[1] || "png"}`;
    out.push({ key: crypto.randomUUID(), label: name, image: url });
  }
  return out;
}

export async function pickFiles(): Promise<DraftItem[]> {
  const picked = await open({
    multiple: true,
    filters: [
      { name: "支持的文件", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "txt", "md", "json", "csv", "pdf", "docx", "log", "py", "js", "ts", "rs"] },
      { name: "所有文件", extensions: ["*"] },
    ],
  });
  if (!picked) return [];
  return fromPaths(Array.isArray(picked) ? picked : [picked]);
}
