mod hls;
mod http;
mod store;
#[cfg(test)]
mod tests;

use anyhow::{bail, ensure, Context, Result};
use kuritv_net::{message, remote};
use reqwest::{
    header::{HeaderMap, RETRY_AFTER},
    Client, StatusCode,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    fs,
    sync::{Notify, OwnedSemaphorePermit, Semaphore},
};
use url::Url;
use uuid::Uuid;

pub(super) const HOST_SEGMENT_CONCURRENCY: usize = 6;
pub(super) const HTTP_BLOCK_CONCURRENCY: usize = 12;
pub(super) const MAX_RETRY_AFTER: Duration = Duration::from_secs(10);
const MAX_HOST_COOLDOWN: Duration = Duration::from_secs(15);
const DEFAULT_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_millis(300),
    Duration::from_millis(1000),
    Duration::from_millis(2500),
];

pub(super) fn is_throttled_status(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
    )
}

pub(super) fn is_retryable_status(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::REQUEST_TIMEOUT
            | StatusCode::TOO_MANY_REQUESTS
            | StatusCode::INTERNAL_SERVER_ERROR
            | StatusCode::BAD_GATEWAY
            | StatusCode::SERVICE_UNAVAILABLE
            | StatusCode::GATEWAY_TIMEOUT
    )
}

pub(super) fn parse_retry_after(headers: &HeaderMap) -> Option<Duration> {
    let secs = headers
        .get(RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()?;
    Some(Duration::from_secs(secs).min(MAX_RETRY_AFTER))
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    pub group_key: String,
    pub group_title: String,
    pub episode_name: String,
    pub quality: String,
    pub poster: String,
    pub title: String,
    pub url: String,
    pub name: String,
    pub status: String,
    pub done: u64,
    pub total: Option<u64>,
    pub bytes_done: u64,
    pub bytes_total: Option<u64>,
    pub error: String,
    #[serde(skip)]
    validator: Option<String>,
    pub created_at: i64,
}

fn deserialize_optional_limit<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<Option<usize>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<usize>::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    pub action: String,
    pub id: Option<String>,
    pub url: Option<String>,
    pub group_key: Option<String>,
    pub group_title: Option<String>,
    pub episode_name: Option<String>,
    pub quality: Option<String>,
    pub poster: Option<String>,
    #[serde(default, deserialize_with = "deserialize_optional_limit")]
    pub limit: Option<Option<usize>>,
}

pub(crate) struct JobSpec<'a> {
    pub group_key: &'a str,
    pub group_title: &'a str,
    pub episode_name: &'a str,
    pub quality: &'a str,
    pub poster: &'a str,
}

struct RunningJob {
    pause: Arc<Notify>,
    host: String,
}

struct Queue {
    limit: Option<usize>,
    waiting: VecDeque<Job>,
    running: HashMap<String, RunningJob>,
}

impl Queue {
    fn has_capacity(&self) -> bool {
        self.limit.is_none_or(|n| self.running.len() < n)
    }

    fn available_slots(&self) -> Option<usize> {
        self.limit.map(|n| n.saturating_sub(self.running.len()))
    }
}

struct HostGate {
    semaphore: Arc<Semaphore>,
    cooldown_until: Mutex<Option<tokio::time::Instant>>,
}

pub struct Downloads {
    pub dir: PathBuf,
    db: Mutex<Connection>,
    jobs: Mutex<Vec<Job>>,
    queue: Mutex<Queue>,
    host_gates: Mutex<HashMap<String, Arc<HostGate>>>,
    http_blocks: Arc<Semaphore>,
    retry_delays: [Duration; 3],
    client: Client,
}

fn job_host(raw: &str) -> String {
    Url::parse(raw)
        .ok()
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
        .unwrap_or_default()
}

fn active_counts_by_host(running: &HashMap<String, RunningJob>) -> HashMap<String, usize> {
    let mut active: HashMap<String, usize> = HashMap::new();
    for item in running.values() {
        *active.entry(item.host.clone()).or_insert(0) += 1;
    }
    active
}

fn pick_least_busy_index<'a>(
    items: impl Iterator<Item = (usize, &'a Job)>,
    active_by_host: &HashMap<String, usize>,
) -> Option<usize> {
    items
        .enumerate()
        .min_by_key(|(_, (orig_idx, job))| {
            let host = job_host(&job.url);
            let active = active_by_host.get(&host).copied().unwrap_or(0);
            (active, *orig_idx)
        })
        .map(|(pos, _)| pos)
}

fn pop_next_job(queue: &mut Queue) -> Option<Job> {
    if queue.waiting.is_empty() {
        return None;
    }
    let active_by_host = active_counts_by_host(&queue.running);
    let best = pick_least_busy_index(queue.waiting.iter().enumerate(), &active_by_host)?;
    queue.waiting.remove(best)
}

fn pick_balanced_candidates(
    candidates: Vec<Job>,
    running: &HashMap<String, RunningJob>,
    slots: Option<usize>,
) -> (Vec<Job>, Vec<Job>) {
    let Some(limit) = slots else {
        return (candidates, Vec::new());
    };
    if limit == 0 || candidates.is_empty() {
        return (Vec::new(), candidates);
    }
    let mut active_by_host = active_counts_by_host(running);
    let mut pool: Vec<(usize, Job)> = candidates.into_iter().enumerate().collect();
    let mut to_start = Vec::with_capacity(limit.min(pool.len()));
    while to_start.len() < limit && !pool.is_empty() {
        let best_pos = pick_least_busy_index(
            pool.iter().map(|(orig_idx, job)| (*orig_idx, job)),
            &active_by_host,
        )
        .unwrap();
        let (_, job) = pool.remove(best_pos);
        *active_by_host.entry(job_host(&job.url)).or_insert(0) += 1;
        to_start.push(job);
    }
    let to_wait = pool.into_iter().map(|(_, job)| job).collect();
    (to_start, to_wait)
}

fn clean_text(input: &str, max_chars: usize) -> String {
    input
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

fn validate_poster(raw: &str) -> Result<String> {
    let poster = raw.trim();
    if poster.is_empty() {
        return Ok(String::new());
    }
    ensure!(!poster.chars().any(char::is_control), "封面地址无效");
    remote(poster).context("封面地址无效")?;
    Ok(poster.to_string())
}

fn output_name(
    group_title: &str,
    episode_name: &str,
    quality: &str,
    id: &str,
    ext: &str,
) -> Result<String> {
    let sanitize = |s: &str| -> String {
        s.chars()
            .filter(|c| !c.is_control() && !"<>:\"/\\|?*".contains(*c))
            .collect::<String>()
            .trim_matches([' ', '.'])
            .to_string()
    };
    let base = sanitize(group_title);
    let ep = sanitize(episode_name);
    let q = sanitize(quality);
    let ending = [ep.as_str(), q.as_str()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .map(|s| format!(" · {s}"))
        .collect::<String>();
    let max_base = 52usize.saturating_sub(ending.chars().count()).max(8);
    let prefix: String = base.chars().take(max_base).collect();
    let stem = format!("{}{}", prefix.trim_matches([' ', '.']), ending);
    let stem = stem.trim_matches([' ', '.']).to_string();
    ensure!(!stem.is_empty(), "请输入文件名");
    Ok(format!("{}-{}.{}", stem, &id[..10], ext))
}

fn compose_title(group_title: &str, episode_name: &str, quality: &str) -> String {
    let mut parts = vec![group_title];
    if !episode_name.is_empty() {
        parts.push(episode_name);
    }
    if !quality.is_empty() {
        parts.push(quality);
    }
    parts.join(" · ")
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn remove_partial(path: &Path) -> Result<()> {
    if path.try_exists()? {
        if std::fs::symlink_metadata(path)?.is_dir() {
            std::fs::remove_dir_all(path)?;
        } else {
            std::fs::remove_file(path)?;
        }
    }
    Ok(())
}

impl Job {
    pub(crate) fn new(spec: JobSpec<'_>, url: Url) -> Result<Self> {
        let ext = url.path().rsplit('.').next().unwrap_or("").to_lowercase();
        let ext = match ext.as_str() {
            "m3u8" => "hls",
            "mp4" | "m4v" | "webm" | "mov" | "mkv" => &ext,
            _ => bail!("仅支持 MP4、MOV、WebM、MKV 或 M3U8 点播链接"),
        };
        let group_key = spec.group_key.trim();
        ensure!(
            !group_key.is_empty()
                && group_key.chars().count() <= 256
                && !group_key.chars().any(char::is_control),
            "缺少有效的影片分组标识"
        );
        let group_title = clean_text(spec.group_title, 128);
        ensure!(!group_title.is_empty(), "缺少影片标题");
        let episode_name = clean_text(spec.episode_name, 64);
        let quality = clean_text(spec.quality, 32);
        let poster = validate_poster(spec.poster)?;
        let id = Uuid::new_v4().simple().to_string();
        let name = output_name(&group_title, &episode_name, &quality, &id, ext)?;
        let title = compose_title(&group_title, &episode_name, &quality);
        Ok(Job {
            id,
            group_key: group_key.to_string(),
            group_title,
            episode_name,
            quality,
            poster,
            title,
            name,
            url: url.into(),
            status: "queued".into(),
            done: 0,
            total: None,
            bytes_done: 0,
            bytes_total: None,
            error: String::new(),
            validator: None,
            created_at: now_millis(),
        })
    }

    fn partial(&self, dir: &Path) -> PathBuf {
        dir.join(format!("{}.part", self.name))
    }

    fn hls(&self) -> bool {
        self.name.ends_with(".hls")
    }
}

impl Downloads {
    pub fn new(data: &Path, dir: PathBuf, client: Client) -> Result<Arc<Self>> {
        Self::with_retry_delays(data, dir, client, DEFAULT_RETRY_DELAYS)
    }

    pub(crate) fn with_retry_delays(
        data: &Path,
        dir: PathBuf,
        client: Client,
        retry_delays: [Duration; 3],
    ) -> Result<Arc<Self>> {
        let (db, jobs) = store::open(data, &dir)?;
        Ok(Arc::new(Self {
            db: Mutex::new(db),
            jobs: Mutex::new(jobs),
            dir,
            queue: Mutex::new(Queue {
                limit: Some(3),
                waiting: VecDeque::new(),
                running: HashMap::new(),
            }),
            host_gates: Mutex::new(HashMap::new()),
            http_blocks: Arc::new(Semaphore::new(HTTP_BLOCK_CONCURRENCY)),
            retry_delays,
            client,
        }))
    }

    pub fn list(&self) -> Vec<Job> {
        self.jobs.lock().unwrap().clone()
    }

    fn host_gate(&self, url: &Url) -> Arc<HostGate> {
        let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
        let mut gates = self.host_gates.lock().unwrap();
        gates
            .entry(host)
            .or_insert_with(|| {
                Arc::new(HostGate {
                    semaphore: Arc::new(Semaphore::new(HOST_SEGMENT_CONCURRENCY)),
                    cooldown_until: Mutex::new(None),
                })
            })
            .clone()
    }

    pub(super) async fn acquire_host(&self, url: &Url) -> Result<OwnedSemaphorePermit> {
        let gate = self.host_gate(url);
        loop {
            let pending = gate
                .cooldown_until
                .lock()
                .unwrap()
                .filter(|until| *until > tokio::time::Instant::now());
            if let Some(until) = pending {
                tokio::time::sleep_until(until).await;
            }
            let permit = gate
                .semaphore
                .clone()
                .acquire_owned()
                .await
                .context("分片下载调度已关闭")?;
            let refreshed = gate
                .cooldown_until
                .lock()
                .unwrap()
                .filter(|until| *until > tokio::time::Instant::now());
            if let Some(until) = refreshed {
                drop(permit);
                tokio::time::sleep_until(until).await;
                continue;
            }
            return Ok(permit);
        }
    }

    pub(super) fn penalize_host(&self, url: &Url, delay: Duration) {
        let clamped = delay.min(MAX_HOST_COOLDOWN);
        if clamped.is_zero() {
            return;
        }
        let target = tokio::time::Instant::now() + clamped;
        let gate = self.host_gate(url);
        let mut until = gate.cooldown_until.lock().unwrap();
        if until.is_none_or(|current| target > current) {
            *until = Some(target);
        }
    }

    pub(super) async fn acquire_http_block(&self) -> Result<OwnedSemaphorePermit> {
        self.http_blocks
            .clone()
            .acquire_owned()
            .await
            .context("分段下载调度已关闭")
    }

    pub fn action(self: &Arc<Self>, a: Action) -> Result<()> {
        let mut queue = self.queue.lock().unwrap();
        if a.action == "concurrency" {
            let requested = a.limit.context("同时下载数量须为 1 到 8 的整数或无限制")?;
            queue.limit = match requested {
                None => None,
                Some(n) if (1..=8).contains(&n) => Some(n),
                Some(_) => bail!("同时下载数量须为 1 到 8 的整数或无限制"),
            };
            self.dispatch(&mut queue);
            return Ok(());
        }
        if matches!(
            a.action.as_str(),
            "pause_group" | "resume_group" | "remove_group"
        ) {
            return self.group_action(&mut queue, a);
        }
        let mut job = if a.action == "add" {
            let mut url = remote(&a.url.context("缺少视频地址")?)?;
            url.set_fragment(None);
            ensure!(
                !self
                    .jobs
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|j| j.url == url.as_str()),
                "下载列表里已有此视频"
            );
            let group_key = a.group_key.context("缺少影片分组标识")?;
            let group_title = a.group_title.context("缺少影片标题")?;
            let episode_name = a.episode_name.unwrap_or_default();
            let quality = a.quality.unwrap_or_default();
            let poster = a.poster.unwrap_or_default();
            Job::new(
                JobSpec {
                    group_key: &group_key,
                    group_title: &group_title,
                    episode_name: &episode_name,
                    quality: &quality,
                    poster: &poster,
                },
                url,
            )?
        } else {
            let id = a.id.context("缺少任务编号")?;
            if a.action == "pause" {
                if let Some(running) = queue.running.get(&id) {
                    running.pause.notify_one();
                    return Ok(());
                }
                let pos = queue
                    .waiting
                    .iter()
                    .position(|j| j.id == id)
                    .context("任务已停止")?;
                let mut job = queue.waiting[pos].clone();
                job.status = "paused".into();
                self.save(&job, true)?;
                queue.waiting.remove(pos);
                return Ok(());
            }
            let mut jobs = self.jobs.lock().unwrap();
            let pos = jobs.iter().position(|j| j.id == id).context("没有此任务")?;
            ensure!(
                !matches!(jobs[pos].status.as_str(), "queued" | "running"),
                "请先暂停任务"
            );
            let restart = a.action == "restart";
            if restart {
                ensure!(
                    matches!(jobs[pos].status.as_str(), "paused" | "failed"),
                    "只能从头下载已暂停或失败的任务"
                );
            }
            if (restart || a.action == "remove") && jobs[pos].status != "done" {
                remove_partial(&jobs[pos].partial(&self.dir))?;
            }
            if a.action == "remove" {
                self.delete_record(&id)?;
                jobs.remove(pos);
                return Ok(());
            }
            ensure!(
                (a.action == "resume" || restart) && jobs[pos].status != "done",
                "不支持该操作"
            );
            let mut job = jobs[pos].clone();
            if restart {
                if job.hls() && self.dir.join(&job.name).try_exists()? {
                    job.name = output_name(
                        &job.group_title,
                        &job.episode_name,
                        &job.quality,
                        &Uuid::new_v4().simple().to_string(),
                        "hls",
                    )?;
                }
                job.done = 0;
                job.total = None;
                job.bytes_done = 0;
                job.bytes_total = None;
                job.validator = None;
            }
            job
        };
        job.error.clear();
        let start = queue.has_capacity();
        job.status = if start { "running" } else { "queued" }.into();
        self.save(&job, true)?;
        if start {
            self.start(&mut queue, job);
        } else {
            queue.waiting.push_back(job);
        }
        Ok(())
    }

    fn group_action(self: &Arc<Self>, queue: &mut Queue, a: Action) -> Result<()> {
        let group_key = a.group_key.context("缺少影片分组标识")?;
        ensure!(!group_key.trim().is_empty(), "缺少影片分组标识");
        match a.action.as_str() {
            "pause_group" => {
                let (exists, running_ids) = {
                    let jobs = self.jobs.lock().unwrap();
                    let exists = jobs.iter().any(|j| j.group_key == group_key);
                    let running_ids: Vec<String> = jobs
                        .iter()
                        .filter(|j| j.group_key == group_key && queue.running.contains_key(&j.id))
                        .map(|j| j.id.clone())
                        .collect();
                    (exists, running_ids)
                };
                ensure!(exists, "没有此影片的下载任务");
                // Drain queued items before notifying running ones so freed slots cannot dispatch them.
                let mut paused_waiting = Vec::new();
                let mut remaining = VecDeque::with_capacity(queue.waiting.len());
                while let Some(mut job) = queue.waiting.pop_front() {
                    if job.group_key == group_key {
                        job.status = "paused".into();
                        paused_waiting.push(job);
                    } else {
                        remaining.push_back(job);
                    }
                }
                if !paused_waiting.is_empty() {
                    if let Err(err) = self.save_many(&paused_waiting) {
                        queue.waiting = remaining;
                        for mut job in paused_waiting {
                            job.status = "queued".into();
                            queue.waiting.push_back(job);
                        }
                        return Err(err);
                    }
                }
                queue.waiting = remaining;
                for id in running_ids {
                    if let Some(running) = queue.running.get(&id) {
                        running.pause.notify_one();
                    }
                }
                Ok(())
            }
            "resume_group" => {
                let mut candidates = {
                    let jobs = self.jobs.lock().unwrap();
                    ensure!(
                        jobs.iter().any(|j| j.group_key == group_key),
                        "没有此影片的下载任务"
                    );
                    jobs.iter()
                        .filter(|j| {
                            j.group_key == group_key
                                && matches!(j.status.as_str(), "paused" | "failed")
                        })
                        .cloned()
                        .collect::<Vec<_>>()
                };
                if candidates.is_empty() {
                    return Ok(());
                }
                candidates.sort_by_key(|j| j.created_at);
                let (mut to_start, mut to_wait) =
                    pick_balanced_candidates(candidates, &queue.running, queue.available_slots());
                for job in &mut to_start {
                    job.error.clear();
                    job.status = "running".into();
                }
                for job in &mut to_wait {
                    job.error.clear();
                    job.status = "queued".into();
                }
                let mut all = Vec::with_capacity(to_start.len() + to_wait.len());
                all.extend(to_start.iter().cloned());
                all.extend(to_wait.iter().cloned());
                self.save_many(&all)?;
                for job in to_wait {
                    queue.waiting.push_back(job);
                }
                for job in to_start {
                    self.start(queue, job);
                }
                Ok(())
            }
            "remove_group" => {
                let mut jobs = self.jobs.lock().unwrap();
                let targets: Vec<Job> = jobs
                    .iter()
                    .filter(|j| j.group_key == group_key)
                    .cloned()
                    .collect();
                ensure!(!targets.is_empty(), "没有此影片的下载任务");
                ensure!(
                    !targets
                        .iter()
                        .any(|j| matches!(j.status.as_str(), "queued" | "running")),
                    "请先暂停该影片的下载任务"
                );
                for job in &targets {
                    if job.status != "done" {
                        remove_partial(&job.partial(&self.dir))?;
                    }
                }
                self.delete_group_records(&group_key)?;
                jobs.retain(|j| j.group_key != group_key);
                Ok(())
            }
            _ => bail!("不支持该操作"),
        }
    }

    fn dispatch(self: &Arc<Self>, queue: &mut Queue) {
        while queue.has_capacity() {
            let Some(mut job) = pop_next_job(queue) else {
                break;
            };
            job.status = "running".into();
            if self.save_status(&mut job) {
                self.start(queue, job);
            }
        }
    }

    fn start(self: &Arc<Self>, queue: &mut Queue, mut job: Job) {
        let pause = Arc::new(Notify::new());
        let host = job_host(&job.url);
        queue.running.insert(
            job.id.clone(),
            RunningJob {
                pause: pause.clone(),
                host,
            },
        );
        let manager = self.clone();
        tokio::spawn(async move {
            let outcome = manager.transfer(&mut job, &pause).await;
            let mut queue = manager.queue.lock().unwrap();
            match outcome {
                Ok(true) => job.status = "done".into(),
                Ok(false) => job.status = "paused".into(),
                Err(error) => {
                    job.status = "failed".into();
                    job.error = message(&error);
                }
            }
            manager.save_status(&mut job);
            queue.running.remove(&job.id);
            manager.dispatch(&mut queue);
        });
    }

    fn save_status(&self, job: &mut Job) -> bool {
        if let Err(e) = self.save(job, true) {
            job.status = "failed".into();
            job.error = format!("写入下载记录失败：{e}");
            let _ = self.save(job, false);
            return false;
        }
        true
    }

    async fn transfer(&self, job: &mut Job, pause: &Notify) -> Result<bool> {
        fs::create_dir_all(&self.dir).await?;
        let final_path = self.dir.join(&job.name);
        ensure!(!final_path.try_exists()?, "目标文件已存在");
        let part = job.partial(&self.dir);
        ensure!(!part.is_symlink(), "下载临时路径不能为符号链接");
        if job.hls() {
            tokio::select! {
                biased;
                _ = pause.notified() => return Ok(false),
                result = self.download_hls(job, &part) => result?
            }
        } else if !self.download_file(job, &part, pause).await? {
            return Ok(false);
        }
        ensure!(!final_path.try_exists()?, "目标文件已存在");
        std::fs::rename(part, final_path)?;
        Ok(true)
    }
}
