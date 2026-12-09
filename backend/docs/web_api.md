> 2026-11-08 数据链路迁移：预览与建池直接读取 ClickHouse，研究任务读取不可变 Parquet 快照。本页旧端点示例保留业务结构，实际面板获取统一经快照层，不再依赖本地主缓存。`GET /api/data/master` 名称为兼容保留，返回 ClickHouse 统计及 `snapshot_count`、`latest_snapshot_at`，不代表本地 master 状态。数据总览的导入 mock 已移除。

# Web API 数据清单与技术栈（React 前端接入）

> 更新时间：2026-12-06（因子组合增加行业中性 / 缓冲带 / 分位数 / 阈值选股，见 §2.13；2026-11-09 因子组合接入 Web：等权组合、历史清单、最新一期选股与刷新选股清单；此前 2026-10-27 股票池、因子生成与回测全部切公司 ClickHouse，见 §2.8；同日股票池删除 `DELETE /api/pools/{pool_id}` + 前端删除/模板新建，见 §2.8.1；同日手动回测接入真实后台任务，见 §2.10；同日晚间结果详情页改为只读真实结果，见 §2.11）｜ 后端代码：`backend/api/` ｜ 前端接入层：`frontend/src/api/client.ts`
> 相关：README「Web API（React 前端用）」、`quantops/README.md`、`progress.md`「2026-10-10 React 原型接入只读 API（第一步）」「2026-10-10 展示端点切换 ClickHouse 实时数据」「2026-10-14 算子抽成独立库 quantops」「2026-10-15 后端日志落盘」「2026-10-20 股票池接入公司数据库真实股票」「2026-10-25 MySQL 集中存档」「2026-10-25 因子批量回测接入 Web」「2026-10-27 股票池 MySQL 主读 + 删除/模板新建」「2026-10-27 全链路切换公司 ClickHouse」「2026-10-27 手动回测 + 结果详情页接真实结果」「2026-11-09 因子组合等权改造 + 最新选股清单」

## 1. 架构总览

```
浏览器（React 前端 :8443）
   └─ fetch /api/*  →  Vite dev proxy（/api → 127.0.0.1:8000）
          └─ FastAPI（backend/api，:8000，GET + POST + DELETE）
                 ├─ 数据总览 / 数据字段 / 股票列表 / 股票池候选 → repositories/clickhouse.py
                 │        └─ ClickHouse HTTP（<公司ClickHouse地址>:8123，dws.ll_stock_daily_sharing + dim.stock_main_info_fd，实时）
                 ├─ 建池选样 / 因子面板 / 回测面板 → custom_bt/company_source.py
                 │        └─ 同一 ClickHouse（只读 SELECT；面板直接 FORMAT Parquet 落盘）
                 ├─ 股票池 → MySQL `pools` / `pool_codes` 优先，连不上回退 var/data_cache/pools/
                 ├─ 操作符 / 因子运行 / 回测结果 → 复用 custom_bt 现有函数 + 直接读本地文件
                 │        var/factor_runs/、var/outputs/saved_backtests/
                 ├─ POST /api/pools、/api/factor-generations、/api/factor-backtests、
                 │   /api/factor-compositions、/api/manual-backtests
                 │        → create_platform_job + workers/job_runner.py 子进程
                 │        var/outputs/jobs/<job_id>/ → create_pool_from_company / run_factor_generation /
                 │        backtest_accepted_factors / compose_factors / run_manual_backtest
                 └─ DELETE /api/pools/{pool_id}?confirm=true
                          → 同步删除 MySQL 记录 + var/data_cache/pools/<pool_id>/（不删因子运行/历史回测）
```

- **ClickHouse 唯一事实源**：数据总览 / 字段 / 股票列表 / 股票池候选与建池选样查询公司库（只读 HTTP，见 §2.7），研究面板使用不可变快照。股票池列表/详情优先读 MySQL，未配置或连不上时回退本地 `var/data_cache/pools/`；因子运行与回测结果仍读本地文件（结果目录）。
- **数据源签名固定**：公司库为 `clickhouse:dws.ll_stock_daily_sharing`；旧本地缓存池的 manifest 没有 `data_source`，仍按本地数据源读取以兼容历史池/因子运行。新建池、因子运行与回测的 manifest 都记录 `data_source`。
- **写操作有 `POST /api/pools`、`POST /api/factor-generations`、`POST /api/factor-backtests`、`POST /api/factor-compositions`、`POST /api/manual-backtests`、`DELETE /api/pools/{pool_id}`**：五个 POST 只创建后台任务（202 + job_id），由子进程执行，不在 API 进程内同步运行（子进程同样只对 ClickHouse 执行 `SELECT`）；`DELETE` 是同步操作（需 `confirm=true`），同时清理 MySQL 与本地目录，不级联删除因子运行 / 历史回测。
- **因子回测结果按批次版本化**：`var/outputs/saved_backtests/factor/<pool_id>/<run_id>/<backtest_id>/<factor_id>/`，`backtest_id` 即平台任务 job_id；同一因子运行用不同参数重复回测不会覆盖历史批次（§2.9）。
- 端口：后端 8000（`QL_API_HOST` / `QL_API_PORT` 可改），前端 8443（`PORT` 可改），代理目标用 `QL_API_TARGET` 覆盖。
- 实时数据源凭据：环境变量 `QL_CH_PASSWORD`（及可选 `QL_CH_HOST/PORT/USER`）优先，其次 `configs/clickhouse.local.env`（已 gitignore）；未配置时所有依赖公司库的端点（三个展示端点、三个候选端点、`POST /api/pools`、公司库池的 `POST /api/factor-backtests` / `POST /api/manual-backtests`）返回 503 + 中文原因，其余端点不受影响。

## 2. 已接入的真实数据（逐个端点）

| 端点 | 前端页面 | 真实来源 | 实测内容 |
| --- | --- | --- | --- |
| `GET /api/data/master` | 数据总览 | **ClickHouse 实时**（`dws.ll_stock_daily_sharing`） | 1736.9 万行 / 5589 只 / 1990-12-19 ~ 2026-10-09 / 70 可用字段 |
| `GET /api/data/fields` | 数据字段 | **ClickHouse 实时**（`system.columns`，行情表 + dim 表） | 70 个字段（含中文说明与「面板可用」标记） |
| `GET /api/data/stocks` | 股票列表 | **ClickHouse 实时**（逐股聚合 + `dim.stock_main_info_fd` 名称/行业/上市信息） | 5589 只个股（含名称，实测以当日数据库为准） |
| `GET /api/universe/options` | 股票池筛选 | **ClickHouse 实时**（行情聚合 + dim 行业/上市信息） | 行业/市场/板块分布与缺失数；候选不再与本地缓存取交集 |
| `GET /api/universe/stocks` | 股票池预览 | **ClickHouse 实时**（同一份快照，Python 过滤 + 分页） | 候选清单 + 服务端分页 |
| `GET /api/universe/codes` | 股票池已选预览（全选/反选） | **ClickHouse 实时**（同一份快照，仅返回代码） | 当前筛选下全部匹配代码（跨页全选/反选） |
| `POST /api/pools` | 股票池提交 | 候选与选样统计直接查 ClickHouse（`create_pool_from_company`），成功后写 MySQL | 202 + `job_id`（后台任务） |
| `GET /api/jobs/{job_id}` | 建池任务状态 | `var/outputs/jobs/<job_id>/status.json` | queued / running / finished / failed |
| `GET /api/operators` | 操作符 | `expressions.list_operators()` + `operator_registry` | 75 个去重算子（82 个手动名字，中文分类/说明） |
| `GET /api/pools` `/{pool_id}` | 因子股票池 | **MySQL 优先**（`pools.manifest` + `pool_codes`），回退 `var/data_cache/pools/*/manifest.json` + `codes.txt` | 5 个股票池；响应带 `storage` 标记 |
| `DELETE /api/pools/{pool_id}?confirm=true` | 股票池详情抽屉 | 同步删除 MySQL `pools/pool_codes/pool_candidates/pool_stats` + 本地池目录 | 返回 `deleted_local/deleted_mysql/warnings` |
| `GET /api/factor-runs` `/{run_id}` | 因子回测（运行选择）/ 因子生成（运行历史） | **本地 `var/factor_runs/` + MySQL `factor_runs` 合并**：本地 `factor_run.json` + `accepted_factors.jsonl`，MySQL 提供训练元数据与跨机器记录 | 合格因子清单、生成指标、训练时长 / 设备 / 超参数 |
| `POST /api/factor-backtests` | 因子回测（提交） | 复用 `backtest_accepted_factors`，按 pool/run 绑定的快照读取面板（旧 local 来源拒绝执行） | 202 + `job_id`（后台任务） |
| `GET /api/factor-backtests` `/{backtest_id}` `/.../files/{file}` | 因子回测（批次结果） | `var/outputs/saved_backtests/factor/<pool>/<run>/<backtest_id>/` | 批次汇总行、失败明细与 CSV 下载 |
| `POST /api/factor-compositions` | 因子组合（提交） | 多个已确认 factor run + 快照面板，复用 `compose_factors` 后台任务（等权 1/N） | 202 + `job_id`（后台任务） |
| `GET /api/factor-compositions` `/{composition_id}` `/.../screen` | 因子组合（结果与最新选股） | `var/outputs/saved_backtests/composite/<pool_id>/<composition_id>/` | 权重、多规模指标、最新一期 TopK 选股清单 |
| `POST /api/factor-compositions/{composition_id}/screen/refresh` | 因子组合（刷新选股清单） | 复用该规模权重 + 重新加载最新面板（不重跑组合回测） | 同步返回指定信号日的次日可买状态，并覆盖 `latest_screen.json/.csv` |
| `POST /api/manual-backtests` | 手动回测（提交） | 股票池本地目录优先、MySQL 兜底；按 manifest 绑定的快照读取面板（旧 local 来源拒绝执行），后台执行 `run_manual_backtest` | 202 + `job_id`（后台任务） |
| `GET /api/jobs/{job_id}` | 手动回测（进度） | `var/outputs/jobs/<job_id>/status.json` 的 `progress.stage` + `message` | loading_panel → evaluating → running → finished |
| `GET /api/results/detail?run_key=...`、`GET /api/results/file` | 手动 / 因子回测结果 | 任意层级的结果目录（`run_key` 相对路径） | 手动结果 `manual/<job_id>/<run_name>` 直接复用详情/下载 |
| `GET /api/results` `/{run_name}` `/{run_name}/files/{file}` | 回测结果（兼容旧扁平名） | `var/outputs/saved_backtests/*/` | 1 个已保存回测（含净值/指标/文件下载） |

### 2.1 数据总览（实时，实测 2026-10-10）

来源 SQL：`SELECT toString(count()), toString(uniqExact(code)), min(timestamps), max(timestamps) FROM dws.ll_stock_daily_sharing WHERE category='stock'`（冷查询 2.9s）。

- **17,368,843 行 / 5,589 只**，区间 **1990-12-19 ~ 2026-10-09**（全历史口径，含退市）
- 股票池筛选直接查询公司库；生成、回测和组合通过 `repositories/snapshot_store.py` 固定 Parquet 数据版本
- 字段数与字段页共用同一份实时目录（见 2.2），两页数字一致；前端「可用字段」卡片即此数

### 2.2 字段目录（70 个，实时）

来源：`system.columns` 查 `dws.ll_stock_daily_sharing`（去掉 `code` / `timestamps` 两个行标识列，66 列）+ `dim.stock_main_info_fd` 的 4 列（`ListedDate` / `ListedSector` / `ListedState` / `ChiNameAbbr`），按库内列序返回。

- 中文说明优先级：`v_stock_daily_full_字段说明.md` → 库内列注释（70 个里有 49 个库自带注释）→「暂无字段说明」
- 类型为库内原始类型压缩显示（`Nullable(Decimal(18, 2))` → `Decimal(18,2)?`）；示例：`close` 收盘价、`vol` 成交量（说明里标注「回测面板中名为 volume」）、`Ifsuspend` 是否停牌、`ListedDate` 上市日期
- 每行带 **「面板」标记**：该字段能否进入因子/回测面板（公司库侧字段映射见 `company_source.DEFAULT_PANEL_FIELDS`，`vol` 在面板中名为 `volume`，`vwap` 由 `amount / vol` 计算）。实测 **44 个「面板可用」/ 26 个「仅数据库」**

### 2.3 股票列表（5589 只，实时，冷查询 3.6s）

来源：`dws.ll_stock_daily_sharing` 按 `code` 分组聚合（行数 / 起止日期 / 最新收盘价、成交量、成交额、最新停牌，取 `argMax(..., timestamps)`），名称/行业/上市信息来自 `dim.stock_main_info_fd`。

- 每只返回：`code / name / rows / start_date / end_date / latest_date / latest_close / latest_volume / latest_amount`，以及 2026-10-20 起新增的 `industry / sector / listed_state / listed_date / latest_ifsuspend`（与候选池共用同一份 `live_stock_rows` 快照；市场/板块由代码前缀推导后仅出现在候选端点）
- 示例（2026-10-10 实测）：`000001` 平安银行 8824 行 1991-04-03 ~ 2026-10-09 最新收 11.59；`600519` 贵州茅台 6083 行（2001-08-27 起）最新收 1263.00；`300750` 宁德时代 2012 行（2018-06-11 起）；`920879` 88 行（2026-03-27 ~ 2026-08-05，次新股/已停止更新）
- 5589 只中 360 只没有简称（退市 / 不在 dim 表），页面显示 `—`（如 `000004`、`000584`）；搜索支持代码和名称（如「平安」）
- 与本地缓存口径的差异：缓存是 2021 年起、5432 只；实时是全历史（含退市），因此行数、股票数、最新日期都更大
- 该端点与股票池候选共用 `stock_rows` 快照（默认 300s，`QL_CH_UNIVERSE_TTL` 可调）；响应里的 `cached / queried_at` 标明本次是否命中缓存。`QL_CH_CACHE_TTL=0` 不会关掉这份候选快照。

### 2.4 操作符（75 个去重 / 82 个手动名字）

来源：`expressions.list_operators()` 与 `operator_registry` 合并，经 `enrich_operators` 补中文分类与说明。

> 2026-10-14 起，这两个函数的实现已搬到独立库 **`quantops/`**（算子唯一实现，库路径 `../quantops`）：`adapters/expressions.py` 与 `adapters/operator_registry.py` 只剩转发，`expressions.OPERATORS is quantops.operators.OPERATORS`。**本端点响应逐字节不变**（迁移前后 `/api/operators` JSON diff 为空）。改算子请去 `quantops/quantops/operators.py`；`custom_bt/docs.py` 仍是中文元数据的源头（`quantops/metadata.py` 存副本，两边由 `tests/test_quantops_metadata_parity.py` 锁死）。

- 分类分布：时间序列 36、数学运算 18、逻辑判断 12、横截面 6、分组 6、信号转换 2、向量 2
- 其中 **62 个**可进入因子生成（页面显示「可生成」标签）

### 2.5 股票池（1 个：liquid_500）

来源：`var/data_cache/pools/liquid_500_864dc25f/`（manifest.json + codes.txt）。

| 项目 | 值 |
| --- | --- |
| 池 ID / 名称 | `liquid_500_864dc25f` / liquid_500 |
| 成分数 | 500（top_n 500，剔除停牌） |
| 选样窗口 | 2021-06-18 ~ 2024-07-26，共 755 个交易日 |
| 过滤条件 | 上市满 250 天、有效行 ≥ 680、覆盖率 ≥ 0.9 |
| 实际覆盖率 / 平均成交额 | 99.87% / 8.107 亿元 |
| 状态 / 数据签名 | active / `8afffe05f056f5cb…`（与 master 一致） |

详情端点额外返回 500 个成分代码（示例：300750、600519、300059、002594、601012），前端抽屉展示前 24 个。

2026-10-20 起新建的池（`POST /api/pools`）manifest 还会带 `provenance`（来源表/端点、查询时间、筛选条件、匹配/建池统计）和 `strict_top_n`；两者不参与 `pool_id` 哈希。2026-10-27 起公司库池还会带 `data_source: "clickhouse"` 与固定签名 `clickhouse:dws.ll_stock_daily_sharing`。老池没有这些字段，接口按本地数据源兼容读取。

### 2.6 已保存回测（结果列表 / 详情）

来源：`var/outputs/saved_backtests/`（`rglob` 找到的每个 `manifest.json + summary.json + daily_report.csv`）。当前工作区有 40 条：历史 `web_run`、因子批次结果、手动回测结果；结果页只展示这些真实结果，不再有 mock 演示任务。

- 每条结果都带 `run_key`（结果目录相对 `var/outputs/saved_backtests` 的路径，也是 MySQL `backtests` 主键），默认按 `created_at` 倒序展示，可下拉切换。
- 净值统一归一化为 `daily_report.csv.account / initial_cash`；`drawdown` 与年度指标转百分比。**两种 config 形状必须兼容**：手动回测是 `config.backtest` 嵌套，因子/旧版结果是扁平 config；两者缺 `initial_cash` 时才回退 1.0。
- 详情额外返回 `data_source`（手动回测写 `clickhouse`，旧结果为空）与 manifest 白名单内的真实文件（名称/大小/更新时间），下载走 `GET /api/results/file?run_key=...`。
- 前端「研究备注」只写本机 `localStorage`（key 为 `quantlab:result-note:<run_key>`），页面已注明作用域，不会写后端或 MySQL。
- ⚠️ 历史 `web_run` 是链路验证用的演示跑批（累计 -100%），**不代表任何策略结论**。

`GET /api/results` 的每条结果都带 `run_key`；因子批次结果是多级路径，前端必须用 `run_key` 调 `GET /api/results/detail` / `GET /api/results/file`，不能再把 `run_name` 当路径。`/api/results/{run_name}` 仅保留给旧扁平结果。

### 2.7 实时数据源（ClickHouse HTTP 只读）

实现：`repositories/clickhouse.py`（**纯 stdlib urllib，无新依赖**）。展示端点与股票池候选共用一份连接与缓存。

| 配置项 | 默认值 | 环境变量 |
| --- | --- | --- |
| 主机 / 端口 | `<公司ClickHouse地址>` / `8123` | `QL_CH_HOST` / `QL_CH_PORT` |
| 用户 | `<用户名>` | `QL_CH_USER` |
| 密码 | 无（**必填**，缺失即 503） | `QL_CH_PASSWORD` |
| 连接超时 | 30s | `QL_CH_TIMEOUT` |
| 查询最大执行时间 | 20s | `QL_CH_MAX_EXECUTION_TIME` |
| 数据缓存 TTL | 60s | `QL_CH_CACHE_TTL` |
| 候选快照 TTL | 300s | `QL_CH_UNIVERSE_TTL` |
| 表结构缓存 TTL | 300s | `QL_CH_SCHEMA_TTL` |
| 启动预热 | 开 | `QL_CH_PREWARM=0` 关闭 |

- **凭据来源**：环境变量优先 → 其次 `configs/clickhouse.local.env`（`KEY=VALUE`，支持 `#` 注释与引号，**按 `utf-8-sig` 读以容忍记事本 BOM**）。该文件已被 `.gitignore` 的 `**/*.local.env` 忽略，**密码不写入任何文档或提交文件**。
- **4 个缓存 key**（key 级锁 + 双检 + single-flight，并发只打一次库）：`master_stats`（60s）、`field_catalog`（300s，schema 变更不频繁）、`dim_profiles`（300s，名称/行业/上市信息）、`stock_rows`（`universe_ttl`，默认 300s，合并 dim 后的逐股快照）。`QL_CH_CACHE_TTL=0` 可整体禁用展示缓存；候选快照用独立的 `QL_CH_UNIVERSE_TTL`，不受它影响。
- **本部署的缓存组合**（`configs/clickhouse.local.env` 里 `QL_CH_CACHE_TTL=0` / `QL_CH_SCHEMA_TTL=0` / `QL_CH_PREWARM=0`）：`master_stats` / `field_catalog` / `dim_profiles` 不缓存，每次请求都真查库；`stock_rows`（股票列表 + 股票池候选）用独立的 `QL_CH_UNIVERSE_TTL`（默认 **300s**），命中时响应 `cached: true`。*同一瞬间* 的并发重复请求（开发态 React.StrictMode 会把每页请求发两次）仍会合流成一次查询——第二次请求直接采用并发中的那次结果，不会拿到旧数据，也不会把 3.6 秒的全市场聚合白打两遍。
- **失败即报错、不静默回退**：未配密码 / 认证失败 / 网络不可达 → **503** + 中文原因；库端 SQL 报错 → **502** + 截断后的库错误正文（经密码脱敏）。前端 `LoadGate` 会把这行 `detail` 直接显示在页面上。
- **只读双保险**：SQL 全为模块常量（请求参数绝不拼进 SQL）+ 语句前缀白名单（`SELECT` / `WITH` / `DESCRIBE` / `SHOW` / `EXPLAIN`）与写类关键字黑名单。
- **禁系统代理**：查询走 `ProxyHandler({})` 显式绕过系统代理（公司网里带代理变量时否则会被劫持），连接类失败自动重试 1 次（0.5s），超时与 4xx/5xx 不重试。
- **实测查询耗时（含网络）**：总览聚合 **2.9s** / 字段目录 **0.1s** / 全市场逐股聚合 **3.6s**。2026-10-14 在展示缓存全关时实测两次串行请求 2.88s / 2.50s，均 `cached: false`；`stock_rows` 自 2026-10-20 起默认缓存 300s，命中时 <100ms，首次或过期后的请求仍约 3.5s。

### 2.8 股票池候选与建池（2026-10-20，2026-10-27 全部切公司库）

候选与建池链路（不再经过 `var/data_cache/master`）：

```
ClickHouse 行情聚合 + dim 行业/上市信息
  → GET /api/universe/options / /api/universe/stocks（Python 过滤 + 分页）
  → React 股票池页候选预览 / 已选预览
  → POST /api/pools（202 + job_id）
  → 子进程 create_pool_from_company：
      selection_days / selection_stats（同窗口、同停牌/上市天数口径）
      → 覆盖率 + 平均成交额排序 → codes.txt / manifest.json / MySQL
  → GET /api/jobs/{job_id} 轮询 → 刷新已有股票池
```

**`GET /api/universe/options`**：返回全库 `industries / exchanges / boards / sectors / listed_states` 的 `{value,label,count}`、缺失数量 `missing`、`total`、`data_source:"clickhouse"`、`ready:true`；筛选下拉框直接用这份分布。为兼容旧响应仍返回 `master_total / creatable_total / excluded_total`，但三者恒等于 `total / total / 0`。

**`GET /api/universe/stocks`**（参数均可重复）：`industries / exchanges / boards / sectors / listed_states / q / min_listed_days / as_of / limit(≤500) / offset`。

- `matched_total` 与 `total` 都是 facet 过滤后的数量（不再有 `master_only`）；响应带 `data_source:"clickhouse"`。
- `items` 每项含 `code / name / industry / industry_code / exchange / exchange_label / board / board_label / sector / listed_state / listed_date / rows / start_date / end_date / latest_date / latest_close / latest_volume / latest_amount / latest_ifsuspend / creatable`。`creatable` 恒为 `true`（兼容前端字段）；`industry` 是申万一级行业名称（筛选与下拉框都用它），`industry_code` 是 `FirstIndustryCode`。
- 不再有 `excluded_examples / n_excluded / n_creatable`：公司库里的股票全部可建池。

**`GET /api/universe/codes`**：参数与 `/api/universe/stocks` 相同（不含 `limit/offset`），返回 `{codes, total, matched_total, data_source, as_of, cached, queried_at}`，即当前筛选下全部匹配代码。供预览表格跨页「全选 / 反选」，响应只有代码，5k 只约几十 KB。

**已选预览（React）**：候选列表每行提供「加入 / 移出」，工具栏「全选 / 反选 / 加入本页 / 清空已选」；已选股票跨页、跨筛选保留，切换筛选不会清空，建池时以已选股票为准并显示「已选 N 只 / 当前筛选 M 只」。已选为空时禁用建池按钮；不再使用表格 checkbox。反选只作用于当前筛选，其他筛选下已选的股票保持不变。

**`POST /api/pools`**（202）：

```json
{
  "name": "bank_pool", "selection_start": "2024-01-01", "selection_end": "2024-06-30",
  "industries": ["银行"], "exchanges": [], "boards": [], "sectors": [], "listed_states": [],
  "q": "", "min_listed_days": 250, "top_n": 30, "min_coverage": 0.9,
  "exclude_suspended": true, "overwrite": false,
  "selected_codes": ["600036", "601398"]
}
```

`selected_codes` 省略 = 使用筛选结果中的全部匹配股票；传入列表 = 已选/手动选择，直接作为建池集合（不要求命中当前筛选，切换筛选后保留的股票仍会建池，但仍需存在于公司库股票列表）；显式空列表 = 422，避免静默退化成全选。不在公司库股票列表中的代码会被忽略并写入 `warnings`；全部无效则 422。`provenance` 含 `source:"clickhouse"`、`daily_table`、`dim_table`、`filters`、`matched_total`、`selection_mode`（`all` / `manual`）与 `selected_total`。

返回 `{job_id, status:"queued", operation:"create_pool", warnings:[...], request_summary:{...}}`，不回传全部代码。服务端行为：

1. 校验池名（`[A-Za-z0-9_.\-一-鿿]+`、≤64 字符，防路径穿越）、日期、TopN、覆盖率；
2. 按公司库筛选；空匹配 → 422 + 中文原因（不再检查本地缓存是否就绪）；
3. 以显式 `codes` 提交 `create_pool` 任务，payload 带 `data_source:"clickhouse"` 且不需要 `store_dir`（`strict_top_n=False`：候选不足 TopN 时按实际数量建池）；`provenance` 写入 manifest 但不参与 pool_id 哈希；
4. 子进程 `create_pool_from_company` 直接查公司库统计窗口内交易日数、每只股票有效行数与平均成交额，按同一覆盖率/排序规则选样；manifest 写入 `data_source:"clickhouse"` 与签名 `clickhouse:dws.ll_stock_daily_sharing`；
5. `workers/job_runner.py` 用子进程运行 `cli run-platform-job`，日志写 `var/outputs/jobs/<job_id>/runner.log`。

**`GET /api/jobs/{job_id}`**：读 `status.json`，返回 `job_id / operation / status / message / updated_at / result / progress`；不存在或路径穿越 → 404。

#### 2.8.1 删除股票池（2026-10-27）

**`DELETE /api/pools/{pool_id}?confirm=true`**（同步，非后台任务）：

- 未带 `confirm=true` → **400**，防止误删；
- 先删 MySQL：`pool_stats → pool_candidates → pool_codes → pools`（无外键，按明细到主表顺序；`mysql_store.delete_pool`）；
- 再删本地目录 `var/data_cache/pools/<pool_id>/`（只删含 `manifest.json` 的目录，路径经 `_safe_child` 校验）；
- MySQL 未配置/连不上时只删本地，返回 `mysql_configured=false` 并在 `warnings` 里说明；MySQL 删除抛错时 → **502** 且不动本地文件，避免只删一半；
- 两侧都不存在 → **404**；只存在一侧（例如同事机器上只有 MySQL 记录）→ 删存在的这一侧并成功返回；
- `var/factor_runs/` 与 `var/outputs/saved_backtests/factor/<pool_id>/` **不级联删除**，只通过 `warnings` 提示仍有 N 个因子运行 / 历史回测引用该池。

返回：

```json
{
  "pool_id": "bank_pool_1a2b3c4d",
  "deleted_local": true,
  "deleted_mysql": true,
  "mysql_configured": true,
  "warnings": ["1 个因子运行仍引用该池（因子运行文件未删除）"]
}
```

前端入口：股票池页 → 点行打开详情抽屉 → 「删除股票池」（`Popconfirm` 二次确认）→ 调 `api.deletePool` → 成功后关闭抽屉并刷新列表。抽屉里的「以此为模板新建」会把该池的筛选条件、窗口与参数回填到左侧创建表单（名称加 `_copy` 后缀），改名即可创建**新池**——`pool_id` 由名称 + 参数 + 代码哈希生成，所以「修改」现有池的语义永远是新建一个新池，而不是原地更新。

口径与边界：

- **行业只做单级**（`dim.stock_main_info_fd.FirstIndustryName`，即申万一级行业；`FirstIndustryCode` 留作追溯）。注意 `Industry` 列是细分行业编码（实测 337 个取值），不是单级行业；四级行业表 `stock_industry_fd` 不在本轮范围。
- **市场/板块由代码前缀推导**（沪/深/北 + 主板/创业板/科创板/北交所），不依赖 `market_code`（本地实测该列是数据商标识 `新华财经`）。`ListedSector / ListedState` 只作为「库内原始编码」高级筛选原样暴露，不猜业务含义。
- **停牌口径**：候选预览只展示 `latest_ifsuspend`，不按它过滤；建池时的停牌过滤仍由 `create_pool` 在整段筛选窗口逐行处理，避免两处口径冲突。
- **缓存**：候选使用 `stock_rows` 快照（`QL_CH_UNIVERSE_TTL`，默认 **300s**），因此部署里 `QL_CH_CACHE_TTL=0` 时筛选预览也不会每次重打 3.5s 全市场聚合；`dim_profiles` 用 `QL_CH_SCHEMA_TTL`。
- **池 ID 稳定性**：`provenance / strict_top_n` 只写 manifest，不进入 `manifest_base`，同一组选样参数/代码的 `pool_id` 与历史一致。

### 2.9 因子运行列表与批量回测（2026-10-25）

链路：

```
var/factor_runs/<run_id>/（factor_run.json + accepted_factors.jsonl）
  → GET /api/factor-runs、GET /api/factor-runs/{run_id}（React 选择运行与合格因子）
  → POST /api/factor-backtests（202 + job_id；可只回测勾选因子）
  → workers/job_runner.py 子进程 → backtest_accepted_factors
  → var/outputs/saved_backtests/factor/<pool_id>/<run_id>/<backtest_id>/<factor_id>/
  → GET /api/factor-backtests/{backtest_id} 轮询后展示批次结果
```

**`GET /api/factor-runs?pool_id=<可选>&limit=100`**：扫描 `var/factor_runs/`（API 默认工作区根目录下，`QL_FACTOR_RUNS_ROOT` 可覆盖）中含 `factor_run.json` 的目录，同时读 MySQL `factor_runs` 表（`mysql_store.fetch_factor_runs`），按 `run_id` 合并后按 `created_at` 倒序返回：

```json
{
  "total": 11,
  "runs": [{
    "run_id": "pool_a_20261025_ab12cd34",
    "pool_id": "bank_pool_1a2b3c4d",
    "run_name": "bank_ppo",
    "job_id": "20261025_093000_ab12cd34",
    "device": "cuda",
    "started_at": "2026-10-25T09:30:00",
    "finished_at": "2026-10-25T09:41:12",
    "duration_seconds": 672.4, "training_seconds": 618.9, "timesteps": 2048,
    "target_factor_count": 50, "max_attempts": 100000, "rollout_timesteps": 2048,
    "seed": 0, "target_horizon": 20, "max_backtrack_days": 100, "max_future_days": 20,
    "split_days": {"train": 147, "valid": 47, "test": 47},
    "hyperparameters": {"target_factor_count": 50, "quality": {"min_train_ic": 0.05}},
    "fields": ["close", "volume"], "operators": ["add", "div"], "operator_mode": "selected",
    "n_stocks": 300, "storage": "mysql+local", "local_available": true,
    "accepted_count": 3, "attempts": 5120, "target_reached": false, "attempts_exhausted": false
  }],
  "source": "mysql",
  "mysql_error": null
}
```

- `source="local"` 表示 MySQL 不可用（此时 `mysql_error` 给出原因），列表仍返回本地记录；`storage` 为 `mysql+local` / `mysql` / `local`。
- `local_available=false` 的记录只存在于 MySQL（例如同事机器的运行）：可以查看元数据，但本机没有 `accepted_factors.jsonl`，不能提交因子回测；前端回测运行列表会过滤掉这类记录。
- `limit` 默认 100、最大 500；`accepted_count` 优先按 `accepted_factors.jsonl` 实际行数统计。
- 旧运行没有训练计时时，`training_seconds` 可能为 `null`；`device` / 超参数会从对应 `var/outputs/jobs/<job_id>/platform_job.json` 的 `payload.generation_config` 回填，`duration_seconds` 由任务开始时间到完成时间计算。

**`GET /api/factor-runs/{run_id}`**：本地优先；本地存在时在列表字段基础上返回 `manifest` 与 `accepted_factors`，并用 MySQL 元数据补全训练字段。本地不存在但 MySQL 有记录时，用数据库行构造 summary，`accepted_factors` 来自 `factors` 表，`manifest` 来自数据库存档；两侧都没有 → 404，本地缺失且 MySQL 查询异常 → 503。每个因子的 `factor_id` 由 `factor_<序号>_<表达式 sha256 前 10 位>` 生成（`custom_bt.factor_backtest.factor_id`），预览与回测共用同一算法，因此前端勾选的 ID 可以直接提交。每条记录同时返回 `canonical_expression / backtest_expression`（本地文件缺这两列时按 `expression` 现算；MySQL-only 记录直接读 `factors` 表）。

**`POST /api/factor-backtests`**（202）：

```json
{
  "factor_run_id": "pool_a_20261025_ab12cd34",
  "factor_ids": ["factor_0001_1a2b3c4d5e"],
  "start_date": "2022-01-01", "end_date": "2025-12-31",
  "top_k": 50, "initial_cash": 100000000,
  "buy_cost": 0.0015, "sell_cost": 0.0015, "slippage": 0.0005,
  "min_cost": 5, "max_weight_per_stock": 0.02
}
```

- `factor_ids` 省略或不做限制 = 回测全部合格因子；传列表 = 只回测选中因子（显式空列表 → 422）。未知 ID、空 accepted 文件、数据签名与数据源不一致 → 422。数据源按因子运行/股票池 manifest 的 `data_source` 解析：公司库任务使用快照；旧 local 池返回明确重建提示。
- 日期缺省优先用因子运行 `runtime_manifest` 里 `panel.date_min/date_max`（实际生成面板的区间），没有时回退数据源全库区间；区间与数据源无交集 → 422，部分超出 → 200 + `warnings`（实际按数据源可用区间计算）。
- `top_k` 1–1000；`initial_cash > 0`；`buy_cost / sell_cost / slippage ∈ [0, 0.1]`；`min_cost ≥ 0`；`max_weight_per_stock ∈ (0, 1]`。
- 服务端只把**白名单参数**写进任务 payload（master/pool/factor run/output 路径全部由服务端常量给出，客户端不能指定路径）；任务由 `create_platform_job(..., "backtest_factors", ...)` 创建并 `spawn_platform_job` 起子进程。
- 返回 `{job_id, backtest_id, status:"queued", operation:"backtest_factors", factor_run_id, pool_id, accepted_total, selected_total, warnings, request_summary}`；`backtest_id` 与 `job_id` 相同，是输出目录的版本后缀。

**执行与进度**：`platform_jobs` 在调用 `backtest_accepted_factors` 前注入 `backtest_id=job_dir.name` 和 `progress_callback`。每个因子处理完写一次 `status.json.progress`：

```json
{
  "stage": "running | finished", "pool_id": "...", "factor_run_id": "...",
  "backtest_id": "...", "accepted_count": 5, "selected_count": 3,
  "processed": 2, "completed": 1, "failed": 1, "current_factor_id": "factor_0002_..."
}
```

`GET /api/jobs/{job_id}` 返回该 `progress` 与 `result`；前端按 `processed / selected_count` 显示进度条，完成后自动刷新批次列表。进度回调抛错只记 warning，不中断回测。

**输出与 `run_key`**：

```text
var/outputs/saved_backtests/factor/<pool_id>/<run_id>/<backtest_id>/
  factor_backtest_summary.csv      # 每个成功因子一行，含 run_key
  factor_backtest_failures.csv     # 失败因子与错误
  factor_backtest_manifest.json    # 批次汇总（backtest_id / 计数 / 参数 / run_key_prefix）
  <factor_id>/manifest.json        # 单因子结果，run_key 指向该目录
```

单因子 `run_key = factor/<pool_id>/<run_id>/<backtest_id>/<factor_id>`；批次 `run_key_prefix` 是去掉最后一段的路径。未传 `backtest_id` 的 CLI 调用仍写旧扁平目录 `factor/<pool_id>/<run_id>/`，兼容历史结果。

**`GET /api/factor-backtests?factor_run_id=...&pool_id=<可选>`**：列出该运行下的批次（读各批次 `factor_backtest_manifest.json`，按 `created_at` 倒序），返回 `{total, batches}`。**`GET /api/factor-backtests/{backtest_id}?factor_run_id=...`**：返回 `{batch, rows, failures}`；`rows` 来自汇总 CSV，并补齐 `run_key`，前端「查看结果」用 `navigate("result", undefined, row.run_key)`。**`GET /api/factor-backtests/{backtest_id}/files/{file_name}`**：只允许下载 `factor_backtest_summary.csv` / `factor_backtest_failures.csv` / `factor_backtest_manifest.json`，路径按 `_safe_child` 校验。

MySQL：批次汇总额外写入 `factor_backtest_runs`（主键 `backtest_id`，含 job_id / factor_run_id / pool_id / 区间 / TopK / 初始资金 / accepted、selected、completed、failed / output_dir / run_key_prefix / config / manifest / created_at），`backtest_accepted_factors` 尽最大努力同步，失败只记 warning。

### 2.10 手动回测（2026-10-27）

链路：

```
GET /api/pools（选择股票池，公司库池优先）
  → POST /api/manual-backtests（202 + job_id）
  → workers/job_runner.py 子进程 → custom_bt/manual_backtest.run_manual_backtest
  → 不可变 Parquet 快照（旧 local 池拒绝执行）→ evaluate_expression → run_backtest
  → var/outputs/saved_backtests/manual/<job_id>/<run_name>/
  → GET /api/jobs/{job_id} 轮询进度 → GET /api/results/detail?run_key=manual/<job_id>/<run_name>
```

**`POST /api/manual-backtests`**（202）：

```json
{
  "expression": "close / delay(close, 20) - 1",
  "pool_id": "bank_pool_20261020_ab12cd34",
  "run_name": "manual_momentum",
  "start_date": "2023-01-01", "end_date": "2025-12-31",
  "top_k": 50, "initial_cash": 100000000,
  "buy_cost": 0.0015, "sell_cost": 0.0015, "slippage": 0.0005,
  "min_cost": 5, "max_weight_per_stock": 0.02
}
```

- `expression` 支持中缀算术、`$field` 与算子别名；提交时先 `normalize_expression`，再用公司库面板字段白名单做 AST 校验（未知字段/算子/语法错误 → 422）。表达式长度 ≤ 2000。
- `pool_id` 必须指向已有股票池（可含中文，池 ID 由中文池名 + 参数哈希生成）；`run_name` 只允许中英文、数字、`_ . -`，≤ 64 字符，直接作为结果目录名（防路径穿越）。
- 数据源跟随池 manifest：公司库池通过统一快照层取数；旧 local 池返回明确重建提示。池签名与数据源签名不一致 → 422。
- 日期缺省用池的 `selection_start/selection_end`，没有再回退数据源起止；与数据源无交集 → 422，部分超出 → 200 + `warnings`（按数据源可用区间裁剪）。
- `top_k` 1–1000；`initial_cash > 0`；`buy_cost / sell_cost / slippage ∈ [0, 0.1]`；`min_cost ≥ 0`；`max_weight_per_stock ∈ (0, 1]`。
- 返回 `{job_id, status:"queued", operation:"manual_backtest", pool_id, data_source, run_name, expression, warnings, request_summary}`。

**执行与进度**：`platform_jobs` 把 `backtest_id=job_dir.name` 与 `progress_callback` 注入 `run_manual_backtest`，各阶段写 `status.json`：

```json
{
  "stage": "loading_panel | evaluating | running | finished",
  "pool_id": "...", "data_source": "clickhouse",
  "n_codes": 42, "rows": 53130, "n_stocks": 42,
  "expression": "close / delay(close, 20) - 1",
  "start_date": "2023-01-01", "end_date": "2025-12-31"
}
```

失败（表达式全 NaN、面板为空、数据源错误等）由子进程写 `failed` + `traceback`；进度回调抛错只记 warning，不中断回测。

**输出与 `run_key`**：

```text
var/outputs/saved_backtests/manual/<job_id>/<run_name>/
  manifest.json          # result_type=manual、run_key、pool_id、data_source、backtest_id
  summary.json           # 指标摘要（annual_return 等）
  daily_report.csv       # 每日净值 / 回撤
  annual_metrics.csv     # 年度指标
  trades.csv / positions.csv / summary.png（视引擎输出）
```

`run_key = manual/<job_id>/<run_name>`，写入 manifest 与 MySQL `backtests` / 子表；前端用 `GET /api/results/detail?run_key=` 打开结果预览，「完整结果」跳转到结果详情页。`GET /api/results` 的 `result_type` 为 `manual`，可与历史因子结果一起列出。

### 2.11 结果详情页（2026-10-27 起只读真实结果）

前端 `frontend/src/App.tsx` 的「结果详情」不再使用 mock 任务/演示数据：

- 结果列表来自 `GET /api/results`，默认打开 `created_at` 最新的一条；从手动回测或因子批次页带 `run_key` 进入时直接打开对应结果。下拉框只列真实结果。
- `RealResultView` 通过 `GET /api/results/detail?run_key=` 渲染指标卡、净值/回撤、年度图与年度表；参数区兼容两种 config：手动结果读 `config.backtest`，因子/旧版结果读扁平 `config`（`splitResultConfig`）。
- 标题区展示结果类型、股票池、`backtest_id`（手动任务 / 因子批次）、`factor_run_id` 与数据源标签（`clickhouse` → 公司库，其余 → 本地缓存，字段来自 `/api/results/detail` 的 `data_source`）。
- 文件区只列 manifest 白名单内真实存在的文件，点击用 `GET /api/results/file?run_key=...&file_name=...` 下载；研究备注仅存本机 `localStorage`。
- 没有真实结果时显示空状态与「去手动回测 / 因子回测」入口；列表或详情失败显示 Alert + 重试，不回退 mock。

### 2.12 因子生成（PPO，2026-11-02）

链路：

```
GET /api/factor-generations/defaults + GET /api/pools（选择真实股票池）
  → POST /api/factor-generations（202 + job_id / run_id）
  → workers/job_runner.py 子进程 → workers/job_dispatcher.py → run_factor_generation
  → prepare_factor_runtime（按 pool_id 导出面板 + train/valid/test memmap 缓存）
  → single_factor/runner.py：MaskablePPO 搜索表达式，评估器在 SEP 处打分并写入
    var/factor_runs/<run_id>/（accepted_factors.jsonl + factor_run.json）
  → GET /api/jobs/{job_id} 轮询 progress → GET /api/factor-runs/{run_id} 渲染合格因子
```

**`GET /api/factor-generations/defaults`**：读取 `configs/factor_generation.yaml`（按 mtime 缓存）。可传 `?pool_id=<股票池>`：传了就把 `train / valid / test` 按该池真实时间跨度（`manifest.selection_start ~ selection_end`，比例由 `split_ratios` 控制，默认 60% / 20% / 20%）连续切分；不传则使用 YAML 的固定 `splits` 兜底。股票池清单本地优先、MySQL 兜底，因此列表里仅存在于 MySQL 的池也能正常取默认值。

```json
{
  "data_source": "clickhouse",
  "fields": ["open", "close", "..."],
  "field_count": 368,
  "splits": {"train": {"cache_start": "2021-06-18", "cache_end": "2023-05-14"}, "valid": {}, "test": {}},
  "split_source": "pool",
  "split_ratios": {"train": 0.6, "valid": 0.2, "test": 0.2},
  "pool_window": {"start": "2021-06-18", "end": "2024-07-26"},
  "warnings": [],
  "quality": {"min_coverage": 0.9, "min_train_ic": 0.05, "min_valid_ic": 0.04, "min_icir": 0.5, "score_ic_weight": 0.5, "score_rank_ic_weight": 0.3, "score_icir_weight": 0.2},
  "max_backtrack_days": 100, "target_horizon": 20, "max_future_days": 20,
  "target_factor_count": 50, "max_attempts": 100000,
  "rollout_timesteps": 2048, "seed": 0, "device": "auto"
}
```

`fields` 是面板列名（`fund_*` / `val_*` / `deriv_*` 等别名），与 `GET /api/data/fields` 的 `panel_alias` 一致；可原样提交。`split_source=pool` 表示切分来自股票池真实跨度；`config` 表示池缺少有效起止日期、回退到 YAML（同时返回 `warnings`）。

**`POST /api/factor-generations`**（202）：

```json
{
  "pool_id": "<POST /api/pools 返回的真实股票池>",
  "run_name": "industry_bank_ppo",
  "fields": ["close", "volume", "fund_ROE"],
  "operators": ["add", "div", "ts_mean"],
  "splits": {
    "train": {"cache_start": "2024-01-01", "cache_end": "2025-06-30"},
    "valid": {"cache_start": "2025-01-25", "cache_end": "2026-01-28"},
    "test":  {"cache_start": "2025-07-27", "cache_end": "2026-06-12"}
  },
  "max_backtrack_days": 100,
  "target_horizon": 20,
  "max_future_days": 20,
  "target_factor_count": 50,
  "max_attempts": 100000,
  "rollout_timesteps": 2048,
  "seed": 0,
  "device": "auto",
  "quality": {"min_coverage": 0.9, "min_train_ic": 0.05, "min_valid_ic": 0.04, "min_icir": 0.5}
}
```

- 所有字段可选：`fields` / `splits` / PPO 参数 / `quality` 缺省时取 YAML 默认值；`operators` 省略或空列表 = 使用全部 22 个 PPO 可采样算子。算子别名会自动规范化（`divide → div`、`subtract → sub`、`multiply → mul`）。
- 股票池清单与代码**本地优先、MySQL 兜底**：本地有 `var/data_cache/pools/<pool_id>/manifest.json` + `codes.txt` 时直接读取；仅存在于 MySQL 的池从 `fetch_pool` 取 manifest 与代码并随任务传入子进程。两种来源都要求 `source_signature` 与当前数据源一致，不一致 → 422；池完全不存在 → 404。
- 字段按 `configs/field_catalog.json` 的 `panel_alias` 规范化，未知字段 → 422；累计流量与单季流量（`fund_X` 与 `fund_X_q`）不能混用 → 422。
- 公司库估值表 `dws.f10_finance_index_fd` 当前从 2024-01-01 起有数据。更早窗口请求 `val_*` 字段时，面板仍会保留这些列（全为 NaN），不会再报缺列；依赖它们的表达式会被评估器判为无效。建议股票池窗口选在 2024 年之后，或去掉估值字段。
- **`splits` 省略时按股票池真实时间跨度自动切分**（与 defaults?pool_id= 相同：60% / 20% / 20%，连续三段）；显式传入时每段必须落在 `selection_start ~ selection_end` 内，超出 → 422。
- 切分必须包含 `train`，只允许 `train / valid / test`；日期 `YYYY-MM-DD` 且 start ≤ end；与数据源区间无交集 → 422，部分超出 → 200 + `warnings`；窗口短于 `max_backtrack_days + max_future_days` 时任务仍会提交，由执行阶段按实际交易日自动收紧回溯窗口（见下条）。
- **短切分自动收紧回溯窗口**：运行时准备完成后会读取各切分的实际交易日数（`n_days`）。若某段交易日不足以覆盖 `max_future_days` → 任务失败并给出「请扩大股票池时间跨度，或调小 target_horizon / max_future_days」；否则按最短切分自动下调 `max_backtrack_days`，公式为 `min(请求值, max(0, 最短切分交易日 - max_future_days - 5))`，使最短切分至少保留 5 个评估日，并写入 warning 日志。`result` 中同时返回 `max_backtrack_days`（实际生效值）、`requested_max_backtrack_days`（请求值）、`max_future_days` 与 `split_days`（各切分交易日数），便于前端提示。
- `request_summary` 额外返回 `split_source`（`pool / request / config`）、`pool_window` 与 `pool_storage`（`local / mysql`），前端据此提示切分来源。
- 参数范围：`max_backtrack_days 0–1000`、`target_horizon 1–250`、`target_horizon ≤ max_future_days ≤ 250`、`target_factor_count 1–10000`、`target_factor_count ≤ max_attempts ≤ 10000000`、`rollout_timesteps 64–1000000`、`seed 0–2147483647`、`device ∈ {auto, cpu, cuda}`；质量阈值与 Score 权重非负且权重和 > 0。`auto`（默认）在执行时检测 CUDA：可用则用 GPU，否则回退 CPU；显式 `cuda` 但环境不可用会在提交时直接返回 422 中文原因（不占用任务队列），`result.device` 返回实际使用的设备。
- 服务端只接受白名单参数；master/pools/runtime/factor_runs 路径全部由服务端常量给出。`run_name` 只作为 `run_id` 前缀（仍追加 runtime 与时间戳保证唯一）。
- 返回 `{job_id, status:"queued", operation:"generate_factors", pool_id, pool_name, pool_storage, run_id, run_name, data_source, warnings, request_summary}`。`run_id` 由 `create_platform_job` 注入并回读，任务结束后 `GET /api/jobs/{job_id}.result` 也包含完整运行结果。
- **训练元数据**：`run_factor_generation` 记录 `started_at / finished_at / duration_seconds`（含准备与写盘）和 `training_started_at / training_finished_at / training_seconds / timesteps`（只覆盖 PPO 训练循环），并汇总 `hyperparameters`（`target_factor_count / max_attempts / rollout_timesteps / seed / device / target_horizon / max_backtrack_days / requested_max_backtrack_days / max_future_days / quality / operator_mode / operators`）与 `split_days`。这些字段写入 `factor_run.json`，同时随 `factor_run.json` 自动 upsert 到 MySQL `factor_runs` / `factors`（失败只记 warning，不影响本地运行）。前端因子生成页的「运行历史（MySQL）」卡片读取 `/api/factor-runs`，可按股票池 / 设备 / 关键词筛选，并展开查看训练时长、步数、超参数与切分明细。

**执行与进度**：`platform_jobs` 在调用 `run_factor_generation` 前注入 `progress_callback`，节流后写入 `status.json`：

```json
{
  "stage": "preparing_runtime | loading_panels | initializing | training | finished",
  "pool_id": "...", "target_count": 50, "max_attempts": 100000,
  "operators": ["add", "div"], "operator_mode": "selected | all",
  "attempts": 2048, "accepted_count": 3, "timesteps": 2048
}
```

前端按 `attempts / max_attempts` 显示进度条，并展示 `job.message`（如「PPO 因子生成中：已尝试 2,048 / 100,000 次，已接受 3 / 50 个因子」）。完成后读取 `GET /api/factor-runs/{run_id}`；每个 `accepted_factors` 记录新增 `segments.train / valid / test`（`ic / rank_ic / icir / coverage / valid_days`），页面按分段展示真实指标。

**算子子集**：`POST` 的 `operators` 会一路传到 `SingleFactorEnv`，PPO 的 action space 只包含所选算子；未选择时保持原行为（全部 22 个）。`accepted_factors.jsonl` 的 storage metadata 会记录 `operators / operator_mode`，`factor_run.json` 同步保存。

### 2.13 因子组合与最新一期选股（2026-11-09）

链路：

```
POST /api/factor-compositions（202 + job_id）
  → workers/job_runner.py 子进程 → workers/job_dispatcher.py → compose_factors
  → 读取多个 factor run 的 confirmed_factors.jsonl + 股票池绑定的快照面板
  → 因子方向校正 → 每日截面 z-score（可选 ±z_clip 截断）
  → 按 selection_metric 排序自动取前 max_factors，或只用手动 factor_ids
  → mutual IC 去重 → 容量上限 → 等权 1/N 合成
  → 组合选股（TopN / 行业中性 / 缓冲带 / 分位数 / 阈值）
  → 多规模组合回测 → var/outputs/saved_backtests/composite/<pool_id>/<composition_id>/
GET /api/jobs/{job_id} 轮询
GET /api/factor-compositions?pool_id=&limit=
GET /api/factor-compositions/{composition_id}?pool_id=&size=
GET /api/factor-compositions/{composition_id}/screen?pool_id=&size=&limit=
POST /api/factor-compositions/{composition_id}/screen/refresh（不重跑组合，仅复算指定信号日）
```

**`POST /api/factor-compositions`**（202）请求示例：

```json
{
  "pool_id": "bank_20261020",
  "factor_run_ids": ["ppo_run_20261101_ab12"],
  "factor_ids": null,
  "selection_metric": "score",
  "mutual_ic_threshold": 0.8,
  "z_clip": 3.0,
  "sweep_sizes": [5, 10, 20],
  "max_factors": 20,
  "target_horizon": 20,
  "start_date": "2024-01-01",
  "end_date": "2026-06-12",
  "top_k": 50,
  "rebalance_freq": "1W",
  "max_weight_per_stock": 0.03,
  "selection_mode": "top_n",
  "selection_quantile": 0.1,
  "alpha_threshold": 0.5,
  "buffer_ratio": 0.2
}
```

- `factor_ids` 省略或 `null` = 按 `selection_metric`（当前只支持 `score`）自动取前 `max_factors` 个；显式列表 = 只组合这些 confirmed 因子，仍会做 mutual IC 去重和容量上限。列表里的因子必须来自所选运行且已通过测试确认，否则 422。
- **等权 1/N**：入选因子权重全部为 `1/N`；综合 alpha = 各因子按训练 IC 方向校正后、每日截面 z-score 的等权平均。
- `z_clip` 为每日截面 z-score 的对称截断阈值（如 `3.0` 表示 ±3σ）；`null` 表示不截断。截断会改变当日均值，这是有意的极值处理，不是 bug。
- mutual IC 去重：用**绝对值**比较（`|IC| > threshold` 视为重复），因为等权组合没有优化器可以抵消负相关/反向暴露。达到容量后新候选直接以 `capacity_limit` 拒绝，因此最终入选数可能小于请求规模。
- `sweep_sizes` 是组合规模（因子数）列表，必须全部为正且不超过 `max_factors`；实际入选不足时按实际数量回测，清单中的 `underfilled_final_size` 会记录；`default_size` 取已完成的最大规模。
- 所有 `factor_run_ids` 必须属于同一个 `pool_id`，且已完成测试确认、本地运行目录存在、`source_signature` 与当前数据源一致；多个运行的快照不一致时必须显式传 `snapshot_id`，否则 422。`start_date` / `end_date` 省略时跟随股票池的 `selection_start ~ selection_end`。
- **选股方式** `selection_mode`：
  - `top_n`（默认）：综合分降序取前 `top_k` 个可买股票，停牌/涨停时向下补位；
  - `industry_neutral`：按行业分配 `top_k` 名额（每个行业先占 1 席，剩余按行业股票数比例分配），在行业内按综合分选股；行业分类在运行时从公司库 `FirstIndustryName` 补充为面板 `industry` 列，不改写快照字段（历史回测使用同一份当前分类）；
  - `buffer`：调仓时保留排名在 `top_k × (1 + buffer_ratio)` 内的已持有股票，再用排名靠前的非持仓股票补足 `top_k`，降低换手；
  - `quantile`：选综合分排名前 `ceil(N × selection_quantile)` 只，`top_k` 不作为持仓数上限；
  - `threshold`：选综合分 ≥ `alpha_threshold` 的股票，`top_k` 不作为持仓数上限。
- 参数范围：`top_k 1–1000`、`max_factors 1–500`、`mutual_ic_threshold 0–1`、`z_clip 0–10`（`null` 关闭）、`target_horizon 1–250`、`rebalance_freq ∈ {1D, 1W, 2W, 1M}`、`max_weight_per_stock (0, 1]`、`selection_quantile (0, 1]`、`buffer_ratio ≥ 0`（`alpha_threshold` 为有限数值）。
- 提交时返回的 `warnings` 会提示三类风险：固定数量模式（`top_n` / `industry_neutral` / `buffer`）下 `top_k × max_weight_per_stock < 1`（组合必然留现金）、mutual IC 阈值 > 0.9（去重偏弱）、候选因子数少于 `max_factors`（规模会不足）。
- 返回 `{job_id, status:"queued", operation:"compose_factors", pool_id, data_source, factor_run_ids, factor_ids, candidate_total, selected_total, warnings, request_summary}`。

**任务的 `progress`**（`GET /api/jobs/{job_id}`）按阶段写入：`stage ∈ {loaded, evaluating, correlating, evaluating_marginal, selecting, optimizing_weights, backtesting}`，并带 `candidate_index / candidate_count / accepted_count`；回测阶段额外带 `current_size / completed_sizes`。前端按候选进度和已完成规模估算进度条。

**`GET /api/factor-compositions/{composition_id}`**（需 `pool_id`，可选 `size`，默认最大规模）返回：

```json
{
  "composition_id": "...",
  "pool_id": "...",
  "size": 20,
  "available_sizes": [5, 10, 20],
  "manifest": {
    "weight_method": "equal",
    "z_clip": 3.0,
    "mutual_ic_threshold": 0.8,
    "candidate_count": 24,
    "selected_count": 20,
    "rejected_count": 4,
    "requested_sizes": [5, 10, 20],
    "completed_sizes": [5, 10, 20],
    "default_size": 20,
    "sizes": [{"size": 20, "composition_metrics": {}, "backtest_summary": {}, "screen": {}}]
  },
  "result": {"size": 20, "composition_metrics": {"ic": 0.05, "rank_ic": 0.06, "icir": 1.2, "coverage": 0.98}, "backtest_summary": {"annual_return": 0.18, "sharpe": 1.4, "max_drawdown": -0.09, "average_turnover": 0.22}, "screen": {}},
  "weights": [{"factor_id": "...", "expression": "...", "weight": 0.05, "weight_method": "equal", "training_ic": 0.08, "direction": 1}]
}
```

API 层递归把 NaN/Inf 转成 `null`，浏览器可直接 `JSON.parse`。组合结果目录还会写：

| 文件 | 内容 |
| --- | --- |
| `composition_manifest.json` | 组合根清单：来源运行/快照、权重方法、z-clip、mutual IC、候选/入选/剔除数、各规模指标与 `output_dir` |
| `<composition_id>_size_XXX/factor_weights.json` | 因子权重、方向、训练 IC、预处理表达式、单因子指标 |
| `<composition_id>_size_XXX/latest_screen.json` | 最新一期完整选股清单（含每只股票的单因子贡献） |
| `<composition_id>_size_XXX/latest_screen.csv` | 同一清单的扁平 CSV（不含 contributions，便于 Excel 查看） |

**`GET /api/factor-compositions/{composition_id}/screen`**（需 `pool_id`，可选 `size` / `limit`，默认 200，最大 1000）返回最新信号日的选股清单：

- 组合刚跑完时 `signal_date = 组合 alpha 的最后一个交易日`（等于面板最后日期）；之后可用下面的刷新接口把清单复算到面板中已出现下一交易日的信号日；
- 按综合分降序排名；
- `execution_date = 面板中 signal_date 之后的下一个交易日`；若数据还没有下一交易日，`execution_pending=true`，先按信号日排名选 TopK；
- 有下一交易日时，逐名检查开盘可买性：下一交易日无行情 / 停牌 / 开盘价缺失 / 涨停都会被标记 `blocked` 并跳过，继续按排名补足 `top_k`；
- 行状态：`buyable`（次日可买）、`pending_next_open`（待次日校验）、`blocked`（次日不可买）、`not_selected`（未选中）；`blocked_reason` 为 `next_open_missing_row / next_open_suspended / next_open_missing / next_open_limit_up`；
- 每行带 `rank / code / name / composite_score / target_weight / status` 和 `contributions`（各因子的 `zscore / weight / contribution`），前端可展开查看；`rank` 是信号日综合分在全部可评分股票中的降序名次，不因 `blocked` / `not_selected` 重新编号；`name` 由 API 读取时按代码从公司库 `dim.stock_main_info_fd.ChiNameAbbr` 补全（进程内缓存 600s；公司库不可用时为 `null`，不影响选股结果）；
- 落盘的 `rows` 默认包含全部排名行（前端可完整展示 1..N 名）；`limit` 只截取本次返回的行数，但所有 `selected` 行（含向下补位到 `limit` 之外的）始终返回；
- 响应包含 `factors`（因子权重与方向）、`total_ranked`、`selected_count`、`buyable_count`（执行日待定时为 `null`）、`planned_weight_per_stock`、`selection_mode / selection_quantile / alpha_threshold / buffer_ratio`、`returned_rows / total_returned_rows`。落盘的 `latest_screen.json/.csv` 仍只含代码与数值字段，名称只在 API 响应中补齐。

**`POST /api/factor-compositions/{composition_id}/screen/refresh`**（同步请求，不创建后台任务）用于信号日之后数据补齐时，只复算该规模的选股清单，不重新选因子、不重跑组合回测：

```json
{"pool_id": "bank_20261020", "signal_date": "2026-11-06", "size": 20, "as_of": null}
```

- `size` 省略时使用该组合的默认规模；`signal_date` 必须是面板内有组合分的交易日，且不能晚于今天；
- 复用该规模已落盘的 `factor_weights.json`：因子、等权权重、方向、`effective_expression` 与 z-clip 预处理都沿用，不重新做 mutual IC 去重和边际筛选；选股方式从 `backtest_config.selection_mode` 读取（旧组合默认 `top_n`）；
- 缓冲带模式以刷新前清单中的 `selected` 行作为调仓前持仓；行业中性模式会在刷新面板中补 `industry` 字段；
- 以 `signal_date` 为窗口起点、今天为终点重新加载面板（自动带表达式回看窗口；同日同参数复用快照，跨日生成新快照），用该日收盘信号 + 面板中的下一交易日行情复算可买状态；
- 若指定信号日之后还没有可用交易日行情，返回 422，且不覆盖已有清单；
- 成功后覆盖 `<composition_id>_size_XXX/latest_screen.json/.csv`，并更新 `composition_manifest.json` 对应规模条目的 `screen`、`screen_refreshed_at`、`screen_refresh_snapshot_id`；响应：

```json
{
  "composition_id": "...",
  "pool_id": "...",
  "size": 20,
  "screen": {
    "signal_date": "2026-11-06",
    "execution_date": "2026-11-09",
    "execution_pending": false,
    "selected_count": 46,
    "buyable_count": 46,
    "refreshed_at": "2026-11-09T18:30:00",
    "refresh_snapshot_id": "...",
    "refresh_data_source": "clickhouse"
  },
  "refreshed_at": "2026-11-09T18:30:00",
  "snapshot_id": "...",
  "data_source": "clickhouse"
}
```

前端「因子组合」页已全部接真实后端（§3 的 mock 提交表单已移除）：默认等权、自动 TopN 或手动勾选因子、mutual IC / z-clip / 多规模参数可调；提交后轮询任务，结果区展示组合 IC/IR、回测指标、因子权重、多规模对比、最新一期选股清单与单因子贡献，可在清单工具栏选择信号日并「刷新选股清单」，也可载入历史组合、下载权重 JSON。

## 3. 仍是演示数据的部分

以下页面/表单数据来自 `src/mockData.ts`、`src/mockExtended.ts`，**未接真实数据**：

- 任务中心（建池/因子回测/手动回测/因子生成任务的 `GET /api/jobs/{job_id}` 已暴露并用于对应页面，任务中心页面本身仍渲染 mock）
- 用户管理、审计日志
- 因子生成页的大模型（LLM）选项暂时禁用，PPO 路径已全部接真实后端（§2.12）

股票池创建表单**已不再是 mock**：候选来自公司库，提交走 `POST /api/pools` 并轮询任务状态（§2.8）。因子回测页已完成真实接入：运行/因子来自 `var/factor_runs/`，提交走 `POST /api/factor-backtests`，轮询进度并读取批次结果（§2.9）。手动回测页同样已接真实后端：股票池来自 `/api/pools`，提交走 `POST /api/manual-backtests`，轮询任务并直接展示结果（§2.10）。因子组合页也已接真实后端：提交走 `POST /api/factor-compositions`，结果与最新选股清单分别读取 `/api/factor-compositions/{id}` 与 `/screen`（§2.13）。

后端作业机制已就绪：`platform_jobs.py` 支持 5 种操作（create_pool / generate_factors / backtest_factors / compose_factors / manual_backtest），与 CLI 端共用 `var/outputs/jobs/` 目录。

## 4. 技术栈

### 后端（backend/api）

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 语言 | Python 3.12.3 | Windows 下必须用 `py -3`（`python` 是应用商店占位符，退出码 49） |
| Web 框架 | FastAPI 0.143.0 + uvicorn 0.54.0 | 纯 ASGI，无 ORM |
| 数据库访问 | **stdlib `urllib.request`**（`repositories/clickhouse.py`） | 直连 ClickHouse HTTP 接口，**零新增依赖**（不装 clickhouse-driver / requests） |
| 本地数据读取 | pandas 3.0.3 + pyarrow 25.0.1 | 沿用 custom_bt 的 per-stock parquet 读取路径 |
| 数据形态 | 实时库 + 本地文件 | 展示端点查 ClickHouse；pools / saved_backtests / jobs 读 `var/data_cache/` + `outputs/` |
| 跨域 | CORS 全开，GET + POST | 生产可改由反代承担 |

代码分层：`api/routers/`（端点）、`api/main.py`（装配）、`schemas.py`（请求/响应模型）、`services/`（业务编排）、`repositories/`（ClickHouse / MySQL / 本地文件）、`workers/`（后台任务）、`config/settings.py`（路径配置）。启动入口仍是 `api/__main__.py`（`py -3 -m api`）。

### 前端（frontend/）

| 层 | 选型 |
| --- | --- |
| 框架 | React 19 + TypeScript 5.7（Figma Make 脚手架） |
| UI | Ant Design 5.29 + @ant-design/icons 6 |
| 图表 | ECharts 6.1（净值/回撤双轴、年度柱状，轴界按真实数据自适应） |
| 样式 | Tailwind CSS 4（@tailwindcss/vite） |
| 构建 | Vite 8.0.5；工具链 Node 22 / pnpm 10.34.3（`.mise.toml`） |
| 数据访问 | `src/api/client.ts`：手写类型化 fetch（`apiGet` / `apiPost` + `ApiError`）+ `useApiData`（loading/error/reload）+ `useJobPolling`（建池任务轮询），未引入状态管理库 |
| 加载/错误态 | 各页统一 `LoadGate` 组件（Skeleton / Alert+重试） |

### 连接方式

- `vite.config.ts` 中 `server.proxy` 与 `preview.proxy` 均配置 `/api → QL_API_TARGET || http://127.0.0.1:8000`，开发期免 CORS；生产部署时后端自带 CORS 或由反代转发。

## 5. 启动与验证

```bash
# 0) 一次性的凭据配置（二选一，均在公司网络下）
#    a. 环境变量（当次会话有效）
export QL_CH_PASSWORD=<密码>
#    b. 本地文件（长期，已 gitignore）：编辑 backend/configs/clickhouse.local.env
#       QL_CH_PASSWORD=<密码>

# 0.5) 可选：把算子库装成真包（不装也能跑 —— custom_bt/_quantops_boot.py 会自动把 ../quantops 加进 sys.path）
py -3 -m pip install -e ../quantops

# 1) 后端（backend 目录）
py -3 -m api                      # 默认 127.0.0.1:8000

# 2) 前端（frontend 目录）
pnpm dev                          # 默认 0.0.0.0:8443

# 3) 验证
curl http://127.0.0.1:8000/api/health          # 直连后端（不依赖数据库）
curl http://127.0.0.1:8000/api/data/master     # 实时端点：需凭据 + 公司网络
curl http://127.0.0.1:8443/api/data/master     # 经 vite 代理
```

浏览器打开 http://localhost:8443 ：数据总览 / 数据字段 / 股票列表（均实时查库）/ 操作符 / 因子股票池（实时筛选预览 + 建池 + 详情抽屉）/ 手动回测（选池 + 表达式 + 后台任务 + 结果预览）/ 回测结果（真实结果列表 + 下拉切换 + 真实文件下载）应为真实数据。

未配凭据时，依赖公司库的端点（数据总览 / 字段 / 股票列表 / 候选 options / 候选预览 / `POST /api/pools` / 公司库池的手动与因子回测）返回 503 + 中文原因（页面上直接显示），操作符 / 已有股票池列表 / 回测结果不受影响。

### 5.1 后端日志落盘（`outputs/logs/`，2026-10-15 起）

`py -3 -m api` 启动时除了照旧往控制台打日志，还会**同时落盘**（`config/logging.py`）：

| 文件 | 内容 |
| --- | --- |
| `outputs/logs/api_<日期>.log` | 启动信息、uvicorn 报错、应用自己的 `logging.getLogger(...)`（制表符分隔：时间 / 级别 / logger 名 / 消息） |
| `outputs/logs/api_access_<日期>.log` | 每个 HTTP 请求一行（时间 / 客户端地址 / 请求行 / 状态码），与上面的错误日志分开 |

```bash
QL_API_LOG=0 py -3 -m api                    # 关掉落盘，回到「只在控制台看」的行为
QL_API_LOG_DIR=D:\logs py -3 -m api          # 换目录（默认 backend/outputs/logs）
tail -f outputs/logs/api_access_$(date +%F).log   # 想看实时请求流
```

- 文件名带**启动日期**，跨零点不换名、重启才换；单文件 10MB 滚动，最多留 3 个 `.1/.2/.3` 备份（按大小滚动 —— Windows 上 `TimedRotatingFileHandler` 改名会 PermissionError）。
- 文件一律 UTF-8（`encoding="utf-8"`），不受 Windows 控制台代码页影响；控制台那两行启动信息故意写成纯 ASCII，免得在 `chcp 936` 的终端里显示成乱码。
- `outputs/` 已被根 `.gitignore` 忽略，日志不会进版本库。

### 5.2 MySQL 集中存储（2026-10-25 起）

股票池以 MySQL 为主存储：列表/详情优先读 `pools` / `pool_codes`，未配置或连接失败时回退本地 `var/data_cache/pools`。因子运行与回测结果仍以本地文件为主，但 `factor_runs` 表集中存档训练元数据（设备、开始/结束时间、总耗时、训练耗时、步数、超参数、字段/算子、质量阈值），`/api/factor-runs` 读取时与本地目录合并。写入是**尽力而为**：失败只记 warning，不影响建池与回测。`factors.canonical_expression / backtest_expression` 在落库时由 `expression` 经 `canonicalize_alphagen` 补算（无法规范化时保留原文）；`accepted_factors.jsonl` 本身不保存这两列，API 详情同样按此规则现算。

配置优先级：`QL_MYSQL_*` 环境变量 > `configs/mysql.local.env`（已被根 `.gitignore` 的 `**/*.local.env` 忽略）。模板见 `configs/mysql.env.example`；驱动为 `PyMySQL`（已加入 `requirements.txt`）。

自动同步点：

| 触发 | 写入表 |
| --- | --- |
| `create_pool` 写完 `manifest.json` | `pools`、`pool_codes`、`pool_candidates`、`pool_stats` |
| `run_factor_generation` 写完 `factor_run.json` | `factor_runs`、`factors` |
| `backtest_accepted_factors` 写完批次目录 | `factor_backtest_runs`（批次汇总）+ 每个因子结果的 `backtests` 及子表 |
| `save_result` 写完回测目录 | `backtests`、`backtest_components`、`backtest_daily`、`backtest_annual`、`backtest_trades`、`backtest_positions` |

全量补录与自检：

```powershell
py -3 -m repositories.mysql_store schema   # CREATE TABLE IF NOT EXISTS
py -3 -m repositories.mysql_store check    # 版本 + 各表行数
py -3 -m cli mysql-sync       # 本地 pools / factor_runs / saved_backtests 全量 upsert
```

从 v1（`backtests.run_name` 主键）升级时，`schema` 会自动重建回测表并提示执行一次 `mysql-sync`；本地结果文件不受影响，补录后回测数据完整回来。v3（2026-10-25）只新增 `factor_backtest_runs`，`schema` 幂等补建，不需要重建旧表；`sync_all` 会额外扫描 `var/outputs/saved_backtests/**/factor_backtest_manifest.json`。v4（2026-11-02）为 `factor_runs` 新增训练元数据列（`device / started_at / finished_at / duration_seconds / training_seconds / timesteps / target_factor_count / max_attempts / rollout_timesteps / seed / target_horizon / max_backtrack_days / max_future_days / n_stocks / operator_mode` 及 `split_days / hyperparameters / fields / operators / quality` JSON 列），`schema` 用 `ALTER TABLE ... ADD COLUMN` 幂等补列；执行一次 `mysql-sync` 即可把已完成的本地运行全部补录（含 `demo_liquid_300_20261025`），旧运行从 `var/outputs/jobs/<job_id>/platform_job.json` 回填设备与超参数。

约定：

- 同一份结果重复同步是幂等的（父表 upsert，子表先删后插）。
- `backtests` 主键是 `run_key`（结果相对路径，如 `factor/<pool_id>/<run_id>/<backtest_id>/<factor_id>`），`run_name` 只做展示和索引；不同股票池/因子运行下同名的 `factor_0001_<hash>` 不会互相覆盖。
- `factor_backtest_runs` 主键是 `backtest_id`（平台任务 job_id），保存批次级计数与参数，单因子明细仍在 `backtests` 子表；`run_key_prefix` 可用于拼出批次内所有结果路径。
- `pool_candidates` 存的是建池时的候选代码（manifest 的 `requested_codes`），`pool_stats` 存 `selected_stats`；公司库筛选条件与来源在 `pools.provenance`。
- NaN/Inf 统一转 NULL，避免 MySQL JSON 拒绝非标准 JSON。
- 密码只存在于环境变量或 gitignored 的 `configs/mysql.local.env`，不会写入日志、manifest、API 响应或本文档。

## 6. 下一步（写操作续）

- ~~`POST /api/pools`~~ 已完成（2026-10-20，§2.8）：复用 `create_platform_job` + `workers/job_runner.py`，与 CLI 共用 `var/outputs/jobs/`。
- ~~`POST /api/factor-backtests`~~ 已完成（2026-10-25，§2.9）：运行列表、批次进度、版本化输出、批次查询与结果跳转均已接通。
- ~~`POST /api/backtest`（手工表达式）~~ 已完成（2026-10-27，`POST /api/manual-backtests`，§2.10）：股票池选择、表达式校验、后台执行、进度轮询与结果预览均已接通。
- ~~`POST /api/factor-generations`~~ 已完成（2026-11-02，§2.12）：默认参数、字段/算子/切分校验、后台 PPO 子进程、进度轮询与真实结果展示均已接通。
- ~~`POST /api/factor-compositions`~~ 已完成（2026-11-09，§2.13）：等权组合、历史清单、最新一期选股与单因子贡献均已接通；同样复用 `create_platform_job` / `run_platform_job`。
- 任务中心改读 `var/outputs/jobs/*/status.json` 状态机（queued → running → finished/failed）；目前股票池页、因子回测页、因子生成页、组合页与手动回测页分别轮询各自提交的任务。
- 用户 / 审计页面保持演示数据（无真实后端）

## 7. 已知坑（均已处理）

| 问题 | 处理 |
| --- | --- |
| `summary.json` 含 `NaN`（annual_return、calmar） | API 层 `_sanitize` 递归把非有限浮点转 `null`；Starlette `allow_nan=False` 与浏览器 `JSON.parse` 都不接受 NaN |
| pandas `itertuples()` 重命名关键字列 `return`（annual_metrics.csv） | 该代码路径改用 `to_dict("records")` + 字典取值 |
| 路径遍历（pool_id / run_name / file_name） | 白名单正则 + 子路径校验，逃逸一律 404；文件下载仅限清单内文件 |
| Windows `python` 命令不可用（退出码 49） | 全链路统一 `py -3`；README 与页面错误提示均已注明 |
| 真实净值远低于演示数据的 0.9 轴下界 | ECharts y 轴 min 按数据自适应 |
| ClickHouse `JSONEachRow` 把大整数输出成字符串、Decimal 走浮点会丢精度 | 所有数值列 SQL 里显式 `toString(...)` 取回，Python 侧用 `Decimal` 转 `int` / `float` |
| `SELECT toString(position) AS position … ORDER BY position` 被解析成对**字符串别名**排序（1, 10, 11, …, 2, 20） | 列序 SQL 不返回 `position`，只用它做 `ORDER BY`；已验证返回顺序与库内 `system.columns` 一致 |
| 用记事本创建 env 文件会带 UTF-8 BOM，`QL_CH_PASSWORD` 读成 `﻿QL_CH_PASSWORD` | env 文件按 `encoding="utf-8-sig"` 读取（单测有 BOM 回归用例） |
| 公司网/本机存在系统代理变量时，urllib 会把内网请求发给代理（连不上或超时） | 查询 opener 用 `build_opener(ProxyHandler({}))` 显式禁代理 |
| 全市场逐股聚合冷查询 3.5s，且 React StrictMode 开发态每页发 2 次请求 | 60s/300s TTL 缓存 + key 级 single-flight（并发只打一次库）+ 启动后台预热 |
| 库端错误正文可能回显连接串（含密码） | `_redact` 兜底把密码替换成 `***` 后才写日志 / 响应；单测断言错误消息不含密码 |
| 访问日志用普通 `Formatter` + `%(client_addr)s` 会整行丢弃（文件 0 字节，stderr 刷 `--- Logging error ---`） | uvicorn 打访问日志用的是**位置参数**，`client_addr / request_line / status_code` 由 `uvicorn.logging.AccessFormatter` 解析后临时塞进 record，因此文件 formatter 必须配 `"()": "uvicorn.logging.AccessFormatter"` + `use_colors: False`；单测按 uvicorn 的原始调用形状（位置参数）回归 |
| 关掉落盘时给 `uvicorn.Config(log_config=None)` → 控制台**一个字都没有**（启动横幅、访问日志全没） | `None` 不是「用默认配置」而是让 uvicorn 跳过 `configure_logging()`；关掉落盘时返回 `uvicorn.config.LOGGING_CONFIG` 的拷贝，单测断言 `is not None` |
| 实时口径 ≠ 旧缓存口径，页面上曾出现"两个真相" | 2026-10-27 起股票池/因子/回测也切到公司库，页面统一显示实时口径（行数 599.0 万 → **1736.9 万**、股票数 5432 → **5589**、最新日期 2026-06-16 → **2026-10-09**），不再有对照小字；字段页仍标注"面板可用/仅数据库" |
| 360 只股票在 `dim.stock_main_info_fd` 里没有简称（多为退市） | 名称返回 `null`，页面显示 `—`；搜索仍支持按代码 |
| `dim.stock_main_info_fd.Industry` 是**细分行业编码**（`DESCRIBE` 后实测 337 个取值，如 `60103483`），不是单级行业；直接用会把行业下拉框显示成数字编码 | 单级行业改取 `FirstIndustryName`（申万一级，实测 31 类，如「银行」），`FirstIndustryCode` 一并取回留作追溯；`Industry` 列不再使用 |
| `dim.stock_main_info_fd` 的列名与类型需在公司网核对；`Industry / ListedSector / ListedState / ListedDate` 早期只在文档中确认 | 2026-10-21 已用 `DESCRIBE` 核对（名称、类型与注释均存在）；SQL 仍对数值/日期列统一 `toString(...)` 兜底，列名若再变只改 `SQL_DIM_PROFILES` 与对应测试 |
| 本地缓存的 `market_code` 实测是数据商标识 `新华财经`，`ListedSector/ListedState` 是 `'1.0'/'6.0'/'8.0'` 这类原始编码 | 市场/板块改由代码前缀推导（`exchange_for_code / board_for_code`）；原始 `sector/listed_state` 仅作为「库内原始值」高级筛选原样暴露，不猜中文含义 |
| 公司库有、`var/data_cache/master` 没有的股票曾无法建池/回测 | 建池选样来自公司库，不再取本地交集；研究面板来自不可变快照；旧 local 池明确拒绝执行，须重新创建 |
| ClickHouse Parquet 的 Date / DateTime 没有逻辑类型，读成 uint16 天数 / uint32 秒，`pd.read_parquet(filters=...)` 报错 | `company_source._rewrite_dates` 在写面板时把 `date` / `ListedDate` 重写为 Arrow `timestamp('s')`（`pc.cast(..., int64) * 86400`）；单测覆盖整数天重写 + PyArrow 日期过滤 |
| 公司库 `toFloat64OrZero` 只接受 String，Decimal 列直接调用会报错 | `company_source` 按列类型区分：Decimal 列用 `toFloat64`，字符串数值列用 `toFloat64OrZero`；`volume` 映射到库列 `vol` |
| 因子面板/回测默认区间若取全库 1990~2026，会把回测拉到 36 年 | API 优先读因子运行 `runtime_manifest.panel.date_min/date_max`，没有时才回退数据源区间 |
| 候选不足 TopN 时 `create_pool` 默认会抛 `only N stocks…` | API 建池传 `strict_top_n=False`，TopN 只作上限；manifest 仍记录请求的 `top_n` 与实际股票数 |
| 池名最终进目录名，存在路径穿越风险 | 池名白名单 `[A-Za-z0-9_.\-一-鿿]+` 且 ≤64 字符；job_id 走 `_safe_child`，非法一律 404/422 |
| `provenance` 若参与 pool_id 哈希，会让同一组选样参数因来源时间不同而生成新池 | `provenance / strict_top_n` 只写 manifest，不进入 `manifest_base`；单测锁定 pool_id 不变 |
| 候选预览每改一次筛选都重跑 3.5s 全市场聚合（部署里 `QL_CH_CACHE_TTL=0`） | 候选快照单独用 `QL_CH_UNIVERSE_TTL`（默认 300s）；前端筛选再做 300ms 防抖 |
| 切换筛选后已选股票丢失 | 已选集合独立于筛选保存；「全选 / 反选」通过 `GET /api/universe/codes` 取当前筛选全部代码 |
| 已选为空时若静默当成「全部候选」，会误建全市场股票池 | `selected_codes=[]` 显式返回 422；前端已选为空时禁用建池按钮 |
| 同一因子运行用不同参数重复回测会覆盖上一次结果 | 平台任务把 job_id 注入 `backtest_id`，输出目录与 `run_key` 都带批次版本；CLI 不传时保留旧扁平目录 |
| 嵌套结果目录无法用 `run_name` 定位，旧 `/api/results/{run_name}` 会 404 | `list_runs` 为无 `run_key` 的 manifest 按相对路径补全；新增 `/api/results/detail?run_key=` 与 `/api/results/file`，`_safe_relative` 拒绝绝对路径/`..`/空段 |
| 静态 `/api/results/detail`、`/api/results/file` 被 `/api/results/{run_name}` 吞掉 | 静态路由声明在动态路由之前（FastAPI 按注册顺序匹配） |
| 因子组合只认扁平回测目录，版本化后找不到汇总 | `_find_factor_backtest_summary` 先找 `factor/<pool>/<run>/<backtest_id>/` 下最新批次，再回退旧扁平路径 |
| 因子运行根目录口径不一致（API / mysql-sync / CLI 配置） | 统一解析到工作区根目录 `var/factor_runs/`：API 默认 `WORKSPACE_ROOT/factor_runs`（`QL_FACTOR_RUNS_ROOT` 可覆盖），`mysql_store.sync_all` 默认 `PROJECT_ROOT.parent/factor_runs`，`configs/factor_generation.yaml` 已改为 `../../factor_runs` |
| 前端切运行/批次时 `useApiData` 仍短暂保留上一条数据 | 渲染前校验 `runDetail.run_id === runId`、`batch.factor_run_id === runId`，不匹配按加载中处理 |
| 批次进度在任务 `finished` 时丢失 | `update_job_status` 只在 queued/running 清空 progress；finished/failed 保留最后一次进度与 result |
| 等权组合没有优化器权重可用来剔除因子 | 达到 `max_factors` 后新候选直接以 `capacity_limit` 拒绝；mutual IC 用绝对值比较，最终入选数可能小于请求规模 |
| 因子 z-score 截断后当日均值不再为 0 | `z_clip` 是极值处理，会改变截面均值；单测只断言最大绝对值受限，不要求均值仍为 0 |
| 最新选股按排名取 TopK 时，次日停牌/涨停股票会占掉名额 | 有下一交易日数据时逐名检查可买性，跳过 `next_open_suspended / next_open_missing / next_open_limit_up / next_open_missing_row` 并继续补足 TopK；执行日待定时按信号日排名展示 |

## 8. 如何验证「前端数据 = 数据库数据」

数据总览 / 数据字段 / 股票列表的链路缩短为：

```
ClickHouse（实时）→ repositories/clickhouse.py（SQL 写死，60s/300s TTL 缓存）→ FastAPI → vite 代理 → 前端
```

**前端不直连数据库**，中间只有一层按 key 的 TTL 缓存；验证 = 同一时刻对拍"直连库的 SQL 结果"与"页面数字"。

**Step 1 前端 ↔ API（浏览器）**
DevTools → Network 过滤 `/api/`，刷新页面看真实请求（`data/master`、`data/fields`、`data/stocks`）；Console 执行 `await fetch('/api/data/master').then(r => r.json())` 对照页面数字，响应里的 `cached` / `queried_at` 说明数据是本次查询还是 60s 内缓存。

**Step 2 API ↔ ClickHouse 实时库（同一时刻对拍）**

```bash
cd backend

# a) 直连库：单只股票的最新一条 + 聚合口径（绕过 API，独立一条 SQL）
curl -s -u <用户名>:<密码> "http://<公司ClickHouse地址>:8123/?max_memory_usage=8000000000" --data-binary "
SELECT toString(count()) AS rows, min(timestamps) AS start_date, max(timestamps) AS end_date,
       toString(argMax(close,  timestamps)) AS latest_close,
       toString(argMax(vol,    timestamps)) AS latest_volume,
       toString(argMax(amount, timestamps)) AS latest_amount
FROM dws.ll_stock_daily_sharing WHERE category='stock' AND code='000001' FORMAT Vertical"

# b) 从 API 读同一只
curl -s http://127.0.0.1:8000/api/data/stocks | py -3 -c "import json,sys; it=next(x for x in json.load(sys.stdin)['items'] if x['code']=='000001'); print(it)"

# c) 总览口径
curl -s -u <用户名>:<密码> "http://<公司ClickHouse地址>:8123/" --data-binary "
SELECT toString(count()), toString(uniqExact(code)), min(timestamps), max(timestamps)
FROM dws.ll_stock_daily_sharing WHERE category='stock' FORMAT Vertical"
```

2026-10-10 实测一致（a = b = 页面）：
- `000001` 平安银行：**8824 行 / 1991-04-03 ~ 2026-10-09 / 最新收 11.59 / 量 107,810,561 / 额 1,259,717,108.28**
- 全表：**17,368,843 行 / 5,589 只 / 1990-12-19 ~ 2026-10-09**（与页面"数据总览"四张卡片逐字相同）

注意对拍的是**数值**：JSON 里的 `latest_close` 是数字，会丢掉金额的小数尾零（`1263.00` → `1263.0`、`4453223189.00` → `4453223189.0`），页面用 `toFixed(2)` 格式化显示——这是表示差异不是数据差异，按数值比较即可。

**Step 3 字段页对拍（表结构）**
页面上「字段数」应等于：`SELECT count() FROM system.columns WHERE database='dws' AND table='ll_stock_daily_sharing'` **减 2**（`code` / `timestamps` 是行标识，不算字段）**再加 4**（dim 表的 `ListedDate` / `ListedSector` / `ListedState` / `ChiNameAbbr`）。实测 66 + 4 = **70**。名称与顺序应与 `DESCRIBE TABLE` 一致（`ORDER BY position` 的坑见 §7）。

**Step 4 断源证伪（区分实时页面与 mock / 缓存）**
三种做法任选：清空 `QL_CH_PASSWORD` 重启、把 `QL_CH_HOST` 指向不可达地址、或在公司网络外访问。此时数据总览 / 数据字段 / 股票列表 / 候选 options / 候选预览 / `POST /api/pools` 应显示 **503 + 中文原因**（连不上/未配置），而**操作符 / 已有股票池列表 / 回测结果仍正常**——这正好证明前几类页面走的是实时库、后几类读本地文件。任务中心 / 用户 / 审计仍渲染（本地 mock）。

**Step 5 建池/回测面板对拍（公司库，需公司网络与密码）**
建池与回测都直接查公司库，验证时对拍同一窗口的 SQL 结果与池 manifest：

```bash
# a) 建池窗口内的交易日数与单只股票有效行数/平均成交额
curl -s -u <用户名>:<密码> "http://<公司ClickHouse地址>:8123/" --data-binary "
SELECT toString(uniqExact(toDate(timestamps))) AS days FROM dws.ll_stock_daily_sharing
WHERE category='stock' AND timestamps BETWEEN '2025-01-01' AND '2025-06-30' FORMAT Vertical"

# b) 建池后核对 manifest：data_source / source_signature / selection_days / selected_stats
py -3 -c "import json; m=json.load(open(r'var/data_cache/pools/<pool_id>/manifest.json',encoding='utf-8')); print(m['data_source'], m['source_signature'], m['selection_days'], m['selected_stats'][:3])"
```

- `manifest["data_source"] == "clickhouse"`，`source_signature == "clickhouse:dws.ll_stock_daily_sharing"`；
- `selection_days` 与 SQL (a) 一致；`selected_stats[*].valid_rows` 应等于该股窗口内 `vol > 0 AND amount > 0`（启用停牌过滤时再加 `Ifsuspend = '0'`）的行数；
- 因子生成写出的 `panel.parquet` 日期列应是 Arrow timestamp（`pyarrow.parquet.read_schema` 查看 `date: timestamp[...]`），可直接被 `pd.read_parquet(filters=[("date", ">=", ...)])` 读取。

命令详情见 `docs/公司数据库取数指南.md`。

**Step 6 股票池候选对拍（2026-10-20 起，需公司网络与密码）**

```bash
# a) 直连库：单级行业分布与缺失数（用 FirstIndustryName，不是 Industry 细分编码）
curl -s -u <用户名>:<密码> "http://<公司ClickHouse地址>:8123/" --data-binary "
SELECT FirstIndustryName, count() AS n FROM dim.stock_main_info_fd
WHERE FirstIndustryName != '' GROUP BY FirstIndustryName ORDER BY n DESC FORMAT JSONEachRow"

# b) API 的同一份分布
curl -s http://127.0.0.1:8000/api/universe/options

# c) 行业筛选预览（看 matched_total / data_source；候选不再与本地缓存取交集）
curl -s "http://127.0.0.1:8000/api/universe/stocks?industries=%E9%93%B6%E8%A1%8C&limit=5"

# c2) 当前筛选下全部匹配代码（跨页全选/反选）
curl -s "http://127.0.0.1:8000/api/universe/codes?industries=%E9%93%B6%E8%A1%8C"

# d) 建池后轮询任务，再核对 manifest 与 codes.txt
curl -s -X POST http://127.0.0.1:8000/api/pools -H "Content-Type: application/json" \
  -d '{"name":"bank_pool","selection_start":"2024-01-01","selection_end":"2024-06-30","industries":["银行"],"top_n":30,"min_coverage":0.9}'
curl -s http://127.0.0.1:8000/api/jobs/<job_id>
py -3 -c "import json; m=json.load(open(r'var/data_cache/pools/<pool_id>/manifest.json',encoding='utf-8')); print(m['provenance'], m['strict_top_n'])"
```

- `options.industries` 的 `count` 之和 + `missing.industry` 应等于全库股票数；与 (a) 逐行业对拍（注意 API 的 `count` 是过滤前的全库分布）。
- `payload.codes`（manifest 的 `requested_codes`）应全部来自 (c) 的筛选结果；manifest 还应有 `data_source:"clickhouse"` 与固定签名，不再有 `excluded_total`。
- 建池完成后用该 pool_id 跑一次因子生成与回测，确认 `panel.parquet`/回测面板来自已记录的 ClickHouse 快照（无需 `var/data_cache/master` 存在）。
- 全流程检查 API 响应、`var/outputs/jobs/<job_id>/runner.log`、manifest 中**不含密码**；`QL_CH_PASSWORD` 只存在于环境变量或 gitignored 的 `configs/clickhouse.local.env`。

**Step 7 因子批量回测对拍（2026-10-25 起；2026-10-27 起公司库池需公司网络与密码）**

```bash
# 1) 看有哪些因子运行与合格因子（factor_id 与页面勾选一致）
curl -s http://127.0.0.1:8000/api/factor-runs
curl -s http://127.0.0.1:8000/api/factor-runs/<run_id>

# 2) 提交批次（只回测第一个因子；省略 factor_ids = 全部）
curl -s -X POST http://127.0.0.1:8000/api/factor-backtests -H "Content-Type: application/json" \
  -d '{"factor_run_id":"<run_id>","factor_ids":["factor_0001_<hash>"],"start_date":"2022-01-01","end_date":"2025-12-31","top_k":50}'

# 3) 轮询任务，观察 progress.processed / completed / failed
curl -s http://127.0.0.1:8000/api/jobs/<job_id>

# 4) 批次列表 / 详情 / 下载，再按 run_key 打开单因子结果
curl -s "http://127.0.0.1:8000/api/factor-backtests?factor_run_id=<run_id>"
curl -s "http://127.0.0.1:8000/api/factor-backtests/<job_id>?factor_run_id=<run_id>"
curl -s "http://127.0.0.1:8000/api/factor-backtests/<job_id>/files/factor_backtest_summary.csv?factor_run_id=<run_id>"
curl -s "http://127.0.0.1:8000/api/results/detail?run_key=factor/<pool_id>/<run_id>/<job_id>/<factor_id>"
```

核对：`factor_backtest_manifest.json` 的 `backtest_id` = job_id；汇总 CSV 每行 `run_key` 以 `run_key_prefix` 开头；输出目录只含本次选中的因子；MySQL `factor_backtest_runs` 有一行同 `backtest_id`（`py -3 -m repositories.mysql_store check`）。重复用不同参数提交同一运行 → 出现新批次目录，旧批次仍在。

**Step 8 手动回测对拍（2026-10-27 起，公司库池需公司网络与密码）**

```bash
# 1) 选一个公司库池（data_source=clickhouse），用短区间提交手动回测
curl -s http://127.0.0.1:8000/api/pools
curl -s -X POST http://127.0.0.1:8000/api/manual-backtests -H "Content-Type: application/json" \
  -d '{"expression":"close / delay(close, 20) - 1","pool_id":"<pool_id>","run_name":"manual_smoke","start_date":"2024-01-01","end_date":"2024-03-31","top_k":3,"initial_cash":10000000}'

# 2) 轮询进度（loading_panel → evaluating → running → finished）
curl -s http://127.0.0.1:8000/api/jobs/<job_id>

# 3) 用 run_key 打开结果与下载
curl -s "http://127.0.0.1:8000/api/results/detail?run_key=manual/<job_id>/manual_smoke"
curl -s -o /tmp/daily.csv "http://127.0.0.1:8000/api/results/file?run_key=manual/<job_id>/manual_smoke&file_name=daily_report.csv"
```

核对：`manifest.json` 的 `result_type=manual`、`run_key` 与上一步一致、`data_source=clickhouse`；`daily_report.csv` 行数 ≤ 区间交易日数；MySQL `backtests` 有同 `run_key` 一行（`py -3 -m repositories.mysql_store check`）。UI 上提交后右侧应自动出现真实指标/净值/年度表，点「完整结果」进入结果详情页。

**快照数据版本**

`source_signature` 是逻辑来源标识，不是内容哈希。研究任务以 `snapshot_id` 固定物化数据，通过文件校验和与 schema hash 追溯版本，不以源 CSV 路径或 mtime 判断身份。旧 local 池与旧因子运行只能查看历史结果，重新执行须在 ClickHouse 重建。
