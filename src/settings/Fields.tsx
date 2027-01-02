import { useEffect, useState } from "react";
import type { SettingsIn } from "../shared/api";

export type TabProps = { draft: SettingsIn; update: (fn: (draft: SettingsIn) => SettingsIn) => void };
export const newId = () => crypto.randomUUID().slice(0, 8);

function parseList(text: string) {
  return text
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function ListInput({
  value,
  disabled,
  onChange,
}: {
  value: string[];
  disabled?: boolean;
  onChange: (v: string[]) => void;
}) {
  const [text, setText] = useState(value.join(", "));
  useEffect(() => {
    // 编辑时保留换行和末尾分隔符。只有撤销或外部修改了内容时才替换文本。
    setText((current) => {
      const items = parseList(current);
      const unchanged = items.length === value.length && items.every((item, index) => item === value[index]);
      return unchanged ? current : value.join(", ");
    });
  }, [value]);
  return (
    <textarea
      rows={3}
      value={text}
      disabled={disabled}
      onChange={(event) => {
        const next = event.target.value;
        setText(next);
        onChange(parseList(next));
      }}
      onBlur={() => setText(value.join(", "))}
    />
  );
}
