mod archives;
mod charts;
mod live;
mod maccms;
mod subscription;

pub use charts::charts;
pub use subscription::import;

use anyhow::{bail, ensure, Context, Result};
use kuritv_domain::{Episode, Film, Line, Query, SourceTaxonomy};
use kuritv_net::validate_remote;
use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::sync::LazyLock;
use url::Url;

pub async fn search(client: &Client, q: Query) -> Result<Vec<Film>> {
    ensure!(q.query.chars().count() <= 100, "关键词过长");
    match q.kind.as_str() {
        "cms" => maccms::search(client, &q).await,
        "m3u" => live::search(client, &q).await,
        "nasa" => archives::nasa(client, &q).await,
        "archive" => archives::archive(client, &q).await,
        _ => bail!("暂不支持该片源类型"),
    }
}

pub async fn probe(client: &Client, kind: &str, url: &str) -> Result<SourceTaxonomy> {
    match kind {
        "cms" => maccms::probe(client, url).await,
        _ => bail!("仅支持探测 MacCMS 片源分类"),
    }
}

pub async fn check(client: &Client, kind: &str, url: &str) -> Result<()> {
    let url = url.trim();
    match kind {
        "cms" => maccms::check(client, url).await,
        "m3u" => live::check(client, url).await,
        "nasa" => archives::check_nasa(client).await,
        "archive" => archives::check_archive(client).await,
        _ => bail!("暂不支持该片源类型"),
    }
}

pub async fn resolve(client: &Client, q: Query) -> Result<Vec<Line>> {
    let key = q.key.as_deref().context("缺少影片编号")?;
    ensure!(
        !key.is_empty() && !key.contains('/') && key.len() < 512,
        "影片编号无效"
    );
    let lines = match q.kind.as_str() {
        "cms" => maccms::resolve(client, &q, key).await?,
        "nasa" => archives::resolve_nasa(client, key).await?,
        "archive" => archives::resolve_archive(client, key).await?,
        _ => bail!("没有可解析的播放地址"),
    };
    ensure!(!lines.is_empty(), "此片源没有可直接播放的媒体，请切换来源");
    Ok(lines)
}

fn val(row: &Value, key: &str) -> String {
    match &row[key] {
        Value::String(s) => s.trim().to_owned(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

fn clean(s: &str) -> String {
    static HTML: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]*>|&nbsp;|\s+").unwrap());
    HTML.replace_all(s, " ").trim().chars().take(420).collect()
}

fn non_empty_clean(s: &str) -> Option<String> {
    let cleaned = clean(s);
    (!cleaned.is_empty()).then_some(cleaned)
}

fn positive_integer(value: &Value) -> Option<u64> {
    let number = match value {
        Value::String(s) if s.trim().bytes().all(|b| b.is_ascii_digit()) => {
            s.trim().parse().ok()?
        }
        _ => value.as_u64()?,
    };
    (number > 0).then_some(number)
}

fn douban_rating(value: &Value) -> Option<f64> {
    let score = match value {
        Value::String(s) => s.trim().parse().ok()?,
        _ => value.as_f64()?,
    };
    (score > 0.0 && score <= 10.0).then_some(score)
}

fn enabled(flag: &Value) -> bool {
    match flag {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_u64() == Some(1),
        Value::String(s) => s == "1" || s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn normalized(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect()
}

fn join(base: &Url, path: &str) -> Option<Url> {
    if path.is_empty() {
        return None;
    }
    let url = base.join(&path.replace("&amp;", "&")).ok()?;
    validate_remote(&url).ok()?;
    Some(url)
}

fn single(name: &str, url: String) -> Line {
    Line {
        name: name.to_string(),
        episodes: vec![Episode {
            name: "正片".into(),
            url,
        }],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    #[ignore = "Network smoke with public metadata, no media requests"]
    async fn real_metadata_smoke() {
        let client = kuritv_net::client().unwrap();
        let cases = [
            json!({"kind":"cms","url":"https://huyazy.net/api.php/provide/vod/","category":6}),
            json!({"kind":"cms","url":"https://subocj.com/api.php/provide/vod/","category":20}),
            json!({"kind":"cms","url":"https://huyazy.net/api.php/provide/vod/","category":47}),
            json!({"kind":"cms","url":"https://subocj.com/api.php/provide/vod/","category":42}),
            json!({"kind":"cms","url":"https://subocj.com/api.php/provide/vod/","query":"西游记"}),
            json!({"kind":"m3u","url":"https://raw.githubusercontent.com/best-fan/iptv-sources/main/cn_all.m3u8","query":"央视 1"}),
            json!({"kind":"m3u","url":"https://iptv-org.github.io/iptv/countries/cn.m3u","query":"央视 1"}),
            json!({"kind":"archive","query":"Sintel"}),
            json!({"kind":"nasa","query":"moon"}),
        ];
        for raw in cases {
            let films = search(&client, serde_json::from_value(raw.clone()).unwrap())
                .await
                .unwrap();
            println!("source={:?} rows={}", raw["kind"], films.len());
            assert!(!films.is_empty());
            if matches!(raw["category"].as_u64(), Some(47 | 42)) {
                assert!(films.iter().any(|f| f.genre == "反转爽剧"
                    && f.area.contains("大陆")
                    && !f.cast.is_empty()
                    && !f.tags.is_empty()
                    && !f.lines.is_empty()));
            }
            if raw["kind"] == "nasa" || raw["kind"] == "archive" {
                let q =
                    serde_json::from_value(json!({"kind":raw["kind"],"key":films[0].key})).unwrap();
                let lines = resolve(&client, q).await.unwrap();
                println!("media URL sets={}", lines.len());
                assert!(!lines.is_empty());
            } else {
                assert!(films.iter().any(|f| !f.lines.is_empty()));
            }
        }
    }
}
