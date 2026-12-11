"""FastAPI 应用装配：只建 app、挂中间件、注册路由。"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from contextlib import suppress
from typing import Any, AsyncIterator, Dict

from fastapi import Depends, FastAPI

from api.errors import install_error_handlers
from api.routers import (
    auth,
    composition,
    data,
    factor_backtest,
    factor_generation,
    factor_library,
    jobs,
    manual_backtest,
    pools,
    results,
    stock_risk,
)
from repositories import clickhouse as live_db
from schemas import HealthResponse
from services.stock_risk_service import refresh_due_pools


async def _refresh_stock_risk() -> None:
    while True:
        await asyncio.sleep(15 * 60)
        await asyncio.to_thread(refresh_due_pools)


@asynccontextmanager
async def _lifespan(_: FastAPI) -> AsyncIterator[None]:
    # 后台预热实时查询缓存（无密码 / 不在公司网络时静默跳过）
    live_db.prewarm()
    stock_risk_task = asyncio.create_task(_refresh_stock_risk())
    try:
        yield
    finally:
        stock_risk_task.cancel()
        with suppress(asyncio.CancelledError):
            await stock_risk_task


app = FastAPI(title="QuantLab Custom Backtester API", version="0.1.0", lifespan=_lifespan)
install_error_handlers(app)


@app.get("/api/health", response_model=HealthResponse)
def health() -> Dict[str, Any]:
    return {"ok": True, "service": "quantlab-backend-api"}


app.include_router(auth.router)
for business_router in (data, pools, stock_risk, jobs, factor_generation, factor_library, factor_backtest, composition, manual_backtest, results):
    app.include_router(business_router.router, dependencies=[
        Depends(auth.require_user), Depends(auth.require_write_header),
    ])
