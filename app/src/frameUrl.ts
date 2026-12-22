/// 帧文件 -> veditor:// 协议 URL(WebView 二进制直载,零 IPC 负载)。
export function frameUrl(path: string): string {
  if (import.meta.env.VITE_MOCK_TAURI === "1" && path.startsWith("data:image/"))
    return path;
  return `veditor://preview/${encodeURIComponent(path)}`;
}
