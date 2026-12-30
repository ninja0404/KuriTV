use super::{clean, enabled, single, val};
use anyhow::{ensure, Context, Result};
use kuritv_domain::{Episode, Film, Line, Query};
use kuritv_net::{json, remote};
use reqwest::Client;

pub(super) async fn nasa(client: &Client, q: &Query) -> Result<Vec<Film>> {
    let mut url = remote("https://images-api.nasa.gov/search")?;
    url.query_pairs_mut()
        .append_pair("media_type", "video")
        .append_pair("q", &q.query)
        .append_pair("page_size", "24")
        .append_pair("page", &q.page.max(1).to_string());
    let data = json(client, url).await?;
    let rows = data["collection"]["items"]
        .as_array()
        .context("NASA 返回格式异常")?;
    Ok(rows
        .iter()
        .filter_map(|item| {
            let f = &item["data"][0];
            let key = val(f, "nasa_id");
            let title = val(f, "title");
            if key.is_empty() || title.is_empty() {
                return None;
            }
            let image = item["links"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|p| p["rel"] == "preview")
                .map(|p| val(p, "href"))
                .unwrap_or_default();
            let mut film = Film {
                key,
                title,
                image,
                year: val(f, "date_created").chars().take(4).collect(),
                genre: "太空纪实".into(),
                summary: clean(&val(f, "description")),
                ..Default::default()
            };
            film.canonical = Some(kuritv_catalog::canonicalize_film(&film, "nasa"));
            Some(film)
        })
        .collect())
}

pub(super) async fn resolve_nasa(client: &Client, key: &str) -> Result<Vec<Line>> {
    let mut url = remote("https://images-api.nasa.gov/asset/")?;
    url.path_segments_mut().unwrap().pop_if_empty().push(key);
    let data = json(client, url).await?;
    let files = data["collection"]["items"]
        .as_array()
        .context("NASA 未返回媒体列表")?;
    Ok([
        ("medium", "高清"),
        ("large", "超清"),
        ("orig", "原画"),
        ("small", "标清"),
        ("mobile", "流畅"),
    ]
    .iter()
    .filter_map(|(suffix, name)| {
        let part = format!("~{suffix}.mp4");
        let uri = files
            .iter()
            .map(|v| val(v, "href"))
            .find(|s| {
                s.split(['?', '#'])
                    .next()
                    .is_some_and(|path| path.to_ascii_lowercase().ends_with(&part))
            })?
            .replacen("http://", "https://", 1);
        Some(single(name, remote(&uri).ok()?.into()))
    })
    .collect())
}

pub(super) async fn check_nasa(client: &Client) -> Result<()> {
    let mut url = remote("https://images-api.nasa.gov/search")?;
    url.query_pairs_mut()
        .append_pair("media_type", "video")
        .append_pair("q", "")
        .append_pair("page_size", "1")
        .append_pair("page", "1");
    let data = json(client, url).await?;
    let rows = data["collection"]["items"]
        .as_array()
        .context("NASA 返回格式异常")?;
    ensure!(!rows.is_empty(), "NASA 影像库未返回可用结果");
    Ok(())
}

fn archive_filter(term: &str) -> String {
    format!(
        "mediatype:movies AND title:\"{term}\" AND format:\"MPEG4\" AND \
         (collection:feature_films OR collection:prelinger OR collection:classic_tv OR licenseurl:*)"
    )
}

pub(super) async fn archive(client: &Client, q: &Query) -> Result<Vec<Film>> {
    let mut url = remote("https://archive.org/advancedsearch.php")?;
    let term: String = q
        .query
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == ' ')
        .collect();
    ensure!(!term.trim().is_empty(), "请输入有效关键词");
    let filter = archive_filter(&term);
    url.query_pairs_mut()
        .append_pair("q", &filter)
        .append_pair("fl[]", "identifier,title,year,description")
        .append_pair("sort[]", "downloads desc")
        .append_pair("rows", "24")
        .append_pair("page", &q.page.max(1).to_string())
        .append_pair("output", "json");
    let data = json(client, url).await?;
    let rows = data["response"]["docs"]
        .as_array()
        .context("互联网档案馆返回格式异常")?;
    Ok(rows
        .iter()
        .filter_map(|v| {
            let key = val(v, "identifier");
            let title = val(v, "title");
            if key.is_empty() || title.is_empty() {
                return None;
            }
            let mut film = Film {
                image: format!("https://archive.org/services/img/{key}"),
                key,
                title,
                genre: "影音档案".into(),
                year: val(v, "year"),
                summary: clean(&val(v, "description")),
                ..Default::default()
            };
            film.canonical = Some(kuritv_catalog::canonicalize_film(&film, "archive"));
            Some(film)
        })
        .collect())
}

pub(super) async fn check_archive(client: &Client) -> Result<()> {
    let mut url = remote("https://archive.org/advancedsearch.php")?;
    let filter = archive_filter("film");
    url.query_pairs_mut()
        .append_pair("q", &filter)
        .append_pair("fl[]", "identifier,title")
        .append_pair("sort[]", "downloads desc")
        .append_pair("rows", "1")
        .append_pair("page", "1")
        .append_pair("output", "json");
    let data = json(client, url).await?;
    let rows = data["response"]["docs"]
        .as_array()
        .context("互联网档案馆返回格式异常")?;
    ensure!(!rows.is_empty(), "互联网档案馆未返回可用结果");
    Ok(())
}

pub(super) async fn resolve_archive(client: &Client, key: &str) -> Result<Vec<Line>> {
    let mut url = remote("https://archive.org/metadata/")?;
    url.path_segments_mut().unwrap().pop_if_empty().push(key);
    let data = json(client, url).await?;
    let files = data["files"].as_array().context("档案未包含媒体文件")?;
    let episodes: Vec<_> = files
        .iter()
        .filter_map(|file| {
            let name = val(file, "name");
            if !name.to_lowercase().ends_with(".mp4") || enabled(&file["private"]) {
                return None;
            }
            let mut url = remote("https://archive.org/download/").ok()?;
            url.path_segments_mut()
                .ok()?
                .pop_if_empty()
                .push(key)
                .extend(name.split('/'));
            Some(Episode {
                name,
                url: url.into(),
            })
        })
        .take(200)
        .collect();
    Ok(if episodes.is_empty() {
        vec![]
    } else {
        vec![Line {
            name: "MP4".into(),
            episodes,
        }]
    })
}
