#!/usr/bin/env bash
set -euo pipefail

# InstaBox 云端一键拉起与守护管理脚本（纯 LF 换行）

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# 先记录外部环境变量传入的值，确保命令行优先级高于 instabox.env
_EXT_CHAOXING_DATA_DIR="${CHAOXING_DATA_DIR-}"
_EXT_PUBLIC_BASE_URL="${PUBLIC_BASE_URL-}"
_EXT_DASHBOARD_HOST="${DASHBOARD_HOST-}"
_EXT_DASHBOARD_PORT="${DASHBOARD_PORT-}"
_EXT_DASHBOARD_ACCESS_TOKEN="${DASHBOARD_ACCESS_TOKEN-}"

CHAOXING_DATA_DIR="${_EXT_CHAOXING_DATA_DIR:-$REPO_DIR/data}"
CONFIG_DIR="$CHAOXING_DATA_DIR/configs"
ENV_FILE="$CHAOXING_DATA_DIR/instabox.env"
TOKEN_FILE="$CHAOXING_DATA_DIR/dashboard-token.txt"
PID_FILE="$CHAOXING_DATA_DIR/instabox.pid"
LOG_FILE="$CHAOXING_DATA_DIR/instabox.log"
STORAGE_FILE="$CONFIG_DIR/storage.json"
BUNDLE_ENTRY="$REPO_DIR/dist/main.cjs"

mkdir -p "$CHAOXING_DATA_DIR" "$CONFIG_DIR"

load_env_file() {
  if [[ ! -f "$ENV_FILE" ]]; then
    return 0
  fi

  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    # 跳过空行与注释
    if [[ -z "${line//[[:space:]]/}" ]] || [[ "$line" =~ ^[[:space:]]*# ]]; then
      continue
    fi
    if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      key="${BASH_REMATCH[2]}"
      val="${BASH_REMATCH[3]}"
      # 去掉首尾成对引号
      if [[ "$val" =~ ^\"(.*)\"$ ]]; then
        val="${BASH_REMATCH[1]}"
      elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
        val="${BASH_REMATCH[1]}"
      fi
      # 仅当当前环境未设置该变量时才填充
      if [[ -z "${!key-}" ]]; then
        export "$key=$val"
      fi
    fi
  done < "$ENV_FILE"
}

setup_env() {
  load_env_file

  if [[ -n "$_EXT_PUBLIC_BASE_URL" ]]; then
    PUBLIC_BASE_URL="$_EXT_PUBLIC_BASE_URL"
  fi
  if [[ -n "$_EXT_DASHBOARD_HOST" ]]; then
    DASHBOARD_HOST="$_EXT_DASHBOARD_HOST"
  fi
  if [[ -n "$_EXT_DASHBOARD_PORT" ]]; then
    DASHBOARD_PORT="$_EXT_DASHBOARD_PORT"
  fi
  if [[ -n "$_EXT_DASHBOARD_ACCESS_TOKEN" ]]; then
    DASHBOARD_ACCESS_TOKEN="$_EXT_DASHBOARD_ACCESS_TOKEN"
  fi

  export TZ="${TZ:-Asia/Shanghai}"
  export CHAOXING_DATA_DIR
  export CHAOXING_HEADLESS=1
  export DASHBOARD_CLOUD_MODE=1
  export DASHBOARD_HOST="${DASHBOARD_HOST:-0.0.0.0}"
  export DASHBOARD_PORT="${DASHBOARD_PORT:-5058}"
  export HELPER_SKIP_TUNNEL=1

  if [[ -n "${PUBLIC_BASE_URL-}" ]]; then
    PUBLIC_BASE_URL="${PUBLIC_BASE_URL%/}"
    export PUBLIC_BASE_URL
  fi
}

check_node() {
  if ! command -v node >/dev/null 2>&1; then
    echo "[ERROR] 未检测到 Node.js，请先安装 Node.js >= 20。" >&2
    exit 1
  fi

  local major
  major="$(node -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)"
  if [[ "$major" -lt 20 ]]; then
    echo "[ERROR] 当前 Node.js 版本为 $(node -v)，要求 >= 20.0.0。" >&2
    exit 1
  fi
}

ensure_token() {
  if [[ -n "${DASHBOARD_ACCESS_TOKEN-}" ]]; then
    export DASHBOARD_ACCESS_TOKEN
    return 0
  fi

  if [[ -f "$TOKEN_FILE" ]]; then
    local saved
    saved="$(tr -d '[:space:]' < "$TOKEN_FILE")"
    if [[ -n "$saved" ]]; then
      DASHBOARD_ACCESS_TOKEN="$saved"
      export DASHBOARD_ACCESS_TOKEN
      return 0
    fi
  fi

  check_node
  local generated
  generated="$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
  (
    umask 077
    printf '%s\n' "$generated" > "$TOKEN_FILE"
  )
  chmod 600 "$TOKEN_FILE"
  DASHBOARD_ACCESS_TOKEN="$generated"
  export DASHBOARD_ACCESS_TOKEN
  echo "[INFO] 已生成新的 32 字节访问令牌并写入: $TOKEN_FILE (600)"
}

ensure_bundle() {
  if [[ -f "$BUNDLE_ENTRY" ]]; then
    return 0
  fi

  echo "[INFO] 未检测到 $BUNDLE_ENTRY，尝试自动打包..."
  if [[ -d "$REPO_DIR/node_modules" ]]; then
    if command -v pnpm >/dev/null 2>&1; then
      (cd "$REPO_DIR" && pnpm bundle)
    elif command -v npm >/dev/null 2>&1; then
      (cd "$REPO_DIR" && npm run bundle)
    else
      echo "[ERROR] 未找到 pnpm 或 npm，无法自动打包。请先在项目目录执行 pnpm install && pnpm bundle。" >&2
      exit 1
    fi
  else
    echo "[ERROR] 缺少 $BUNDLE_ENTRY 且未安装依赖。请先执行:" >&2
    echo "  cd \"$REPO_DIR\" && pnpm install && pnpm bundle" >&2
    exit 1
  fi

  if [[ ! -f "$BUNDLE_ENTRY" ]]; then
    echo "[ERROR] 自动打包后仍未生成 $BUNDLE_ENTRY，请检查构建日志。" >&2
    exit 1
  fi
}

warn_if_no_storage() {
  if [[ ! -f "$STORAGE_FILE" ]]; then
    echo ""
    echo "[WARN] 未检测到账号配置文件: $STORAGE_FILE"
    echo "       首次使用请任选以下方式之一完成登录："
    echo "       1) 启动后直接在手机 PWA「设置 -> 超星账号登录」页面完成登录（推荐，零终端操作）"
    echo "       2) 前台交互登录一次：bash scripts/instabox-start.sh fg（登录成功后按 Ctrl+C 再用 start 后台启动）"
    echo "       3) 上传本地已登录的 storage.json 到：$STORAGE_FILE"
    echo ""
  fi
}

rotate_log_if_needed() {
  local max_bytes="${INSTABOX_LOG_MAX_BYTES:-5242880}"
  if [[ -f "$LOG_FILE" ]]; then
    local size=0
    size="$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)"
    if [[ "$size" =~ ^[0-9]+$ ]] && [[ "$size" -ge "$max_bytes" ]]; then
      mv -f "$LOG_FILE" "${LOG_FILE}.1"
      echo "[INFO] 检测到日志文件超过 $((max_bytes / 1024 / 1024))MB，已自动轮转归档为: ${LOG_FILE}.1"
    fi
  fi
}

get_pid() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(tr -d '[:space:]' < "$PID_FILE")"
    if [[ "$pid" =~ ^[0-9]+$ ]]; then
      printf '%s' "$pid"
      return 0
    fi
  fi
  return 1
}

is_running() {
  local pid
  if pid="$(get_pid)" && kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  return 1
}

print_urls() {
  local base_url="${PUBLIC_BASE_URL:-http://127.0.0.1:${DASHBOARD_PORT}}"
  local token="${DASHBOARD_ACCESS_TOKEN}"

  echo "============================================================"
  echo "  超星自动签到云端控制台 · 快捷链接"
  echo "============================================================"
  echo "1) iPhone Safari PWA 入口链接："
  echo "   ${base_url}/?token=${token}"
  echo ""
  echo "2) iPhone 快捷指令唤醒链接（拉起并高频扫描 45 分钟）："
  echo "   ${base_url}/api/keepalive?token=${token}&duration=45&scan=1"
  echo ""
  echo "3) 健康探活链接："
  echo "   ${base_url}/api/health?token=${token}"
  echo ""
  echo "安全提示：在 InstaBox 暴露 ${DASHBOARD_PORT} 端口时建议使用 --private 私有端口，与 Token 叠加双层防护。"
  if [[ -z "${PUBLIC_BASE_URL-}" ]]; then
    echo "配置提示：当前未设置 PUBLIC_BASE_URL，已临时显示本地地址。"
    echo "          请写入 $ENV_FILE，例如："
    echo "          echo 'PUBLIC_BASE_URL=https://你的instabox域名' > \"$ENV_FILE\""
  fi
  echo "============================================================"
}

cmd_start() {
  setup_env
  check_node
  ensure_token

  if is_running; then
    local pid
    pid="$(get_pid)"
    echo "[INFO] 服务已在运行中 (PID: $pid, 端口: ${DASHBOARD_HOST}:${DASHBOARD_PORT})。"
    print_urls
    return 0
  fi

  rm -f "$PID_FILE"
  ensure_bundle
  warn_if_no_storage
  rotate_log_if_needed

  echo "[INFO] 正在后台启动超星云端服务 (端口: ${DASHBOARD_HOST}:${DASHBOARD_PORT})..."
  (
    cd "$REPO_DIR"
    nohup node "$BUNDLE_ENTRY" >> "$LOG_FILE" 2>&1 </dev/null &
    printf '%s\n' "$!" > "$PID_FILE"
  )

  sleep 2

  if ! is_running; then
    echo "[ERROR] 服务启动后在 2 秒内异常退出，最近日志如下：" >&2
    rm -f "$PID_FILE"
    if [[ -f "$LOG_FILE" ]]; then
      tail -n 30 "$LOG_FILE" >&2 || true
    fi
    exit 1
  fi

  local pid
  pid="$(get_pid)"
  echo "[OK] 服务已启动 (PID: $pid)"
  echo "[INFO] 数据目录: $CHAOXING_DATA_DIR"
  echo "[INFO] 日志文件: $LOG_FILE"
  if [[ "${INSTABOX_QUIET_URLS:-0}" != "1" ]]; then
    print_urls
  fi
}

cmd_fg() {
  setup_env
  check_node
  ensure_token

  if is_running; then
    local pid
    pid="$(get_pid)"
    echo "[ERROR] 后台服务正在运行 (PID: $pid)，请先执行 bash scripts/instabox-start.sh stop。" >&2
    exit 1
  fi

  ensure_bundle
  print_urls
  echo "[INFO] 正在前台启动（按 Ctrl+C 停止）..."
  cd "$REPO_DIR"
  exec node "$BUNDLE_ENTRY"
}

cmd_stop() {
  setup_env

  if ! is_running; then
    rm -f "$PID_FILE"
    echo "[INFO] 服务当前未运行。"
    return 0
  fi

  local pid
  pid="$(get_pid)"
  echo "[INFO] 正在优雅停止服务 (PID: $pid)..."
  kill -TERM "$pid" 2>/dev/null || true

  local i
  for ((i = 0; i < 20; i++)); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$PID_FILE"
      echo "[OK] 服务已停止。"
      return 0
    fi
    sleep 0.5
  done

  echo "[WARN] 进程 10 秒内未退出，发送 SIGKILL 强制结束 (PID: $pid)..."
  kill -KILL "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  echo "[OK] 服务已强制停止。"
}

cmd_restart() {
  cmd_stop
  cmd_start
}

cmd_update() {
  setup_env
  check_node

  echo "[UPDATE] $(date '+%F %T') 开始拉取最新代码（仅快进合并，绝不触碰 data/ 与账号配置）..."
  cd "$REPO_DIR"
  if ! git pull --ff-only origin main; then
    echo "[ERROR] git pull --ff-only 失败（可能存在本地改动或网络异常），已安全中止，未重启服务。" >&2
    exit 1
  fi

  echo "[UPDATE] 正在同步依赖并重新打包..."
  if command -v pnpm >/dev/null 2>&1; then
    pnpm install --frozen-lockfile || pnpm install
    pnpm bundle
  elif command -v npm >/dev/null 2>&1; then
    npm run bundle
  else
    echo "[ERROR] 未找到 pnpm 或 npm，无法重新打包。" >&2
    exit 1
  fi

  echo "[UPDATE] 打包完成，正在平滑重启服务..."
  INSTABOX_QUIET_URLS=1 cmd_restart
  echo "[UPDATE] $(date '+%F %T') 云端一键更新并重启完成。"
}

cmd_status() {
  setup_env
  ensure_token

  echo "数据目录 : $CHAOXING_DATA_DIR"
  echo "监听地址 : ${DASHBOARD_HOST}:${DASHBOARD_PORT}"
  echo "账号文件 : $( [[ -f "$STORAGE_FILE" ]] && echo "已存在 ($STORAGE_FILE)" || echo "未配置 ($STORAGE_FILE)" )"
  echo "日志文件 : $LOG_FILE"

  if is_running; then
    local pid
    pid="$(get_pid)"
    echo "运行状态 : RUNNING (PID: $pid)"

    local health_url="http://127.0.0.1:${DASHBOARD_PORT}/api/health"
    local health_resp=""
    if command -v curl >/dev/null 2>&1; then
      health_resp="$(printf 'header = "X-Dashboard-Token: %s"\n' "$DASHBOARD_ACCESS_TOKEN" | curl -fsS --max-time 2 -K - "$health_url" 2>/dev/null || true)"
    elif command -v node >/dev/null 2>&1; then
      health_resp="$(node -e "fetch(process.argv[1],{headers:{'X-Dashboard-Token':process.env.DASHBOARD_ACCESS_TOKEN||''},signal:AbortSignal.timeout(2000)}).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>{})" "$health_url" 2>/dev/null || true)"
    fi

    if [[ -n "$health_resp" ]]; then
      echo "健康探活 : $health_resp"
    else
      echo "健康探活 : 暂未响应（服务可能正在初始化或端口未就绪）"
    fi
  else
    echo "运行状态 : STOPPED"
    rm -f "$PID_FILE"
  fi

  if [[ -f "$LOG_FILE" ]]; then
    echo "--- 最近 5 行日志 ---"
    tail -n 5 "$LOG_FILE" || true
  fi
}

cmd_logs() {
  setup_env
  if [[ ! -f "$LOG_FILE" ]]; then
    touch "$LOG_FILE"
  fi
  echo "[INFO] 实时日志 ($LOG_FILE)，按 Ctrl+C 退出查看..."
  tail -n 100 -f "$LOG_FILE"
}

cmd_urls() {
  setup_env
  ensure_token
  print_urls
}

usage() {
  cat <<'EOF'
用法: bash scripts/instabox-start.sh [命令]

命令:
  start     后台守护启动（默认）
  fg        前台运行（适合首次交互登录或排查）
  stop      优雅停止服务（SIGTERM）并清理 PID
  restart   重启服务
  update    拉取最新代码、重新打包并平滑重启（不触碰 data/ 与账号配置）
  status    查看进程状态、端口、健康探活与最近日志
  logs      实时查看日志（tail -f）
  urls      重新打印 PWA 入口、快捷指令唤醒与探活链接

可选环境变量（也可写入 $CHAOXING_DATA_DIR/instabox.env）:
  PUBLIC_BASE_URL          InstaBox 暴露后的公网 HTTPS 域名
  CHAOXING_DATA_DIR        持久化数据目录（默认: <repo>/data）
  DASHBOARD_PORT           监听端口（默认: 5058）
  DASHBOARD_HOST           监听地址（默认: 0.0.0.0）
  DASHBOARD_ACCESS_TOKEN   手动指定访问令牌（默认自动生成并保存到 data/dashboard-token.txt）
EOF
}

ACTION="${1:-start}"
case "$ACTION" in
  start)
    cmd_start
    ;;
  fg)
    cmd_fg
    ;;
  stop)
    cmd_stop
    ;;
  restart)
    cmd_restart
    ;;
  update)
    cmd_update
    ;;
  status)
    cmd_status
    ;;
  logs)
    cmd_logs
    ;;
  urls)
    cmd_urls
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "[ERROR] 未知命令: $ACTION" >&2
    usage >&2
    exit 1
    ;;
esac
