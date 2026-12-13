"""Read saved backtest interpretations and submit interpretation jobs."""
from __future__ import annotations

import common
from custom_bt.backtest_interpretation import REPORT_FILE
from errors import make_error
from repositories.job_store import atomic_write_json, load_job_status, update_job_status
from repositories.snapshot_store import _request_lock
from workers.job_dispatcher import create_platform_job
from workers.job_runner import spawn_platform_job


JOB_FILE = "backtest_interpretation_job.json"
ACTIVE = {"queued", "running"}


def _result_directory(run_key):
    folder = common._safe_relative(common.RESULTS_ROOT, run_key)
    if not (folder / "manifest.json").is_file():
        raise make_error(status_code=404, detail="回测结果不存在")
    return folder


def get_interpretation(run_key):
    folder = _result_directory(run_key)
    report_path = folder / REPORT_FILE
    return {
        "report": common._read_json(report_path) if report_path.is_file() else None,
        "job": _linked_job(folder),
    }


def _linked_job(folder):
    link = folder / JOB_FILE
    if not link.is_file():
        return None
    job_id = common._read_json(link)["job_id"]
    data = load_job_status(common._safe_child(common.JOBS_ROOT, job_id))
    return {"job_id": job_id, "status": data["status"], "message": data.get("message")}


def start_interpretation(run_key):
    folder = _result_directory(run_key)
    with _request_lock(folder, "backtest-interpretation"):
        existing = _linked_job(folder)
        if existing and existing["status"] in ACTIVE:
            return existing
        job_dir = create_platform_job(common.JOBS_ROOT, "interpret_backtest", {"run_key": run_key})
        atomic_write_json(folder / JOB_FILE, {"job_id": job_dir.name})
        try:
            spawn_platform_job(job_dir)
        except OSError:
            update_job_status(job_dir, "failed", "大模型解读任务启动失败，请重试。")
            return _linked_job(folder)
        return {"job_id": job_dir.name, "status": "queued"}
