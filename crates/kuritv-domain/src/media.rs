use crate::catalog::CanonicalMeta;
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq, Hash)]
pub struct Query {
    pub kind: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub page: u32,
    pub category: Option<u32>,
    #[serde(
        rename = "allowedCategories",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub allowed_categories: Option<Vec<u32>>,
    pub key: Option<String>,
}

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
pub struct Film {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub douban: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hits: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated: Option<String>,
    pub title: String,
    #[serde(rename = "subTitle", skip_serializing_if = "Option::is_none", default)]
    pub sub_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub director: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub en: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub duration: Option<u32>,
    #[serde(rename = "typeId", skip_serializing_if = "Option::is_none", default)]
    pub type_id: Option<u32>,
    #[serde(
        rename = "parentTypeId",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub parent_type_id: Option<u32>,
    pub image: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backdrop: Option<String>,
    pub year: String,
    #[serde(rename = "releaseDate", skip_serializing_if = "Option::is_none")]
    pub release_date: Option<String>,
    pub genre: String,
    #[serde(skip_serializing_if = "String::is_empty", default)]
    pub area: String,
    #[serde(skip_serializing_if = "String::is_empty", default)]
    pub cast: String,
    #[serde(skip_serializing_if = "String::is_empty", default)]
    pub tags: String,
    pub summary: String,
    pub note: String,
    pub lines: Vec<Line>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub canonical: Option<CanonicalMeta>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub source: Option<Source>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Line {
    pub name: String,
    pub episodes: Vec<Episode>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Episode {
    pub name: String,
    pub url: String,
}

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq, Eq, Hash)]
pub struct Source {
    pub name: String,
    pub kind: String,
    pub url: String,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum ChartKind {
    Tv,
    Movie,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ChartEntry {
    pub id: String,
    pub title: String,
    pub rate: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct NodeCapabilities {
    pub proxy: bool,
    pub stream_search: bool,
    pub downloads: bool,
    pub sync: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct NodeInfo {
    pub name: String,
    pub version: String,
    pub mode: String,
    pub auth_required: bool,
    pub capabilities: NodeCapabilities,
}
