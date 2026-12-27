// The same button can represent very different operations. Never enable a
// positive decision when the proposed target is missing or ambiguous.
type Request = { method?: string; params?: Record<string, unknown> };
const field = (value: unknown) =>
  typeof value === "string" && value.trim() ? value : "";

// Project only the paths and operations from the matching file item. Diff
// content must not be retained in the approval queue or the session trace.
export function fileTargets(changes: unknown) {
  if (!Array.isArray(changes) || !changes.length) return "";
  const rows: string[] = [];
  for (const change of changes) {
    const path = field(change?.path);
    if (!path) return "";
    const kind = change?.kind;
    if (kind?.type === "add") rows.push("新增 · " + path);
    else if (kind?.type === "delete") rows.push("删除 · " + path);
    else if (kind?.type === "update") {
      const to = kind.move_path ?? kind.movePath;
      if (to != null && !field(to)) return "";
      rows.push(to ? "移动并更新 · " + path + " → " + to : "修改 · " + path);
    } else return "";
  }
  return rows.join("\n");
}

export function approvalInfo(req: Request, files = "") {
  const p = req.params ?? {};
  const file = req.method === "item/fileChange/requestApproval";
  const network = p.networkApprovalContext as
    { host?: unknown; protocol?: unknown } | undefined;
  const kind = p.kind ?? "command";
  const root = field(p.grantRoot),
    command = field(p.command),
    reason = field(p.reason);
  const host = field(network?.host),
    protocol = field(network?.protocol);
  const target = host && protocol ? protocol + " · " + host : "";
  const stdin = kind === "writeStdin";
  const supported = kind === "command" || kind === "humanCommand" || stdin;
  const label = file
    ? "请求修改文件"
    : network
      ? "请求访问网络"
      : stdin
        ? "请求向终端输入"
        : supported
          ? "请求执行命令"
          : "未识别的审批类型";
  const details = [
    field(p.cwd) && "工作目录 · " + field(p.cwd),
    network && "网络目标 · " + (target || "地址或协议缺失"),
    root && "授权目录 · " + root,
    file && files,
    command && (stdin ? "输入内容\n" : "") + command,
    reason,
    root && "此目录授权可能持续到会话结束。",
  ]
    .filter(Boolean)
    .join("\n");
  const allowed = file
    ? !!(root || files)
    : supported && (network ? !!target : !!command);
  return {
    label,
    details,
    allowed,
    accept: root ? "允许目录授权" : "允许本次",
  };
}
