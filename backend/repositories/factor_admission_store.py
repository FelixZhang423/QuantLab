"""Formal membership and admission decisions."""
from contextlib import contextmanager
from hashlib import sha256

from repositories import mysql_store as mysql


@contextmanager
def connection(pool_id=None):
    settings = mysql.load_settings()
    if not settings:
        raise ValueError("正式因子库需要配置 MySQL")
    with mysql._connection(settings) as conn, conn.cursor() as cur:
        if pool_id is None:
            yield cur
            return
        key = sha256(f"factor-library:{settings.database}:{pool_id}".encode()).hexdigest()
        cur.execute("SELECT GET_LOCK(%s, 60) AS acquired", (key,))
        if cur.fetchone()["acquired"] != 1:
            raise ValueError("此股票池正在执行入库任务，请稍后重试")
        try:
            yield cur
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            cur.execute("SELECT RELEASE_LOCK(%s)", (key,))


def read_official(cur, pool_id=None):
    sql = "SELECT id, payload FROM factor_library"
    if pool_id:
        cur.execute(sql + " WHERE pool_id=%s ORDER BY id", (pool_id,))
    else:
        cur.execute(sql + " ORDER BY id")
    return [{**mysql._json_value(row["payload"]), "library_factor_id": row["id"]} for row in cur.fetchall()]


def read(cur, pool_id=None):
    official = read_official(cur, pool_id)
    if pool_id:
        cur.execute("SELECT payload FROM factor_admission WHERE pool_id=%s", (pool_id,))
    else:
        cur.execute("SELECT payload FROM factor_admission")
    return official, [mysql._json_value(row["payload"]) for row in cur.fetchall()]


def write(cur, pool_id, decisions):
    for decision in decisions:
        row = decision["factor"]
        if decision["status"] == "admitted":
            cur.execute(
                "INSERT INTO factor_library (pool_id,expression_hash,run_id,factor_id,payload) VALUES (%s,%s,%s,%s,%s)",
                (pool_id, sha256(row["canonical_expression"].encode()).digest(), row["run_id"],
                 row["factor_id"], mysql._json_text(row)),
            )
        mysql._upsert(cur, "factor_admission", ["run_id", "factor_id"], {
            "pool_id":pool_id, "run_id":row["run_id"], "factor_id":row["factor_id"],
            "payload":mysql._json_text(decision),
        })
