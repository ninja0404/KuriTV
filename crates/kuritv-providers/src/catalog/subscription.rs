use super::{enabled, val};
use anyhow::{ensure, Result};
use kuritv_domain::{Query, Source};
use kuritv_net::{json, remote};
use reqwest::Client;
use serde_json::Value;
use std::collections::HashSet;

pub async fn import(client: &Client, q: Query) -> Result<Vec<Source>> {
    let doc = json(client, remote(&q.url)?).await?;
    subscription(&doc)
}

fn subscription(doc: &Value) -> Result<Vec<Source>> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    let mut add = |v: &Value, kind: &str, label: &str| {
        if result.len() >= 100 || enabled(&v["isAdult"]) || enabled(&v["adult"]) {
            return;
        }
        let mut input = val(v, "api");
        if input.is_empty() {
            input = val(v, "url");
        }
        if let Ok(mut url) = remote(&input) {
            url.set_fragment(None);
            let path = url.path().to_ascii_lowercase();
            if path.contains("/at/xml")
                || kind == "m3u" && path.ends_with(".json")
                || [".txt", ".xml", ".js", ".jar", ".py"]
                    .iter()
                    .any(|ext| path.ends_with(ext))
            {
                return;
            }
            if seen.insert(url.clone()) {
                let name = v["name"].as_str().unwrap_or(label).trim();
                result.push(Source {
                    name: if name.is_empty() {
                        url.host_str().unwrap_or("").into()
                    } else {
                        name.chars().take(40).collect()
                    },
                    kind: kind.into(),
                    url: url.into(),
                })
            }
        }
    };
    if let Some(sites) = doc["api_site"].as_object() {
        for (key, v) in sites {
            add(v, "cms", key);
        }
    }
    for (key, kind) in [
        ("sites", "cms"),
        ("sources", "cms"),
        ("data", "cms"),
        ("lives", "m3u"),
        ("liveSources", "m3u"),
        ("", "cms"),
    ] {
        let values = if key.is_empty() { doc } else { &doc[key] };
        for v in values.as_array().into_iter().flatten() {
            if key == "sites" {
                match val(v, "type").as_str() {
                    "1" => (),
                    "" | "0" if val(v, "api").contains("/api.php/provide/vod") => (),
                    _ => continue,
                }
            }
            if key == "lives" && !matches!(val(v, "type").as_str(), "" | "0") {
                continue;
            }
            add(v, kind, "");
        }
    }
    ensure!(!result.is_empty(), "订阅未包含可用的 MacCMS 或 M3U 地址");
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn subscriptions_import_only_supported_sources() {
        let doc = json!({
            "api_site":{"Private":{"api":"https://host.test/omit", "adult":1}},
            "sites":[{"api":"https://host.test/api.php/provide/vod/"},{"type":3,"api":"https://host.test/plugin"}],
            "sources":[{"url":"https://host.test/api.php/provide/vod/#copy"},{"url":"http://127.0.0.1/ignore"}],
            "lives":[{"url":"https://host.test/tv.m3u"},{"url":"https://host.test/channels.txt"}]
        });
        let list = subscription(&doc).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].kind, "cms");
        assert_eq!(list[1].kind, "m3u");
        assert!(
            subscription(&json!({"sites":[{"type":3,"api":"https://host.test/plugin"}]})).is_err()
        );
    }
}
