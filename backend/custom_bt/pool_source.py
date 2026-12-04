"""Read pool manifests and codes without depending on the service layer."""
from __future__ import annotations

import logging
from typing import Any, Dict, List

import common
from errors import make_error
from repositories import mysql_store

logger = logging.getLogger(__name__)


def load_pool_source(pool_id: str) -> tuple[Dict[str, Any], List[str], str]:
    """读取因子生成/手动回测所需的池清单与代码：本地目录优先，MySQL 兜底。

    股票池列表以 MySQL 为准并合并本地池，因此仅存在于 MySQL 的池也必须能生成因子或回测。
    """
    pool_dir = common._safe_child(common.POOLS_ROOT, pool_id)
    manifest_path = pool_dir / "manifest.json"
    if manifest_path.is_file():
        manifest = common._read_json(manifest_path)
        codes_file = pool_dir / str(manifest.get("codes_file", "codes.txt"))
        if not codes_file.is_file():
            raise make_error(
                status_code=422,
                detail="该股票池缺少本地 codes.txt，无法生成因子；请重新建池后再试",
            )
        codes = [
            line.strip()
            for line in codes_file.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        if not codes:
            raise make_error(status_code=422, detail="该股票池没有股票代码，无法生成因子")
        return manifest, codes, "local"

    try:
        detail = mysql_store.fetch_pool(pool_id)
    except Exception:  # noqa: BLE001 - MySQL 不可用时按池不存在处理
        logger.warning("读取 MySQL 股票池 %s 失败", pool_id, exc_info=True)
        detail = None
    if detail is None:
        raise make_error(status_code=404, detail=f"pool not found: {pool_id}")
    manifest = detail.get("manifest") if isinstance(detail.get("manifest"), dict) else {}
    codes = [
        str(code).strip()
        for code in (detail.get("codes") or [])
        if str(code).strip()
    ]
    if not codes:
        raise make_error(status_code=422, detail="该股票池没有股票代码，无法生成因子")
    return dict(manifest), codes, "mysql"
