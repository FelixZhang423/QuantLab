# QuantLab · 生成因子＋回测系统

QuantLab 是面向股票因子研究的工作台，覆盖建池、PPO 因子生成、测试集确认、因子入库、单因子与批量回测，以及组合选股。行情、估值和财务数据来自公司 ClickHouse，研究任务使用可复现的 Parquet 快照。

## 功能入口

| 模块 | 主要功能 |
| --- | --- |
| 任务中心 | 查看建池、因子生成、回测、组合和模型解读等后台任务的进度与结果 |
| 数据配置 | 浏览行情与快照概况，按分类检索字段及其口径，查阅算子并测试表达式 |
| 股票管理 | 查看个股行情，跨筛选条件挑选候选股票建池，按历史回撤对池内股票分层 |
| 因子研究 | 配置 PPO 字段和算子、自动划分研究区间、管理合格因子池与正式因子库 |
| 策略回测 | 手动输入表达式做单因子回测，或从同池正式因子库选择因子批量回测，查看基准对照和调仓明细 |
| 组合选股 | 从所选股票池的正式因子库选择因子，生成组合并查看回测和指定信号日的选股清单 |
| 系统管理 | 管理本地账号与角色，查看审计日志 |

## 本地启动

开发环境推荐 Python 3.12、Node.js 22.12+ 和 pnpm 10。后端声明支持 Python 3.10+，CI 使用 Python 3.12 和 Node.js 22。前端使用 React、TypeScript、Vite、Ant Design 和 ECharts。

### 配置数据源和账号

在仓库根目录执行以下命令，再填写本地配置文件。已有配置文件的环境可直接检查对应配置。

```powershell
if (-not (Test-Path backend/configs/clickhouse.local.env)) {
    Copy-Item backend/configs/clickhouse.env.example backend/configs/clickhouse.local.env
}
if (-not (Test-Path backend/configs/mysql.local.env)) {
    Copy-Item backend/configs/mysql.env.example backend/configs/mysql.local.env
}
```

- **ClickHouse** 用于取行情、财务、估值和股票信息，需要能访问公司数据源的网络环境。主要参数为 `QL_CH_HOST`、`QL_CH_PORT`、`QL_CH_USER`、`QL_CH_PASSWORD`。
- **MySQL** 用于登录、会话、审计、正式因子库等功能。填写 `QL_MYSQL_HOST`、`QL_MYSQL_PORT`、`QL_MYSQL_USER`、`QL_MYSQL_PASSWORD` 和 `QL_MYSQL_DATABASE`。使用已有数据库或为项目创建数据库，并给连接账号相应的表初始化和读写权限。
- **DeepSeek** 按需启用。参考 [模型配置模板](backend/.env.example)，在 `backend/.env.local` 或环境变量中设置 `DEEPSEEK_API_KEY`，供因子命名分类和回测解读等功能使用。凭据保存在本地配置或环境变量中。

### 启动后端

在第一个终端从仓库根目录执行。首次部署时运行账号创建命令，按提示输入密码。已有可用账号时可直接启动 API。

```powershell
cd backend
python -m pip install -r requirements.txt
python -m cli.create_user admin --name 管理员 --role admin
python -m api
```

API 默认监听 `127.0.0.1:8000`，可通过 `QL_API_HOST` 和 `QL_API_PORT` 调整。可访问 [健康检查](http://127.0.0.1:8000/api/health) 确认 API 已启动。

### 启动前端

在第二个终端从仓库根目录执行。

```powershell
cd frontend
pnpm install --frozen-lockfile
pnpm dev
```

浏览器打开 [QuantLab 工作台](http://localhost:8443)，用已创建的账号登录。Vite 将 `/api` 代理到 `http://127.0.0.1:8000`。通过 `PORT` 调整前端端口，通过 `QL_API_TARGET` 指定后端地址。

## 研究流程

1. 在「股票池创建」筛选候选股票，确认建池名单与筛选窗口。
2. 在「因子生成」选择研究范围、字段与算子。系统按交易日默认划分训练、验证、测试为 60% / 20% / 20%，相邻区间留出目标持有期。Web 因子生成任务完成后自动提交测试集确认，合格结果进入合格因子池。
3. 在「因子库」对合格因子执行相关性筛选入库，按股票池维护正式因子。批量回测与组合使用库内因子。单因子回测也可以手动输入表达式。
4. 在「回测结果」比较区间收益、同池等权和随机 TopK，对照实际调仓、成交和分组收益。TopK 信号不足时，跳过该次调仓并保留原持仓，明细记录有效信号数。结果页支持手动生成大模型解读。
5. 在「组合选股」构建并回测因子组合，再到「组合结果」查看选股清单。

命令行可从 `backend/` 运行 `python -m cli --help`。批量回测和组合可通过可重复传入的 `--library-factor-id` 指定正式库记录 ID。

## 数据口径与运行产物

行情与估值按交易日对齐，财务原始和财务衍生字段按公告日期回看匹配。字段页可以从项目字段目录读取字段定义。报告期、公告日和面板生效规则见字段详情。

研究快照保存在 `var/data_cache/snapshots/<snapshot_id>/`，包含 `panel.parquet`、`manifest.json` 和 `checksums.json`。快照按股票集合、字段、日期范围及请求版本等条件创建或复用。完成校验后发布，刷新会产生新版本。`as_of` 记录数据捕获标签，历史时点的复现依赖已保存的快照或数据源的历史版本。

| 路径 | 内容 |
| --- | --- |
| `var/data_cache/pools/` | 本地股票池清单 |
| `var/data_cache/factor_runtime/` | 从快照派生的训练缓存 |
| `var/factor_runs/` | 因子生成和确认产物 |
| `var/outputs/jobs/` | 后台任务状态与执行日志 |
| `var/outputs/saved_backtests/` | 回测净值、成交明细、解读等结果文件 |
| `var/stock_risk/` | 股票风险分层结果与分类历史 |
| `backend/outputs/logs/` | API 应用日志与访问日志 |

`QL_VAR_ROOT` 可覆盖默认运行目录。跨环境迁移时，按任务引用一起迁移股票池、快照、因子运行和回测结果，并按需迁移 MySQL 中的研究记录。

## 开发与验证

| 目录 | 职责 |
| --- | --- |
| `backend/api/`、`backend/services/` | FastAPI 接口与业务编排 |
| `backend/repositories/`、`backend/workers/` | 数据访问、文件存储与后台任务 |
| `backend/custom_bt/` | 因子研究、回测撮合、组合、风险分层与解读 |
| `single_factor/`、`quantops/` | PPO 表达式搜索与算子实现 |
| `frontend/src/features/` | Web 工作台业务页面 |

在 `backend/` 执行后端测试。

```powershell
python -m pip install pytest pytest-subtests
python -m pytest -q tests
```

在 `frontend/` 执行类型检查、回归测试和构建。

```powershell
pnpm exec tsc --noEmit
node --experimental-strip-types --test src/features/factor-backtest/validity.test.mjs
pnpm build
```

## 参考资料

- [Web API](backend/docs/web_api.md)
- [因子确认](backend/docs/factor_confirmation.md)与[因子回测](backend/docs/factor_backtest.md)
- [因子使用方向](backend/docs/factor_direction.md)
- [AI 研究流程](backend/docs/ai_research_flow.md)
- [不可变快照迁移记录](docs/2026-11-08-clickhouse-snapshot-migration.md)
