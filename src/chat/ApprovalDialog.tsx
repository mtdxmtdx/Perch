import "../shared/conversation.css";
import { Icon } from "../shared/Icon";
import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorText, type ApprovalRequest, type ChatRequest } from "../shared/api";

function DiffView({ diff }: { diff: string }) {
  return (
    <pre className="diff">
      {diff.split("\n").map((raw, i) => {
        // CRLF 文件的 diff 行末带 \r，显示时去掉，否则会多出空行
        const line = raw.replace(/\r$/, "");
        const cls =
          line.startsWith("+++") || line.startsWith("---")
            ? "file"
            : line.startsWith("@@")
              ? "hunk"
              : line.startsWith("+")
                ? "add"
                : line.startsWith("-")
                  ? "del"
                  : "";
        return (
          <div key={i} className={cls}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

/**
 * 模型要写入或修改文件时的确认框；排队处理，任意窗口回答后所有窗口同步关闭。
 * inline：嵌在气泡里显示（不是全屏遮罩）。
 */
export function ApprovalDialog({
  inline = false,
  onPendingChange,
  onExpand,
  owner,
}: {
  inline?: boolean;
  onPendingChange?: (pending: boolean) => void;
  onExpand?: () => void;
  owner?: ChatRequest | null;
}) {
  const [full, setFull] = useState<{ id: number; diff: string }>();
  const [answering, setAnswering] = useState(false);
  const [error, setError] = useState("");
  const [queue, setQueue] = useState<ApprovalRequest[]>([]);

  useEffect(() => {
    onPendingChange?.(queue.length > 0);
  }, [queue.length, onPendingChange]);

  useEffect(() => {
    let lastResolved = -1;
    const enqueue = (request: ApprovalRequest) => {
      setQueue((queue) =>
        request.id <= lastResolved || queue.some((r) => r.id === request.id) ? queue : [...queue, request],
      );
    };
    const subs = Promise.all([
      listen<ApprovalRequest>("tool-approval", (e) => enqueue(e.payload)),
      listen<number>("tool-approval-done", (e) => {
        lastResolved = Math.max(lastResolved, e.payload);
        setQueue((queue) => queue.filter((r) => r.id !== e.payload));
        setAnswering(false);
        setFull(undefined);
        setError("");
      }),
    ]);
    void subs.then(() => api.pendingApprovals()).then((requests) => requests.forEach(enqueue));
    return () => void subs.then((fns) => fns.forEach((fn) => fn()));
  }, []);

  const req = queue[0];
  useEffect(() => {
    let current = true;
    if (!inline && req?.truncated) {
      void api.approvalDiff(req.id).then(
        (diff) => {
          if (current) setFull({ id: req.id, diff });
        },
        (reason) => {
          if (current) setError(errorText(reason));
        },
      );
    }
    return () => {
      current = false;
    };
  }, [req, inline]);
  if (!req) return null;
  const answer = async (decision: "allow" | "allowTurn" | "deny") => {
    setAnswering(true);
    try {
      await api.toolApprove(req.id, decision);
    } catch (reason) {
      setAnswering(false);
      setError(errorText(reason));
    }
  };
  const loadingDiff = !inline && req.truncated && full?.id !== req.id;
  const ownerName = owner && owner.id === req.requestId && owner.persona === req.persona ? owner.name : req.persona;
  const verb = req.created ? "新建文件" : req.tool === "write_file" ? "覆盖文件" : "修改文件";

  return (
    <div className={inline ? "approval-inline" : "approval-backdrop"}>
      <div className="approval" role="dialog" aria-label="文件修改确认" aria-modal={!inline}>
        <header>
          <strong>
            <Icon name="warning" size={14} /> {ownerName} · {verb}
          </strong>
          <span className="stats">
            <span className="add">+{req.added}</span> <span className="del">-{req.removed}</span>
          </span>
        </header>
        <div className="path" title={req.path}>
          {req.path}
        </div>
        {inline ? (
          <button onClick={onExpand}>展开核对完整差异</button>
        ) : (
          <DiffView diff={full?.id === req.id ? full.diff : req.diff} />
        )}
        {error && (
          <div role="alert" className="error">
            {error}
          </div>
        )}
        <footer>
          <span className="muted small">
            {queue.length > 1
              ? `还有 ${queue.length - 1} 个待确认`
              : inline
                ? "5 分钟不确认自动拒绝"
                : "5 分钟内不确认会自动拒绝"}
          </span>
          <button disabled={answering} className="danger" onClick={() => answer("deny")}>
            拒绝
          </button>
          <button
            disabled={answering || loadingDiff}
            onClick={() => answer("allowTurn")}
            title="这一轮里后续的写入和修改不再询问"
          >
            本轮允许
          </button>
          <button disabled={answering || loadingDiff} className="primary" onClick={() => answer("allow")}>
            仅本次允许
          </button>
        </footer>
      </div>
    </div>
  );
}
