'use strict';

module.exports = {
  apps: [
    {
      name: 'smm-bot',
      script: './bot.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      watch: false,
      autorestart: true,
      restart_delay: 5000,
      max_restarts: 20,
      min_uptime: '10s',
      kill_timeout: 10000,
      time: true,
      env: {
        NODE_ENV: 'production'
      }
    }
  ]
};
