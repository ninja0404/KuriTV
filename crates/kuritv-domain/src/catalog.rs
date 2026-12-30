use crate::media::Film;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ContentClass {
    Feature,
    Sports,
    Recap,
    Promo,
    Live,
    Archive,
    #[default]
    Unknown,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum PrimaryKind {
    Movie,
    Tv,
    ShortDrama,
    Anime,
    Variety,
    Documentary,
    #[default]
    Other,
}

#[derive(
    Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord,
)]
#[serde(rename_all = "snake_case")]
pub enum Confidence {
    #[default]
    Low,
    Medium,
    High,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseStatus {
    Completed,
    Ongoing,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum SearchMode {
    #[default]
    Browse,
    Search,
}

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CanonicalMeta {
    pub content_class: ContentClass,
    pub primary_kind: PrimaryKind,
    #[serde(default)]
    pub secondary_kinds: Vec<PrimaryKind>,
    pub confidence: Confidence,
    #[serde(default)]
    pub genres: Vec<String>,
    #[serde(default)]
    pub regions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub year: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub status: Option<ReleaseStatus>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub part_key: Option<String>,
    pub norm_title: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub fingerprint: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogGroup {
    pub id: String,
    pub canonical: CanonicalMeta,
    pub independent_sources: usize,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub rating: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub release_date: Option<String>,
    pub score: f64,
    pub members: Vec<Film>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceTaxonomy {
    pub url: String,
    pub probed_at: u64,
    pub categories: BTreeMap<String, Vec<u32>>,
    pub parents: BTreeMap<String, u32>,
    pub children_by_parent: BTreeMap<String, Vec<u32>>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StreamGroupsEvent {
    pub groups: Vec<CatalogGroup>,
    pub completed: usize,
    pub total: usize,
    #[serde(rename = "final")]
    pub is_final: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceCheckResult {
    pub url: String,
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SourceCheckDone {
    pub total: usize,
    pub ok: usize,
    pub failed: usize,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::Source;
    use serde_json::json;

    #[test]
    fn catalog_types_serialize_matching_contract() {
        let meta = CanonicalMeta {
            content_class: ContentClass::Feature,
            primary_kind: PrimaryKind::Movie,
            secondary_kinds: vec![PrimaryKind::Anime],
            confidence: Confidence::High,
            genres: vec!["动作".into(), "喜剧".into()],
            regions: vec!["美国".into()],
            year: Some(2008),
            status: Some(ReleaseStatus::Completed),
            part_key: Some("p2".into()),
            norm_title: "功夫熊猫".into(),
            fingerprint: Some("img:abcd".into()),
        };
        let meta_json = serde_json::to_value(&meta).unwrap();
        assert_eq!(
            meta_json,
            json!({
                "contentClass": "feature",
                "primaryKind": "movie",
                "secondaryKinds": ["anime"],
                "confidence": "high",
                "genres": ["动作", "喜剧"],
                "regions": ["美国"],
                "year": 2008,
                "status": "completed",
                "partKey": "p2",
                "normTitle": "功夫熊猫",
                "fingerprint": "img:abcd"
            })
        );

        let film = Film {
            key: "1".into(),
            title: "功夫熊猫2".into(),
            sub_title: Some("Kung Fu Panda 2".into()),
            director: Some("余仁英".into()),
            en: Some("gongfuxiongmao2".into()),
            duration: Some(5400),
            type_id: Some(23),
            parent_type_id: Some(1),
            canonical: Some(meta.clone()),
            source: Some(Source {
                name: "魔都资源".into(),
                kind: "cms".into(),
                url: "https://example.test/vod".into(),
            }),
            ..Default::default()
        };
        let group = CatalogGroup {
            id: "douban:3233761".into(),
            canonical: meta,
            independent_sources: 3,
            rating: Some(8.1),
            release_date: Some("2011-05-28".into()),
            score: 1750.5,
            members: vec![film],
        };
        let group_json = serde_json::to_value(&group).unwrap();
        assert_eq!(group_json["independentSources"], 3);
        assert_eq!(group_json["releaseDate"], "2011-05-28");
        assert_eq!(group_json["members"][0]["subTitle"], "Kung Fu Panda 2");
        assert_eq!(group_json["members"][0]["typeId"], 23);
        assert_eq!(group_json["members"][0]["parentTypeId"], 1);
        assert_eq!(group_json["members"][0]["source"]["name"], "魔都资源");

        let evt = StreamGroupsEvent {
            groups: vec![group],
            completed: 3,
            total: 6,
            is_final: true,
        };
        let evt_json = serde_json::to_value(&evt).unwrap();
        assert_eq!(evt_json["final"], true);
        assert_eq!(evt_json["completed"], 3);
        assert_eq!(evt_json["total"], 6);

        let mut categories = BTreeMap::new();
        categories.insert("动作".into(), vec![6, 7]);
        let mut parents = BTreeMap::new();
        parents.insert("电影".into(), 1);
        let mut children_by_parent = BTreeMap::new();
        children_by_parent.insert("1".into(), vec![6, 7]);
        let taxonomy = SourceTaxonomy {
            url: "https://example.test/vod".into(),
            probed_at: 1700000000,
            categories,
            parents,
            children_by_parent,
        };
        let tax_json = serde_json::to_value(&taxonomy).unwrap();
        assert_eq!(tax_json["probedAt"], 1700000000);
        assert_eq!(tax_json["childrenByParent"]["1"], json!([6, 7]));

        let ok_check = SourceCheckResult {
            url: "https://example.test/vod".into(),
            ok: true,
            latency_ms: 142,
            error: None,
        };
        assert_eq!(
            serde_json::to_value(&ok_check).unwrap(),
            json!({
                "url": "https://example.test/vod",
                "ok": true,
                "latencyMs": 142
            })
        );

        let err_check = SourceCheckResult {
            url: "https://dead.test/vod".into(),
            ok: false,
            latency_ms: 7000,
            error: Some("连接片源超时".into()),
        };
        assert_eq!(
            serde_json::to_value(&err_check).unwrap(),
            json!({
                "url": "https://dead.test/vod",
                "ok": false,
                "latencyMs": 7000,
                "error": "连接片源超时"
            })
        );

        let done = SourceCheckDone {
            total: 2,
            ok: 1,
            failed: 1,
        };
        assert_eq!(
            serde_json::to_value(&done).unwrap(),
            json!({
                "total": 2,
                "ok": 1,
                "failed": 1
            })
        );
    }
}
