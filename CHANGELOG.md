# CHANGELOG.md — 妖币监控雷达优化日志

> 每次修改或优化后更新此文件。按时间倒序排列，最新的在最上面。

---

## v3.8 — 2026-05-05 (多交易所数据源 — 跨所对比)

### 改动背景
雷达此前仅依赖 OKX 单一数据源，无法验证价格/FR 是否被单所操纵。新增 Bitget + Binance 两个交易所作为交叉验证数据源，通过跨所价差和 FR 背离检测疑似操纵行为。

### 新增功能

#### exchange-fetcher.js（新文件）
- `fetchCrossExchangeData(symbol, okxPrice, okxFR)`: 并行采集 Bitget + Binance 数据，返回归一化对比结果
- `fetchBitget(symbol)`: Bitget REST API v2，一个合约 ticker 请求获取价格/FR/OI/标记价
- `fetchBinance(symbol)`: Binance REST API，自动处理 `1000PEPE` 等小币价符号归一化（÷1000）
- `recalibrateCrossExchange()`: 用 OKX 实际价格重新计算对比
- 全部使用公共端点，无需认证

#### 异常检测规则 17（anomaly-detector.js）
- `checkCrossExchangeDivergence()`: 跨所价差/FR 背离检测
  - `cross_exchange_price`: 价差 ≥1% medium, ≥2% high, ≥3% critical
  - `cross_exchange_fr`: FR 方向相反 → critical，同方向差值 ≥0.05% → high
- `buildCluePackage` 新增 `crossExchange` 到 rawSignals（含各所价格/FR/flags）

#### 评分引擎集成（scoring-engine.js）
- `fetchOkxData()` 并行请求中新增 `crossExchange` 获取
- 返回对象新增 `crossExchange` 字段，自动用 OKX 实际价格校准

#### 配置（config.js + .env）
- 新增 `exchange` 配置段: enabled / bitgetApiKey / binanceApiKey
- `.env` 新增: BITGET_API_KEY/SECRET/PASSPHRASE, BINANCE_API_KEY, EXCHANGE_COMPARE_ENABLED

### 成本影响
- **全部免费**：Bitget 和 Binance 公共行情端点无需认证，20 req/s 限制
- 每个 candidate 额外 2-4 个 HTTP 请求（Bitget 2个 + Binance 2个并行）

### 改动文件
| 文件 | 改动 |
|------|------|
| `src/exchange-fetcher.js` | 新建：多交易所数据采集 + 跨所对比 |
| `src/scoring-engine.js` | 并行获取跨所数据 + recalibrate 校准 |
| `src/anomaly-detector.js` | 规则 17 cross_exchange_price/fr + cluePackage 扩展 |
| `src/index.js` | crossExchange 传入 detectAnomalies + 版本号 v3.8 |
| `src/alerter.js` | 每日总结版本号 v3.6→v3.8 |
| `src/config.js` | exchange 配置段 |
| `.env` | Bitget + Binance 凭证 + 跨所开关 |

---

## v3.7 — 2026-05-04 (操纵检测增强)

### 改动背景
基于 @agintender 合约算法镰刀系列文章（11篇）的市场操纵机制知识，增强雷达对妖币操纵的识别能力。核心启发：OI/MC比率、FR武器化、数据盘操纵、庄家阶段判断。

### 新增功能

#### 异常检测规则（anomaly-detector.js 12→16条）
1. **规则13: OI/MC比率** (`oi_mc_ratio`) — OI超过市值=衍生品主导定价，是妖币操纵的核心结构性信号。阈值: ≥0.6x medium, ≥1.0x high, ≥1.5x critical
2. **规则14: FR×OI×Price三元操纵** (`fr_oi_price_pattern`) — 检测4种操纵模式: 逼空螺旋、弹药积累、多头拥挤、庄家出货。三个维度同时异常才有预测力
3. **规则15: 持有人vs价格背离** (`holder_price_diverge`) — 判断庄家所处阶段: 自拉自演、出货、散户被套。需连续两次扫描有持有人数据
4. **规则16: Vol/Holder比率** (`vol_holder_ratio`) — 人均交易额异常高=少数地址对倒刷量。阈值: ≥$2000 medium, ≥$5000 high

#### 方向评分增强（directional-scorer.js）
- 新增 `oi_mc_ratio` 因子（权重10%），OI/MC高时放大方向信号置信度
- 权重重分配: fr 25→20, oi_price 20→15, 新增 oi_mc_ratio 10

#### 成交量检测增强（规则1）
- 小时分布集中度分析: 检测Top2小时占比>40%且峰值/均值>3x的集中刷量

#### LLM知识注入（event-reasoner.js）
- 当检测到操纵信号时，自动注入6条操纵模式参考知识到prompt
- 包含: OI/MC、FR武器化、数据盘、阶段判断、Vol/Holder、XYZ圆锥模型
- 新增兜底模式: 系统性操纵、数据盘操纵、庄家出货

### 改动文件
- `src/anomaly-detector.js` — 4条新规则 + volume_surge增强
- `src/directional-scorer.js` — oi_mc_ratio因子
- `src/event-reasoner.js` — 操纵知识注入 + 兜底模式
- `src/scoring-engine.js` — 传递marketCapUsd到okxData
- `src/index.js` — 保存holders历史状态 + 传递oiMcRatio
- `SOUL.md` — 新增操纵手法知识章节
- `memory/manipulation-knowledge.md` — 详细操纵知识库

---

## v3.6.1 — 2026-05-04 (Hotfix: 新闻面数据始终为空)

### 改动背景
推送消息中"消息面"一栏始终显示"暂无"，新闻驱动候选发现从未产出有效候选。

### 根因
OKX CLI `news latest` / `news search` 返回 `{ details: [...] }` 结构，而非标准 API 的 `{ code, data }` 格式。
`okxExec()` 通过 `result.data ?? result` 得到 `{ details: [...] }` 对象，`getLatestNews()` / `getNewsSearch()` 中 `Array.isArray(data)` 判定为 false，直接返回 `[]`。
**导致所有新闻获取函数返回空数组，新闻数据从未进入分析流程。**

### 修复内容
1. **`okx-fetcher.js`**: `getNewsSearch` / `getLatestNews` 新增 `data.details` fallback 提取
2. **`okx-fetcher.js`**: 新增 `getNewsByCoin()` 函数（`news by-coin` 命令），作为 Tier 1 新闻获取的备选
3. **`scoring-engine.js`**: Tier 1 新闻获取链路从单 `getNewsSearch` 改为 search → by-coin 级联 fallback
4. **`index.js`**: `discoverNewsCandidates` 增加 summary 文本扫描、假 symbol 过滤（CFD/IPO/ETF 等）、使用 `cTime` 字段
5. **`okx-fetcher.js`**: `fetchNewsDensity` 时间过滤改用 `cTime`（Unix ms 字符串），兼容原字段

---

## v3.6 — 2026-04-30 (Phase 2: Token 安全风险评估 + 新闻密度分析)

### 改动背景
v3.5 缺乏对代币底层合约安全性的检测能力，无法识别蜜罐、可增发、高税等 rug 风险。同时新闻分析仅停留在"有/无"层面，缺乏密度和情绪加速维度的量化。

v3.6 Phase 2 利用 OKX Onchain OS 免登录 API（token report + security token-scan）构建 rugRiskScore 0-100 风险评分体系，并新增新闻密度分析模块。

### 核心变更

**okx-fetcher.js — 3 个新函数**
- `fetchTokenReport(tokenAddress, chain)`: 代币安全报告，使用 onchainos token report（免登录），返回 rugRiskScore 0-100 + 安全标记（蜜罐/增发/跑路/假流动性/仿冒/超发/洗盘/买卖税）
- `batchTokenSecurityScan(tokens)`: 批量安全扫描，使用 onchainos security token-scan（免登录）
- `fetchNewsDensity(symbol, opts)`: 新闻密度分析，计算 density(条/h) + sentimentAcceleration + bullish/bearish 计数

**anomaly-detector.js — 2 条新规则**
- 第 11 条 `checkRugRisk(tokenRiskData, thresholds)`: 代币安全风险检测
  - critical: rugRiskScore ≥ 60
  - high: rugRiskScore ≥ 40
  - medium: rugRiskScore ≥ 20
- 第 12 条 `checkNewsDensity(newsDensityData, thresholds)`: 新闻密度异常
  - critical: density ≥ 5条/h 且情绪加速 ≥ 40%
  - high: density ≥ 3条/h 且情绪加速 ≥ 40%
  - medium: density ≥ 2条/h
- `buildCluePackage` 新增 `tokenRisk` 和 `newsDensity` 到 rawSignals
- `detectAnomalies` v34ctx 新增 `tokenRisk` 和 `newsDensity` 参数

**event-reasoner.js — LLM prompt 新增 2 个 section**
- `🔒 代币安全检测` section: rugRiskScore + 安全标记 + 高风险警告
- `📰 新闻密度分析` section: 密度/条数/情绪倾向/头条
- EVENT_PATTERNS 新增 `代币安全风险` 和 `新闻爆发` 模式

**index.js — Tier 1 扫描集成**
- 对有 SM 信号或新闻驱动的候选调用 `fetchTokenReport`
- 对新闻驱动或有 3+ 条新闻的候选调用 `fetchNewsDensity`
- 将 tokenRisk 和 newsDensity 传入 `detectAnomalies` 和 `reasonAboutEvents`

**alerter.js — 版本号更新**
- 推送消息版本标识更新为 v3.6

### 数据源
- `onchainos token report --chain <chain> --address <addr>` — **免登录**，返回代币安全检测数据
- `onchainos security token-scan --tokens "chainId:addr,..."` — **免登录**，批量安全扫描
- OKX `news latest` + `news search` — 已有，用于新闻密度计算

### 成本影响
- token report: **免费**（OKX Onchain OS 免登录端点）
- security token-scan: **免费**
- 新闻密度: **免费**（复用已有 OKX news API）
- 仅对有 SM 信号或新闻驱动的候选执行，不会对所有候选全量查询

### 自我复盘引擎 (v3.6 +)

**reviewer.js — 自我复盘引擎**
- `runReview(config, opts)`: 定期分析推送历史 vs 事后表现，LLM 提取结构化教训
- `getLessons()`: 读取当前教训（供 event-reasoner.js 注入 prompt）
- 推送分类: hit / weak_hit / micro_hit / miss / wrong / noise / pending
- 教训存储: `data/lessons.json`，自动去重合并，保留最近 20 条

**event-reasoner.js — 教训注入**
- `reasonAboutEvents()` prompt 新增 `从过去的错误中学习` section
- 读取 lessons.json，注入 high/medium confidence 的教训 + 策略改进方向
- LLM 在分析时会参考历史教训调整推送判定

**index.js — 调度集成**
- 每周日 GMT+8 07:00 自动复盘（cron: `0 23 * * 6`）
- `--review` CLI flag 手动触发，`--days=N` 指定回溯天数
- 复盘产出示例: "fr_extreme 单独使用命中率仅 29%，需叠加逼空燃料特征"

**闭环流程**:
```
推送 → push-history.json → postAlert24hChg/48hChg 追踪
  → 每周复盘: LLM 分析对错 → lessons.json
  → 后续每次 LLM 分析注入教训 → 推送质量提升
```

---

### 改动背景
v3.4 的聪明钱检测只使用了 onchainos signal list（钱包数量+买入金额），缺乏交易员质量评估和资金流向共识。
v3.5 全面接入 OKX Onchain OS 的 leaderboard + token top-trader + tracker，构建资金加权共识体系。

### 核心变更

**okx-fetcher.js — 5 个新函数**
- `fetchSmartMoneyOverview(opts)`: 全市场 SM 概览（signal list + leaderboard 高胜率交易员 + hotTokens 排名）
- `fetchSmartMoneyConsensus(symbol, tokenAddress, opts)`: 单币种共识（weightedLongRatio / longRatio / capitalFlow / avgTraderWinRate / highWinRateTraderCount / avgEntryPrice）
- `fetchSmartMoneySignalHistory(symbol, tokenAddress, opts)`: SM 交易历史时间线（用于判断低位建仓 vs 高位追涨）
- `fetchSmartMoneyTraders(opts)`: 交易员排行榜筛选（minWinRate / minPnl / sortBy）
- `fetchSmartMoneyTraderDetail(walletAddress, opts)`: 单交易员详情（持仓概览 + 最近收益）
- 内部辅助 `_fetchLeaderboard()` 封装 onchainos leaderboard list 命令

**anomaly-detector.js — 第 10 条规则**
- 新增 `checkHighQualitySMConsensus(consensusData, thresholds)`:
  - critical: 资金加权多头 ≥60% + SM 平均胜率 ≥70% + 持仓 SM ≥3
  - high: 资金多头 ≥50% + 高胜率 SM ≥2
- `buildCluePackage` 新增 `smConsensus` 到 rawSignals
- `detectAnomalies` v34ctx 新增 `smConsensus` 参数

**event-reasoner.js — 聪明钱共识 section**
- Prompt 新增 `## 🧠 聪明钱共识分析` section（加权多头比/胜率/资金流/入场价/信号笔数）
- 新增输出字段: `smart_money_consensus`, `quality_score`, `trend_context`
- 判定规则增强: 高质量 SM 共识可直接触发推送
- 新增推送标识 `【聪明钱共识】`

**index.js — Tier 1 流程集成**
- Tier 1 扫描增加 SM 共识批量获取（最多 15 token 并行）
- detectAnomalies 传入 `smConsensus` 到 v34ctx
- reasonAboutEvents 传入 `smConsensus` 到 extendedContext
- 新增高高质量 SM 共识独立触发 LLM 分析（即使 anomalyCount==0）

**config.js — 新增配置**
- `smartMoneyQuality`: weightedLong(60) / avgWinRate(70) / holdingTraders(3) / consensusEnabled
- `anomalyThresholds.smartMoneyQuality`: 同上（供异常检测使用）

**Dashboard — 共识标签**
- 推送历史卡片显示 SM 共识标签（蓝色=强共识，黄色=形成中）
- 版本号 v3.4 → v3.5

### 改动文件
| 文件 | 改动 |
|------|------|
| `src/okx-fetcher.js` | 新增 5 个函数 + _fetchLeaderboard 辅助 |
| `src/anomaly-detector.js` | 第 10 条规则 sm_consensus_strong/moderate + cluePackage 增强 |
| `src/event-reasoner.js` | 新增 SM 共识 section + 3 个输出字段 + 判定规则增强 |
| `src/config.js` | 新增 smartMoneyQuality + anomalyThresholds.smartMoneyQuality |
| `src/index.js` | Tier 1 共识批量获取 + 独立触发 + extendedContext |
| `public/dashboard.html` | SM 共识标签 + v3.5 |

### 成本影响
- 所有新函数基于 OKX Onchain OS（免费），不消耗 Surf credits
- 共识查询增加 onchainos 并发调用（15 token/轮），但网络开销可接受
- LLM 调用可能因共识触发略有增加，但在月度 500 次预算内

### 兼容性
- 原有 fetchSmartMoneySignals 完全保留，作为 fallback
- 新增参数均为可选，默认值向下兼容
- SM 共识查询失败不影响原有流程

---

## v3.4 — 2026-04-27 (智能推理引擎升级 — CoT + 历史类比 + 自我质疑)

### 改动背景
v3.3 的 LLM 推理是"事后翻译"模式：9 条硬编码规则输出标签 → LLM 把标签翻译成自然语言。
v3.4 让 LLM 成为真正的决策大脑：输入结构化 cluePackage → 5 步 Chain-of-Thought 推理 → 自我质疑 → 输出置信度 + 预期走势。

### 核心变更

**anomaly-detector.js — cluePackage 双输出**
- 保留旧字段（anomalyCount/anomalyScore/hasCritical），向后兼容
- 新增 `cluePackage` 结构:
  - `rawSignals`: 所有信号详情（volume/FR/OI/price/SM/news/sentiment）
  - `statisticalContext`: z-score/百分位/市场周期/信号强度
  - `historicalSimilar`: 从 push-history 检索的类比案例
- `detectAnomalies()` 新增第 5 参数 `v34ctx = { historicalSimilar, tier1Peers }`
- `buildCluePackage()` 内调用 `computeDynamicThreshold` / `percentileAmongPeers` / `inferMarketRegime`

**event-reasoner.js — 5 步 CoT 推理引擎**
- Prompt 采用 Chain-of-Thought + Few-Shot + Self-Critique 结构
- 必须输出 5 步推理过程:
  1. 市场周期判断（meme_bull / sideways / meme_bear）
  2. 信号融合分析（哪些印证/哪些矛盾）
  3. 历史类比（和过去推送案例的相似度）
  4. 风险收益概率评估 + 预期走势
  5. Self-Critique（反向质疑自己的结论）
- Few-Shot 示例从 push-history 动态构建（成功预测 vs 假阳性）
- 新增输出字段: `confidence_score`(0-100), `cot`(5步思考), `analogous_cases`, `regime_context`, `expected_move`
- 超时从 30s 提升到 45s（CoT 需要更多生成时间）

**cache.js — 推送事后追踪**
- `recordPush()` 新增 `postAlert24hChg` / `postAlert48hChg` 字段
- 新增 `backfillPostAlertPerformance(symbol, currentPrice)`: 扫描时自动补全 24h/48h 前推送的实际涨跌幅
- 新增 `getSimilarHistoricalCases(anomalyTypes, symbol, limit)`: 按异常类型交集匹配历史推送案例

**index.js — 数据流适配**
- Tier 1 循环开头调用 `backfillPostAlertPerformance()` 补全事后数据
- `detectAnomalies()` 传入 `{ historicalSimilar, tier1Peers }`
- 异常检测后用检测到的类型重新检索更精准的历史案例
- 版本号标注 v3.4

**Dashboard — 推理轨迹 Tab**
- 新增 `GET /api/cot-traces` API
- 新增"推理轨迹"Tab: 展示 LLM 的 5 步 CoT 思考过程、置信度、预期走势
- 版本号更新 v3.3 → v3.4

### 改动文件
| 文件 | 改动 |
|------|------|
| `src/anomaly-detector.js` | cluePackage 新增 historicalSimilar/tier1Peers/percentile/regime |
| `src/event-reasoner.js` | 完全重写: 5步CoT prompt + Few-Shot + Self-Critique + 新输出字段 |
| `src/cache.js` | 新增 backfillPostAlertPerformance + getSimilarHistoricalCases |
| `src/index.js` | 传入 v34ctx + 事后补全 + 版本号 |
| `src/dashboard.js` | 新增 /api/cot-traces 端点 |
| `public/dashboard.html` | 新增推理轨迹 Tab + v3.4 样式 |

### 成本影响
- LLM 每次调用 token 数增加（CoT prompt 更长），但 max_tokens 不变（2000）
- 无新增外部 API 调用，historicalSimilar 从本地文件读取

---

## v3.3 — 2026-04-26 (新闻驱动 + 链上操纵 + 两轮验证 + 推送历史)

### 核心变更

**新闻驱动候选发现**
- 修复: `marketContext` 新增 `news` + `sentiment`，LLM catalyst 从此有实际内容
- 新增 `discoverNewsCandidates()`: OKX 新闻 → symbol 提取 → 搜索关联新闻 → 候选来源 6
- LLM 新增新闻/情绪/阶段判定 section，输出 `phase_assessment`、`operation_suggestion`、`changes_vs_last`

**推送历史追踪**
- `cache.js`: `recordPush()` / `getPushHistory()` / `getPushCount()` — 72h 滚动窗口
- 重复推送显示"第N次预警"+ 与上次指标对比

**链上操纵检测 (Surf+OKX 协同)**
- `detectOnChainManipulation()`: SM token → Surf resolveTokenAddress → getTokenHolders → getHolderTransferRelations
- top holders 间 3+ 条转账关系 → 标记可疑，独立触发 LLM 推理操纵行为 + 操作建议
- **调度**: 全量检测每 8h，可疑 token 跟踪每 2h，`data/onchain-scan-state.json` 持久化
- 不在候选池中的可疑 token 也独立获取 OKX 数据并分析

**LLM 两轮验证（反向求证）**
- 首轮分析后，`shouldPush=true` 或 `anomalyScore>=5` 时追加获取验证数据
- 根据 anomaly 类型自动获取: FR 历史/5m K线/OI 趋势/订单簿深度/SM 交易明细/补充新闻
- 第二轮 LLM 分析结合验证数据确认或否定首轮结论

**Tier 2 降门槛**: `onChainSuspicion || news_driven` 可绕过 3+ 异常要求

**Dashboard v3.3**: 3 Tab 页（扫描结果/推送历史/链上操纵）+ 2 新 API + 统计栏升级

**Surf 预算**: 默认 30→300/天，`max_tokens` 600→2000

### 改动文件
| 文件 | 改动 |
|------|------|
| `src/index.js` | 新闻候选 + 链上操纵检测 + 两轮验证 + 独立可疑分析 + 调度控制 |
| `src/event-reasoner.js` | 6 个 prompt section + 3 个新输出字段 + 阶段/操纵判定指令 |
| `src/cache.js` | 推送历史 3 函数 + 链上操纵调度 5 函数 |
| `src/alerter.js` | 重复推送格式 + 第N次预警 + 指标对比 |
| `src/dashboard.js` | 2 个新 API 端点 (`/api/push-history`, `/api/onchain-state`) |
| `public/dashboard.html` | 3 Tab 页面重构 + 5 统计项 |
| `src/config.js` | Surf 预算 30→300 |

---

## v3.2.1 — 2026-04-26 (聪明钱检测迁移到 OKX Onchain OS)

### 改动背景
Surf SQL 方案的聪明钱检测存在三个问题：需要自维护钱包列表（33个地址）、每次扫描消耗 2 credits、SQL 聚合后还需额外解析 symbol。
OKX Onchain OS 的 `onchainos signal list` 内置聪明钱/鲸鱼分类，直接返回 symbol + 钱包数量 + 买入金额，免费且数据更丰富。

### 核心变更

**聪明钱检测数据源切换**
- 旧: `batchDetectSmartMoneyActivity()` — Surf on-chain SQL 聚合查询（~2 credits/scan）
- 新: `fetchSmartMoneySignals()` — OKX Onchain OS `signal list`（免费）
- 新信号覆盖: Smart Money (`wallet-type 1`) + Whale (`wallet-type 3`)
- 一次查询返回 50 个有聪明钱买入的 token，远多于 Surf SQL 的 0-5 个

**新增函数（okx-fetcher.js）**
- `onchainosExec()` — Onchain OS CLI 通用执行器
- `fetchSmartMoneySignals(chain, walletType, limit)` — 聪明钱聚合买入信号
- `fetchSmartMoneyActivities(trackerType, tradeType, chain, limit)` — 聪明钱交易明细（Tier 2 用）

**信号数据增强**
- 新增 `soldRatioPercent`（已卖出比例，<30% 说明大部分仍持有）
- 新增 `marketCapUsd`、`holders`、`top10HolderPercent`
- 新增 `walletAddresses`（具体买入钱包地址列表）
- event-reasoner.js prompt 增加新字段分析

**兜底机制**
- OKX 信号失败时自动回退到 Surf SQL 方案（保留 `batchDetectSmartMoneyActivity`）
- 聪明钱地址同步（`getLabeledSmartMoneyWallets`）仍作为 Surf 兜底的数据源

**每日总结修复**
- `sendDailySummary` 之前没传 summaryData 导致推送内容为空
- 新增 `buildDailySummary()` 从 `latest-tier1.json` 构建实际涨跌幅排行
- 版本号从 v3.0 改为 v3.2

**LLM 模型切换**
- `.env` `DEEPSEEK_MODEL` 从 `deepseek-v4-flash` 改为 `deepseek-v4-pro`

**OKX Onchain OS 安装**
- 安装 `onchainos` CLI v2.5.0 到 `~/.local/bin/`
- 安装 14 个 Onchain OS skills 到 `.agents/skills/`

### 成本影响
- 聪明钱检测: **0 credits/scan**（之前 ~2 credits）
- 月度节省: ~48-60 Surf credits

### 文件改动
| 文件 | 改动 |
|------|------|
| `src/okx-fetcher.js` | 新增 onchainosExec, fetchSmartMoneySignals, fetchSmartMoneyActivities |
| `src/index.js` | Tier 1 聪明钱检测从 Surf SQL 切换到 OKX Signal + 新增 buildDailySummary |
| `src/event-reasoner.js` | prompt 增加新字段（soldRatio, marketCap, holders, walletAddresses） |
| `src/alerter.js` | 每日总结版本号 v3.2 + 空数据友好提示 |
| `.env` | DEEPSEEK_MODEL → deepseek-v4-pro |

### 验证结果
- OKX Signal 单次查询: 50 个 token 有聪明钱买入（Surf SQL 通常 0-5 个）
- 雷达扫描正常: 4 候选 → 0 异常（候选池暂无 SM 命中）
- Surf credits 从 20/scan 降至 15/scan（省掉 SM SQL 查询）
- `onchainos` CLI v2.5.0 已安装验证通过

---

## v3.2 — 2026-04-25 (Smart Money 聪明钱监控)

### 改动背景
在 Tier 1 轻扫阶段增加 Smart Money 早期买入侦测，让系统能在价格大涨前发现聪明钱布局信号。
通过 Surf wallet-labels 自动发现聪明钱地址，每日同步到 lists.json。

### 核心功能

**聪明钱地址自动发现与同步**
- `surf-fetcher.js` 新增 `getLabeledSmartMoneyWallets()` — 从 Surf wallet-labels 获取 smart-money/whale/fund 标签地址
- `surf-fetcher.js` 新增 `syncSmartMoneyWalletsToFile()` — 将自动发现的地址同步到 lists.json
- `index.js` 新增 `maybeSyncSmartMoneyWallets()` — 每日自动同步，保留手动补充的地址

**聪明钱买入批量检测（Tier 1 集成）**
- `surf-fetcher.js` 新增 `batchDetectSmartMoneyActivity()` — 一次 SQL 查询获取所有聪明钱买入，按 token 聚合（~2 credits/scan）
- `surf-fetcher.js` 新增 `detectSmartMoneyBuys()` — 单 token 聪明钱买入详情（Tier 2 用）
- `surf-fetcher.js` 新增 `batchResolveSymbols()` — 批量合约地址→symbol 解析

**异常检测规则增强**
- `anomaly-detector.js` 规则 7 重写: `checkSmartMoneyMove` 现在优先使用 Surf 聪明钱信号
- 新增 `smart_money_buy` 类型: 基于买入地址数量分级（≥3 critical / ≥2 high / ≥1 medium）
- 新增 `smart_money_volume` 类型: 累计买入金额超过阈值触发
- `detectAnomalies()` 新增第 4 个参数 `smartMoneySignal`

**LLM Prompt 增强**
- `event-reasoner.js` 新增聪明钱分析指令: 要求 LLM 像 @lookonchain 一样给出明确结论
- 聪明钱信号自动出现在 `trigger`/`key_metrics`/`conclusion` 中
- `should_push=true` 新增条件: 有聪明钱买入信号
- 有聪明钱时优先使用【资金异动】标识

**Tier 1 流程集成**
- `index.js` Tier 1 扫描前执行 `batchDetectSmartMoneyActivity`（1-2 SQL 查询）
- 匹配结果传入 `detectAnomalies` → `reasonAboutEvents` → 推送判定
- Tier 2 也传入聪明钱信号用于深度分析

**推送增强**
- `alerter.js` 聪明钱信号推送带 🐋 标识
- LLM 无响应时兜底格式也展示聪明钱详情

### 配置变更
- `lists.json` 新增 `smartMoneyWallets` 和 `highReputationDeployers` 数组
- `config.js` 新增 `smartMoney` 配置段: enabled/chain/detectionHours/minBuyUsd/syncIntervalHours
- `config.js` 新增 `smartMoneyWallets` Set（合并自动同步+手动补充的地址）
- `config.js` 异常阈值新增: smartMoneyBuyCountCritical/High/Medium, smartMoneyVolumeHigh

### 成本影响
- Smart Money 批量检测: ~2 credits/scan（1 DEX 聚合查询 + 1 symbol 解析）
- 每日地址同步: ~1-3 credits（首次或每日一次）
- 月度增量: ~50-70 credits（在 300/day 预算内可接受）

### 文件改动
| 文件 | 改动 |
|------|------|
| `lists.json` | 新增 smartMoneyWallets, highReputationDeployers |
| `src/surf-fetcher.js` | 新增 5 个函数: getLabeledSmartMoneyWallets, syncSmartMoneyWalletsToFile, batchDetectSmartMoneyActivity, detectSmartMoneyBuys, batchResolveSymbols |
| `src/config.js` | 新增 smartMoney 配置段, smartMoneyWallets Set, 异常阈值 |
| `src/anomaly-detector.js` | 规则 7 重写支持 Surf 聪明钱信号, 新增 smart_money_buy/volume 类型 |
| `src/event-reasoner.js` | prompt 增强聪明钱分析, 新增 smartMoneyContext 参数 |
| `src/index.js` | Tier 1 集成批量检测, 每日地址同步, 版本号 v3.2 |
| `src/alerter.js` | 推送格式聪明钱标识, 版本号 v3.2 |

---

## v3.1 — 2026-04-24 (DeepSeek LLM + 推送质量重构)

### 改动背景
推送内容质量差：碎片化信号列表、无结论、用户需要自己拼凑信息。
参考大神项目的推送格式，改造为 LLM 整合分析 + 自动评估推送。

### 改动内容

**event-reasoner.js — 重写 LLM prompt**
- 旧: 要求 LLM 返回 JSON 格式的事件类型（`event_type`, `patterns_matched`）
- 新: 要求 LLM 生成完整分析报告（`title`, `trigger`, `key_metrics`, `catalyst`, `risk_warning`, `conclusion`）
- 新增 `should_push` 字段：LLM 自行评估是否值得推送
- 返回结构从 `{ patterns, description, action }` 改为 `{ shouldPush, title, analysis, conclusion, urgency }`

**alerter.js — 推送格式重构**
- 旧: `🚨 异常警报 — SYMBOL` + 列出异常信号类型
- 新: `【妖币预警/妖币异动/资金异动】SYMBOL 核心结论` + 结构化分析
- `formatAnomalyAlert` 改为读取 `eventAnalysis`（LLM 输出）而非原始 `anomalyReport`
- 分类标识体系: 妖币预警(高风险) / 妖币异动(波动) / 资金异动(聪明钱) / 每日总结

**index.js — Tier 1 扫描流程**
- 旧: 异常分 >= 6 或 hasCritical → 直接推送碎片化信号
- 新: 任何异常 > 0 → 调用 `reasonAboutEvents` → LLM 评估 `shouldPush` → true 才推送
- 推送内容从原始数据变为 LLM 生成的完整分析

**OKX Live Profile 配置**
- 新增 `live` profile 到 `~/.okx/config.toml`
- `.env` 改为 `OKX_PROFILE=live`
- `news coin-sentiment`、`news search`、`news sentiment-rank` 现在可用

**候选发现逻辑重构**
- 旧: `market filter` 按成交量排序取 top 50（只有 BTC/ETH 等大盘币）
- 新: 三源混合发现:
  1. 涨幅 top 30 + 跌幅 top 30（按 `chg24hPct` 排序）
  2. FR 极端 top 15 + top 15（按 `fundingRate` 排序，过滤 vol=0）
  3. Surf Meme 排行兜底
- 去重后约 60-76 个候选，经过滤后进入 Tier 1

**LLM 从 Claude 改为 DeepSeek v4**
- `.env`: `ANTHROPIC_API_KEY` → `DEEPSEEK_API_KEY`
- 模型: `deepseek-v4-flash`（OpenAI 兼容格式）
- API 端点: `https://api.deepseek.com/v1/chat/completions`

### 新增文件
- `SOUL.md` — 项目全局指引，Agent 接手时必读
- `CHANGELOG.md` — 本文件

### 验证结果
- DeepSeek v4 推理: 生成 `【妖币预警】RAVE 资金异动+漏洞风险`，输出有触发原因/关键指标/消息面/风险提示/结论
- 飞书推送: lark-cli 推送成功，格式符合参考标准
- 推送判定: `shouldPush=false` 时静默不发消息

---

## v3.0 — 2026-04-24 (两层扫描架构)

### 从 v2.0 到 v3.0 的完整重构

**架构变更**
- v2: 每次扫描 5 个候选 → 完整评分 → 每次都发飞书摘要（噪音大）
- v3: Tier 1 轻扫 50-60 个候选（OKX 免费）→ 异常检测 → Tier 2 深度评分（Surf credits）

**新增模块**
- `src/anomaly-detector.js` — 9 条异常检测规则（纯函数，0 credits）
- `src/event-reasoner.js` — LLM 事件推理（DeepSeek v4）
- `src/config.js` 新增: `anomalyThresholds`, `tier1`, `claude`, `dailySummary`

**OKX CLI 升级 v1.2.7 → v1.3.1**
- 新增 `market filter` — 多维度筛选（替代 Surf market-ranking）
- 新增 `market oi-history` — OI 历史时序（替代 Surf exchange-perp-snapshot）
- 新增 `news coin-sentiment` / `news search` / `news sentiment-rank`（需 live profile）
- `getMarketFilter`, `getOiHistory`, `getOiChange`, `getCoinSentiment`, `getSentimentRank`, `getNewsSearch`, `getLatestNews`, `getCoinTrend`

**评分引擎拆分**
- `fetchAllData()` → `fetchOkxData()` + `fetchSurfData()`
- 新增 `lightScore()` — Tier 1 轻量评分（社媒25 + 衍生品30，不消耗 Surf credits）

**推送策略**
- 旧: 每次扫描都发 `sendScanSummary`
- 新: 仅异常时 `sendAnomalyAlert`，每日 GMT+8 08:00 一次 `sendDailySummary`

**Surf Fetcher 精简**
- 10 个函数标记 @deprecated（已被 OKX v1.3.1 替代）
- 保留链上核心: holders, dex-trades, wallet-labels, SQL 等

**Dashboard 扩展**
- 新增 `GET /api/tier1` — Tier 1 扫描结果
- 新增 `GET /api/anomalies` — 异常状态
- `saveTier1Result()`, `saveAnomalies()`

**缓存扩展**
- `saveAnomalyState()` / `getAnomalyState()` — 异常历史状态
- `recordScan()` 新增 `anomalyScore` 参数
- `getAnomalies24h()` — 过去 24h 异常记录

**验证**
- 单次扫描: 15 个候选 Tier 1, 0 异常 = 静默, 仅 1 Surf credit（v2.0 需 30-50）
- OKX market filter: 涨30 + 跌30 = 60 个候选
- 所有模块语法检查通过
