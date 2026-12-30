use super::{clean, douban_rating, join, non_empty_clean, positive_integer, val};
use anyhow::{ensure, Context, Result};
use kuritv_catalog::{
    build_source_taxonomy, canonicalize_film, clean_douban_id, is_blocked_film,
    matches_parsed_query, parse_duration_seconds, parse_query, RawCategory,
};
use kuritv_domain::{Episode, Film, Line, Query, SourceTaxonomy};
use kuritv_net::{json, remote};
use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::{
    collections::HashSet,
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};
use url::Url;

fn calendar_date(year: &str, month: &str, day: &str) -> Option<(u16, u8, u8)> {
    let year = year.parse::<u16>().ok()?;
    let month = month.parse::<u8>().ok()?;
    let day = day.parse::<u8>().ok()?;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year.is_multiple_of(400) || (year.is_multiple_of(4) && !year.is_multiple_of(100)) => {
            29
        }
        2 => 28,
        _ => return None,
    };
    (year > 0 && (1..=max_day).contains(&day)).then_some((year, month, day))
}

fn update_time(value: &Value) -> Option<String> {
    static DATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"^([0-9]{4})-([0-9]{2})-([0-9]{2})",
            r"(?:[ T](?:[01][0-9]|2[0-3]):[0-5][0-9](?::[0-5][0-9](?:\.[0-9]{1,9})?)?",
            r"(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?)?$"
        ))
        .unwrap()
    });
    let text = value.as_str()?.trim();
    let date = DATE.captures(text)?;
    calendar_date(&date[1], &date[2], &date[3])?;
    Some(text.to_owned())
}

fn release_date(value: &Value) -> Option<String> {
    static DATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"([0-9]{4})\s*([-./年])\s*([0-9]{1,2})\s*([-./月])\s*([0-9]{1,2})",
            r"(?:\s*[日号])?(?:\s*[(（]([^()（）]{1,48})[)）])?"
        ))
        .unwrap()
    });
    let text = value.as_str()?;
    let mut first = None;
    for date in DATE.captures_iter(text) {
        let before = &text[..date.get(1)?.start()];
        let after = &text[date.get(5)?.end()..];
        if before.ends_with(|c: char| c.is_ascii_digit())
            || after.starts_with(|c: char| c.is_ascii_digit())
            || (date[2] != date[4] && (&date[2], &date[4]) != ("年", "月"))
        {
            continue;
        }
        let Some(day) = calendar_date(&date[1], &date[3], &date[5]) else {
            continue;
        };
        let region = date.get(6).map_or("", |m| m.as_str().trim());
        if region.contains("重映") || region.contains("重播") {
            continue;
        }
        first.get_or_insert(day);
        let prefix = before
            .trim_end_matches([' ', ':', '：'])
            .rsplit([' ', '/', '、', ',', '，', ';', '；'])
            .next()
            .unwrap_or_default();
        if ["中国大陆", "中国内地", "大陆", "内地"]
            .iter()
            .any(|area| region.starts_with(area) || prefix == *area)
        {
            first = Some(day);
            break;
        }
    }
    first.map(|(year, month, day)| format!("{year:04}-{month:02}-{day:02}"))
}

fn cms_lines(row: &Value, base: &Url) -> Vec<Line> {
    let mut lines = Vec::new();
    let from = val(row, "vod_play_from");
    let mut labels = from.split("$$$");
    for (index, stream) in val(row, "vod_play_url").split("$$$").take(12).enumerate() {
        let label = clean(labels.next().unwrap_or_default());
        let mut seen = HashSet::new();
        let episodes: Vec<_> = stream
            .split('#')
            .enumerate()
            .filter_map(|(i, e)| {
                let e = e.trim();
                let (title, uri) = if e.starts_with("http://")
                    || e.starts_with("https://")
                    || e.starts_with('/')
                {
                    ("", e)
                } else {
                    e.split_once('$').unwrap_or(("", e))
                };
                let url = join(base, uri.trim())?;
                let path = url.path().to_ascii_lowercase();
                if ![".m3u8", ".mp4", ".webm", ".mov", ".m4v"]
                    .iter()
                    .any(|s| path.ends_with(s))
                    || !seen.insert(url.clone())
                {
                    return None;
                }
                let title = clean(title);
                Some(Episode {
                    name: if title.is_empty() {
                        format!("第 {} 集", i + 1)
                    } else {
                        title
                    },
                    url: url.into(),
                })
            })
            .take(2000)
            .collect();
        if !episodes.is_empty() {
            lines.push(Line {
                name: if label.is_empty() {
                    format!("线路 {}", index + 1)
                } else {
                    label
                },
                episodes,
            })
        }
    }
    lines
}

fn empty_page(value: &Value) -> bool {
    val(value, "total") == "0"
        || positive_integer(&value["page"])
            .zip(positive_integer(&value["pagecount"]))
            .is_some_and(|(page, last)| page > last)
}

fn check_cms_code(value: &Value) -> Result<()> {
    if let Some(code) = value.get("code") {
        ensure!(
            matches!(code.as_i64(), Some(1 | 200)) || matches!(code.as_str(), Some("1" | "200")),
            "MacCMS 接口返回失败状态"
        );
    }
    Ok(())
}

fn parse_cms(
    value: &Value,
    base: &Url,
    term: &str,
    category: Option<u32>,
    allowed_categories: Option<&[u32]>,
) -> Result<Vec<Film>> {
    check_cms_code(value)?;
    if value.get("code").is_some()
        && matches!(value.get("list"), Some(Value::Null))
        && empty_page(value)
    {
        return Ok(Vec::new());
    }
    let rows = value["list"]
        .as_array()
        .context("接口没有返回 MacCMS 片单")?;
    let parsed_query = parse_query(term);
    let mut allowed = HashSet::new();
    if let Some(id) = category {
        allowed.insert(id);
    }
    if let Some(ids) = allowed_categories {
        for &id in ids {
            if id > 0 {
                allowed.insert(id);
            }
        }
    }
    let mut films = Vec::new();
    let mut matches_category = rows.is_empty();
    let mut seen = HashSet::new();
    for row in rows.iter().take(64) {
        let type_id = positive_integer(&row["type_id"]).and_then(|v| u32::try_from(v).ok());
        let parent_type_id =
            positive_integer(&row["type_id_1"]).and_then(|v| u32::try_from(v).ok());
        if !allowed.is_empty() {
            let row_matches = type_id.is_none()
                || type_id.is_some_and(|id| allowed.contains(&id))
                || parent_type_id.is_some_and(|id| allowed.contains(&id));
            if !row_matches {
                continue;
            }
        }
        matches_category = true;
        let key = val(row, "vod_id");
        let title = clean(&val(row, "vod_name"));
        let genre = val(row, "type_name");
        let tags = clean(&val(row, "vod_class"));
        let sub_title = non_empty_clean(&val(row, "vod_sub"));
        if title.is_empty()
            || key.is_empty()
            || is_blocked_film(&title, &genre, &tags, sub_title.as_deref())
        {
            continue;
        }
        if !seen.insert(key.clone()) {
            continue;
        }
        let douban = clean_douban_id(&val(row, "vod_douban_id"));
        let mut film = Film {
            key,
            rating: douban
                .as_ref()
                .and_then(|_| douban_rating(&row["vod_douban_score"])),
            douban,
            hits: positive_integer(&row["vod_hits"]),
            updated: update_time(&row["vod_time"]),
            title,
            sub_title,
            director: non_empty_clean(&val(row, "vod_director")),
            en: non_empty_clean(&val(row, "vod_en")),
            duration: parse_duration_seconds(&val(row, "vod_duration")),
            type_id,
            parent_type_id,
            genre,
            area: val(row, "vod_area"),
            cast: clean(&val(row, "vod_actor")),
            tags,
            image: join(base, &val(row, "vod_pic"))
                .map(String::from)
                .unwrap_or_default(),
            backdrop: join(base, val(row, "vod_pic_slide").trim()).map(String::from),
            year: val(row, "vod_year"),
            release_date: release_date(&row["vod_pubdate"]),
            summary: clean(&val(row, "vod_content")),
            note: val(row, "vod_remarks"),
            lines: cms_lines(row, base),
            canonical: None,
            source: None,
        };
        film.canonical = Some(canonicalize_film(&film, "cms"));
        if !term.trim().is_empty() && !matches_parsed_query(&film, &parsed_query) {
            continue;
        }
        films.push(film);
    }
    ensure!(matches_category, "片源未按指定分类返回结果");
    Ok(films)
}

fn strip_cms_params(raw_url: &str) -> Result<Url> {
    let mut url = remote(raw_url)?;
    let retained = url
        .query()
        .unwrap_or_default()
        .split('&')
        .filter(|p| {
            let key = p.split('=').next().unwrap_or_default();
            !key.is_empty() && !matches!(key, "ac" | "pg" | "ids" | "t" | "wd")
        })
        .collect::<Vec<_>>()
        .join("&");
    url.set_query((!retained.is_empty()).then_some(retained.as_str()));
    url.set_fragment(None);
    Ok(url)
}

fn cms_url(q: &Query) -> Result<Url> {
    let mut url = strip_cms_params(&q.url)?;
    {
        let mut pairs = url.query_pairs_mut();
        pairs
            .append_pair("ac", "detail")
            .append_pair("pg", &q.page.max(1).to_string());
        if let Some(id) = &q.key {
            pairs.append_pair("ids", id);
        } else if let Some(category) = q.category {
            pairs.append_pair("t", &category.to_string());
        } else if !q.query.trim().is_empty() {
            let parsed = parse_query(&q.query);
            let wd = if parsed.primary_term.is_empty() {
                q.query.trim()
            } else {
                parsed.primary_term.as_str()
            };
            pairs.append_pair("wd", wd);
        }
    }
    Ok(url)
}

fn cms_list_url(raw_url: &str) -> Result<Url> {
    let mut url = strip_cms_params(raw_url)?;
    url.query_pairs_mut().append_pair("ac", "list");
    Ok(url)
}

fn parse_taxonomy(value: &Value, raw_url: &str, probed_at: u64) -> Result<SourceTaxonomy> {
    check_cms_code(value)?;
    let rows = value["class"]
        .as_array()
        .context("接口没有返回 MacCMS 分类列表")?;
    let mut categories = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(type_id) = positive_integer(&row["type_id"]).and_then(|v| u32::try_from(v).ok())
        else {
            continue;
        };
        let type_pid = positive_integer(&row["type_pid"])
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or(0);
        let type_name = clean(&val(row, "type_name"));
        if !type_name.is_empty() {
            categories.push(RawCategory {
                type_id,
                type_pid,
                type_name,
            });
        }
    }
    Ok(build_source_taxonomy(raw_url, probed_at, &categories))
}

pub(super) async fn search(client: &Client, q: &Query) -> Result<Vec<Film>> {
    let url = cms_url(q)?;
    let doc = json(client, url.clone()).await?;
    parse_cms(
        &doc,
        &url,
        &q.query,
        q.category,
        q.allowed_categories.as_deref(),
    )
}

pub(super) async fn probe(client: &Client, raw_url: &str) -> Result<SourceTaxonomy> {
    let url = cms_list_url(raw_url)?;
    let doc = json(client, url).await?;
    let probed_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    parse_taxonomy(&doc, raw_url, probed_at)
}

fn validate_cms_check(doc: &Value) -> Result<()> {
    check_cms_code(doc)?;
    let list = doc.get("list").and_then(Value::as_array);
    let class = doc.get("class").and_then(Value::as_array);
    ensure!(
        list.is_some() || class.is_some(),
        "接口没有返回 MacCMS 片单"
    );
    let has_items =
        list.is_some_and(|rows| !rows.is_empty()) || class.is_some_and(|rows| !rows.is_empty());
    ensure!(has_items, "片源返回空片单");
    Ok(())
}

pub(super) async fn check(client: &Client, raw_url: &str) -> Result<()> {
    let url = cms_list_url(raw_url)?;
    let doc = json(client, url).await?;
    validate_cms_check(&doc)
}

pub(super) async fn resolve(client: &Client, q: &Query, key: &str) -> Result<Vec<Line>> {
    Ok(search(client, q)
        .await?
        .into_iter()
        .find(|f| f.key == key)
        .context("影片已下架")?
        .lines)
}

#[cfg(test)]
mod tests {
    use super::*;
    use kuritv_domain::{ContentClass, PrimaryKind};
    use serde_json::json;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[test]
    fn cms_keeps_banner_separate_from_poster_and_rejects_invalid_urls() {
        let base = remote("https://site.test/api").unwrap();
        let data = json!({"list":[
            {"vod_id":1,"vod_name":"甲","vod_pic":"/poster.jpg","vod_pic_slide":" /scene.jpg "},
            {"vod_id":2,"vod_name":"乙","vod_pic_slide":"  "},
            {"vod_id":3,"vod_name":"丙","vod_pic_slide":"file:///scene.jpg"},
        ]});
        let films = parse_cms(&data, &base, "", None, None).unwrap();
        assert_eq!(films[0].image, "https://site.test/poster.jpg");
        assert_eq!(
            films[0].backdrop.as_deref(),
            Some("https://site.test/scene.jpg")
        );
        assert!(films[1].backdrop.is_none());
        assert!(films[2].backdrop.is_none());
    }

    #[test]
    fn cms_prefers_a_mainland_premiere_and_keeps_the_catalog_year() {
        let base = remote("https://site.test/api").unwrap();
        let data = json!({"list":[
            {"vod_id":1,"vod_name":"甲","vod_year":"2017","vod_pubdate":"2017-11-17(美国) / 2027-01-16(中国大陆重映) / 2018-01-19(中国大陆)"},
            {"vod_id":2,"vod_name":"乙","vod_pubdate":"2024/2/29（日本）/ 2024年 3 月 8 日（中国大陆）"},
            {"vod_id":3,"vod_name":"丙","vod_pubdate":"2023-08-06(洛迦诺电影节) / 2024-01-10(法国)"},
            {"vod_id":4,"vod_name":"丁","vod_pubdate":"首播：2000/2/29"},
            {"vod_id":5,"vod_name":"戊","vod_pubdate":"2025-02-29(中国大陆) / 2025-3-1(中国香港)"},
            {"vod_id":6,"vod_name":"己","vod_pubdate":"日本：2020-03-03；中国内地：2020.4.8"},
            {"vod_id":7,"vod_name":"庚","vod_pubdate":"2020-05-01(美国) / 2020-05-03(北美大陆)"},
            {"vod_id":8,"vod_name":"辛","vod_year":"2025"},
        ]});
        let rows = serde_json::to_value(parse_cms(&data, &base, "", None, None).unwrap()).unwrap();
        assert_eq!(rows[0]["year"], "2017");
        assert_eq!(rows[0]["releaseDate"], "2018-01-19");
        assert_eq!(rows[1]["releaseDate"], "2024-03-08");
        assert_eq!(rows[2]["releaseDate"], "2023-08-06");
        assert_eq!(rows[3]["releaseDate"], "2000-02-29");
        assert_eq!(rows[4]["releaseDate"], "2025-03-01");
        assert_eq!(rows[5]["releaseDate"], "2020-04-08");
        assert_eq!(rows[6]["releaseDate"], "2020-05-01");
        assert!(rows[7].get("releaseDate").is_none());
        assert_eq!(
            serde_json::from_value::<Film>(rows[7].clone())
                .unwrap()
                .year,
            "2025"
        );
    }

    #[test]
    fn cms_never_infers_a_release_date_from_incomplete_or_unrelated_fields() {
        let base = remote("https://site.test/api").unwrap();
        for date in [
            "",
            "2026",
            "2026-12(中国大陆)",
            "2024年2月",
            "0000-01-01",
            "1900-02-29",
            "2026/4/31",
            "2026-13-01",
            "2026-01-00",
            "2026-01-011",
            "12026-01-01",
            "2026/01-02",
        ] {
            let data = json!({"list":[{"vod_id":1,"vod_name":"甲","vod_pubdate":date,"vod_year":"2026",
                "vod_time":"2026-12-29 02:09:02","vod_time_add":"2026-01-01"}]});
            let rows =
                serde_json::to_value(parse_cms(&data, &base, "", None, None).unwrap()).unwrap();
            assert!(rows[0].get("releaseDate").is_none(), "{date}");
            assert_eq!(rows[0]["updated"], "2026-12-29 02:09:02");
        }
    }

    #[test]
    fn cms_accepts_null_list_for_zero_matches_or_an_exhausted_page() {
        let base = remote("https://site.test/api").unwrap();
        for doc in [
            json!({"code":1,"page":1,"pagecount":0,"limit":20,"total":0,"list":null}),
            json!({"code":1,"page":2,"pagecount":1,"limit":20,"total":1,"list":null}),
            json!({"code":"1","page":"2","pagecount":"1","total":"3","list":null}),
            json!({"code":"200","total":"0","list":null}),
            json!({"list":[]}),
        ] {
            assert!(parse_cms(&doc, &base, "僵尸校园", None, None)
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn cms_does_not_hide_failures_or_missing_lists_as_empty_results() {
        let base = remote("https://site.test/api").unwrap();
        for doc in [
            json!({"code":0,"total":0,"list":null}),
            json!({"code":403,"page":2,"pagecount":1,"list":null}),
            json!({"total":0,"list":null}),
            json!({"code":1,"total":0}),
            json!({"code":1,"total":0,"list":{}}),
            json!({"code":1,"list":null}),
            json!({"code":1,"page":1,"pagecount":1,"total":1,"list":null}),
            json!({"code":1,"page":2,"pagecount":0,"total":1,"list":null}),
            json!({"code":1,"page":"2","pagecount":"bad","list":null}),
        ] {
            assert!(parse_cms(&doc, &base, "", None, None).is_err(), "{doc}");
        }
    }

    #[test]
    fn cms_tightens_douban_ids_and_omits_fake_values() {
        let base = remote("https://site.test/api").unwrap();
        for (id, expected) in [
            (json!(1291543), Some("1291543")),
            (json!(" 01291543 "), Some("1291543")),
            (json!(26752088), Some("26752088")),
            (json!(1), None),
            (json!(42), None),
            (json!(123), None),
            (json!(1111111), None),
            (json!(1234567), None),
            (json!(12345678), None),
            (json!(null), None),
            (json!(0), None),
            (json!(""), None),
            (json!("-2"), None),
            (json!("+2"), None),
            (json!(1.2), None),
            (json!("1e3"), None),
        ] {
            let doc = json!({"list":[{"vod_id":1,"vod_name":"影片","vod_douban_id":id}]});
            let films = parse_cms(&doc, &base, "", None, None).unwrap();
            let row = serde_json::to_value(&films[0]).unwrap();
            assert_eq!(
                row.get("douban").cloned(),
                expected.map(Value::from),
                "{id}"
            );
        }
    }

    #[test]
    fn cms_serializes_only_valid_sorting_metadata() {
        let base = remote("https://site.test/api").unwrap();
        let data = json!({"list":[
            {"vod_id":1,"vod_name":"甲","vod_hits":614,"vod_douban_id":1291543,"vod_douban_score":"8.5","vod_time":"2026-12-29 02:09:02"},
            {"vod_id":2,"vod_name":"乙","vod_hits":" 012 ","vod_douban_id":"26752088","vod_douban_score":10,"vod_time":"2024-02-29T23:59:59.123+08:00"},
            {"vod_id":3,"vod_name":"丙","vod_hits":0,"vod_hits_day":123,"vod_douban_id":0,"vod_douban_score":7.5,"vod_time":"2025-02-29 00:00:00"},
            {"vod_id":4,"vod_name":"丁","vod_hits":"-2","vod_douban_id":42,"vod_douban_score":"8.9","vod_score":9.9,"vod_time":"2026-12-31 24:00:00"},
            {"vod_id":5,"vod_name":"戊","vod_hits":0.3,"vod_douban_id":1234567,"vod_douban_score":"9.1","vod_time":"2026-11-31"},
            {"vod_id":6,"vod_name":"己","vod_douban_score":8,"vod_time":"2026-01-01 00:00:00 bad"}
        ]});
        let films = parse_cms(&data, &base, "", None, None).unwrap();
        let rows = serde_json::to_value(&films).unwrap();
        assert_eq!(rows[0]["hits"], 614);
        assert_eq!(rows[0]["rating"], 8.5);
        assert_eq!(rows[0]["updated"], "2026-12-29 02:09:02");
        assert_eq!(rows[1]["hits"], 12);
        assert_eq!(rows[1]["rating"], 10.0);
        assert_eq!(rows[1]["updated"], "2024-02-29T23:59:59.123+08:00");
        for row in &rows.as_array().unwrap()[2..] {
            for key in ["hits", "rating", "updated"] {
                assert!(row.get(key).is_none(), "{key}: {row}");
            }
        }
    }

    #[test]
    fn cms_filters_and_splits() {
        let doc = json!({"list":[{"vod_id":1,"vod_name":"星海","vod_play_from":"web$$$hls","vod_play_url":"正片$https://site.test/play/1$$$01$https://cdn.test/1.m3u8?u=a#02$/two.mp4#03$file:///a.mp4","vod_content":"<p>简介</p>"},{"vod_id":2,"vod_name":"无关"}]});
        let films = parse_cms(
            &doc,
            &remote("https://site.test/").unwrap(),
            "星",
            None,
            None,
        )
        .unwrap();
        assert_eq!(films.len(), 1);
        assert_eq!(films[0].summary, "简介");
        assert_eq!(films[0].lines[0].name, "hls");
        assert_eq!(films[0].lines[0].episodes.len(), 2);
        assert_eq!(
            films[0].lines[0].episodes[1].url,
            "https://site.test/two.mp4"
        );
        assert!(parse_cms(
            &json!({}),
            &remote("https://site.test/").unwrap(),
            "",
            None,
            None
        )
        .is_err());
    }

    #[test]
    fn cms_preserves_signed_urls_and_rejects_failure_responses() {
        let base = remote("https://site.test/vod/").unwrap();
        let doc = json!({"code":"1","list":[{"vod_id":"24","vod_name":"星\t海","vod_play_url":"https://cdn.test/a.mp4?token=a$b&amp;q=1#重复$https://cdn.test/a.mp4?token=a$b&amp;q=1"}]});
        let films = parse_cms(&doc, &base, "星　海", None, None).unwrap();
        assert_eq!(films.len(), 1);
        let line = &films[0].lines[0];
        assert!(!line.name.is_empty());
        assert_eq!(line.episodes.len(), 1);
        assert_eq!(line.episodes[0].url, "https://cdn.test/a.mp4?token=a$b&q=1");
        assert!(parse_cms(&json!({"code":0,"list":[]}), &base, "", None, None).is_err());
    }

    #[test]
    fn replace_stale_cms_parameters_and_check_category_and_allowed_categories() {
        let q: Query = serde_json::from_value(json!({
            "kind":"cms",
            "url":"https://site.test/api?ac=list&wd=a&auth=x%2by&pg=0&t=1#old",
            "category":5
        }))
        .unwrap();
        let url = cms_url(&q).unwrap();
        assert_eq!(
            url.as_str(),
            "https://site.test/api?auth=x%2by&ac=detail&pg=1&t=5"
        );
        let doc = json!({"list":[
            {"vod_id":"1","vod_name":"甲","type_id":"7","type_id_1":5},
            {"vod_id":"1","vod_name":"甲","type_id":5},
            {"vod_id":"2","vod_name":"乙","type_id":"2"}
        ]});
        assert_eq!(parse_cms(&doc, &url, "", Some(5), None).unwrap().len(), 1);
        assert!(parse_cms(&doc, &url, "", Some(3), None).is_err());

        let parent_doc = json!({"list":[
            {"vod_id":"10","vod_name":"动作甲","type_id":6,"type_id_1":0},
            {"vod_id":"11","vod_name":"喜剧乙","type_id":7,"type_id_1":0}
        ]});
        assert_eq!(
            parse_cms(&parent_doc, &url, "", Some(1), Some(&[6, 7]))
                .unwrap()
                .len(),
            2
        );
    }

    #[tokio::test]
    async fn http_mock_verifies_multiword_rewrite_extra_fields_and_probe() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let body = if first_line.contains("ac=list") {
                    json!({
                        "code": 1,
                        "class": [
                            {"type_id": 1, "type_pid": 0, "type_name": "电影片"},
                            {"type_id": 6, "type_pid": 1, "type_name": "动作片"},
                            {"type_id": 40, "type_pid": 0, "type_name": "伦理片"},
                            {"type_id": 41, "type_pid": 40, "type_name": "动作片"},
                            {"type_id": 88, "type_pid": 999, "type_name": "悬疑片"}
                        ]
                    })
                    .to_string()
                } else {
                    assert!(
                        first_line.contains("wd=%E5%8A%9F%E5%A4%AB")
                            && !first_line.contains("%E5%91%A8%E6%98%9F%E9%A9%B0"),
                        "expected primary_term rewrite in request line: {first_line}"
                    );
                    json!({
                        "code": 1,
                        "list": [
                            {
                                "vod_id": "101",
                                "vod_name": "功夫",
                                "vod_sub": "Kung Fu Hustle",
                                "vod_director": "周星驰",
                                "vod_en": "gongfu",
                                "vod_duration": "99分钟",
                                "type_id": 6,
                                "type_id_1": 1,
                                "type_name": "动作片",
                                "vod_year": "2004",
                                "vod_area": "中国香港",
                                "vod_actor": "周星驰,元秋",
                                "vod_class": "喜剧,动作",
                                "vod_douban_id": 1291543,
                                "vod_douban_score": "8.8",
                                "vod_play_from": "hls",
                                "vod_play_url": "正片$https://cdn.test/kungfu.m3u8"
                            },
                            {
                                "vod_id": "102",
                                "vod_name": "功夫2026",
                                "vod_director": "张三",
                                "type_id": 6,
                                "type_id_1": 1,
                                "type_name": "动作片",
                                "vod_year": "2026"
                            },
                            {
                                "vod_id": "103",
                                "vod_name": "功夫麻豆传媒",
                                "vod_director": "周星驰",
                                "type_id": 41,
                                "type_name": "伦理片"
                            }
                        ]
                    })
                    .to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(resp.as_bytes()).await.unwrap();
            }
        });

        let client = Client::builder()
            .no_proxy()
            .resolve("cms.test", addr)
            .build()
            .unwrap();
        let base_url = format!("http://cms.test:{}/api.php/provide/vod/", addr.port());

        let taxonomy = probe(&client, &base_url).await.unwrap();
        assert_eq!(taxonomy.parents.get("电影"), Some(&1));
        assert_eq!(taxonomy.categories.get("动作"), Some(&vec![6]));
        assert_eq!(taxonomy.categories.get("悬疑"), Some(&vec![88]));
        assert_eq!(taxonomy.children_by_parent.get("1"), Some(&vec![6]));
        assert!(!taxonomy
            .categories
            .values()
            .flatten()
            .any(|&id| id == 40 || id == 41));

        let q = Query {
            kind: "cms".into(),
            url: base_url,
            query: "功夫 周星驰".into(),
            page: 1,
            category: None,
            allowed_categories: None,
            key: None,
        };
        let films = search(&client, &q).await.unwrap();
        assert_eq!(films.len(), 1);
        let f = &films[0];
        assert_eq!(f.key, "101");
        assert_eq!(f.sub_title.as_deref(), Some("Kung Fu Hustle"));
        assert_eq!(f.director.as_deref(), Some("周星驰"));
        assert_eq!(f.en.as_deref(), Some("gongfu"));
        assert_eq!(f.duration, Some(5940));
        assert_eq!(f.type_id, Some(6));
        assert_eq!(f.parent_type_id, Some(1));
        let canon = f.canonical.as_ref().expect("canonical populated");
        assert_eq!(canon.content_class, ContentClass::Feature);
        assert_eq!(canon.primary_kind, PrimaryKind::Movie);
        assert_eq!(canon.year, Some(2004));
        assert_eq!(canon.norm_title, "功夫");

        server.await.unwrap();
    }

    #[test]
    fn cms_check_validates_payload_structure_code_and_non_empty_content() {
        assert!(validate_cms_check(&json!({"code": 1, "list": [{"vod_id": 1}]})).is_ok());
        assert!(validate_cms_check(&json!({"code": "200", "class": [{"type_id": 1}]})).is_ok());
        assert!(validate_cms_check(&json!({"list": [{"vod_id": 1}]})).is_ok());
        assert!(validate_cms_check(&json!({"code": 0, "list": [{"vod_id": 1}]})).is_err());
        assert!(validate_cms_check(&json!({"code": 1, "list": [], "class": []})).is_err());
        assert!(validate_cms_check(&json!({"code": 1, "list": null})).is_err());
        assert!(validate_cms_check(&json!({"status": "ok"})).is_err());
    }
}
