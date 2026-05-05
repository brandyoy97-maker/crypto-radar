/**
 * dashboard.js — 本地 Web Dashboard HTTP 服务
 *
 * 提供两个路由:
 *   GET /            → 返回 dashboard.html
 *   GET /api/scan    → 返回最近一次扫描结果 (JSON)
 *   GET /api/config  → 返回当前阈值配置
 *   POST /api/config → 更新阈值配置
 *
 * 默认端口 3456，可在 .env 中通过 DASHBOARD_PORT 配置。
 */

import { createServer } from 'http';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve, dirname, extname } from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from './logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const log = createLogger('dashboard');

// MIME 类型
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
};

// ── 数据文件路径 ─────────────────────────────────────────────────────

const PUBLIC_DIR = resolve(__dirname, '..', 'public');
const DATA_DIR = resolve(__dirname, '..', 'data');
const LATEST_SCAN_FILE = resolve(DATA_DIR, 'latest-scan.json');
const THRESHOLDS_FILE = resolve(__dirname, '..', 'thresholds.json');
const TIER1_SCAN_FILE = resolve(DATA_DIR, 'latest-tier1.json');
const ANOMALIES_FILE = resolve(DATA_DIR, 'anomalies.json');
const PUSH_HISTORY_FILE = resolve(DATA_DIR, 'push-history.json');
const ONCHAIN_STATE_FILE = resolve(DATA_DIR, 'onchain-scan-state.json');

/**
 * 读取 JSON 文件（安全）
 */
function readJson(filePath) {
  try {
    if (existsSync(filePath)) {
      return JSON.parse(readFileSync(filePath, 'utf-8'));
    }
  } catch (err) {
    log.warn('读取 JSON 失败:', filePath, err.message);
  }
  return null;
}

/**
 * 写入 JSON 文件
 */
function writeJson(filePath, data) {
  try {
    writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
    return true;
  } catch (err) {
    log.error('写入 JSON 失败:', filePath, err.message);
    return false;
  }
}

// ── 路由处理 ─────────────────────────────────────────────────────────

/**
 * 处理 HTTP 请求
 */
function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const path = url.pathname;

  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // ── GET /api/scan → 最近扫描结果 ─────────────
  if (path === '/api/scan' && req.method === 'GET') {
    const data = readJson(LATEST_SCAN_FILE);
    if (!data) {
      res.writeHead(200, { 'Content-Type': MIME['.json'] });
      res.end(JSON.stringify({ reports: [], meta: { scanTime: null } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    res.end(JSON.stringify(data));
    return;
  }

  // ── GET /api/config → 当前阈值 ──────────────
  if (path === '/api/config' && req.method === 'GET') {
    const config = readJson(THRESHOLDS_FILE);
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    res.end(JSON.stringify(config || {}));
    return;
  }

  // ── POST /api/config → 更新阈值 ─────────────
  if (path === '/api/config' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const newConfig = JSON.parse(body);
        const current = readJson(THRESHOLDS_FILE) || {};
        // 合并配置（浅合并）
        Object.assign(current, newConfig);
        if (writeJson(THRESHOLDS_FILE, current)) {
          log.info('阈值配置已更新');
          res.writeHead(200, { 'Content-Type': MIME['.json'] });
          res.end(JSON.stringify({ ok: true, message: '配置已更新' }));
        } else {
          res.writeHead(500, { 'Content-Type': MIME['.json'] });
          res.end(JSON.stringify({ ok: false, message: '写入失败' }));
        }
      } catch (err) {
        res.writeHead(400, { 'Content-Type': MIME['.json'] });
        res.end(JSON.stringify({ ok: false, message: err.message }));
      }
    });
    return;
  }

  // ── GET /api/tier1 → 最新 Tier 1 扫描结果 ────
  if (path === '/api/tier1' && req.method === 'GET') {
    const data = readJson(TIER1_SCAN_FILE);
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    res.end(JSON.stringify(data || { results: [], meta: {} }));
    return;
  }

  // ── GET /api/anomalies → 当前异常状态 ─────────
  if (path === '/api/anomalies' && req.method === 'GET') {
    const data = readJson(ANOMALIES_FILE);
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    res.end(JSON.stringify(data || { anomalies: [], updatedAt: null }));
    return;
  }

  // ── GET /api/push-history → 推送历史（v3.3）───
  if (path === '/api/push-history' && req.method === 'GET') {
    const data = readJson(PUSH_HISTORY_FILE);
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    res.end(JSON.stringify(data || []));
    return;
  }

  // ── GET /api/onchain-state → 链上操纵状态（v3.3）─
  if (path === '/api/onchain-state' && req.method === 'GET') {
    const data = readJson(ONCHAIN_STATE_FILE);
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    res.end(JSON.stringify(data || { lastFullScan: null, suspiciousTokens: [] }));
    return;
  }

  // ── GET /api/cot-traces → LLM 推理轨迹（v3.4）──
  if (path === '/api/cot-traces' && req.method === 'GET') {
    const tier1Data = readJson(TIER1_SCAN_FILE);
    const traces = [];
    if (tier1Data?.results) {
      for (const r of tier1Data.results) {
        if (r.eventAnalysis?.cotTrace?.length > 0) {
          traces.push({
            symbol: r.candidate?.symbol,
            title: r.eventAnalysis.title,
            confidenceScore: r.eventAnalysis.confidenceScore,
            cotTrace: r.eventAnalysis.cotTrace,
            conclusion: r.eventAnalysis.conclusion,
            expectedMove: r.eventAnalysis.expectedMove,
            regimeContext: r.eventAnalysis.regimeContext,
            timestamp: tier1Data.updatedAt,
          });
        }
      }
    }
    res.writeHead(200, { 'Content-Type': MIME['.json'] });
    res.end(JSON.stringify(traces));
    return;
  }

  // ── 静态文件服务 (public/) ──────────────────
  let filePath = path === '/' ? '/dashboard.html' : path;
  const fullPath = resolve(PUBLIC_DIR, filePath.replace(/^\//, ''));

  // 安全: 防止路径遍历
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }

  if (existsSync(fullPath)) {
    const ext = extname(fullPath);
    const contentType = MIME[ext] || 'application/octet-stream';
    try {
      const content = readFileSync(fullPath);
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
    } catch {
      res.writeHead(500); res.end('Internal Error');
    }
  } else {
    res.writeHead(404); res.end('Not Found');
  }
}

// ── 启动服务 ─────────────────────────────────────────────────────────

/**
 * 启动 Dashboard HTTP 服务
 * @param {number} port
 * @returns {Promise<import('http').Server>}
 */
export function startDashboard(port = 3456) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(port, () => {
      log.info(`Dashboard 已启动: http://localhost:${port}`);
      resolve(server);
    });
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        log.warn(`端口 ${port} 已被占用，尝试 ${port + 1}`);
        server.listen(port + 1, () => {
          log.info(`Dashboard 已启动: http://localhost:${port + 1}`);
          resolve(server);
        });
      } else {
        log.error('Dashboard 启动失败:', err.message);
      }
    });
  });
}

/**
 * 保存扫描结果到 latest-scan.json（供 Dashboard 读取）
 * @param {object[]} reports
 * @param {object} meta - { scanTime, creditsUsed, nextScanIn }
 */
export function saveScanResult(reports, meta = {}) {
  const data = { reports, meta, updatedAt: new Date().toISOString() };
  writeJson(LATEST_SCAN_FILE, data);
}

/**
 * 保存 Tier 1 扫描结果（v3.0）
 * @param {object[]} results - Tier 1 结果数组
 * @param {object} meta
 */
export function saveTier1Result(results, meta = {}) {
  const data = { results, meta, updatedAt: new Date().toISOString() };
  writeJson(TIER1_SCAN_FILE, data);
}

/**
 * 保存异常状态（v3.0）
 * @param {object[]} anomalies - 异常报告数组
 */
export function saveAnomalies(anomalies) {
  const data = { anomalies, updatedAt: new Date().toISOString() };
  writeJson(ANOMALIES_FILE, data);
}

export default { startDashboard, saveScanResult, saveTier1Result, saveAnomalies };
