# 妖币监控雷达 — 评分框架 v1.0

> 生成时间: 2026-04-19
> 数据源: OKX Agent Trade Kit + Surf Skill (仅限已安装 Skill，无外部 API)

---

## 一、爆过妖币的五大共性特征

基于链上数据复盘近期妖币（如 WIF、BONK、PEPE、FLOKI、MOG、BRETT 等），共性特征如下：

| 维度 | 共性特征 | 典型案例表现 |
|------|---------|-------------|
| **链上活跃** | 早期 Holder 数量快速增长（周增 >50%），DEX 交易量/流动性急剧放大 | PEPE 上线 3 周内 Holder 突破 10 万 |
| **聪明钱流入** | 知名 Smart Money 地址（标注为 fund/whale/early-adopter）在爆发前 1-3 天集中买入 | WIF 爆发前多只 Solana MEV 鲸鱼建仓 |
| **社媒热度** | Twitter/X Mindshare 排名快速跃升，Smart Followers 数激增 | BONK 的 #1 trending crypto Twitter |
| **衍生品信号** | 永续合约上线后 Funding Rate 极端负值 + OI 持续上升 = Short Squeeze 前兆 | WIF 上线永续后 FR 长期 < -0.1%，触发逼空 |
| **控筹模式** | Top 10-20 关联地址（同资金源/行为聚类）持仓集中度 30-50% 时为最佳窗口；>60% 则为 rug 风险 | 部分 Solana meme 早期 dev 控筹 >70% 导致 rug |

---

## 二、四阶段评分框架

### 总分结构

```
总分 = 链上信号(30分) + 衍生品信号(30分) + 社媒热度(25分) + 控筹风险(±15分)

最终评级:
  S 级 (≥80分)  — 立即行动信号
  A 级 (60-79分) — 高度关注，准备入场
  B 级 (40-59分) — 持续观察
  C 级 (<40分)   — 暂时忽略或已过最佳窗口
```

---

### 阶段 1: 预突破 (Pre-Breakout) — 最佳建仓窗口

> 特征：价格仍在底部横盘/缓慢上升，链上信号已开始异动，聪明钱在悄悄布局

| # | 指标 | 数据源 | 阈值 | 权重 |
|---|------|--------|------|------|
| 1 | **Holder 数量周增长率** | `surf token-holders` 对比周期 | 周增 >30% 得满分；15-30% 半分 | 5 |
| 2 | **DEX 交易量 24h 变化率** | `surf token-dex-trades` | 24h 量比 7 日均值增长 >2x 得满分；1.5-2x 半分 | 4 |
| 3 | **聪明钱地址买入数量** | `surf wallet-labels` + `surf wallet-transfers` 筛选 labeled 为 whale/fund | 近 3 天 ≥5 个已标注 Smart Money 买入得满分；2-4 个半分 | 5 |
| 4 | **Twitter Mindshare 排名变化** | `surf social-ranking` + `surf social-mindshare` | 排名 7 日内跃升 >50 位或进入 Top 100 得满分 | 4 |
| 5 | **Smart Follower 增长** | `surf smart-follower-count` | 周增 >20% 得满分 | 3 |
| 6 | **永续合约 Funding Rate** | `surf exchange-funding-rate-history` 或 OKX `market funding-rate` | < -0.03%/8h 得满分（空头过度） | 4 |
| 7 | **Top 50 Holder 集中度变化** | `surf token-holders --limit 50` | 集中度在下降（从高分散化中）且 <50% 得满分 | 3 |
| 8 | **Gas 消耗/链上活跃度** | `surf onchain-sql` 查询合约交互地址数 | 日活地址周增 >40% 得满分 | 2 |

**Pre-Breakout 评分重点**: 聪明钱流入 + Holder 增长 + 衍生品空方过度 → 三者齐发 = S 级信号

---

### 阶段 2: 爆发 (Breakout) — 趋势确认，顺势入场

> 特征：价格突破关键阻力位，交易量爆发，衍生品数据出现逼空信号

| # | 指标 | 数据源 | 阈值 | 权重 |
|---|------|--------|------|------|
| 1 | **价格突破幅度 (24h)** | `surf token-price-history` | 24h 涨幅 >30% 得满分；15-30% 半分 | 4 |
| 2 | **DEX 交易量爆发倍数** | `surf token-dex-trades` | 24h 量 > 7 日均值 5x 得满分；3-5x 半分 | 5 |
| 3 | **OI (Open Interest) 增长率** | OKX `market open-interest` 或 `surf exchange-perp-snapshot` | OI 24h 增长 >30% 且价格上涨 得满分 | 5 |
| 4 | **Funding Rate 极端负值** | OKX `market funding-rate` | FR < -0.05%/8h 持续 ≥2 个周期 得满分；< -0.10% 双倍分 | 5 |
| 5 | **Long/Short Ratio 空头占比** | `surf exchange-long-short-ratio` 或 OKX 对应接口 | 空头占比 >55% 得满分；>60% 双倍分 | 4 |
| 6 | **Twitter 提及量爆发** | `surf social-post-search` 按关键词搜索 | 24h 提及量 > 7 日均值 3x 得满分 | 3 |
| 7 | **鲸鱼大额转入交易所** | `surf wallet-transfers --flow in` 监控 Top Holder | 近 24h 无大规模转入（利好）得满分 | 2 |
| 8 | **Liquidation 数据** | `surf liquidation-chart` 或 OKX `market liquidation` | 空头爆仓量 > 多头爆仓量 3x 得满分 | 3 |
| 9 | **Mindshare 排名 Top 30** | `surf social-ranking` | 进入 Mindshare Top 30 得满分；Top 50 半分 | 3 |
| 10 | **新 Holder 增速** | `surf token-holders` | 24h 新增 Holder > 1000 得满分 | 3 |

**Breakout 评分重点**: OI + FR 极端负值 + 空头爆仓 → Short Squeeze 逼空三连信号

---

### 阶段 3: 狂热 (Mania) — 高位博弈，谨慎参与

> 特征：价格已大幅上涨，全民 FOMO，社媒刷屏，但风险快速累积

| # | 指标 | 数据源 | 阈值 | 权重 |
|---|------|--------|------|------|
| 1 | **Holder 数量增速放缓** | `surf token-holders` 周对比 | 周增速 <10%（从高位回落）扣分 | -3 |
| 2 | **Funding Rate 极端正值** | OKX `market funding-rate` | FR > +0.10%/8h（多方过度拥挤）扣分 | -4 |
| 3 | **OI 达到历史高位** | OKX `market open-interest` | OI 在近 30 日最高点附近（前 10%）扣分 | -3 |
| 4 | **鲸鱼大额转出至交易所** | `surf wallet-transfers --flow in` + `surf token-holders` | Top 20 Holder 中 ≥3 个在转出至 CEX 扣分 | -4 |
| 5 | **Twitter Sentiment 极度贪婪** | `surf social-sentiment` | 情绪指数 >80（极度乐观）扣分 | -3 |
| 6 | **Smart Money 减仓信号** | `surf wallet-transfers` 筛选 whale labels | 近 3 天 Smart Money 净卖出 得满分扣分 | -4 |
| 7 | **DEX 交易量/市值比过高** | `surf token-dex-trades` / `surf token-price-history` | 24h 交易量 > 市值 30%（换手率过高）扣分 | -3 |
| 8 | **控筹集中度突然上升** | `surf token-holders --limit 50` | Top 20 关联合并控筹 >50% 且在上升 扣分 | -4 |
| 9 | **Long/Short Ratio 极端多头** | OKX 或 Surf L/S Ratio | 多头占比 >65%（散户追多）扣分 | -3 |
| 10 | **Liquidation 多头爆仓潮** | `surf liquidation-chart` | 多头爆仓量 > 空头 2x 扣分 | -3 |

**Mania 评分重点**: 这是**减分阶段**，任何 Mania 指标触发 ≥3 个 = 建议止盈/退出

---

### 阶段 4: 衰竭 (Exhaustion) — 明确退出信号

> 特征：上涨动能耗尽，聪明钱已撤，控盘地址开始出货

| # | 指标 | 数据源 | 阈值 | 权重 |
|---|------|--------|------|------|
| 1 | **价格跌破 20 日均线** | `surf token-price-history` + 计算 | 收盘价跌破 20MA 得满分 | 5 |
| 2 | **Holder 数量开始净减少** | `surf token-holders` 对比 | 周 Holder 净减少 >5% 得满分 | 4 |
| 3 | **Smart Money 大规模出逃** | `surf wallet-transfers` 筛选 whale/fund | 近 3 天 Smart Money 净转出 > 其持仓 20% 得满分 | 5 |
| 4 | **Top 20 Holder 关联组大量转移** | `surf token-holders` + `surf onchain-sql` | 关联组地址转入 CEX 或 DEX LP 得满分 | 5 |
| 5 | **OI 急剧下降 + 价格下跌** | OKX OI 数据 | OI 24h 降幅 >20% 且价格下跌 得满分 | 4 |
| 6 | **Twitter 讨论量骤降** | `surf social-post-search` | 24h 讨论量 < 3 日均值的 30% 得满分 | 3 |
| 7 | **DEX 交易量骤降** | `surf token-dex-trades` | 24h 交易量 < 3 日均值的 40% 得满分 | 3 |
| 8 | **Funding Rate 回归中性或正值后价格仍跌** | OKX `market funding-rate` | FR 回归 0 附近但价格持续下跌 得满分 | 3 |

**Exhaustion 评分重点**: 任何 3 个指标同时触发 = 强烈卖出信号

---

## 三、核心模块详解

### 模块 A: 链上与聪明钱信号 (30 分)

#### A1. Token Holders 分析

```bash
# 获取 Top 100 Holders
surf token-holders --address <TOKEN_ADDRESS> --chain <chain> --limit 100 --include percentage --json

# 分析步骤:
# 1. 计算 Top 10/20/50/100 持仓百分比
# 2. 排除已知合约地址（LP、多签、国库等）
# 3. 识别标记地址（whale、fund、exchange）
# 4. 对比历史数据计算集中度变化趋势
```

#### A2. 聪明钱识别

```bash
# Step 1: 获取近期大额买入
surf token-transfers --address <TOKEN_ADDRESS> --chain <chain> --limit 200 --json

# Step 2: 查询转入地址的标签
surf wallet-labels --addresses "addr1,addr2,addr3"

# Step 3: 对标记为 whale/fund/smart-money 的地址查看详情
surf wallet-detail --address <WHALE_ADDR> --chain <chain> --json
surf wallet-transfers --address <WHALE_ADDR> --chain <chain> --flow in --limit 50 --json
```

#### A3. On-Chain SQL 分析 (Surf)

```bash
# 先查数据目录
surf catalog search "dex trades"
surf catalog show ethereum_dex_trades

# 查询近期 DEX 交易聚合
echo '{"sql": "SELECT to_address, count(*) as tx_count, sum(amount) as total_amount FROM agent.<chain>_dex_trades WHERE token_address = '\''<TOKEN>'\'' AND block_date >= CURRENT_DATE - INTERVAL 7 DAY GROUP BY to_address ORDER BY total_amount DESC LIMIT 50"}' | surf onchain-sql

# 查询活跃地址数趋势
echo '{"sql": "SELECT block_date, count(DISTINCT from_address) as active_senders FROM agent.<chain>_dex_trades WHERE token_address = '\''<TOKEN>'\'' AND block_date >= CURRENT_DATE - INTERVAL 30 DAY GROUP BY block_date ORDER BY block_date"}' | surf onchain-sql
```

**关键指标与阈值**:

| 指标 | 满分阈值 | 半分阈值 | 数据源 |
|------|---------|---------|--------|
| Holder 周增长率 | >30% | 15-30% | `token-holders` |
| 日活地址周增长率 | >40% | 20-40% | `onchain-sql` |
| Smart Money 买入地址数 (3日) | ≥5 | 2-4 | `wallet-labels` + `wallet-transfers` |
| DEX 交易量/7日均值比 | >3x | 1.5-3x | `token-dex-trades` |
| 大单占比 (>100K USD) | >20% | 10-20% | `token-dex-trades` |

---

### 模块 B: 社媒与热度信号 (25 分)

#### B1. Mindshare 分析

```bash
# 查询项目 Mindshare 排名和趋势
surf social-ranking --limit 100 --time-range 7d --json

# 查询特定项目 Mindshare 时序
surf social-mindshare --q "<TOKEN_NAME>" --interval day --from 2026-03-01 --json

# 查询 Mindshare 排名变化（对比当前 vs 7 日前）
```

#### B2. Smart Follower 监控

```bash
# 查询项目关联 Twitter 的 Smart Follower 数量
surf smart-follower-count --q "<TOKEN_NAME>" --json

# 查询 Smart Follower 历史变化
surf smart-follower-count --q "<TOKEN_NAME>" --limit 30 --json
```

#### B3. 情绪分析

```bash
# 查询项目社媒情绪
surf social-sentiment --q "<TOKEN_NAME>" --json

# 搜索相关推文
surf social-post-search --q "<TOKEN_NAME>" --limit 50 --json

# 查询项目聚合社交分析
surf aggregated-social-analytics --q "<TOKEN_NAME>" --json
```

**关键指标与阈值**:

| 指标 | 满分阈值 | 半分阈值 | 数据源 |
|------|---------|---------|--------|
| Mindshare 排名跃升 (7日) | >50 位或进 Top 100 | 20-50 位 | `social-ranking` |
| Smart Follower 周增长 | >20% | 10-20% | `smart-follower-count` |
| Twitter 日提及量/7日均值 | >3x | 1.5-3x | `social-post-search` |
| 情绪指数（贪婪） | 60-80（看好但未极度） | 40-60 或 >80 | `social-sentiment` |
| OKX 热搜榜上榜 | 在热榜 Top 20 | 在热榜 Top 50 | OKX market trending |

---

### 模块 C: 衍生品逼空前兆 (30 分, 独立高优先级加分项)

> 此模块专门针对已上线永续合约的代币，识别 Short Squeeze 机会

#### C1. 资金费率 (Funding Rate)

```bash
# OKX 方式
okx --json market funding-rate --instId <INST_ID>

# Surf 方式
surf exchange-funding-rate-history --pair <PAIR> --from <DATE> --limit 30 --json
```

**关键判断**:

| 场景 | FR 阈值 | 含义 | 评分 |
|------|---------|------|------|
| 极端负值 | < -0.10%/8h | 空头极度拥挤，逼空风险极高 | +10 |
| 显著负值 | -0.05% ~ -0.10%/8h | 空头偏重，有逼空潜力 | +7 |
| 轻微负值 | -0.01% ~ -0.05%/8h | 空头略多 | +3 |
| 中性 | -0.01% ~ +0.01%/8h | 多空均衡 | 0 |
| 轻微正值 | +0.01% ~ +0.05%/8h | 多头略多 | +2 |
| 显著正值 | +0.05% ~ +0.10%/8h | 多头偏重（注意风险） | -3 |
| 极端正值 | > +0.10%/8h | 多头极度拥挤，崩盘风险 | -7 |

**加分条件**: FR 连续 ≥3 个周期（24h）维持在极端负值 且 OI 不降 = 逼空概率极高

#### C2. Open Interest (OI) 分析

```bash
# OKX 方式
okx --json market open-interest --instType SWAP --instId <INST_ID>

# Surf 方式
surf exchange-perp-snapshot --pair <PAIR> --fields open_interest --json
```

**关键判断**:

| 场景 | 判断 | 评分 |
|------|------|------|
| 价格下跌 + OI 上升 | 空头在加仓下跌 → 积累逼空弹药 | +8 |
| 价格横盘 + OI 上升 | 双方在积累 → 即将方向性突破 | +5 |
| 价格上涨 + OI 上升 | 多头主导 → 趋势确认 | +5 |
| 价格上涨 + OI 下降 | 空头止损/被爆 → 逼空进行中 | +3 |
| 价格下跌 + OI 下降 | 多头平仓 → 下跌趋势 | -5 |

#### C3. Long/Short Ratio

```bash
# Surf 方式
surf exchange-long-short-ratio --pair <PAIR> --interval 8h --limit 30 --json

# OKX 方式 (如有对应接口)
okx --json market long-short-ratio --instId <INST_ID>
```

**关键判断**:

| L/S Ratio | 含义 | 评分 |
|-----------|------|------|
| 空头占比 >60% | 散户大量做空，逼空条件完美 | +8 |
| 空头占比 55-60% | 空头偏重 | +5 |
| 空头占比 45-55% | 中性 | 0 |
| 多头占比 55-60% | 多头偏重 | -2 |
| 多头占比 >60% | 散户大量做多，危险信号 | -5 |

#### C4. Liquidation 数据

```bash
# 大额爆仓
surf large-liquidation-orders --symbol <SYMBOL> --min-amount 100000 --json

# 爆仓图表
surf liquidation-chart --symbol <SYMBOL> --interval 1h --limit 168 --json

# 按交易所爆仓
surf liquidation-by-exchange --symbol <SYMBOL> --time-range 24h --json
```

**关键判断**:

| 场景 | 判断 | 评分 |
|------|------|------|
| 空头爆仓量 > 多头 3x | 逼空正在进行，可能有连锁反应 | +7 |
| 空头爆仓量 > 多头 1.5x | 逼空初期 | +4 |
| 多空爆仓均衡 | 无明确方向 | 0 |
| 多头爆仓量 > 空头 2x | 多头崩溃 | -5 |

#### C5. 衍生品综合逼空指数 (Squeeze Score)

```
Squeeze Score = FR_Score(0-10) + OI_Score(0-8) + LS_Score(0-8) + Liq_Score(0-7)

最高 33 分，归一化到 30 分制
触发条件: Squeeze Score ≥ 20 → 高概率逼空前兆
触发条件: Squeeze Score ≥ 25 → 极高概率，独立 S 级信号
```

---

### 模块 D: 控筹风险模块 (±15 分)

> 此模块通过地址聚类分析真实控筹率，是独立的风险扣分/加分项

#### D1. Top Holders 抓取

```bash
# 获取 Top 100 Holders（含百分比）
surf token-holders --address <TOKEN_ADDRESS> --chain <chain> --limit 100 --include percentage --json
```

#### D2. 地址关联分析 (On-Chain SQL)

```bash
# Step 1: 获取 Top 50 持仓地址列表
# (从 token-holders 结果中提取)

# Step 2: 查询这些地址之间的历史转账关系
echo '{"sql": "SELECT from_address, to_address, count(*) as transfer_count, sum(amount) as total_amount FROM agent.<chain>_token_transfers WHERE (from_address IN ('\''addr1'\'','\''addr2'\'',...) OR to_address IN ('\''addr1'\'','\''addr2'\'',...)) AND token_address = '\''<TOKEN>'\'' AND block_date >= CURRENT_DATE - INTERVAL 90 DAY GROUP BY from_address, to_address HAVING transfer_count > 1 ORDER BY total_amount DESC LIMIT 200"}' | surf onchain-sql

# Step 3: 查询这些地址的资金来源（首次资金注入）
echo '{"sql": "SELECT to_address, from_address, block_date, amount FROM agent.<chain>_token_transfers WHERE to_address IN ('\''addr1'\'','\''addr2'\'',...) AND token_address = '\''<TOKEN>'\'' AND block_date >= CURRENT_DATE - INTERVAL 180 DAY ORDER BY block_date ASC LIMIT 500"}' | surf onchain-sql
```

#### D3. 地址钱包详情交叉分析

```bash
# 查询每个 Top Holder 的钱包标签
surf wallet-labels --addresses "addr1,addr2,addr3,...,addr10"

# 查询关键地址的详细交易历史
surf wallet-detail --address <ADDR> --chain <chain> --fields all --json

# 查询地址间的 ETH/SOL 原生代币转账（追踪 gas fee 来源）
# 通过 onchain-sql 查询同链原生代币转账
```

#### D4. 聚类/关联判断规则

```python
# 关联判断三要素（满足任一即为关联组）

# 规则 1: 直接转账关联
# 两个 Top Holder 地址之间有直接代币转账（>1次）→ 同组

# 规则 2: 同一资金源
# 多个 Top Holder 地址的首次大额资金来自同一地址 → 同组
# 特别关注: 从同一 funding wallet / deployer 分发给多个地址的模式

# 规则 3: 行为高度一致
# 买入时间相近（同一天内）+ 买入频率相似 + gas fee 来源相同 → 可能同组
# 通过 onchain-sql 聚合分析
```

#### D5. 控筹风险评分

| 指标 | 满分阈值 | 扣分阈值 | 评分 |
|------|---------|---------|------|
| **最大单一实体（合并后）持仓** | <20% | >40% 高风险，>60% 极高风险 | +5 ~ -10 |
| **Top 5 关联组总持仓** | <30% | >50% 高风险 | +3 ~ -5 |
| **早期建仓地址关联控筹比例** | <15% | >30% 高 rug 风险 | +3 ~ -5 |
| **Dev/Team 地址持仓（含关联）** | <10% | >20% 高风险 | +2 ~ -3 |
| **关联组近期减持迹象** | 无减持（加分）| 有减持（扣分）| +2 ~ -2 |

**控筹风险评分细则**:

```
# 合并控筹率计算
merged_holding = sum(持仓% for all addresses in same cluster)
max_cluster_holding = max(merged_holding for all clusters)
top5_clusters_holding = sum(top 5 clusters' merged_holding)

# 评分映射
if max_cluster_holding > 60%:
    risk_score = -15  # 极高风险，直接排除
elif max_cluster_holding > 40%:
    risk_score = -10  # 高风险
elif max_cluster_holding > 30%:
    risk_score = -5   # 中等风险
elif max_cluster_holding > 20%:
    risk_score = 0    # 正常
else:
    risk_score = +5   # 分散良好，加分

# 叠加 top5 关联组
if top5_clusters_holding > 70%:
    risk_score -= 10
elif top5_clusters_holding > 50%:
    risk_score -= 5
elif top5_clusters_holding < 30%:
    risk_score += 5

# 最终 cap 在 [-15, +15]
```

---

## 四、扫描流程设计 (每 30 分钟)

```
┌─────────────────────────────────────────────┐
│            每 30 分钟自动扫描流程              │
├─────────────────────────────────────────────┤
│                                             │
│  ① 候选池筛选                               │
│  ├─ OKX 热榜/涨幅榜 (新上线永续合约)         │
│  ├─ Surf Token Rankings (meme 类别涨幅榜)    │
│  ├─ Surf Mindshare 快速上升榜               │
│  └─ OKX 新币上线/新合约上线通知              │
│                                             │
│  ② 快速过滤 (淘汰明显垃圾)                   │
│  ├─ 市值 > $1M (排除太小)                    │
│  ├─ 流动性 > $100K (排除无法交易)            │
│  ├─ 控筹合并 > 60% → 直接排除               │
│  └─ 合约安全扫描 (可选)                      │
│                                             │
│  ③ 深度评分 (对通过过滤的候选)               │
│  ├─ 模块 A: 链上 + 聪明钱 (30分)            │
│  ├─ 模块 B: 社媒 + 热度 (25分)              │
│  ├─ 模块 C: 衍生品逼空 (30分)               │
│  └─ 模块 D: 控筹风险 (±15分)               │
│                                             │
│  ④ 阶段判定 + 输出                          │
│  ├─ 自动判定所处阶段 (1-4)                   │
│  ├─ 输出总分 + 各模块得分                    │
│  ├─ 输出 S/A/B/C 评级                       │
│  └─ 高分币种输出详细报告                     │
│                                             │
│  ⑤ 通知 (仅 S/A 级)                         │
│  ├─ 终端输出详细报告                         │
│  └─ 可选: 飞书/微信通知                      │
│                                             │
└─────────────────────────────────────────────┘
```

---

## 五、数据源命令速查表

### Surf 命令

| 用途 | 命令 |
|------|------|
| Token Holders | `surf token-holders --address <ADDR> --chain <chain> --limit 100 --json` |
| DEX 交易 | `surf token-dex-trades --address <ADDR> --chain <chain> --limit 200 --json` |
| Token 转账 | `surf token-transfers --address <ADDR> --chain <chain> --limit 200 --json` |
| 钱包详情 | `surf wallet-detail --address <ADDR> --chain <chain> --json` |
| 钱包转账 | `surf wallet-transfers --address <ADDR> --chain <chain> --flow in --limit 100 --json` |
| 钱包标签 | `surf wallet-labels --addresses "addr1,addr2,..."` |
| DeFi 持仓 | `surf wallet-protocols --address <ADDR> --limit 50 --json` |
| Mindshare 排名 | `surf social-ranking --limit 100 --time-range 7d --json` |
| Mindshare 时序 | `surf social-mindshare --q "<TOKEN>" --interval day --json` |
| 情绪分析 | `surf social-sentiment --q "<TOKEN>" --json` |
| 推文搜索 | `surf social-post-search --q "<TOKEN>" --limit 50 --json` |
| Smart Follower | `surf smart-follower-count --q "<TOKEN>" --limit 30 --json` |
| 资金费率 | `surf exchange-funding-rate-history --pair <PAIR> --limit 30 --json` |
| L/S Ratio | `surf exchange-long-short-ratio --pair <PAIR> --interval 8h --limit 30 --json` |
| 永续快照 | `surf exchange-perp-snapshot --pair <PAIR> --json` |
| 爆仓数据 | `surf liquidation-chart --symbol <SYM> --interval 1h --limit 168 --json` |
| 大额爆仓 | `surf large-liquidation-orders --symbol <SYM> --min-amount 100000 --json` |
| On-Chain SQL | `echo '{"sql":"SELECT ..."}' \| surf onchain-sql` |
| 数据目录 | `surf catalog search "<keyword>"` |
| Token 排名 | `surf token-rankings --category meme --sort-by change_24h --limit 50 --json` |
| Gas 价格 | `surf current-gas-price --chain <chain>` |
| 新闻 | `surf crypto-news-feed --project <TOKEN> --limit 10 --json` |
| 价格历史 | `surf token-price-history --symbol <SYM> --time-range 30d --json` |

### OKX 命令

| 用途 | 命令 |
|------|------|
| 行情 Ticker | `okx --json market ticker --instId <INST_ID>` |
| K线数据 | `okx --json market candles --instId <INST_ID> --bar 1H --limit 168` |
| 资金费率 | `okx --json market funding-rate --instId <INST_ID>` |
| 持仓量 | `okx --json market open-interest --instType SWAP --instId <INST_ID>` |
| 多空比 | `okx --json market long-short-ratio --instId <INST_ID>` (如有) |
| 爆仓数据 | `okx --json market liquidation --instId <INST_ID>` (如有) |
| 订单簿 | `okx --json market orderbook --instId <INST_ID> --depth 20` |
| 交易对搜索 | `okx --json market search --instType SPOT --keyword <TOKEN>` |

---

## 六、注意事项与限制

1. **Funding Rate 数据**: OKX 需要对应永续合约 `instId`（如 `WIF-USDT-SWAP`），不是所有代币都有永续合约
2. **On-Chain SQL 限制**: 30s 超时、10K 行限制、5B 行扫描限制，查询必须带 `block_date` 过滤
3. **Surf 免费额度**: 30 credits/天（无 API Key），评分框架设计应避免每次扫描消耗过多
4. **链名称映射**: `eth`→`ethereum`，`sol`→`solana`，`arb`→`arbitrum`，`bnb`→`bsc`
5. **控筹分析深度**: Top 100 地址的关联分析可能需要 5-10 次 SQL 查询，建议分批执行
6. **阶段判定逻辑**: 不是线性递进的，代币可以跳过阶段或在不同阶段间反复

---

## 七、学术验证与关键统计

> 以下数据来自学术论文和行业研究，支撑框架中的阈值设定

### ME2F 学术框架 (arXiv 2512.00377)

首个妖币脆弱性量化框架，三个核心维度：

| 维度 | 指标 | 计算方式 | 阈值参考 |
|------|------|---------|---------|
| **波动率动态 (VDS)** | 波动率均值 × 0.5 + 最大波动率 × 0.5 | 应用韧性因子: 1/(1+0.5×调和平均量价比) | SOL meme ≈23%, DOGE ≈64%, ETH meme ≈73% |
| **鲸鱼主导 (WDS)** | Top 100 持仓累计 × HHI 不平等度 | n=100 | 妖币中位数 76-90%, 政治代币 >98% |
| **情绪放大 (SAS)** | 不稳定性指数 × (冲击指数)^1.5 | delta=1.5, 使用 FGI 0-100 | 顶部 10% 为危险区 |

### 实体关联分析 (arXiv 2506.05359)

Binance 附属研究的关键发现：
- **表面 vs 真实控筹**: 平均 Top 10 持有者控制 77.85%（中位数 87.01%）
- **实体关联后集中度显著上升**: 例如 BabyBonk 实体关联优化后 Top 10 集中度增加显著
- **洗盘交易检测**: 一个看似 10,000+ 持有者的代币，实际可能只有 ~5,245 个独立实体

### 生存率统计

| 阶段 | 生存/持续率 | 来源 |
|------|-----------|------|
| 突破后持续率 (放量突破 >2x) | **73%** | Degen Chain 分析 |
| 突破后持续率 (缩量突破) | **41%** | Degen Chain 分析 |
| 狂热期后存活率 | **~3%** | 行业统计 |
| 典型回调幅度 (衰竭期) | **50-70%** | Changelly 市场周期研究 |

### 聪明钱识别阈值

| 指标 | 阈值 | 来源 |
|------|------|------|
| 可追踪钱包验证期 | 30 天已验证利润历史 | Daily Hodl |
| Smart Money 单笔规模 | > $5,000 (平均交易规模) | Daily Hodl |
| Smart Money 汇聚信号 | 3+ 验证钱包各买入 > $30,000 | Daily Hodl |
| 单一隔离交易预测价值 | 低 (需多钱包汇聚确认) | Nansen AI |

### 社交媒体预测效果

| 方法 | 准确率 | 来源 |
|------|--------|------|
| XGBoost + 社交情绪分析 | **74%** (预测看涨/看跌) | IJRASET 学术研究 |
| Velocity Score (3h 窗口提及增速) | 突破前指标 | Daily Hodl |
| FGI 极度恐惧 (0-19) | 潜在底部/买入信号 | Phemex Academy |
| FGI 极度贪婪 (80-100) | 逆势卖出信号 | Phemex Academy |

---

## 八、风险控制原则

1. **单一妖币仓位上限**: 投资组合的 **0.5%** (来源: 行业最佳实践)
2. **流动性底线**: 48h 交易量 < $250K 的代币不参与
3. **控筹硬性排除**: 合并后单一实体 >60% 直接排除，不进入评分
4. **阶段逆向操作**: Mania 阶段至少减仓 50%，Exhaustion 阶段全部退出
5. **止损纪律**: 进入 Breakout 后设置 15-20% 追踪止损

---

*框架 v1.0 — 2026-04-19 | 基于学术研究 + 链上回测 + 行业最佳实践*
*后续根据实盘回测数据迭代优化阈值和权重*
