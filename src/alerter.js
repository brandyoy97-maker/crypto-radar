/**
 * alerter.js — 警报推送模块 v2
 *
 * 支持三个推送渠道:
 * 1. Telegram Bot — 通过 Bot API
 * 2. 飞书 Webhook — 通过 HTTP Webhook
 * 3. 飞书 lark-cli — 通过本地 CLI 发送消息到指定用户/群聊
 *
 * 警报标题格式: 币名 + 阶段 + 关键指标 + 逼空信号 + 控筹率
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { createLogger } from './logger.js';

const execAsync = promisify(exec);
const log = createLogger('alerter');

// ── 格式化报告 ───────────────────────────────────────────────────────

/**
 * 将评分报告格式化为人类可读的文本消息
 * @param {object} report - scoring-engine 输出的评分报告
 * @returns {{ plain: string, markdown: string, emoji: string }}
 */
export function formatReport(report) {
  const { candidate, totalScore, grade, phase, scores, squeeze, cluster, timestamp } = report;
  const symbol = candidate.symbol || 'UNKNOWN';
  const time = new Date(timestamp).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

  const gradeEmoji = { S: '🔴', A: '🟠', B: '🟡', C: '⚪' }[grade] || '⚪';
  const phaseEmoji = {
    'Pre-Breakout': '🌱', 'Breakout': '🚀', 'Mania': '🔥', 'Exhaustion': '💀', 'unknown': '❓',
  }[phase?.phase] || '❓';

  const squeezeLabel = squeeze?.grade && squeeze.grade !== 'none'
    ? `⚡ 逼空${squeeze.grade === 'extreme' ? '极度' : squeeze.grade === 'high' ? '高' : '潜在'} (${squeeze.totalScore}分)`
    : '无逼空信号';

  const clusterLabel = cluster?.riskLevel
    ? `控筹:${cluster.riskLevel} (最大组${(cluster.maxClusterHolding || 0).toFixed(1)}%)`
    : '控筹:无数据';

  const clusterEmojiMap = { extreme: '⛔', high: '🔴', medium: '🟡', normal: '🟢', healthy: '✅' };
  const clusterEmoji = clusterEmojiMap[cluster?.riskLevel] || '❓';

  const onChain = scores?.onChain || { score: 0, maxScore: 30 };
  const social = scores?.social || { score: 0, maxScore: 25 };
  const deriv = scores?.squeeze || { normalizedScore: 0 };
  const concen = scores?.concentration || { score: 0 };

  const plain = [
    `${gradeEmoji} [${grade}级] ${symbol} — ${totalScore}分`,
    `${phaseEmoji} 阶段: ${phase?.phase || '?'} (置信度${phase?.confidence || 0}%)`,
    squeezeLabel,
    `${clusterEmoji} ${clusterLabel}`,
    '',
    '📊 模块得分:',
    `  链上/聪明钱: ${onChain.score}/${onChain.maxScore}`,
    `  衍生品逼空: ${deriv.normalizedScore}/30`,
    `  社媒热度:   ${social.score}/${social.maxScore}`,
    `  控筹风险:   ${concen.score}/±15`,
    '',
    '📋 阶段判定依据:',
    ...(phase?.reasons || []).slice(0, 5).map(r => `  • ${r}`),
    '',
    `🕐 ${time} | 妖币监控雷达`,
  ].join('\n');

  const markdown = [
    `${gradeEmoji} **[${grade}级] ${symbol} — ${totalScore}分**`,
    '',
    `${phaseEmoji} **阶段:** ${phase?.phase || '?'} (置信度${phase?.confidence || 0}%)`,
    squeezeLabel,
    `${clusterEmoji} **${clusterLabel}**`,
    '',
    '**模块得分:**',
    `| 模块 | 得分 | 满分 |`,
    `|------|------|------|`,
    `| 链上/聪明钱 | ${onChain.score} | ${onChain.maxScore} |`,
    `| 衍生品逼空 | ${deriv.normalizedScore} | 30 |`,
    `| 社媒热度 | ${social.score} | ${social.maxScore} |`,
    `| 控筹风险 | ${concen.score} | ±15 |`,
    '',
    '**阶段判定依据:**',
    ...(phase?.reasons || []).slice(0, 5).map(r => `- ${r}`),
    '',
    `_🕐 ${time} | 妖币监控雷达_`,
  ].join('\n');

  const emoji = `${gradeEmoji} [${grade}] ${symbol} | ${phaseEmoji} ${phase?.phase || '?'} | ${squeezeLabel} | ${clusterEmoji} ${(cluster?.maxClusterHolding || 0).toFixed(0)}%控筹 | ${totalScore}分`;

  return { plain, markdown, emoji };
}

// ── Telegram 推送 ────────────────────────────────────────────────────

async function sendTelegram(token, chatId, text, options = {}) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId, text, parse_mode: options.parseMode || 'Markdown',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json();
    if (!result.ok) { log.warn('Telegram 失败:', result.description); return false; }
    log.info('Telegram 推送成功');
    return true;
  } catch (err) { log.warn('Telegram 异常:', err.message); return false; }
}

// ── 飞书 lark-cli 推送 ───────────────────────────────────────────────

/**
 * 通过 lark-cli 发送消息到指定用户或群聊
 * 优先级: chat-id > user-id
 *
 * @param {object} opts
 * @param {string} opts.chatId - 群聊 ID (oc_xxx)
 * @param {string} opts.userId - 用户 open_id (ou_xxx)
 * @param {string} opts.text - 纯文本消息
 * @param {string} opts.markdown - Markdown 消息（与 text 二选一）
 * @returns {Promise<boolean>}
 */
async function sendLarkCli({ chatId, userId, text, markdown }) {
  try {
    let cmd;
    if (chatId) {
      // 发送到群聊
      const target = `--chat-id ${chatId}`;
      if (markdown) {
        // 转义 shell 特殊字符
        const safeMd = markdown.replace(/"/g, '\\"').replace(/`/g, '\\`').replace(/\$/g, '\\$');
        cmd = `lark-cli im +messages-send ${target} --markdown "${safeMd}" 2>/dev/null`;
      } else {
        const safeText = (text || '').replace(/"/g, '\\"').replace(/`/g, '\\`').replace(/\$/g, '\\$');
        cmd = `lark-cli im +messages-send ${target} --text "${safeText}" 2>/dev/null`;
      }
    } else if (userId) {
      // 发送给个人
      const target = `--user-id ${userId}`;
      const safeText = (text || markdown || '').replace(/"/g, '\\"').replace(/`/g, '\\`').replace(/\$/g, '\\$');
      cmd = `lark-cli im +messages-send ${target} --text "${safeText}" 2>/dev/null`;
    } else {
      log.warn('lark-cli: 未配置 chatId 或 userId');
      return false;
    }

    log.debug('lark-cli 执行:', cmd.slice(0, 100));
    const { stdout, stderr } = await execAsync(cmd, { timeout: 15000 });

    if (stderr && !stdout) {
      log.warn('lark-cli 错误:', stderr.trim());
      return false;
    }

    log.info('lark-cli 推送成功');
    return true;
  } catch (err) {
    log.warn('lark-cli 推送异常:', err.message?.slice(0, 100));
    return false;
  }
}

// ── 飞书 Webhook 推送 ────────────────────────────────────────────────

async function sendFeishuWebhook(webhookUrl, report) {
  const { emoji, plain } = formatReport(report);
  const grade = report.grade;

  const body = {
    msg_type: 'interactive',
    card: {
      header: {
        title: { tag: 'plain_text', content: emoji },
        template: grade === 'S' ? 'red' : grade === 'A' ? 'orange' : 'blue',
      },
      elements: [{ tag: 'markdown', content: plain }],
    },
  };

  try {
    const response = await fetch(webhookUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
    const result = await response.json();
    if (result.code !== 0) { log.warn('飞书 Webhook 失败:', result.msg); return false; }
    log.info('飞书 Webhook 推送成功');
    return true;
  } catch (err) { log.warn('飞书 Webhook 异常:', err.message); return false; }
}

// ── 统一发送接口 ─────────────────────────────────────────────────────

/**
 * 发送警报到所有已配置的渠道
 * @param {object} report
 * @param {object} config
 * @returns {Promise<{ telegram: boolean, feishu: boolean, larkCli: boolean }>}
 */
export async function sendAlert(report, config) {
  const { telegram, feishu, lark } = config;
  const results = { telegram: false, feishu: false, larkCli: false };

  log.info(`发送警报: ${report.candidate?.symbol} [${report.grade}]`);

  // Telegram
  if (telegram.enabled && telegram.token && telegram.chatId) {
    const { markdown } = formatReport(report);
    results.telegram = await sendTelegram(telegram.token, telegram.chatId, markdown);
  }

  // 飞书 Webhook
  if (feishu.enabled && feishu.webhookUrl) {
    results.feishu = await sendFeishuWebhook(feishu.webhookUrl, report);
  }

  // 飞书 lark-cli（直接发到群聊或个人）
  if (lark?.enabled) {
    const { plain } = formatReport(report);
    results.larkCli = await sendLarkCli({
      chatId: lark.chatId,
      userId: lark.userId,
      text: plain,
    });
  }

  return results;
}

/**
 * 发送扫描摘要
 * @deprecated v3.0 不再每次扫描都发送摘要，改用 sendAnomalyAlert + sendDailySummary
 */
export async function sendScanSummary(reports, config) {
  log.info('sendScanSummary 已废弃 (v3.0)，使用 sendAnomalyAlert + sendDailySummary');
}

// ── v3.0 异常实时推送 ────────────────────────────────────────────────

/**
 * 格式化异常警报（基于 LLM 分析结果）
 * @param {object} tier1Result - Tier 1 扫描结果（含 eventAnalysis）
 * @param {Array} [pushHistory] - 推送历史（v3.3）
 * @returns {{ plain: string, markdown: string }}
 */
export function formatAnomalyAlert(tier1Result, pushHistory = []) {
  const { candidate, eventAnalysis, anomalyReport } = tier1Result;
  const symbol = candidate?.symbol || 'UNKNOWN';
  const time = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

  // 检查是否含聪明钱信号
  const hasSmartMoney = anomalyReport?.anomalies?.some(a =>
    a.type === 'smart_money_buy' || a.type === 'smart_money_volume'
  ) || false;

  const pushCount = pushHistory.length;

  // LLM 生成了完整分析，直接使用
  if (eventAnalysis?.analysis) {
    const titleBase = eventAnalysis.title || (hasSmartMoney ? `【资金异动】${symbol}` : `【妖币预警】${symbol}`);
    const title = pushCount > 0 ? `${titleBase} [第 ${pushCount + 1} 次预警]` : titleBase;

    // 重复推送: 添加对比信息
    let comparisonSection = '';
    if (pushCount > 0) {
      const lastPush = pushHistory[pushHistory.length - 1];
      const timeDiff = ((Date.now() - new Date(lastPush.timestamp).getTime()) / 3600000).toFixed(1);
      comparisonSection = [
        '',
        `📊 与上次对比 (${timeDiff}h前):`,
        `  价格: $${lastPush.price || '?'} → $${tier1Result.okxData?.ticker?.last || '?'}`,
        `  FR: ${((lastPush.fundingRate || 0) * 100).toFixed(4)}% → ${((tier1Result.okxData?.fundingRateCurrent || 0) * 100).toFixed(4)}%`,
        '',
      ].join('\n');
    }

    // v3.7: 方向评分行
    const dirScore = tier1Result.directionalScore;
    let directionLine = '';
    if (dirScore) {
      const squeezeTag = dirScore.squeezeFuel?.detected ? ` | 逼空燃料:${dirScore.squeezeFuel.strength}` : '';
      directionLine = `🧭 方向评分: ${dirScore.score > 0 ? '+' : ''}${dirScore.score} (${dirScore.label})${squeezeTag}`;
    }

    const plain = [
      title,
      `⏰ ${time}`,
      '',
      eventAnalysis.analysis,
      comparisonSection,
      directionLine,
      `结论: ${eventAnalysis.conclusion || ''}`,
      '',
      `📡 妖币监控雷达 v3.8${hasSmartMoney ? ' | 🐋 聪明钱信号' : ''}`,
    ].filter(Boolean).join('\n');

    return { plain, markdown: plain };
  }

  // 兜底: 无 LLM 分析时用基本信息
  const okxData = tier1Result.okxData || {};
  const ar = tier1Result.anomalyReport || {};
  const smAnomaly = ar.anomalies?.find(a => a.type === 'smart_money_buy' || a.type === 'smart_money_volume');
  const alertTag = hasSmartMoney ? '【资金异动】' : '【妖币监控】';
  const pushTag = pushCount > 0 ? ` [第 ${pushCount + 1} 次]` : '';
  const smLine = smAnomaly ? `\n🐋 聪明钱: ${smAnomaly.detail}` : '';
  const plain = [
    `${alertTag}${symbol}${pushTag}`,
    `⏰ ${time}`,
    `24h: ${okxData.priceChange24h?.toFixed(1) || '?'}% | FR: ${((okxData.fundingRateCurrent || 0) * 100).toFixed(4)}%/8h`,
    `检测到 ${ar.anomalyCount || 0} 个异常信号${smLine}`,
    `📡 妖币监控雷达 v3.8`,
  ].join('\n');

  return { plain, markdown: plain };
}

/**
 * 发送异常实时推送
 * @param {object} tier1Result - 含 candidate, eventAnalysis
 * @param {object} config - 推送配置
 * @param {Array} [pushHistory] - 推送历史（v3.3）
 */
export async function sendAnomalyAlert(tier1Result, config, pushHistory = []) {
  const { telegram, feishu, lark } = config;
  const { plain } = formatAnomalyAlert(tier1Result, pushHistory);
  const symbol = tier1Result.candidate?.symbol || '?';

  log.info(`发送异常警报: ${symbol}`);

  if (telegram.enabled && telegram.token && telegram.chatId) {
    await sendTelegram(telegram.token, telegram.chatId, plain);
  }

  if (feishu.enabled && feishu.webhookUrl) {
    await fetch(feishu.webhookUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text: plain } }),
      signal: AbortSignal.timeout(10000),
    }).catch(() => {});
  }

  if (lark?.enabled) {
    await sendLarkCli({ chatId: lark.chatId, userId: lark.userId, text: plain });
  }
}

// ── v3.5 每日总结（LLM 生成）──────────────────────────────────────────

/**
 * 格式化每日总结数据（纯数据层，不含 LLM）
 * @param {object} summaryData
 * @returns {{ plain: string, llmPrompt: string }}
 */
export function formatDailySummary(summaryData) {
  const {
    topGainers = [], topLosers = [], frExtreme = [],
    anomalyTokens = [], pushHistory24h = [],
    tier1Total = 0, creditReport = {},
  } = summaryData;
  const time = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

  // 涨幅排行
  const gainersLines = topGainers.map((t, i) => {
    const frStr = Math.abs(t.fr || 0) > 0.0001 ? ` FR${(t.fr * 100).toFixed(3)}%` : '';
    const anomalyTag = t.anomalyCount > 0 ? ` ⚠️${t.anomalyCount}异常` : '';
    return `${i + 1}. ${t.symbol} +${t.change.toFixed(1)}%${frStr}${anomalyTag}`;
  });

  // 跌幅排行
  const losersLines = topLosers.map((t, i) => {
    const frStr = Math.abs(t.fr || 0) > 0.0001 ? ` FR${(t.fr * 100).toFixed(3)}%` : '';
    return `${i + 1}. ${t.symbol} ${t.change.toFixed(1)}%${frStr}`;
  });

  // FR 极端
  const frLines = frExtreme.map(t =>
    `${t.symbol}: ${(t.fr * 100).toFixed(4)}%/8h (${t.change > 0 ? '+' : ''}${t.change.toFixed(1)}%)`
  );

  // 异常币
  const anomalyLines = anomalyTokens.map(t =>
    `${t.symbol}: ${t.anomalyCount}个异常 得分${t.anomalyScore} | ${t.change > 0 ? '+' : ''}${t.change.toFixed(1)}%`
  );

  // 推送历史
  const pushLines = pushHistory24h.slice(0, 5).map(p =>
    `${p.symbol}: ${p.title || p.conclusion || '?'} ($${p.price || '?'})`
  );

  // 构建 LLM prompt
  const llmPrompt = `你是专业加密货币分析师，根据以下监控数据写一段每日市场简评。

## 今日数据 (扫描 ${tier1Total} 个候选)

### Top 涨幅
${gainersLines.join('\n') || '无'}

### Top 跌幅
${losersLines.join('\n') || '无'}

### 资金费率极端
${frLines.join('\n') || '无极端'}

### 异常检测触发
${anomalyLines.join('\n') || '无异常'}

### 实际推送记录
${pushLines.join('\n') || '无推送'}

### Credits 使用
Surf: ${creditReport.used || 0}/${creditReport.budget || 300}

## 要求
写一段 150-250 字的中文简评，包含:
1. 今日市场整体情绪（恐慌/贪婪/震荡）
2. 涨跌幅板块特征（如有规律）
3. 值得关注的信号（FR极端/异常集中/连续推送的币）
4. 明日关注方向
用交易者语言，直白简洁，不要废话。

输出纯文本，不要 JSON，不要标题。`;

  // 纯数据兜底（LLM 不可用时）
  const plainFallback = [
    `📡 妖币监控雷达 — 每日总结`,
    `🕐 ${time}`,
    '',
    topGainers.length > 0 ? '📈 Top 涨幅:' : '📈 无明显涨幅',
    ...gainersLines,
    '',
    topLosers.length > 0 ? '📉 Top 跌幅:' : '📉 无明显跌幅',
    ...losersLines,
    '',
    frExtreme.length > 0 ? `💰 FR 极端 (${frExtreme.length} 个):` : '',
    ...frLines,
    '',
    anomalyTokens.length > 0 ? `⚠️ 异常触发 (${anomalyTokens.length} 个):` : '✅ 无异常触发',
    ...anomalyLines,
    '',
    pushHistory24h.length > 0 ? `📤 今日推送 (${pushHistory24h.length} 次):` : '',
    ...pushLines,
    '',
    `💳 Surf Credits: ${creditReport.used || 0}/${creditReport.budget || 300}`,
    `📡 妖币监控雷达 v3.8`,
  ].filter(Boolean).join('\n');

  return { plain: plainFallback, llmPrompt };
}

/**
 * 发送每日总结（v3.5: LLM 生成分析）
 * @param {object} config - 全局配置
 * @param {object} summaryData - 汇总数据
 */
export async function sendDailySummary(config, summaryData = null) {
  const { telegram, feishu, lark } = config;

  // 如果没有传入 summaryData，从数据文件读取
  if (!summaryData) {
    const { readFileSync, existsSync } = await import('fs');
    const { resolve, dirname } = await import('path');
    const { fileURLToPath } = await import('url');
    const __d = dirname(fileURLToPath(import.meta.url));
    const summaryFile = resolve(__d, '..', 'data', 'daily-summary.json');
    if (existsSync(summaryFile)) {
      try { summaryData = JSON.parse(readFileSync(summaryFile, 'utf-8')); } catch { summaryData = {}; }
    } else {
      summaryData = {};
    }
  }

  const { plain: dataFallback, llmPrompt } = formatDailySummary(summaryData);

  // 尝试用 LLM 生成分析版总结
  let finalText = dataFallback;
  const claudeConf = config.claude || {};
  if (claudeConf.apiKey && canCallDailyLLM(claudeConf)) {
    try {
      const llmAnalysis = await callDailyLLM(llmPrompt, claudeConf);
      if (llmAnalysis) {
        const time = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
        finalText = [
          `📡 妖币监控雷达 — 每日总结`,
          `🕐 ${time}`,
          '',
          llmAnalysis,
          '',
          `💳 Credits: ${summaryData.creditReport?.used || 0}/${summaryData.creditReport?.budget || 300} | 📡 v3.8`,
        ].join('\n');
        log.info('每日总结: LLM 生成成功');
      }
    } catch (err) {
      log.warn('每日总结 LLM 失败，使用数据兜底:', err.message?.slice(0, 80));
    }
  }

  log.info('发送每日总结');

  // Telegram
  if (telegram.enabled && telegram.token && telegram.chatId) {
    await sendTelegram(telegram.token, telegram.chatId, finalText);
  }

  // 飞书 Webhook
  if (feishu.enabled && feishu.webhookUrl) {
    await fetch(feishu.webhookUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text: finalText } }),
      signal: AbortSignal.timeout(10000),
    }).catch(() => {});
  }

  // 飞书 lark-cli
  if (lark?.enabled) {
    await sendLarkCli({
      chatId: lark.chatId, userId: lark.userId, text: finalText,
    });
  }
}

// ── 每日总结 LLM 调用 ──────────────────────────────────────────────

function canCallDailyLLM(claudeConf) {
  // 每日总结只用 1 次 LLM，始终可调用（独立于异常分析预算）
  return !!claudeConf.apiKey;
}

async function callDailyLLM(prompt, claudeConf) {
  const baseUrl = claudeConf.baseUrl || 'https://api.deepseek.com/v1';
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${claudeConf.apiKey}`,
    },
    body: JSON.stringify({
      model: claudeConf.model || 'deepseek-v4-pro',
      max_tokens: 600,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.5,
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) return null;
  const result = await response.json();
  const text = result.choices?.[0]?.message?.content?.trim();
  return text || null;
}

export default { sendAlert, sendAnomalyAlert, sendDailySummary, formatReport, formatAnomalyAlert, formatDailySummary };
