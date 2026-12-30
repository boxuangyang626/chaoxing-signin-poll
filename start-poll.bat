@echo off
chcp 65001 >nul
title 超星学习通定时轮询自动签到 v6.0
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js ^(版本 ^>= 20^)，或下载「免装 Node 独立版」。
  pause
  exit /b 1
)

for /f "delims=v." %%i in ('node -v') do set NODE_MAJOR=%%i
if %NODE_MAJOR% LSS 20 (
  echo [错误] 当前 Node.js 版本过低 ^(v%NODE_MAJOR%^)，请升级至 Node.js 20 或更高版本。
  pause
  exit /b 1
)

if exist "dist\main.cjs" (
  echo 正在启动单文件版定时轮询自动签到 ^(dist\main.cjs^)...
  node "dist\main.cjs" %*
  goto :done
)

if not exist "build\main.js" (
  echo [提示] 检测到尚未编译，正在执行 pnpm build ...
  call pnpm build
  if errorlevel 1 (
    echo [错误] 编译失败，请先确认已安装 Node.js 与 pnpm 并运行过 pnpm install。
    pause
    exit /b 1
  )
)

echo 正在启动定时轮询自动签到 ^(build\main.js^)...
node "build\main.js" %*

:done
echo.
echo 程序已退出，按任意键关闭窗口...
pause >nul
