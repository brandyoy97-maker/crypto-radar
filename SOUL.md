# SOUL.md — 妖币监控雷达全局指引

> 本文件是项目的「灵魂文件」。任何 Agent（Claude、Cursor、Windsurf 等）接手本工程时，
> **必须先阅读本文件**，确保所有改动符合项目理念和用户偏好。

---

## 项目定位

妖币监控雷达是一个**自动化加密货币异常监控与分析系统**，核心理念：

- **不是数据搬运工，而是分析师** — 把碎片化的市场数据整合成有结论的分析
- **信息降噪，信号增强** — 市场噪音极大，只推送真正值得关注的事件
- **用户不应该需要自己去拼凑信息** — 推送内容必须自包含、有结论、可直接决策
- **免费优先** — OKX 免费数据 > Surf credits > LLM 调用

## 技术栈

- **Runtime**: Node.js 18+ (ESM)
- **数据源**: OKX CLI v1.3.1 (免费) + OKX Onchain OS v2.5.0 (免费) + Surf CLI (链上数据, 消耗 credits) + Bitget REST API (免费) + Binance REST API (免费)
- **LLM**: DeepSeek v4-pro (事件推理 + 推送判定 + 每日总结)
- **推送**: 飞书 lark-cli
- **调度**: node-schedule, 每小时扫描, 每日 GMT+8 08:00 总结

## 用户偏好

| 偏好 | 说明 |
|------|------|
| **语言** | 中文（简体）为主，代码注释用中文，变量名用英文 |
| **沟通风格** | 直白、简洁、不废话。不要说"我来帮你"，直接做 |
| **推送风格** | 参考 SOUL.md 中的推送标准，不要退回到碎片化信号列表 |
| **数据源** | OKX + Surf + DeepSeek + Bitget + Binance（多交易所交叉验证） |
| **成本控制** | OKX 免费 > Surf credits > LLM 调用。LLM 月预算 500 次 |
| **时间表达** | 统一用 GMT+8（中国时区） |
| **文件组织** | 不创建不必要的文件，编辑优先于新建 |
| **注释** | 只在逻辑不自明时加注释，不要给没改过的代码加注释 |

## 架构原则

### 两层扫描架构

```
Tier 1: OKX 免费轻扫 50-70 个候选
  → 异常检测 (anomaly-detector.js, 纯规则, 0 credits)
  → 有异常 → DeepSeek 分析 + 推送判定
  → shouldPush=true → 推送到飞书
  → shouldPush=false → 静默

Tier 2: Surf 深度扫描 (仅异常币)
  → 完整 4 模块评分 (消耗 credits)
  → 链上聚类分析
```

### 核心数据流

```
OKX market filter (涨跌幅+FR双向) → 候选池 (60-70个)
  → quickFilter (黑名单+去重+排除主流币)
  → fetchOkxData (ticker/FR/OI/candles/sentiment/news)
  → lightScore (社媒25 + 衍生品30)
  → detectAnomalies (17条规则 + SM共识 + Token安全 + 新闻密度 + 跨所对比)
  → reasonAboutEvents (DeepSeek v4 CoT推理 + 历史教训注入)
  → shouldPush? → 飞书推送 / 静默
```

## 推送标准（最重要）

### 格式要求

推送消息必须遵循以下结构，不允许退回到碎片化信号列表：

```
【分类标识】SYMBOL 核心结论（8字以内）
⏰ 时间

触发原因: 一句话说清为什么会触发（如：72h累涨118%、FR从+0.05%急转-0.12%）

关键指标: 数据+对比（如：现价$X；24h涨跌X%；FR X%/8h（24h前X%）；OI $XM）

消息面: 催化因素（如无则写'暂无明确消息面催化剂'）

风险提示: 直白具体的操作建议（如：多头拥挤，续涨失败则转多杀多）

结论: 一句话定论
📡 妖币监控雷达
```

### 分类标识

| 标识 | 使用场景 |
|------|---------|
| 【妖币预警】| 高风险事件（黑客/操纵/退出），需立即关注 |
| 【妖币异动】| 价格/量/FR 异常波动，值得关注但非紧急 |
| 【资金异动】| 聪明钱/大户异动，趋势性信号 |
| 【每日总结】| 每日 GMT+8 08:00 的市场概况 |

### 推送判定逻辑

LLM（DeepSeek）基于以下规则评估 `should_push`：
- **推送 (true)**: 价格1h内涨跌>10%、FR绝对值>0.1%、重大新闻、3+异常同时触发
- **静默 (false)**: 异常轻微、单一指标小幅偏离、无明显催化剂

### 禁止的推送方式

以下格式已被废弃，不允许再使用：
- 列出原始异常信号让用户自己理解（如 `🔴 volume_surge: xxx`）
- 裸数据堆砌无结论
- 无标题或标题无信息量
- 每次扫描无论结果都推送（噪音过大）

## 关键文件索引

| 文件 | 职责 | 注意事项 |
|------|------|---------|
| `src/index.js` | 主入口，两层扫描调度 | 不要改调度逻辑为同步 |
| `src/event-reasoner.js` | DeepSeek LLM 推理 | prompt 改动要测试输出质量 |
| `src/anomaly-detector.js` | 异常检测规则 + cluePackage | 17 条规则 (v3.8 新增 cross_exchange_price + cross_exchange_fr)，双输出架构 |
| `src/exchange-fetcher.js` | 多交易所数据采集 | Bitget + Binance REST API，公共端点免费，自动归一化 1000PEPE 等符号 |
| `src/alerter.js` | 推送格式化+发送 | 格式必须符合推送标准 |
| `src/scoring-engine.js` | 评分引擎 | lightScore(Tier1) vs scoreCandidate(Tier2) |
| `src/okx-fetcher.js` | OKX CLI + Onchain OS 封装 | v3.5 SM 共识 + v3.6 token 安全 + 新闻密度 |
| `src/surf-fetcher.js` | Surf CLI 封装 | 社交/衍生品函数已标记 @deprecated |
| `src/reviewer.js` | 自我复盘引擎 | v3.6, 每周日自动复盘, 输出 lessons.json |
| `src/config.js` | 配置中心 | 支持热更新 + v3.5 SM 质量阈值 |
| `thresholds.json` | 可调阈值 | 修改后下次扫描生效 |
| `lists.json` | 黑白名单 | 修改后下次扫描生效 |
| `CHANGELOG.md` | 优化日志 | 每次改动后更新 |

## 成本控制

| 资源 | 预算 | 说明 |
|------|------|------|
| Surf credits | 300/天 | Tier 1 不消耗，仅 Tier 2 深度扫描 |
| DeepSeek LLM | 500次/月 | 每次有异常的币调一次，一般 2-5 次/小时 |
| OKX API | 免费 | market/filter/ticker/FR/OI/candles 全免费 |
| OKX News | 免费 | 需要 live profile（已配置） |
| OKX Onchain OS | 免费 | SM 信号/共识/排行榜/Token安全报告，`onchainos` CLI v2.5.0 |
| Bitget REST API | 免费 | 公共行情（价格/FR/OI/盘口），20 req/s |
| Binance REST API | 免费 | 公共行情（价格/FR/标记价格），20 req/s |

## 调试与测试

```bash
# 单次扫描测试
node src/index.js --once

# 开发模式（5分钟间隔）
node src/index.js --dev

# 检查配置
node -e "import('./src/config.js').then(m => console.log(JSON.stringify(m.getConfig(), null, 2)))"

# 测试 LLM 推理
node -e "import('./src/event-reasoner.js').then(m => m.reasonAboutEvents(...)).then(console.log)"

# 测试飞书推送
node -e "import('./src/alerter.js').then(m => m.sendAnomalyAlert(...))"

# 手动触发复盘（默认回溯7天）
node src/index.js --review

# 复盘回溯14天
node src/index.js --review --days=14
```

## 操纵手法知识（v3.7 新增）

以下知识来自 @agintender 合约算法镰刀系列文章，用于增强雷达的操纵识别能力。这些是**中性客观的市场机制知识**，不是投资建议。

### 核心比率指标

| 比率 | 含义 | 异常阈值 |
|------|------|---------|
| OI/MC | 持仓量/市值，衡量衍生品 vs 现货力量 | >1.0 = 极强投机 |
| Vol/Holder | 人均交易额，衡量交易真实性 | 异常高 = 对倒刷量 |
| 24h Vol/MC | 换手率，按小时分布看是否集中刷量 | 突然尖峰 = 搞事 |

### 操纵模式速查

| 模式 | 核心机制 | 关键信号组合 |
|------|---------|------------|
| 数据盘 | 高FDV+低流通+筹码集中 → 现货控盘 → 合约收割 | rug_risk + OI/MC>1 + 筹码集中 |
| FR武器化 | 极端FR抽血 + 轧空螺旋 | FR极负 + OI↑ + 散户空头>60% |
| 下架操纵 | 下架公告→空头拥挤→现货真空→反向拉高 | 下架新闻 + FR极负 + LP骤降 |
| 跨所操纵 | 小所堆OI→现货拉盘→套利者接盘 | Vol/OI异常低 + 跨所价差大 |

### 阶段判断（地址增长 vs 价格变化）

| 价格变化 | 地址变化 | 判断 |
|---------|---------|------|
| ↑大 | ↑小 | 自拉自演，筹码没散出 |
| 横盘 | ↑大 | 出货阶段，庄在派发 |
| ↓ | 不变 | 散户被套，庄已跑完 |
| ↓ | ↓ | 恐慌出逃 |

## 改动规范

1. **改动前** 先读相关文件，理解现有逻辑
2. **改动后** 更新 `CHANGELOG.md`
3. **推送相关改动** 必须验证推送格式符合标准
4. **新增依赖** 需要考虑成本影响
5. **删除功能** 优先标记 @deprecated 而不是直接删除
6. **不要过度工程** — 只做用户要求的改动，不要"顺便"重构
