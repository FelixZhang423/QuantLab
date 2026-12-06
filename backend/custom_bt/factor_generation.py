from __future__ import annotations

import hashlib
import json
import logging
import sys
from datetime import datetime
from dataclasses import asdict
from pathlib import Path
from types import SimpleNamespace
from typing import Callable, Dict, Iterable, List, Mapping, Optional, Tuple, Type
from uuid import uuid4

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from repositories import company_source
from repositories.local_store import normalize_code
from repositories import snapshot_store
from repositories.job_store import atomic_write_json
from custom_bt.generation_splits import validate_splits
from repositories.panel_store import resolve_panel_snapshot
from custom_bt.engine import BacktestConfig
from adapters.operator_registry import (
    canonical_name,
    generation_operator_names,
    load_alphagen_operator_map,
)
from custom_bt.pools import load_pool_codes, load_pool_manifest

logger = logging.getLogger(__name__)

DEVICE_CHOICES = ("auto", "cpu", "cuda")


def resolve_generation_device(requested: Optional[str] = None) -> str:
    """把 ``auto`` 解析成实际设备，并在显式要求 cuda 时校验可用性。"""
    value = str(requested or "auto").strip().lower()
    if value not in DEVICE_CHOICES:
        raise ValueError("device 只能是 auto、cpu 或 cuda")
    if value == "auto":
        try:
            import torch
        except ImportError:
            return "cpu"
        return "cuda" if torch.cuda.is_available() else "cpu"
    if value == "cuda":
        try:
            import torch
        except ImportError as exc:
            raise ValueError("当前 Python 环境未安装 PyTorch，无法使用 CUDA") from exc
        if not torch.cuda.is_available():
            raise ValueError(
                "当前环境不可用 CUDA（未检测到可用的 NVIDIA GPU，或安装的是 CPU 版 PyTorch）；"
                "请改用 cpu，或选择 auto 自动回退"
            )
    return value


def _close_panel(panel) -> None:
    arrays = getattr(panel, "_arrays", {})
    for array in arrays.values():
        mmap = getattr(array, "_mmap", None)
        if mmap is not None:
            mmap.close()
    arrays.clear()


def _single_factor_root() -> Path:
    root = Path(__file__).resolve().parents[2]
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    return root


def new_factor_run_id(
    pool_id: str, runtime_id: str, prefix: Optional[str] = None
) -> str:
    """Create a unique factor run id so default generation starts from a clean run.

    ``prefix`` lets the API use the user supplied run name while keeping the
    runtime id and timestamp that make run directories sortable and unique.
    """
    safe_pool = str(pool_id).strip() or "pool"
    safe_prefix = str(prefix or "").strip() or safe_pool
    safe_runtime = str(runtime_id).strip() or "runtime"
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    return f"{safe_prefix}_{safe_runtime}_{stamp}_{uuid4().hex[:8]}"


def resolve_generation_operators(
    operators: Optional[Iterable[str]],
) -> Tuple[Optional[List[Type]], List[str]]:
    """把请求里的算子名（含别名）解析成 AlphaGen 类。

    返回 ``(classes, canonical_names)``。未指定算子时返回 ``(None, 全部算子)``，
    保持原行为：PPO 使用注册表里全部 generation-enabled 算子。
    """
    requested = [str(item).strip() for item in (operators or []) if str(item).strip()]
    mapping = load_alphagen_operator_map()
    if not requested:
        return None, list(generation_operator_names())
    classes: List[Type] = []
    names: List[str] = []
    for item in requested:
        try:
            canonical = canonical_name(item)
        except KeyError:
            raise ValueError(f"unsupported factor generation operator: {item}") from None
        if canonical not in mapping:
            raise ValueError(f"operator is not enabled for PPO generation: {item}")
        if canonical in names:
            continue
        names.append(canonical)
        classes.append(mapping[canonical])
    return classes, names




def fundamental_period_mode(fields: Iterable[str]) -> str:
    """同一生成任务只能选一种财务流量口径：累计或单季。"""
    prefix = company_source.FUNDAMENTAL_PREFIX
    raw_flow = set()
    quarter_flow = set()
    for field in fields:
        if not field.startswith(prefix):
            continue
        name = field[len(prefix):]
        if name in company_source.FUNDAMENTAL_FLOW_FIELDS:
            raw_flow.add(name)
        elif name in company_source.DERIVED_FUNDAMENTAL_FIELDS:
            quarter_flow.add(name)
    if raw_flow and quarter_flow:
        raise ValueError(
            "forward financial fields cannot mix cumulative and single-quarter "
            f"modes: cumulative={sorted(raw_flow)[:3]}, "
            f"single_quarter={sorted(quarter_flow)[:3]}"
        )
    if quarter_flow:
        return "single_quarter"
    if raw_flow:
        return "cumulative"
    return "none"


def prepare_factor_runtime(
    pools_root: str | Path,
    pool_id: str,
    runtime_root: str | Path,
    fields: Iterable[str],
    splits: Mapping[str, Mapping[str, str]],
    max_backtrack_days: int = 100,
    target_horizon: int = 20,
    max_future_days: int = 20,
    data_source: Optional[str] = None,
    pool_manifest: Optional[Mapping[str, object]] = None,
    pool_codes: Optional[Iterable[str]] = None,
    snapshot_root: Optional[str | Path] = None,
    snapshot_id: Optional[str] = None,
    as_of: Optional[str] = None,
) -> dict:
    """Create pool-specific processed panel and train/valid/test caches.

    ``pool_manifest`` / ``pool_codes`` 允许调用方传入已解析的池数据（例如仅存在于
    MySQL 的股票池），省略时仍从 ``pools_root`` 读取本地文件。
    """
    if not splits:
        raise ValueError("splits must not be empty")
    selected_fields = list(dict.fromkeys(str(field) for field in fields))
    if not selected_fields:
        raise ValueError("factor runtime fields must not be empty")
    period_mode = fundamental_period_mode(selected_fields)
    # close 只用于构造未来收益 target；用户没选它时不进入 PPO 特征空间。
    panel_fields = list(dict.fromkeys([*selected_fields, "close", "open", "Ifsuspend", "if_up", "if_down"]))
    resolved_manifest = (
        dict(pool_manifest)
        if pool_manifest is not None
        else load_pool_manifest(pools_root, pool_id)
    )
    source = company_source.resolve_data_source(data_source, resolved_manifest)
    meta = {"source_signature": company_source.source_signature()}
    if resolved_manifest.get("source_signature") != meta["source_signature"]:
        raise ValueError("pool source signature does not match data source")
    split_payload = {
        name: {"cache_start": str(value["cache_start"]), "cache_end": str(value["cache_end"])}
        for name, value in sorted(splits.items())
    }
    runtime_key = {
        "pool_id": pool_id,
        "fields": selected_fields,
        "panel_fields": panel_fields,
        "splits": split_payload,
        "max_backtrack_days": max_backtrack_days,
        "target_horizon": target_horizon,
        "max_future_days": max_future_days,
    }
    if pool_codes is not None:
        resolved_codes = [
            normalize_code(str(code).strip())
            for code in pool_codes
            if str(code).strip()
        ]
    else:
        resolved_codes = load_pool_codes(pools_root, pool_id)
    if not resolved_codes:
        raise ValueError("pool has no stock codes")
    all_starts = [pd.Timestamp(value["cache_start"]) for value in splits.values()]
    all_ends = [pd.Timestamp(value["cache_end"]) for value in splits.values()]
    panel_start = str((min(all_starts) - pd.Timedelta(days=int(max_backtrack_days) * 3 + 30 if max_backtrack_days else 0)).date())
    panel_end = str(max(all_ends).date())
    panel_result = resolve_panel_snapshot(source, resolved_codes, BacktestConfig(panel_start, panel_end),
                                         pool_id=pool_id, fields=panel_fields,
                                         snapshot_root=snapshot_root, snapshot_id=snapshot_id, as_of=as_of)
    snapshot_id = panel_result["snapshot_id"]
    # Verify bytes even when a completed runtime exists; a pinned corrupt snapshot is an error.
    snapshot_store._verify(snapshot_id, snapshot_root)
    panel_result = {**panel_result, "panel_path": str(snapshot_store.snapshot_path(snapshot_id, snapshot_root=snapshot_root))}
    calendar = pd.read_parquet(snapshot_store.snapshot_path(snapshot_id, snapshot_root=snapshot_root), columns=["date"])["date"]
    isolation = validate_splits(splits, calendar, int(target_horizon))
    runtime_key["split_isolation_version"] = 3
    runtime_key["snapshot_id"] = snapshot_id
    runtime_key["preprocess_version"] = hashlib.sha256((_single_factor_root() / "single_factor" / "preprocess.py").read_bytes()).hexdigest()
    runtime_id = hashlib.sha256(json.dumps(runtime_key, sort_keys=True).encode("utf-8")).hexdigest()[:20]
    runtime_dir = Path(runtime_root).expanduser().resolve() / pool_id / runtime_id
    runtime_dir.mkdir(parents=True, exist_ok=True)
    processed_dir = snapshot_store.snapshot_path(snapshot_id, snapshot_root=snapshot_root).parent

    with snapshot_store._request_lock(runtime_dir.parent, runtime_id):
        existing = runtime_dir / "runtime_manifest.json"
        if existing.exists():
            cached = json.loads(existing.read_text(encoding="utf-8"))
            for split in cached["splits"].values():
                directory = Path(split["cache_dir"])
                required_files = ["dates.npy", "codes.json", "manifest.json", "feature_index.json"]
                required_files += [field + ".npy" for field in cached["panel_fields"]]
                if any(not (directory / name).is_file() for name in required_files):
                    raise ValueError("Runtime cache is incomplete; remove its derived cache before rebuilding")
            return cached
        _single_factor_root()
        from single_factor.preprocess import materialize_memmap

        split_results: Dict[str, dict] = {}
        for name, split in splits.items():
            cache_dir = runtime_dir / name
            sessions = pd.DatetimeIndex(pd.to_datetime(calendar)).unique().sort_values()
            prior = sessions[sessions < pd.Timestamp(split["cache_start"])]
            if len(prior) < int(max_backtrack_days):
                raise ValueError(f"{name}: historical warmup insufficient; need {max_backtrack_days} trading days, got {len(prior)}")
            cache_start = str(prior[-int(max_backtrack_days)].date()) if max_backtrack_days else split["cache_start"]
            manifest = materialize_memmap(
                processed_dir=processed_dir,
                output_dir=cache_dir,
                codes=resolved_codes,
                fields=panel_fields,
                start=cache_start,
                end=split["cache_end"],
            )
            split_results[name] = {
                "cache_dir": str(cache_dir),
                "cache_start": str(split["cache_start"]),
                "cache_end": str(split["cache_end"]),
                "manifest": manifest,
            }
        result = {
            "runtime_id": runtime_id,
            "split_isolation": isolation,
            "snapshot_id": snapshot_id,
            "runtime_dir": str(runtime_dir),
            "processed_dir": str(processed_dir),
            "pool_id": pool_id,
            "data_source": source,
            "source_signature": meta.get("source_signature"),
            "fields": selected_fields,
            "panel_fields": panel_fields,
            "fundamental_period_mode": period_mode,
            "pool_codes": resolved_codes,
            "max_backtrack_days": max_backtrack_days,
            "target_horizon": target_horizon,
            "max_future_days": max_future_days,
            "panel": panel_result,
            "splits": split_results,
        }
        atomic_write_json(runtime_dir / "runtime_manifest.json", result)
        return result


def run_factor_generation(
    pools_root: str | Path,
    pool_id: str,
    runtime_root: str | Path,
    factor_runs_root: str | Path,
    fields: Iterable[str],
    splits: Mapping[str, Mapping[str, str]],
    max_backtrack_days: int = 100,
    target_horizon: int = 20,
    max_future_days: int = 20,
    generation_config: Optional[Mapping[str, object]] = None,
    ppo_runner=None,
    data_source: Optional[str] = None,
    operators: Optional[Iterable[str]] = None,
    progress_callback: Optional[Callable[[Dict[str, object]], None]] = None,
    pool_manifest: Optional[Mapping[str, object]] = None,
    pool_codes: Optional[Iterable[str]] = None,
    snapshot_root: Optional[str | Path] = None,
    snapshot_id: Optional[str] = None,
    as_of: Optional[str] = None,
) -> dict:
    """Prepare a pool runtime and run the existing PPO factor generator."""
    started_at = datetime.now()
    if set(splits) != {"train", "valid", "test"}:
        raise ValueError("因子生成必须包含 train、valid、test 三个数据切分")
    config = dict(generation_config or {})
    selected_fields = list(dict.fromkeys(str(field) for field in fields))
    if not selected_fields:
        raise ValueError("factor generation fields must not be empty")
    target_count = int(config.get("target_factor_count", 50))
    max_attempts = int(config.get("max_attempts", 100000))
    rollout_timesteps = int(config.get("rollout_timesteps", 2048))
    requested_operators = [
        str(item).strip() for item in (operators or []) if str(item).strip()
    ]
    operator_classes, operator_names = resolve_generation_operators(requested_operators)
    from single_factor._vendor.alphagen.data.expression import RollingOperator, PairRollingOperator
    from adapters.operator_registry import load_alphagen_operator_classes
    max_backtrack_days = int(max_backtrack_days) if any(issubclass(cls, (RollingOperator, PairRollingOperator)) for cls in (operator_classes or load_alphagen_operator_classes())) else 0
    operator_mode = "selected" if requested_operators else "all"

    def report(stage: str, **extra: object) -> None:
        if progress_callback is None:
            return
        payload: Dict[str, object] = {
            "stage": stage,
            "pool_id": pool_id,
            "target_count": target_count,
            "max_attempts": max_attempts,
            "operators": operator_names,
            "operator_mode": operator_mode,
            **extra,
        }
        try:
            progress_callback(payload)
        except Exception:  # noqa: BLE001 - 进度上报失败不能中断训练
            logger.warning("factor generation progress callback failed", exc_info=True)

    report("preparing_runtime", fields=len(selected_fields))
    runtime = prepare_factor_runtime(
        pools_root=pools_root,
        pool_id=pool_id,
        runtime_root=runtime_root,
        fields=selected_fields,
        splits=splits,
        max_backtrack_days=max_backtrack_days,
        target_horizon=target_horizon,
        max_future_days=max_future_days,
        data_source=data_source,
        pool_manifest=pool_manifest,
        pool_codes=pool_codes,
        snapshot_root=snapshot_root, snapshot_id=snapshot_id, as_of=as_of,
    )
    _single_factor_root()
    from single_factor.config import QualityConfig
    from single_factor.data import PanelData
    from single_factor.evaluator import SingleFactorEvaluator
    from single_factor.features import FeatureRegistry
    from single_factor.runner import run_with_ppo

    split_days = {
        name: int((cache.get("manifest") or {}).get("n_days") or 0)
        for name, cache in runtime["splits"].items()
    }
    if not split_days or min(split_days.values()) <= 0:
        raise ValueError("train / valid / test 切分没有可用的交易日")
    shortest_name, shortest_days = min(split_days.items(), key=lambda item: item[1])
    if shortest_days <= int(max_future_days):
        raise ValueError(
            f"最短切分 {shortest_name} 只有 {shortest_days} 个交易日，"
            f"不足以覆盖未来 {int(max_future_days)} 天；"
            "请扩大股票池时间跨度，或调小 target_horizon / max_future_days"
        )
    effective_backtrack = int(max_backtrack_days)

    panel_kwargs = {
        "max_backtrack_days": effective_backtrack,
        "max_future_days": int(max_future_days),
    }
    report("loading_panels", runtime_id=runtime.get("runtime_id"))
    train_cache = runtime["splits"].get("train")
    if train_cache is None:
        raise ValueError("factor generation requires a train split")
    valid_cache = runtime["splits"].get("valid")
    test_cache = runtime["splits"].get("test")
    train_panel = PanelData.from_memmap(train_cache["cache_dir"], **panel_kwargs)
    valid_panel = PanelData.from_memmap(valid_cache["cache_dir"], **panel_kwargs) if valid_cache else None
    # The holdout is only opened by the separate confirmation task.
    test_panel = None
    quality = QualityConfig(**dict(config.get("quality", {})))
    evaluator = SingleFactorEvaluator(
        train_panel=train_panel,
        valid_panel=valid_panel,
        test_panel=test_panel,
        target_horizon=int(target_horizon),
        quality=quality,
    )
    registry = FeatureRegistry(runtime["fields"])
    runtime_id = runtime["runtime_id"]
    explicit_run_id = str(config.get("run_id") or "").strip()
    run_id = explicit_run_id or new_factor_run_id(pool_id, runtime_id)
    factor_run_dir = Path(factor_runs_root).expanduser().resolve() / run_id
    if (factor_run_dir / "confirmation_request.json").exists():
        raise ValueError("确认已开始，候选集合被冻结，不能继续 PPO 或修改同一运行")
    if (factor_run_dir / "factor_run.json").exists():
        previous = json.loads((factor_run_dir / "factor_run.json").read_text(encoding="utf-8"))
        if previous.get("generation_status") == "finished":
            raise ValueError("该轮 PPO 已完成并冻结，请创建新的运行")
    factor_run_dir.mkdir(parents=True, exist_ok=True)
    atomic_write_json(factor_run_dir / "factor_run.json", {"run_id": run_id, "generation_status": "running",
                      "policy_version": 2, "snapshot_id": runtime["snapshot_id"], "pool_id": pool_id})
    runner_function = ppo_runner or run_with_ppo
    device = resolve_generation_device(config.get("device"))
    logger.info(
        "factor generation device resolved to %s (requested %s)",
        device,
        config.get("device") or "auto",
    )
    report("initializing", runtime_id=runtime_id, device=device)

    def forward_progress(progress: Mapping[str, object]) -> None:
        data = dict(progress)
        stage = str(data.pop("stage", "training"))
        report(stage, **data)

    runner_kwargs = {
        "feature_names": registry.names(),
        "evaluator": evaluator,
        "output_dir": factor_run_dir,
        "target_count": target_count,
        "max_attempts": max_attempts,
        "dataset_signature": hashlib.sha256((runtime["snapshot_id"] + runtime["splits"]["train"]["manifest"]["signature"]).encode()).hexdigest(),
        "total_timesteps_per_rollout": rollout_timesteps,
        "seed": int(config.get("seed", 0)),
        "device": device,
        "storage_metadata": {
            "pool_id": pool_id,
            "source_signature": runtime["source_signature"],
            "snapshot_id": runtime["snapshot_id"],
            "runtime_id": runtime_id,
            "data_source": runtime.get("data_source"),
            "operators": operator_names,
            "operator_mode": operator_mode,
        },
    }
    if operator_classes is not None:
        runner_kwargs["operators"] = operator_classes
    if progress_callback is not None:
        runner_kwargs["progress_callback"] = forward_progress
    try:
        runner = runner_function(**runner_kwargs)
    finally:
        _close_panel(train_panel)
        if valid_panel is not None:
            _close_panel(valid_panel)
        if test_panel is not None:
            _close_panel(test_panel)
    finished_at = datetime.now()
    completion_reason = getattr(runner, "completion_reason", None)
    if completion_reason == "stopped_early":
        started_at = runner.started_at
        device = runner.device
    hyperparameters = {
        "target_factor_count": target_count,
        "max_attempts": max_attempts,
        "rollout_timesteps": rollout_timesteps,
        "seed": int(config.get("seed", 0)),
        "device": device or config.get("device", "auto"),
        "target_horizon": int(target_horizon),
        "max_backtrack_days": effective_backtrack,
        "requested_max_backtrack_days": int(max_backtrack_days),
        "max_future_days": int(max_future_days),
        "quality": asdict(quality),
        "operator_mode": operator_mode,
        "operators": operator_names,
    }
    candidate_path = factor_run_dir / "candidate_factors.jsonl"
    candidate_path.touch(exist_ok=True)
    from repositories.factor_run_store import read_jsonl
    candidate_count = len(read_jsonl(candidate_path))
    result = {
        "generation_status": "finished", "policy_version": 2,
        **({"completion_reason": completion_reason} if completion_reason else {}),
        "candidate_count": candidate_count, "confirmed_count": 0, "confirmation_status": "pending",
        "candidate_sha256": snapshot_store._file_hash(candidate_path),
        "run_id": run_id,
        "run_name": str(config.get("run_name") or ""),
        "job_id": str(config.get("job_id") or ""),
        "factor_run_dir": str(factor_run_dir),
        "pool_id": pool_id,
        "data_source": runtime.get("data_source"),
        "source_signature": runtime["source_signature"],
            "snapshot_id": runtime["snapshot_id"],
        "runtime_id": runtime_id,
        "fields": runtime.get("fields"),
        "panel_fields": runtime.get("panel_fields"),
        "fundamental_period_mode": runtime.get("fundamental_period_mode"),
        "operators": operator_names,
        "operator_mode": operator_mode,
        "device": device,
        "n_stocks": len(runtime.get("pool_codes") or []),
        "started_at": started_at.isoformat(timespec="seconds"),
        "finished_at": finished_at.isoformat(timespec="seconds"),
        "duration_seconds": round((finished_at - started_at).total_seconds(), 3),
        "training_started_at": getattr(runner, "training_started_at", None),
        "training_finished_at": getattr(runner, "training_finished_at", None),
        "training_seconds": getattr(runner, "training_seconds", None),
        "timesteps": getattr(runner, "timesteps", None),
        "hyperparameters": hyperparameters,
        "max_backtrack_days": effective_backtrack,
        "requested_max_backtrack_days": int(max_backtrack_days),
        "max_future_days": int(max_future_days),
        "split_days": split_days,
        "created_at": finished_at.isoformat(timespec="seconds"),
        "accepted_count": 0,
        "attempts": int(getattr(runner, "attempts", 0)),
        "target_reached": bool(getattr(runner, "target_reached", False)),
        "attempts_exhausted": bool(getattr(runner, "attempts_exhausted", False)),
        "runtime_manifest": str(Path(runtime["runtime_dir"]) / "runtime_manifest.json"),
    }
    factor_run_dir.mkdir(parents=True, exist_ok=True)
    freeze = {key: result[key] for key in ("candidate_sha256", "snapshot_id", "fields", "max_backtrack_days", "max_future_days")}
    freeze["operators"] = result["operators"]
    freeze["hyperparameters"] = result["hyperparameters"]
    freeze["quality"] = asdict(quality)
    freeze["target_horizon"] = int(target_horizon)
    freeze["runtime_sha256"] = snapshot_store._file_hash(Path(result["runtime_manifest"]))
    atomic_write_json(factor_run_dir / "generation_freeze.json", freeze)
    result["generation_freeze_sha256"] = snapshot_store._file_hash(factor_run_dir / "generation_freeze.json")
    atomic_write_json(factor_run_dir / "factor_run.json", result)
    try:
        from repositories.mysql_store import persist_factor_run

        persist_factor_run(factor_run_dir)
    except Exception:
        logger.warning("MySQL persist failed for factor run %s", run_id, exc_info=True)
    return result


def finalize_interrupted_generation(options: Mapping[str, object], job_status: Mapping[str, object]) -> dict:
    """Publish the durable candidates after the original worker has exited."""
    from repositories.factor_run_store import read_jsonl

    config = dict(options["generation_config"])
    run_id = str(config["run_id"])
    runs_root = Path(options["factor_runs_root"]).resolve()
    run_dir = (runs_root / run_id).resolve()
    if run_dir.parent != runs_root or run_dir.name != run_id:
        raise ValueError("无效的因子运行目录")
    run = json.loads((run_dir / "factor_run.json").read_text(encoding="utf-8"))
    snapshot_id = run.get("snapshot_id")
    if (run.get("generation_status") != "running" or run.get("policy_version") != 2
            or run.get("run_id") != run_id or run.get("pool_id") != options["pool_id"] or not snapshot_id
            or options.get("snapshot_id") not in (None, snapshot_id)):
        raise ValueError("原始任务与待收尾运行的快照或状态不一致")

    candidate_path = run_dir / "candidate_factors.jsonl"
    if not candidate_path.read_bytes().endswith(b"\n"):
        raise ValueError("候选文件末行不完整，不能冻结")
    candidates = read_jsonl(candidate_path)
    if (not candidates or any(not row.get("factor_id") or not row.get("expression")
                              or row.get("status") != "candidate" or row.get("accepted") is not True
                              for row in candidates)
            or len({row["factor_id"] for row in candidates}) != len(candidates)
            or len({row["expression"] for row in candidates}) != len(candidates)):
        raise ValueError("候选记录为空、重复或不完整，不能冻结")
    candidate_hash = snapshot_store._file_hash(candidate_path)
    progress = job_status.get("progress") or {}
    state_path = run_dir / "run_state.json"
    state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.is_file() else {}
    attempts = max(len(candidates), int(progress.get("attempts") or 0), int(state.get("attempts") or 0))

    def reuse_candidates(**runner_options):
        metadata = runner_options["storage_metadata"]
        if (Path(runner_options["output_dir"]) != run_dir
                or any(row.get(key) != value for row in candidates for key, value in metadata.items())
                or state.get("dataset_signature") not in (None, runner_options["dataset_signature"])
                or snapshot_store._file_hash(candidate_path) != candidate_hash):
            raise ValueError("候选记录与原始训练配置不一致，不能冻结")
        return SimpleNamespace(
            completion_reason="stopped_early", started_at=datetime.fromisoformat(job_status["created_at"]),
            device=progress.get("device"), attempts=attempts, timesteps=progress.get("timesteps"),
            target_reached=len(candidates) >= runner_options["target_count"],
            attempts_exhausted=attempts >= runner_options["max_attempts"],
        )

    return run_factor_generation(**{**options, "snapshot_id": snapshot_id, "ppo_runner": reuse_candidates})
