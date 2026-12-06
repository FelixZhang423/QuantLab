# Alpha101 选编 · 单因子手动回测

这 12 个因子由研究者从 Alpha101 中挑选，以下为适配本系统的测试表达式。使用 `Alpha_SH_001` 至 `Alpha_SH_012` 作为本次回测的运行名称。

## 使用方法

进入 **策略回测 → 单因子回测**，选定股票池和回测区间。每次将一个小节的编号填入「运行名称」，将代码块内的公式粘贴到「表达式」，然后发起回测。需要横向比较时，使用相同的股票池、区间、TopK、调仓频率和费率。

## 系统适配口径

- `ChangePCT` 以百分数存储，`ChangePCT / 100` 将其转换为小数收益率。
- `Alpha_SH_002` 和 `Alpha_SH_012` 为无行业中性化版本。当前回测面板缺少 `industry` 字段，两条公式保留核心信号。
- `Alpha_SH_010` 采用「峰值越近，得分越高」的方向。`ts_arg_max` 返回峰值距今天数，所以公式用 `10 - ts_arg_max(...)` 计算峰值在窗口内从最早到最近的编号。
- 字段和算子定义已核对，实际收益和其他回测指标以任务结果为准。

## 回测表达式

### Alpha_SH_001

```text
rank(-delta(close, 5) / (ts_std(close, 20) + 0.0001) * rank(volume / (ts_mean(volume, 20) + 0.0001)))
```

### Alpha_SH_002

```text
rank(rank(close / delay(close, 60) - 1) - rank(close / delay(close, 5) - 1))
```

### Alpha_SH_003

```text
-rank(ts_corr(rank(delta(log(volume + 1), 2)), rank(ChangePCT / 100), 10))
```

### Alpha_SH_004

```text
rank((close / delay(close, 40) - 1) / (ts_std(ChangePCT / 100, 40) + 0.0001))
```

### Alpha_SH_005

```text
rank((high - close) / (high - low + 0.0001) * volume / (ts_mean(volume, 20) + 0.0001) * if_else(greater(ChangePCT, 0), 1, 0))
```

### Alpha_SH_006

```text
rank(ts_std(ChangePCT / 100, 60) / (ts_std(ChangePCT / 100, 10) + 0.0001) * (close / delay(close, 20) - 1))
```

### Alpha_SH_007

```text
-rank((close - vwap) / (vwap + 0.0001) * rank(volume / (ts_mean(volume, 20) + 0.0001)))
```

### Alpha_SH_008

```text
rank(ts_decay_linear(rank(ChangePCT / 100) * rank(volume / (ts_mean(volume, 20) + 0.0001)), 10))
```

### Alpha_SH_009

```text
-rank(ts_rank(close, 20) * ts_rank(volume, 20) * ts_std(ChangePCT / 100, 10))
```

### Alpha_SH_010

```text
rank(10 - ts_arg_max(signed_power(if_else(less(ChangePCT, 0), ts_std(ChangePCT / 100, 20), abs(ChangePCT / 100)), 2), 10))
```

### Alpha_SH_011

```text
rank((close - delay(ts_max(high, 20), 1)) / (ts_std(close, 20) + 0.0001) * rank(volume / (ts_mean(volume, 20) + 0.0001)))
```

### Alpha_SH_012

```text
rank(-ts_corr(rank(delta(close, 5)), rank(delta(volume, 5)), 20) - rank(ts_std(ChangePCT / 100, 20)))
```
