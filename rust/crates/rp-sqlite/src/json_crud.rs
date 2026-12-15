//! 通用 JSON ⇄ SQLite 行映射。
//! 旧后端大量 CRUD 只是「对象存改查」，用表规格声明一次列映射，避免为每个表复制粘贴 200 行 SQL。

use crate::db::gen_id;
use rp_core::time::now_secs;
use rusqlite::types::Value as SqlValue;
use rusqlite::{params_from_iter, Connection, Row};
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug)]
pub enum Kind {
    /// 文本列
    S,
    /// 整型列（bool 也以 0/1 存）
    I,
    /// 布尔列（输出 JSON bool）
    B,
    /// JSON 文本列（输出解析后的 JSON）
    J,
}

#[derive(Clone, Copy)]
pub struct Spec {
    pub table: &'static str,
    /// 主键列名
    pub pk: &'static str,
    /// (列名, JSON 键, 类型)
    pub cols: &'static [(&'static str, &'static str, Kind)],
}

fn cell_to_sql(v: &Value, kind: Kind) -> SqlValue {
    if v.is_null() {
        // 表列多为 NOT NULL：未提供时用同类型默认值，避免单个可选字段挡住整行写入。
        return match kind {
            Kind::S => SqlValue::Text(String::new()),
            Kind::I | Kind::B => SqlValue::Integer(0),
            Kind::J => SqlValue::Text("{}".into()),
        };
    }
    match kind {
        Kind::S => SqlValue::Text(v.as_str().unwrap_or("").to_string()),
        Kind::I => SqlValue::Integer(v.as_i64().or_else(|| v.as_bool().map(|b| b as i64)).unwrap_or(0)),
        Kind::B => SqlValue::Integer(match v {
            Value::Bool(b) => *b as i64,
            other => other.as_i64().unwrap_or(0),
        }),
        Kind::J => SqlValue::Text(if v.is_string() { v.as_str().unwrap().to_string() } else { v.to_string() }),
    }
}

fn cell_to_json(r: &Row<'_>, idx: usize, kind: Kind) -> Result<Value, String> {
    match kind {
        Kind::S => Ok(json!(r.get::<_, String>(idx).map_err(|e| e.to_string())?)),
        Kind::I | Kind::B => {
            let n: i64 = match r.get(idx) {
                Ok(v) => v,
                Err(_) => 0,
            };
            Ok(if matches!(kind, Kind::B) { json!(n != 0) } else { json!(n) })
        }
        Kind::J => {
            let s: String = r.get(idx).map_err(|e| e.to_string())?;
            Ok(serde_json::from_str(&s).unwrap_or_else(|_| json!(s)))
        }
    }
}

impl Spec {
    fn names(&self, with_pk: bool) -> String {
        let mut cols: Vec<&str> = self.cols.iter().map(|c| c.0).collect();
        if with_pk && !cols.iter().any(|c| *c == self.pk) {
            cols.insert(0, self.pk);
        }
        cols.join(",")
    }

    pub fn row_to_json(&self, r: &Row<'_>) -> Result<Value, String> {
        let mut out = json!({});
        let mut idx = 0usize;
        let has_pk = self.cols.iter().any(|c| c.0 == self.pk);
        if !has_pk {
            out[self.pk] = json!(r.get::<_, String>(0).map_err(|e| e.to_string())?);
            idx = 1;
        }
        for (_, key, kind) in self.cols {
            out[*key] = cell_to_json(r, idx, *kind)?;
            idx += 1;
        }
        Ok(out)
    }

    pub fn get(&self, conn: &Connection, id: &str) -> Result<Option<Value>, String> {
        let sql = format!("SELECT {} FROM {} WHERE {} = ?1", self.names(true), self.table, self.pk);
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut rows = stmt.query([id]).map_err(|e| e.to_string())?;
        match rows.next().map_err(|e| e.to_string())? {
            Some(r) => Ok(Some(self.row_to_json(r)?)),
            None => Ok(None),
        }
    }

    /// 条件查询。where_sql 里的占位符从 ?2 开始（?1 固定给 limit 不用），由调用方传 args。
    pub fn list(&self, conn: &Connection, where_sql: Option<&str>, args: Vec<SqlValue>, limit: i64, offset: i64) -> Result<Vec<Value>, String> {
        let order = if self.cols.iter().any(|c| c.0 == "created_at") { "created_at" } else { self.pk };
        let sql = format!(
            "SELECT {} FROM {} {} ORDER BY {} DESC LIMIT ? OFFSET ?",
            self.names(true),
            self.table,
            where_sql.map(|w| format!("WHERE {w}")).unwrap_or_default(),
            order,
        );
        let mut all = args;
        all.push(SqlValue::Integer(limit));
        all.push(SqlValue::Integer(offset));
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params_from_iter(all.iter())).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        while let Some(r) = rows.next().map_err(|e| e.to_string())? {
            out.push(self.row_to_json(r)?);
        }
        Ok(out)
    }

    /// 按业务唯一键找已有 id（用于 api_key.prefix、user_policy.user_name 等）。
    pub fn find_id_by(&self, conn: &Connection, col: &str, value: &str) -> Result<Option<String>, String> {
        let sql = format!("SELECT {} FROM {} WHERE {} = ?1 LIMIT 1", self.pk, self.table, col);
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut rows = stmt.query([value]).map_err(|e| e.to_string())?;
        Ok(match rows.next().map_err(|e| e.to_string())? {
            Some(r) => Some(r.get::<_, String>(0).map_err(|e| e.to_string())?),
            None => None,
        })
    }

    /// 合并写入：缺失字段沿用旧值，created_at 只在新建时补，updated_at 每次更新。
    pub fn upsert(&self, conn: &Connection, input: &Value) -> Result<Value, String> {
        let pk_json = self.cols.iter().find(|c| c.0 == self.pk).map(|c| c.1).unwrap_or(self.pk);
        let id = input.get(pk_json).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(gen_id);
        let mut merged = self.get(conn, &id)?.unwrap_or_else(|| json!({ pk_json: id.clone() }));
        if let Some(obj) = input.as_object() {
            let map = merged.as_object_mut().ok_or("行数据不是对象")?;
            for (k, v) in obj {
                map.insert(k.clone(), v.clone());
            }
        }
        merged[pk_json] = json!(id);
        let now = now_secs();
        if self.cols.iter().any(|c| c.0 == "created_at") && merged.get("createdAt").map_or(true, |v| v.is_null()) {
            merged["createdAt"] = json!(now);
        }
        if self.cols.iter().any(|c| c.0 == "updated_at") {
            merged["updatedAt"] = json!(now);
        }
        let mut names = vec![self.pk];
        let mut values: Vec<SqlValue> = vec![SqlValue::Text(id.clone())];
        for (col, key, kind) in self.cols {
            if *col == self.pk {
                continue;
            }
            names.push(col);
            values.push(cell_to_sql(merged.get(*key).unwrap_or(&Value::Null), *kind));
        }
        let placeholders = (1..=names.len()).map(|i| format!("?{i}")).collect::<Vec<_>>().join(",");
        let updates = names
            .iter()
            .filter(|c| **c != self.pk)
            .map(|c| format!("{c}=excluded.{c}"))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "INSERT INTO {}({}) VALUES({}) ON CONFLICT({}) DO UPDATE SET {}",
            self.table, names.join(","), placeholders, self.pk, updates
        );
        conn.execute(&sql, params_from_iter(values.iter())).map_err(|e| e.to_string())?;
        self.get(conn, &id).map(|v| v.unwrap_or(json!({ pk_json: id })))
    }

    pub fn delete(&self, conn: &Connection, id: &str) -> Result<usize, String> {
        conn.execute(&format!("DELETE FROM {} WHERE {} = ?1", self.table, self.pk), [id])
            .map_err(|e| e.to_string())
    }
}

impl Spec {
    /// 从查询参数生成简单等值过滤（只认该表声明过的 JSON 键），避免调用方拼 SQL。
    pub fn filters(&self, params: &Value) -> (String, Vec<SqlValue>) {
        let mut parts: Vec<String> = Vec::new();
        let mut args: Vec<SqlValue> = Vec::new();
        if let Some(obj) = params.as_object() {
            for (col, key, kind) in self.cols {
                if col == &"created_at" || col == &"updated_at" {
                    continue;
                }
                if let Some(v) = obj.get(*key).filter(|v| !v.is_null()) {
                    parts.push(format!("{col} = ?"));
                    args.push(cell_to_sql(v, *kind));
                }
            }
        }
        if let Some(minutes) = params.get("minutes").and_then(|v| v.as_i64()) {
            if self.cols.iter().any(|c| c.0 == "created_at") {
                parts.push("created_at >= ?".into());
                args.push(SqlValue::Integer(now_secs() - minutes.clamp(1, 60 * 24 * 30) * 60));
            }
        }
        (parts.join(" AND "), args)
    }
}
