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
  check_node
  local base_url="${PUBLIC_BASE_URL:-http://127.0.0.1:${DASHBOARD_PORT}}"
  local auth_file="$CHAOXING_DATA_DIR/dashboard-auth.json"
  local lock_file="$CHAOXING_DATA_DIR/dashboard-auth.lock"
  local token=""
  token="$(AUTH_FILE="$auth_file" TOKEN_FILE="$TOKEN_FILE" LOCK_FILE="$lock_file" ENV_TOKEN="${DASHBOARD_ACCESS_TOKEN-}" node -e '
    const fs = require("fs");
    const crypto = require("crypto");
    const authFile = process.env.AUTH_FILE || "";
    const tokenFile = process.env.TOKEN_FILE || "";
    const lockFile = process.env.LOCK_FILE || "";
    const envTok = String(process.env.ENV_TOKEN || "").trim();
    const STALE_LOCK_MS = 15000;
    const LOCK_TIMEOUT_MS = 5000;
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    const sleepMs = (ms) => {
      try { Atomics.wait(sleepBuf, 0, 0, ms); } catch { const end = Date.now() + ms; while (Date.now() < end) {} }
    };
    const waitForLockClear = () => {
      if (!lockFile) return true;
      const deadline = Date.now() + LOCK_TIMEOUT_MS;
      for (;;) {
        if (!fs.existsSync(lockFile)) return true;
        try {
          if (Date.now() - fs.statSync(lockFile).mtimeMs >= STALE_LOCK_MS) {
            fs.unlinkSync(lockFile);
          }
        } catch {}
        if (!fs.existsSync(lockFile)) return true;
        if (Date.now() >= deadline) return false;
        sleepMs(15);
      }
    };
    const sha256 = (s) => crypto.createHash("sha256").update(String(s || ""), "utf8").digest("hex");
    const safeEq = (a, b) => {
      if (!a || !b || a.length !== b.length) return false;
      try {
        return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
      } catch {
        return false;
      }
    };
    let fileTok = "";
    let bootHash = "";
    let consistent = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!waitForLockClear()) {
        console.error("[ERROR] 等待认证状态锁超时，请稍后重试。");
        process.exit(1);
      }
      fileTok = "";
      try {
        if (tokenFile && fs.existsSync(tokenFile) && fs.statSync(tokenFile).isFile()) {
          fileTok = fs.readFileSync(tokenFile, "utf8").trim();
        }
      } catch {}
      bootHash = "";
      if (authFile && fs.existsSync(authFile)) {
        try {
          if (fs.statSync(authFile).isFile()) {
            const parsed = JSON.parse(fs.readFileSync(authFile, "utf8"));
            if (parsed && typeof parsed.bootTokenHash === "string" && parsed.bootTokenHash.length === 64) {
              bootHash = parsed.bootTokenHash;
            }
          }
        } catch {}
      }
      if (!lockFile || !fs.existsSync(lockFile)) {
        consistent = true;
        break;
      }
    }
    if (!consistent) {
      console.error("[ERROR] 正在发生并发令牌轮换，请稍后重新运行 urls。");
      process.exit(1);
    }
    if (bootHash) {
      const envMatch = envTok && safeEq(sha256(envTok), bootHash);
      const fileMatch = fileTok && safeEq(sha256(fileTok), bootHash);
      if (envMatch) {
        process.stdout.write(envTok);
        process.exit(0);
      }
      if (fileMatch) {
        if (envTok) {
          console.error("[WARN] 检测到环境变量或 data/instabox.env 中的 DASHBOARD_ACCESS_TOKEN 与当前有效启动令牌哈希不匹配（可能为已作废旧令牌），已忽略该旧环境变量并改用当前有效令牌。请清理 data/instabox.env 或外部环境变量中的旧 DASHBOARD_ACCESS_TOKEN 行。");
        }
        process.stdout.write(fileTok);
        process.exit(0);
      }
      if (envTok) {
        console.error("[WARN] 环境变量或 data/instabox.env 中的 DASHBOARD_ACCESS_TOKEN 与当前有效启动令牌哈希不匹配，拒绝打印无效令牌；请先清理旧 DASHBOARD_ACCESS_TOKEN 行。");
      }
      console.error("[ERROR] 未找到与 dashboard-auth.json 当前 bootTokenHash 匹配的明文启动令牌（拒绝输出已作废或不一致令牌）。请执行：bash scripts/instabox-start.sh rotate-token");
      process.exit(1);
    }
    const fallback = envTok || fileTok;
    if (!fallback) {
      console.error("[ERROR] 尚未找到启动令牌文件（" + tokenFile + "），请先启动一次服务：bash scripts/instabox-start.sh start");
      process.exit(1);
    }
    process.stdout.write(fallback);
  ')" || exit 1
  if [[ -z "$token" ]]; then
    echo "[ERROR] 尚未找到有效启动令牌，请先启动服务或执行：bash scripts/instabox-start.sh rotate-token" >&2
    exit 1
  fi
  local sc_file="$CHAOXING_DATA_DIR/shortcut-token-initial.txt"
  local sc_token=""
  if [[ -f "$sc_file" ]]; then
    sc_token="$(tr -d '[:space:]' < "$sc_file")"
  fi

  echo "============================================================"
  echo "  超星自动签到云端控制台 · 配对入口与快捷指令链接"
  echo "============================================================"
  echo "1) iPhone Safari PWA 配对入口链接（仅用于换取设备独立 Cookie）："
  echo "   ${base_url}/?token=${token}"
  echo ""
  if [[ -n "$sc_token" ]]; then
    echo "2) iPhone 快捷指令唤醒链接（使用受限 cxst_ 专用令牌，可随时在 PWA 撤销）："
    echo "   ${base_url}/api/keepalive?token=${sc_token}&duration=45&scan=1"
  else
    echo "2) iPhone 快捷指令唤醒链接："
    echo "   请在 PWA「设置 -> 设备会话与快捷令牌」创建受限 cxst_ 专用令牌"
    echo "   模板: ${base_url}/api/keepalive?token=<你的cxst_令牌>&duration=45&scan=1"
  fi
  echo ""
  echo "3) 提示：如已在 PWA 更换过启动令牌，请以 PWA 展示的新链接为准，或执行："
  echo "   bash scripts/instabox-start.sh rotate-token"
  echo ""
  echo "安全提示：明文令牌不会写入 instabox.log；在 InstaBox 暴露 ${DASHBOARD_PORT} 端口时建议使用 --private 私有端口。"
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
  # 仅当外部或 instabox.env 显式设置了 DASHBOARD_ACCESS_TOKEN 时透传给 Node；
  # 不再把旧 dashboard-token.txt 导出为环境变量，交由 authStore 完成一次性迁移与 0600 落盘

  if is_running; then
    local pid
    pid="$(get_pid)"
    echo "[INFO] 服务已在运行中 (PID: $pid, 端口: ${DASHBOARD_HOST}:${DASHBOARD_PORT})。"
    echo "[INFO] 安全保护：后台启动不输出明文令牌；如需查看配对链接，请手动运行: bash scripts/instabox-start.sh urls"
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

  local ready_i=0
  local port_ready=0
  for ((ready_i = 0; ready_i < 25; ready_i++)); do
    if ! is_running; then
      echo "[ERROR] 服务启动后异常退出，最近日志如下：" >&2
      rm -f "$PID_FILE"
      if [[ -f "$LOG_FILE" ]]; then
        tail -n 30 "$LOG_FILE" >&2 || true
      fi
      exit 1
    fi
    if PORT="$DASHBOARD_PORT" node -e 'const n=require("net");const p=Number(process.env.PORT)||5058;const s=n.connect({host:"127.0.0.1",port:p});let done=false;const fin=c=>{if(done)return;done=true;s.destroy();process.exit(c);};s.setTimeout(200,()=>fin(1));s.on("connect",()=>fin(0));s.on("error",()=>fin(1));' >/dev/null 2>&1; then
      port_ready=1
      break
    fi
    sleep 0.15
  done

  if ! is_running; then
    echo "[ERROR] 服务启动后异常退出，最近日志如下：" >&2
    rm -f "$PID_FILE"
    if [[ -f "$LOG_FILE" ]]; then
      tail -n 30 "$LOG_FILE" >&2 || true
    fi
    exit 1
  fi

  local pid
  pid="$(get_pid)"
  if [[ "$port_ready" -eq 1 ]]; then
    echo "[OK] 服务已启动并就绪 (PID: $pid)"
  else
    echo "[OK] 服务已启动 (PID: $pid)"
  fi
  echo "[INFO] 数据目录: $CHAOXING_DATA_DIR"
  echo "[INFO] 日志文件: $LOG_FILE"
  echo "[INFO] 安全保护：明文令牌不写入启动日志；如需查看入口与快捷指令链接，请手动运行: bash scripts/instabox-start.sh urls"
}

cmd_fg() {
  setup_env
  check_node
  # 仅透传显式配置的 DASHBOARD_ACCESS_TOKEN，交由 authStore 管理一次性迁移与新令牌文件

  if is_running; then
    local pid
    pid="$(get_pid)"
    echo "[ERROR] 后台服务正在运行 (PID: $pid)，请先执行 bash scripts/instabox-start.sh stop。" >&2
    exit 1
  fi

  ensure_bundle
  echo "[INFO] 安全保护：启动日志不输出明文令牌；如需获取配对链接请另开终端执行: bash scripts/instabox-start.sh urls"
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
  local max_wait_ticks="${INSTABOX_STOP_MAX_WAIT_TICKS:-60}"
  local kill_wait_ticks="${INSTABOX_KILL_WAIT_TICKS:-20}"
  echo "[INFO] 正在优雅停止服务 (PID: $pid)..."
  kill -TERM "$pid" 2>/dev/null || true

  local i
  for ((i = 0; i < max_wait_ticks; i++)); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$PID_FILE"
      echo "[OK] 服务已停止。"
      return 0
    fi
    sleep 0.15
  done

  echo "[WARN] 进程未在优雅等待期内退出，发送 SIGKILL 强制结束 (PID: $pid)..."
  kill -KILL "$pid" 2>/dev/null || true
  for ((i = 0; i < kill_wait_ticks; i++)); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$PID_FILE"
      echo "[OK] 服务已强制停止。"
      return 0
    fi
    sleep 0.15
  done

  if kill -0 "$pid" 2>/dev/null; then
    echo "[ERROR] 无法停止服务进程 (PID: $pid)，已中止操作（保留 PID 文件）。" >&2
    return 1
  fi
  rm -f "$PID_FILE"
  echo "[OK] 服务已强制停止。"
  return 0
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
  if ! git pull --ff-only --no-tags origin main; then
    echo "[ERROR] git pull --ff-only 失败（可能存在本地改动或网络异常），已安全中止，未重启服务。" >&2
    exit 1
  fi

  local lock_stamp_file="$CHAOXING_DATA_DIR/.deps-lock.sha256"
  local current_lock_hash=""
  current_lock_hash="$(node -e 'const fs=require("fs"),c=require("crypto");try{const h=c.createHash("sha256");h.update(fs.readFileSync("package.json"));h.update("\n--\n");h.update(fs.readFileSync("pnpm-lock.yaml"));process.stdout.write(h.digest("hex"));}catch{process.exit(1);}' 2>/dev/null || true)"
  local saved_lock_hash=""
  if [[ -f "$lock_stamp_file" ]]; then
    saved_lock_hash="$(tr -d '[:space:]' < "$lock_stamp_file" 2>/dev/null || true)"
  fi

  local need_install=0
  if [[ ! -d "$REPO_DIR/node_modules" ]] || [[ ! -d "$REPO_DIR/node_modules/esbuild" ]] || [[ -z "$current_lock_hash" ]] || [[ "$saved_lock_hash" != "$current_lock_hash" ]]; then
    need_install=1
  fi

  if [[ "$need_install" -eq 1 ]]; then
    echo "[UPDATE] 检测到依赖锁变更或首次安装，正在严格校验安装依赖..."
    if ! command -v pnpm >/dev/null 2>&1; then
      echo "[ERROR] 未检测到 pnpm（拒绝使用 npm 绕过 pnpm-lock.yaml 依赖锁校验），已中止更新（未打包、未重启）。请先安装 pnpm。" >&2
      exit 1
    fi
    if ! pnpm install --frozen-lockfile; then
      echo "[ERROR] 依赖锁校验失败（pnpm-lock.yaml 与 package.json 不一致或网络异常），已安全中止更新，未重启服务。" >&2
      exit 1
    fi
    if [[ ! -f "$REPO_DIR/pnpm-lock.yaml" ]]; then
      echo "[ERROR] 缺少 pnpm-lock.yaml，无法完成严格依赖锁校验，已中止更新（未打包、未重启）。" >&2
      exit 1
    fi
    if [[ -n "$current_lock_hash" ]]; then
      (
        umask 077
        printf '%s\n' "$current_lock_hash" > "$lock_stamp_file"
      )
      chmod 600 "$lock_stamp_file" 2>/dev/null || true
    fi
  else
    echo "[UPDATE] 依赖锁未变更，跳过 pnpm install（极速通道）"
  fi

  echo "[UPDATE] 正在极速打包主内核..."
  if [[ -f "$REPO_DIR/scripts/bundle.js" && -d "$REPO_DIR/node_modules/esbuild" ]]; then
    node "$REPO_DIR/scripts/bundle.js" --main-only
  elif command -v pnpm >/dev/null 2>&1; then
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

  echo "数据目录 : $CHAOXING_DATA_DIR"
  echo "监听地址 : ${DASHBOARD_HOST}:${DASHBOARD_PORT}"
  echo "账号文件 : $( [[ -f "$STORAGE_FILE" ]] && echo "已存在 ($STORAGE_FILE)" || echo "未配置 ($STORAGE_FILE)" )"
  echo "日志文件 : $LOG_FILE"

  if is_running; then
    local pid
    pid="$(get_pid)"
    echo "运行状态 : RUNNING (PID: $pid)"

    local health_url="http://127.0.0.1:${DASHBOARD_PORT}/api/health"
    local probe_file="$CHAOXING_DATA_DIR/health-probe-token.txt"
    local probe_token=""
    if [[ -f "$probe_file" ]]; then
      probe_token="$(tr -d '[:space:]' < "$probe_file")"
    elif [[ -n "${DASHBOARD_ACCESS_TOKEN-}" ]]; then
      probe_token="$DASHBOARD_ACCESS_TOKEN"
    fi
    local health_resp=""
    if command -v curl >/dev/null 2>&1; then
      health_resp="$(printf 'header = "X-Dashboard-Token: %s"\n' "$probe_token" | curl -fsS --max-time 2 -K - "$health_url" 2>/dev/null || true)"
    elif command -v node >/dev/null 2>&1; then
      health_resp="$(PROBE_TOKEN="$probe_token" node -e "fetch(process.argv[1],{headers:{'X-Dashboard-Token':process.env.PROBE_TOKEN||''},signal:AbortSignal.timeout(2000)}).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>{})" "$health_url" 2>/dev/null || true)"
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
  print_urls
}

cmd_rotate_token() {
  setup_env
  check_node
  local revoke_all="${1:-0}"
  local auth_file="$CHAOXING_DATA_DIR/dashboard-auth.json"
  local revoked_file="$CHAOXING_DATA_DIR/dashboard-revoked-tokens.json"
  local lock_file="$CHAOXING_DATA_DIR/dashboard-auth.lock"
  local was_running=0
  if is_running; then
    was_running=1
    echo "[INFO] 检测到服务正在运行，先停止服务并确认已完全退出后再轮换令牌..."
    if ! cmd_stop; then
      echo "[ERROR] 无法停止正在运行的服务，已中止令牌轮换（未修改任何令牌或认证文件）。" >&2
      exit 1
    fi
    if is_running; then
      echo "[ERROR] 服务进程仍未退出，已中止令牌轮换（未修改任何令牌或认证文件）。" >&2
      exit 1
    fi
  fi
  local new_token=""
  new_token="$(AUTH_FILE="$auth_file" REVOKED_FILE="$revoked_file" TOKEN_FILE="$TOKEN_FILE" LOCK_FILE="$lock_file" REVOKE_ALL="$revoke_all" ENV_TOKEN="${DASHBOARD_ACCESS_TOKEN-}" node -e '
    const fs = require("fs");
    const path = require("path");
    const crypto = require("crypto");
    const authFile = process.env.AUTH_FILE;
    const revokedFile = process.env.REVOKED_FILE;
    const tokenFile = process.env.TOKEN_FILE;
    const lockFile = process.env.LOCK_FILE;
    const envTok = String(process.env.ENV_TOKEN || "").trim();
    const revokeAll = process.env.REVOKE_ALL === "1" || process.env.REVOKE_ALL === "--revoke-sessions";
    const MAX_REVOKED = 200;
    const STALE_LOCK_MS = 15000;
    const LOCK_TIMEOUT_MS = 5000;
    const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
    const sleepMs = (ms) => {
      try { Atomics.wait(sleepBuf, 0, 0, ms); } catch { const end = Date.now() + ms; while (Date.now() < end) {} }
    };
    const acquireLock = () => {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      const owner = process.pid + "-" + Date.now() + "-" + crypto.randomBytes(6).toString("hex");
      const deadline = Date.now() + LOCK_TIMEOUT_MS;
      for (;;) {
        try {
          const fd = fs.openSync(lockFile, "wx", 0o600);
          try {
            fs.writeFileSync(fd, JSON.stringify({ owner, pid: process.pid, createdAt: Date.now() }) + "\n", "utf8");
          } finally {
            fs.closeSync(fd);
          }
          return owner;
        } catch (err) {
          if (!err || err.code !== "EEXIST") {
            throw err;
          }
          try {
            if (Date.now() - fs.statSync(lockFile).mtimeMs >= STALE_LOCK_MS) {
              fs.unlinkSync(lockFile);
            }
          } catch {}
          if (Date.now() >= deadline) {
            throw new Error("等待认证状态锁超时，请稍后重试");
          }
          sleepMs(15 + Math.floor(Math.random() * 15));
        }
      }
    };
    const releaseLock = (owner) => {
      if (!owner) return;
      try {
        if (!fs.existsSync(lockFile)) return;
        const parsed = JSON.parse(fs.readFileSync(lockFile, "utf8"));
        if (parsed && parsed.owner === owner) {
          fs.unlinkSync(lockFile);
        }
      } catch {}
    };

    const snapshotFile = (filePath) => {
      if (!fs.existsSync(filePath)) return { existed: false, bytes: null };
      const st = fs.statSync(filePath);
      if (!st.isFile()) {
        throw new Error(filePath + " 不是普通文件，无法原子写入");
      }
      return { existed: true, bytes: fs.readFileSync(filePath) };
    };
    const writeAtomic = (filePath, data) => {
      const tmp = filePath + ".tmp." + process.pid + "." + crypto.randomBytes(4).toString("hex");
      try {
        fs.writeFileSync(tmp, data, { mode: 0o600 });
        try { fs.chmodSync(tmp, 0o600); } catch {}
        fs.renameSync(tmp, filePath);
        try { fs.chmodSync(filePath, 0o600); } catch {}
      } catch (err) {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
        throw err;
      }
    };
    const rollbackFile = (filePath, snap) => {
      try {
        if (snap.existed && snap.bytes !== null) {
          writeAtomic(filePath, snap.bytes);
        } else if (!snap.existed && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          fs.unlinkSync(filePath);
        }
      } catch {}
    };
    const mergeHashes = (...lists) => {
      const out = [];
      for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const h of list) {
          if (typeof h === "string" && /^[0-9a-f]{64}$/i.test(h)) {
            const norm = h.toLowerCase();
            if (!out.includes(norm)) out.push(norm);
          }
        }
      }
      return out.slice(-MAX_REVOKED);
    };

    let lockOwner = "";
    try {
      lockOwner = acquireLock();
    } catch (err) {
      console.error("[ERROR] 获取认证状态锁失败（未修改任何文件）: " + (err && err.message ? err.message : String(err)));
      process.exit(1);
    }

    try {
      let authSnap;
      let revSnap;
      let tokSnap;
      try {
        authSnap = snapshotFile(authFile);
        revSnap = snapshotFile(revokedFile);
        tokSnap = snapshotFile(tokenFile);
      } catch (err) {
        console.error("[ERROR] 轮换启动令牌前校验失败（未修改任何文件）: " + (err && err.message ? err.message : String(err)));
        process.exit(1);
      }

      let externalRevoked = [];
      if (revSnap.existed && revSnap.bytes !== null) {
        try {
          const parsedRev = JSON.parse(revSnap.bytes.toString("utf8"));
          if (parsedRev && typeof parsedRev === "object" && !Array.isArray(parsedRev) && Array.isArray(parsedRev.revokedBootTokenHashes)) {
            externalRevoked = parsedRev.revokedBootTokenHashes;
          } else {
            throw new Error("invalid revoked root structure");
          }
        } catch (err) {
          const bak = revokedFile + ".corrupt." + Date.now() + ".bak";
          try {
            fs.writeFileSync(bak, revSnap.bytes, { mode: 0o600 });
            console.error("[WARN] dashboard-revoked-tokens.json 已损坏，已备份到: " + bak + " (" + (err && err.message ? err.message : String(err)) + ")");
          } catch {}
        }
      }

      let state = { version: 1, bootTokenHash: "", bootTokenRotatedAt: Date.now(), sessions: [], shortcutTokens: [] };
      if (authSnap.existed && authSnap.bytes !== null) {
        try {
          const parsed = JSON.parse(authSnap.bytes.toString("utf8"));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            state = parsed;
          } else {
            throw new Error("invalid root structure");
          }
        } catch (err) {
          const bak = authFile + ".corrupt." + Date.now() + ".bak";
          try {
            fs.writeFileSync(bak, authSnap.bytes, { mode: 0o600 });
            console.error("[WARN] dashboard-auth.json 已损坏，已备份到: " + bak + " (" + (err && err.message ? err.message : String(err)) + ")");
          } catch {}
        }
      }

      const tok = crypto.randomBytes(32).toString("hex");
      state.version = 2;
      const oldBootArr = (typeof state.bootTokenHash === "string" && /^[0-9a-f]{64}$/i.test(state.bootTokenHash))
        ? [state.bootTokenHash]
        : [];
      state.revokedLegacyBootTokenHashes = mergeHashes(state.revokedLegacyBootTokenHashes, externalRevoked, oldBootArr);
      state.bootTokenHash = crypto.createHash("sha256").update(tok, "utf8").digest("hex");
      state.bootTokenRotatedAt = Date.now();
      if (typeof state.legacyMigrationCompletedAt !== "number") state.legacyMigrationCompletedAt = Date.now();
      if (!Array.isArray(state.sessions)) state.sessions = [];
      if (!Array.isArray(state.shortcutTokens)) state.shortcutTokens = [];
      if (revokeAll) {
        state.sessions = [];
        state.shortcutTokens = state.shortcutTokens.filter((t) => t && t.internalHealthProbe === true);
      }

      const revPayload = JSON.stringify({
        version: 1,
        updatedAt: Date.now(),
        revokedBootTokenHashes: state.revokedLegacyBootTokenHashes,
      }, null, 2) + "\n";

      // 统一三文件提交顺序：revoked -> auth -> token，任一步失败逆序完整回滚
      try {
        writeAtomic(revokedFile, revPayload);
      } catch (err) {
        rollbackFile(revokedFile, revSnap);
        console.error("[ERROR] 写入 dashboard-revoked-tokens.json 失败，已中止轮换并保留原状态: " + (err && err.message ? err.message : String(err)));
        process.exit(1);
      }

      try {
        writeAtomic(authFile, JSON.stringify(state, null, 2) + "\n");
      } catch (err) {
        rollbackFile(authFile, authSnap);
        rollbackFile(revokedFile, revSnap);
        console.error("[ERROR] 写入 dashboard-auth.json 失败，已完整回滚: " + (err && err.message ? err.message : String(err)));
        process.exit(1);
      }

      try {
        writeAtomic(tokenFile, tok + "\n");
      } catch (err) {
        rollbackFile(tokenFile, tokSnap);
        rollbackFile(authFile, authSnap);
        rollbackFile(revokedFile, revSnap);
        console.error("[ERROR] 写入 dashboard-token.txt 失败，已完整回滚: " + (err && err.message ? err.message : String(err)));
        process.exit(1);
      }

      if (envTok && envTok !== tok) {
        console.error("[WARN] 检测到环境变量或 data/instabox.env 中设置了 DASHBOARD_ACCESS_TOKEN；如为旧令牌请删除或更新后再重启服务。");
      }
      process.stdout.write(tok);
    } finally {
      releaseLock(lockOwner);
    }
  ')" || exit 1
  if [[ -z "$new_token" ]]; then
    echo "[ERROR] 生成新启动令牌失败。" >&2
    exit 1
  fi
  echo "[OK] 已更换启动令牌并更新哈希存储与独立作废记录。"
  if [[ "$revoke_all" == "1" || "$revoke_all" == "--revoke-sessions" ]]; then
    echo "[OK] 已同步清空全部已登录设备会话及全部用户快捷指令令牌（仅保留内部只读健康探活令牌）。"
  fi
  if [[ "$was_running" -eq 1 ]]; then
    echo "[INFO] 正在使用新令牌重新启动服务..."
    cmd_start
  else
    echo "[INFO] 服务当前未运行；启动时将直接加载新令牌：bash scripts/instabox-start.sh start"
  fi
  echo "[INFO] 新配对入口链接（仅本次终端显示，不写入日志）:"
  echo "       ${PUBLIC_BASE_URL:-http://127.0.0.1:${DASHBOARD_PORT}}/?token=${new_token}"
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
  urls          重新打印 PWA 配对入口与快捷指令链接（仅终端显示，不写日志）
  rotate-token  更换启动令牌（加 --revoke-sessions 同时清空全部设备会话）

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
  rotate-token)
    cmd_rotate_token "${2:-0}"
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
