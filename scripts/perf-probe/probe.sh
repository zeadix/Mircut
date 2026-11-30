#!/usr/bin/env bash
# M2 上限探针(Linux/macOS):当前进程 fd 上限下,ffmpeg 单滤镜图可承受的输入数。
# 用法:bash probe.sh [ffmpeg 路径]  (默认 PATH 上的 ffmpeg)
# 输出:每档输入数一行 OK/FAIL,找到最大可用档;结果用于核对导出分段渲染阈值。
set -u
FF="${1:-ffmpeg}"
DIR="$(mktemp -d)"
trap 'rm -rf "$DIR"' EXIT
"$FF" -y -v error -f lavfi -i testsrc=duration=2:size=320x240:rate=30 -c:v libx264 -preset ultrafast "$DIR/src.mp4"

echo "fd 软上限: $(ulimit -n)  硬上限: $(ulimit -n -H)"
for N in 256 512 768 1024 1536 2048; do
  ins=()
  fc=""
  cat=""
  for i in $(seq 0 $((N - 1))); do
    ins+=(-ss 1 -i "$DIR/src.mp4")
    fc+="[$i:v]trim=start=0:duration=1,setpts=PTS-STARTPTS[v$i];"
    cat+="[v$i]"
  done
  fc+="${cat}concat=n=${N}:v=1:a=0,fps=30[v]"
  if "$FF" -y -v error "${ins[@]}" -filter_complex "$fc" -map "[v]" -frames:v 1 "$DIR/out.mp4" 2>"$DIR/err"; then
    echo "N=$N OK"
  else
    echo "N=$N FAIL: $(head -c 120 "$DIR/err" | tr '\n' ' ')"
    break
  fi
done
