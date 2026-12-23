const os = require('node:os');

// 排除回环接口后，只要存在任一活动网卡即视为在线。
// 用于断网时给出「已降级为本地离线整理」的明确提示，避免静默无反馈。
function isOnline() {
  const ifaces = os.networkInterfaces();
  return Object.entries(ifaces).some(([name, list]) =>
    !/^lo\d*$/i.test(name) && Array.isArray(list) &&
    list.some((a) => !a.internal && (a.family === 'IPv4' || a.family === 'IPv6'))
  );
}

module.exports = { isOnline };
