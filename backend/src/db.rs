use std::path::Path;
use std::str::FromStr;
use std::time::Duration;

use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use sqlx::SqlitePool;

/// 打开 SQLite（WAL、外键、5s 忙等）并跑迁移。
pub async fn connect(path: &Path) -> anyhow::Result<SqlitePool> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let opts = SqliteConnectOptions::from_str(&format!("sqlite://{}", path.display()))?
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5));
    // 连接池最多 8 个；等连接最多 3 秒：数据面写库卡住时，控制面要**快速失败**，
    // 而不是跟着挂 30 秒（默认 acquire_timeout）。宁可一条 503，也不要整台面板没反应。
    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .acquire_timeout(Duration::from_secs(3))
        .connect_with(opts)
        .await?;
    sqlx::migrate!("./migrations").run(&pool).await?;
    Ok(pool)
}

/// 数据面写库专用池：流量落库与 `geo_cache` 用它，和控制面读写的池**物理隔离**。
///
/// 慢盘上数据面写库卡住时，控制面（登录、规则、封禁）仍然有连接可用，
/// 不会再出现「流量一上来面板就登录不上」（#25）。
pub async fn connect_writer(path: &Path) -> anyhow::Result<SqlitePool> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let opts = SqliteConnectOptions::from_str(&format!("sqlite://{}", path.display()))?
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5));
    Ok(SqlitePoolOptions::new()
        .max_connections(2)
        .acquire_timeout(Duration::from_secs(3))
        .connect_with(opts)
        .await?)
}

/// 首次启动：没有管理员就建一个。
/// 口令优先取配置/环境变量，否则生成 16 位随机串写到 `data/admin-password`（0600）。
pub async fn ensure_admin(
    pool: &SqlitePool,
    data_dir: &Path,
    configured: Option<&str>,
) -> anyhow::Result<()> {
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(pool)
        .await?;
    if count > 0 {
        return Ok(());
    }
    let password = match configured.map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) => p.to_string(),
        None => {
            let pw = crate::auth::random_token(12);
            std::fs::create_dir_all(data_dir)?;
            let file = data_dir.join("admin-password");
            std::fs::write(&file, format!("{pw}\n"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600));
            }
            tracing::info!("已生成初始管理员口令：{}（见 {}）", pw, file.display());
            pw
        }
    };
    let hash = crate::auth::hash_password(&password)?;
    sqlx::query("INSERT INTO users(username, password_hash, created_at) VALUES('admin', ?, ?)")
        .bind(&hash)
        .bind(crate::store::now())
        .execute(pool)
        .await?;
    Ok(())
}
