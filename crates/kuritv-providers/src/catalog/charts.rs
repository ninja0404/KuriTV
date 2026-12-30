use super::{clean, douban_rating, positive_integer};
use anyhow::{ensure, Context, Result};
use kuritv_domain::{ChartEntry, ChartKind};
use kuritv_net::{json, remote};
use reqwest::Client;
use serde_json::Value;
use std::collections::HashSet;

pub async fn charts(client: &Client, kind: ChartKind) -> Result<Vec<ChartEntry>> {
    let (kind, tag) = match kind {
        ChartKind::Tv => ("tv", "国产剧"),
        ChartKind::Movie => ("movie", "热门"),
    };
    let mut url = remote("https://movie.douban.com/j/search_subjects")?;
    url.query_pairs_mut()
        .append_pair("type", kind)
        .append_pair("tag", tag)
        .append_pair("sort", "recommend")
        .append_pair("page_limit", "30")
        .append_pair("page_start", "0");
    parse_charts(&json(client, url).await?)
}

fn parse_charts(doc: &Value) -> Result<Vec<ChartEntry>> {
    let rows = doc["subjects"].as_array().context("豆瓣榜单返回格式异常")?;
    let mut seen = HashSet::new();
    let entries: Vec<_> = rows
        .iter()
        .filter_map(|row| {
            let id = positive_integer(&row["id"])?;
            let title = clean(row["title"].as_str()?);
            let rate = douban_rating(&row["rate"])?;
            if title.is_empty() || !seen.insert(id) {
                return None;
            }
            Some(ChartEntry {
                id: id.to_string(),
                title,
                rate,
            })
        })
        .take(30)
        .collect();
    ensure!(!entries.is_empty(), "豆瓣榜单暂无有效的评分条目");
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn charts_keep_first_valid_score_per_subject_in_original_order() {
        let doc = json!({"subjects": [
            {"id": "0007", "title":"暂无", "rate":""},
            {"id": " 007 ", "title":" 星际  电影 ", "rate":"8.4", "cover":"unused"},
            {"id": 7, "title":"重复", "rate":9.2},
            {"id": 3, "title":"另一部", "rate":10},
            {"id": 1, "title":"", "rate":9},
            {"id": 2, "title":"无效", "rate":"NaN"},
            {"id": 4, "title":"无效", "rate":10.1},
            {"id": 5, "title":"无效", "rate":0},
            {"id": 6, "title":42, "rate":8},
            {"id":"x", "title":"无效", "rate":"8"},
            {"id":0, "title":"无效", "rate":"3"}
        ]});
        assert_eq!(
            serde_json::to_value(parse_charts(&doc).unwrap()).unwrap(),
            json!([
                {"id":"7","title":"星际 电影","rate":8.4},
                {"id":"3","title":"另一部","rate":10.0}
            ])
        );
        for invalid in [
            json!({}),
            json!({"subjects":{}}),
            json!({"subjects":[]}),
            json!({"subjects":[{"id":1,"title":"无评分","rate":-1}]}),
        ] {
            assert!(parse_charts(&invalid).is_err());
        }
    }
}
