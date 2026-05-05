/**
 * logger.js — 妖币监控雷达 日志工具
 *
 * 提供分级日志 (debug/info/warn/error)，同时输出到控制台和日志文件。
 * 自动创建日志目录，按日期滚动文件。
 */

import { mkdirSync, appendFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// 日志级别优先级
const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };

// ANSI 颜色码
const COLORS = {
  debug: '\x1b[36m', // 青色
  info:  '\x1b[32m', // 绿色
  warn:  '\x1b[33m', // 黄色
  error: '\x1b[31m', // 红色
  reset: '\x1b[0m',
};

/**
 * 创建一个带模块名的 logger 实例
 * @param {string} moduleName - 模块名称（如 'scorer', 'fetcher'）
 * @param {{ level?: string, dir?: string }} options
 */
export function createLogger(moduleName, options = {}) {
  const level = options.level || 'info';
  const logDir = options.dir || resolve(__dirname, '..', 'logs');

  // 确保日志目录存在
  if (!existsSync(logDir)) {
    mkdirSync(logDir, { recursive: true });
  }

  const today = new Date().toISOString().slice(0, 10);
  const logFile = resolve(logDir, `radar-${today}.log`);

  /**
   * 写入一行日志
   * @param {string} lvl
   * @param {string} message
   * @param  {...any} args
   */
  function write(lvl, message, ...args) {
    // 级别过滤
    if (LEVELS[lvl] < LEVELS[level]) return;

    const timestamp = new Date().toISOString();
    const prefix = `[${timestamp}] [${lvl.toUpperCase()}] [${moduleName}]`;
    const fullMessage = args.length > 0
      ? `${prefix} ${message} ${args.map(a => typeof a === 'object' ? JSON.stringify(a) : a).join(' ')}`
      : `${prefix} ${message}`;

    // 控制台输出（带颜色）
    const color = COLORS[lvl] || '';
    console.log(`${color}${prefix}${COLORS.reset} ${message}`,
      ...args.length > 0 ? args : []);

    // 文件输出（无颜色）
    try {
      appendFileSync(logFile, fullMessage + '\n', 'utf-8');
    } catch {
      // 日志写入失败不应中断程序
    }
  }

  return {
    debug: (msg, ...args) => write('debug', msg, ...args),
    info:  (msg, ...args) => write('info', msg, ...args),
    warn:  (msg, ...args) => write('warn', msg, ...args),
    error: (msg, ...args) => write('error', msg, ...args),
  };
}

export default createLogger;
