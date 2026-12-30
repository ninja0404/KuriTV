use super::{hls, Downloads, Job};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, Row};
use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
use uuid::Uuid;

const SCHEMA_VERSION: i64 = 3;

const UPSERT_SQL: &str = "INSERT INTO downloads(
    id, group_key, group_title, episode_name, quality, poster,
    title, url, name, status, done, total, bytes_done, bytes_total, error, validator, created_at
) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    status = excluded.status,
    done = excluded.done,
    total = excluded.total,
    bytes_done = excluded.bytes_done,
    bytes_total = excluded.bytes_total,
    error = excluded.error,
    validator = excluded.validator";

pub(super) fn open(data: &Path, dir: &Path) -> Result<(Connection, Vec<Job>)> {
    std::fs::create_dir_all(data)?;
    let mut db = Connection::open(data.join(format!("library-v{SCHEMA_VERSION}.sqlite")))?;
    let tx = db.transaction()?;
    let version: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version == 0 && !tx.prepare("SELECT 1 FROM sqlite_schema")?.exists([])? {
        tx.execute_batch(
            "CREATE TABLE downloads(
                id           TEXT PRIMARY KEY,
                group_key    TEXT NOT NULL,
                group_title  TEXT NOT NULL,
                episode_name TEXT NOT NULL,
                quality      TEXT NOT NULL,
                poster       TEXT NOT NULL,
                title        TEXT NOT NULL,
                url          TEXT NOT NULL,
                name         TEXT NOT NULL,
                status       TEXT NOT NULL,
                done         INTEGER NOT NULL DEFAULT 0,
                total        INTEGER,
                bytes_done   INTEGER NOT NULL DEFAULT 0,
                bytes_total  INTEGER,
                error        TEXT NOT NULL DEFAULT '',
                validator    TEXT,
                created_at   INTEGER NOT NULL
            );
            CREATE INDEX idx_downloads_group_key ON downloads(group_key);
            CREATE TABLE local_files(id TEXT PRIMARY KEY,path TEXT UNIQUE NOT NULL);",
        )?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    } else {
        ensure!(
            version == SCHEMA_VERSION,
            "下载数据库版本不匹配，已保留原文件"
        );
        tx.prepare("SELECT id, path FROM local_files")?.finalize()?;
    }
    tx.commit()?;
    let mut jobs: Vec<Job> = Vec::new();
    {
        let mut query = db.prepare(
            "SELECT id, group_key, group_title, episode_name, quality, poster,
                    title, url, name, status, done, total, bytes_done, bytes_total,
                    error, validator, created_at
             FROM downloads
             ORDER BY created_at DESC, rowid DESC",
        )?;
        for row in query.query_map([], job_from_row)? {
            let mut job = row?;
            ensure!(
                Path::new(&job.name)
                    .file_name()
                    .is_some_and(|f| f == job.name.as_str()),
                "下载文件名无效"
            );
            job.recover(dir);
            jobs.push(job);
        }
    }
    Ok((db, jobs))
}

fn job_from_row(row: &Row<'_>) -> rusqlite::Result<Job> {
    let done: i64 = row.get(10)?;
    let total: Option<i64> = row.get(11)?;
    let bytes_done: i64 = row.get(12)?;
    let bytes_total: Option<i64> = row.get(13)?;
    Ok(Job {
        id: row.get(0)?,
        group_key: row.get(1)?,
        group_title: row.get(2)?,
        episode_name: row.get(3)?,
        quality: row.get(4)?,
        poster: row.get(5)?,
        title: row.get(6)?,
        url: row.get(7)?,
        name: row.get(8)?,
        status: row.get(9)?,
        done: done.max(0) as u64,
        total: total.map(|n| n.max(0) as u64),
        bytes_done: bytes_done.max(0) as u64,
        bytes_total: bytes_total.map(|n| n.max(0) as u64),
        error: row.get(14)?,
        validator: row.get(15)?,
        created_at: row.get(16)?,
    })
}

fn upsert_job(conn: &Connection, job: &Job) -> rusqlite::Result<()> {
    conn.execute(
        UPSERT_SQL,
        params![
            job.id,
            job.group_key,
            job.group_title,
            job.episode_name,
            job.quality,
            job.poster,
            job.title,
            job.url,
            job.name,
            job.status,
            job.done as i64,
            job.total.map(|n| n as i64),
            job.bytes_done as i64,
            job.bytes_total.map(|n| n as i64),
            job.error,
            job.validator,
            job.created_at,
        ],
    )?;
    Ok(())
}

impl Job {
    fn recover(&mut self, dir: &Path) {
        let interrupted = matches!(self.status.as_str(), "running" | "queued");
        let target = dir.join(&self.name);
        if self.hls() {
            let complete = self.status == "done"
                || (interrupted && std::fs::symlink_metadata(&target).is_ok());
            let path = if complete { target } else { self.partial(dir) };
            (self.done, self.bytes_done) = self
                .total
                .and_then(|expected| hls::recovered_stats(&path, expected, complete))
                .unwrap_or_default();
            if complete {
                if self.done > 0
                    && self.total == Some(self.done)
                    && self.bytes_total.is_none_or(|n| n == self.bytes_done)
                {
                    self.status = "done".into();
                    self.bytes_total = Some(self.bytes_done);
                } else {
                    self.status = "failed".into();
                    self.error = "离线播放清单或分片缺失、损坏，请从头下载".into();
                }
            } else {
                if interrupted {
                    self.status = "paused".into();
                }
                self.bytes_total = None;
            }
            return;
        }
        if interrupted || self.status == "done" {
            let complete = std::fs::symlink_metadata(&target)
                .ok()
                .filter(|m| m.is_file() && m.len() > 0 && self.total.is_none_or(|n| n == m.len()))
                .map(|m| m.len());
            if let Some(size) = complete {
                self.status = "done".into();
                self.total = Some(size);
                self.done = size;
                self.bytes_done = size;
                self.bytes_total = Some(size);
                return;
            }
            if interrupted {
                self.status = "paused".into()
            } else {
                self.status = "failed".into();
                self.error = "本地文件已移动、删除或大小不符".into();
            }
        }
        self.done = std::fs::symlink_metadata(self.partial(dir))
            .ok()
            .filter(|m| m.is_file())
            .map_or(0, |m| m.len());
        self.bytes_done = self.done;
        self.bytes_total = self.total;
    }
}

impl Downloads {
    pub fn register(&self, path: &Path) -> Result<String> {
        let id = Uuid::new_v4().simple().to_string();
        let path = path.to_str().context("文件路径无法显示")?;
        let db = self.db.lock().unwrap();
        db.execute(
            "INSERT OR IGNORE INTO local_files(id,path) VALUES (?1,?2)",
            params![id, path],
        )?;
        Ok(
            db.query_row("SELECT id FROM local_files WHERE path=?1", [path], |row| {
                row.get(0)
            })?,
        )
    }

    pub fn path(&self, id: &str, part: &str) -> Result<PathBuf> {
        if let Some(job) = self
            .jobs
            .lock()
            .unwrap()
            .iter()
            .find(|j| j.status == "done" && j.id == id)
        {
            let path = self.dir.join(&job.name);
            if job.hls() {
                let fragment = part.split_once('.').is_some_and(|(num, ext)| {
                    num.len() == 5
                        && num.bytes().all(|c| c.is_ascii_digit())
                        && matches!(ext, "ts" | "mp4")
                });
                ensure!(part == "index.m3u8" || fragment, "分片路径无效");
                return Ok(path.join(part));
            }
            ensure!(part == "media", "文件路径无效");
            return Ok(path);
        }
        ensure!(part == "media", "文件路径无效");
        let path: String = self
            .db
            .lock()
            .unwrap()
            .query_row("SELECT path FROM local_files WHERE id=?1", [id], |row| {
                row.get(0)
            })
            .context("找不到本地文件")?;
        Ok(path.into())
    }

    pub(super) fn sync_live_bytes(&self, id: &str, bytes_done: &AtomicU64) {
        let mut jobs = self.jobs.lock().unwrap();
        if let Some(job) = jobs.iter_mut().find(|j| j.id == id) {
            job.bytes_done = bytes_done.load(Ordering::SeqCst);
        }
    }

    pub(super) fn sync_hls_progress(&self, id: &str, done: u64, bytes_done: &AtomicU64) {
        let mut jobs = self.jobs.lock().unwrap();
        if let Some(job) = jobs.iter_mut().find(|j| j.id == id) {
            job.done = done;
            job.bytes_done = bytes_done.load(Ordering::SeqCst);
        }
    }

    pub(super) fn save(&self, job: &Job, persist: bool) -> Result<()> {
        let mut jobs = self.jobs.lock().unwrap();
        if persist {
            let db = self.db.lock().unwrap();
            upsert_job(&db, job)?;
        }
        if let Some(old) = jobs.iter_mut().find(|j| j.id == job.id) {
            old.clone_from(job)
        } else {
            jobs.insert(0, job.clone());
        }
        Ok(())
    }

    pub(super) fn save_many(&self, updated: &[Job]) -> Result<()> {
        if updated.is_empty() {
            return Ok(());
        }
        let mut jobs = self.jobs.lock().unwrap();
        {
            let db = self.db.lock().unwrap();
            let tx = db.unchecked_transaction()?;
            for job in updated {
                upsert_job(&tx, job)?;
            }
            tx.commit()?;
        }
        for job in updated {
            if let Some(old) = jobs.iter_mut().find(|j| j.id == job.id) {
                old.clone_from(job);
            } else {
                jobs.insert(0, job.clone());
            }
        }
        Ok(())
    }

    pub(super) fn delete_record(&self, id: &str) -> Result<()> {
        self.db
            .lock()
            .unwrap()
            .execute("DELETE FROM downloads WHERE id=?1", [id])?;
        Ok(())
    }

    pub(super) fn delete_group_records(&self, group_key: &str) -> Result<()> {
        let db = self.db.lock().unwrap();
        let tx = db.unchecked_transaction()?;
        tx.execute("DELETE FROM downloads WHERE group_key=?1", [group_key])?;
        tx.commit()?;
        Ok(())
    }
}
