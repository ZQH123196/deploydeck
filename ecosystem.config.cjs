'use strict'

const path = require('node:path')

/**
 * pm2 托管的三个常驻体（ADR-0050）。
 *
 * 用法：
 *   pm2 start ecosystem.config.cjs
 *   pm2 restart deploydeck-daemon      # 重新 build 之后，必须先重启 daemon
 *   pm2 stop deploydeck-daemon
 *
 * 判据：
 * - daemon 只跑一份。单实例的保证是 socket 独占，instances 1 只是第二层。
 * - guard 与 idle-guard 是 CLI 客户端。连不上 daemon 就退出，靠 restart_delay 重试。
 * - 重新 build 之后必须重启 daemon。否则命令会因构建过期而失败（ADR-0050 决策 5）。
 */
const repoRoot = __dirname

module.exports = {
  apps: [
    {
      name: 'deploydeck-daemon',
      script: path.join(repoRoot, 'dist/cli/daemon-entry.js'),
      cwd: repoRoot,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      restart_delay: 5000,
      max_restarts: 50,
      time: true,
    },
    {
      name: 'deploydeck-guard',
      script: path.join(repoRoot, 'dist/cli/main.js'),
      args: 'guard',
      cwd: repoRoot,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      restart_delay: 15000,
      max_restarts: 50,
      time: true,
    },
    {
      name: 'deploydeck-idle-guard',
      script: path.join(repoRoot, 'dist/cli/main.js'),
      args: 'idle-guard',
      cwd: repoRoot,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      restart_delay: 15000,
      max_restarts: 50,
      time: true,
    },
  ],
}
