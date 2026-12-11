'use strict'

const path = require('node:path')

/**
 * pm2 托管的唯一常驻体。
 *
 * 用法：
 *   pm2 start ecosystem.config.cjs
 *   pm2 restart deploydeck-service     # 重新 build 之后，必须先重启服务
 *   pm2 stop deploydeck-service
 *
 * 判据：
 * - service 只跑一份。单实例的保证是端口独占，instances 1 只是第二层。
 * - 守护循环在服务进程内装配，不再有独立的 guard / idle-guard CLI 进程。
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
  ],
}
