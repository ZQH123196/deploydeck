'use strict'

const path = require('node:path')

/**
 * pm2 托管的三个常驻体。
 *
 * 用法：
 *   pm2 start ecosystem.config.cjs
 *   pm2 restart deploydeck-service     # 重新 build 之后，必须先重启服务
 *   pm2 stop deploydeck-service
 *
 * 判据：
 * - service 只跑一份。单实例的保证是端口独占，instances 1 只是第二层。
 * - guard 与 idle-guard 是 CLI 客户端，经端口连服务；连不上就退出，靠 restart_delay 重试。
 * - 重新 build 之后必须重启 service，否则跑的仍是旧构建。
 */
const repoRoot = __dirname

module.exports = {
  apps: [
    {
      name: 'deploydeck-service',
      script: path.join(repoRoot, 'dist/service/main.js'),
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
