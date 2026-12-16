@echo off
chcp 65001 >nul
title 超星学习通定时轮询自动签到
cd /d "%~dp0"
if not exist "apps\server\build\poll.js" (
  echo [提示] 检测到尚未编译，正在执行 pnpm build ...
  call pnpm build
  if errorlevel 1 (
    echo [错误] 编译失败，请先确认已安装 Node.js 与 pnpm 并运行过 pnpm install。
    pause
    exit /b 1
  )
)
echo 正在启动定时轮询自动签到（pnpm poll）...
call pnpm poll
echo.
echo 程序已退出，按任意键关闭窗口...
pause >nul
