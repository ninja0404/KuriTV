use crate::normalize::{
    compact_norm, contains_ascii_word, current_year, extract_part_token, normalize_regions,
    normalize_title_and_part, to_simplified,
};
use kuritv_domain::{ContentClass, Film, PrimaryKind};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum QueryIntent {
    #[default]
    Default,
    Sports,
    Recap,
    Promo,
    ShortDrama,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ParsedQuery {
    pub raw: String,
    pub primary_term: String,
    pub norm_primary: String,
    pub part_key: Option<String>,
    pub year_hint: Option<u16>,
    pub kind_hint: Option<PrimaryKind>,
    pub region_hint: Option<String>,
    pub extra_terms: Vec<String>,
    pub intent: QueryIntent,
}

fn parse_year_token(tok: &str, max_year: u16) -> Option<u16> {
    let trimmed = tok.trim().trim_end_matches('年');
    if trimmed.len() == 4 && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        let y = trimmed.parse::<u16>().ok()?;
        if (1888..=max_year).contains(&y) {
            return Some(y);
        }
    }
    None
}

fn parse_kind_token(tok: &str) -> Option<(PrimaryKind, Option<&'static str>)> {
    match tok {
        "电影" | "影片" | "movie" | "film" => Some((PrimaryKind::Movie, None)),
        "电视剧" | "连续剧" | "剧集" | "tv" => Some((PrimaryKind::Tv, None)),
        "国产剧" | "大陆剧" | "内地剧" => Some((PrimaryKind::Tv, Some("内地"))),
        "美剧" => Some((PrimaryKind::Tv, Some("美国"))),
        "英剧" => Some((PrimaryKind::Tv, Some("英国"))),
        "韩剧" => Some((PrimaryKind::Tv, Some("韩国"))),
        "日剧" => Some((PrimaryKind::Tv, Some("日本"))),
        "港剧" => Some((PrimaryKind::Tv, Some("中国香港"))),
        "台剧" => Some((PrimaryKind::Tv, Some("中国台湾"))),
        "泰剧" => Some((PrimaryKind::Tv, Some("泰国"))),
        "欧美剧" => Some((PrimaryKind::Tv, Some("欧美"))),
        "短剧" | "微短剧" | "爽剧" => Some((PrimaryKind::ShortDrama, None)),
        "动漫" | "动画" | "番剧" | "anime" => Some((PrimaryKind::Anime, None)),
        "国漫" => Some((PrimaryKind::Anime, Some("内地"))),
        "日漫" => Some((PrimaryKind::Anime, Some("日本"))),
        "综艺" => Some((PrimaryKind::Variety, None)),
        "纪录片" | "记录片" | "documentary" => Some((PrimaryKind::Documentary, None)),
        _ => None,
    }
}

fn parse_region_token(tok: &str) -> Option<String> {
    let regions = normalize_regions(tok, "");
    if regions.len() == 1 {
        Some(regions.into_iter().next().unwrap())
    } else {
        None
    }
}

pub(crate) fn matches_region(regions: &[String], hint: &str) -> bool {
    const WESTERN: &[&str] = &[
        "美国",
        "英国",
        "法国",
        "德国",
        "加拿大",
        "西班牙",
        "意大利",
        "澳大利亚",
        "新西兰",
        "爱尔兰",
        "俄罗斯",
        "丹麦",
        "瑞典",
        "挪威",
        "芬兰",
        "荷兰",
        "瑞士",
        "比利时",
        "波兰",
        "奥地利",
        "捷克",
    ];
    regions
        .iter()
        .any(|region| region == hint || (hint == "欧美" && WESTERN.contains(&region.as_str())))
}

fn detect_query_intent(raw_lower: &str, kind_hint: Option<PrimaryKind>) -> QueryIntent {
    if [
        "解说",
        "速看",
        "影评",
        "几分钟看完",
        "分钟看完",
        "一口气看完",
    ]
    .iter()
    .any(|k| raw_lower.contains(k))
    {
        return QueryIntent::Recap;
    }
    if ["预告片", "先导预告", "幕后花絮", "片花"]
        .iter()
        .any(|k| raw_lower.contains(k))
        || (raw_lower.ends_with("预告") && raw_lower.chars().count() > 2)
    {
        return QueryIntent::Promo;
    }
    if [
        "石家庄功夫",
        "中甲",
        "中超",
        "英超",
        "西甲",
        "意甲",
        "德甲",
        "法甲",
        "欧冠",
        "亚冠",
        "世界杯",
        "赛季",
        "全场录像",
        "全场回放",
        "比赛录像",
        "比赛集锦",
        "体育赛事",
        "常规赛",
        "季后赛",
        "总决赛",
    ]
    .iter()
    .any(|k| raw_lower.contains(k))
        || ["nba", "cba", "ufc", "wwe", "vs"]
            .iter()
            .any(|w| contains_ascii_word(raw_lower, w))
    {
        return QueryIntent::Sports;
    }
    if kind_hint == Some(PrimaryKind::ShortDrama) {
        return QueryIntent::ShortDrama;
    }
    QueryIntent::Default
}

fn is_part_only_token(tok: &str) -> Option<String> {
    let (_, pk) = normalize_title_and_part(&format!("x {tok}"), false);
    pk
}

pub fn parse_query(raw: &str) -> ParsedQuery {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ParsedQuery::default();
    }
    let simplified = to_simplified(trimmed);
    let tokens: Vec<&str> = simplified.split_whitespace().collect();
    if tokens.is_empty() {
        return ParsedQuery::default();
    }
    let raw_lower = simplified.to_ascii_lowercase();

    if tokens.len() == 1 {
        let primary = tokens[0].to_owned();
        let (norm_primary, part_key) = normalize_title_and_part(&primary, false);
        let intent = detect_query_intent(&raw_lower, None);
        return ParsedQuery {
            raw: trimmed.to_owned(),
            primary_term: primary,
            norm_primary,
            part_key,
            year_hint: None,
            kind_hint: None,
            region_hint: None,
            extra_terms: Vec::new(),
            intent,
        };
    }

    let max_year = current_year().saturating_add(1);
    let mut year_hint = None;
    let mut kind_hint = None;
    let mut region_hint = None;
    let mut part_key = None;
    let mut intent_from_tok = QueryIntent::Default;

    let mut content_tokens: Vec<String> = Vec::new();
    let mut deferred_modifiers: Vec<(usize, String)> = Vec::new();

    let mut terms = tokens.iter().copied().enumerate().peekable();
    while let Some((idx, tok)) = terms.next() {
        let lower = tok.to_ascii_lowercase();
        if matches!(lower.as_str(), "解说" | "速看" | "影评") {
            intent_from_tok = QueryIntent::Recap;
            continue;
        }
        if matches!(lower.as_str(), "预告" | "预告片" | "花絮" | "片花") {
            intent_from_tok = QueryIntent::Promo;
            continue;
        }
        if matches!(lower.as_str(), "录像" | "回放" | "集锦" | "赛事" | "体育") {
            intent_from_tok = QueryIntent::Sports;
            continue;
        }
        if year_hint.is_none() {
            if let Some(y) = parse_year_token(&lower, max_year) {
                deferred_modifiers.push((idx, tok.to_owned()));
                year_hint = Some(y);
                continue;
            }
        }
        if kind_hint.is_none() {
            if let Some((k, r)) = parse_kind_token(&lower) {
                deferred_modifiers.push((idx, tok.to_owned()));
                kind_hint = Some(k);
                if region_hint.is_none() {
                    region_hint = r.map(str::to_owned);
                }
                continue;
            }
        }
        if region_hint.is_none() {
            if let Some(r) = parse_region_token(&lower) {
                deferred_modifiers.push((idx, tok.to_owned()));
                region_hint = Some(r);
                continue;
            }
        }
        if part_key.is_none() && idx > 0 {
            if let Some((_, number)) = terms
                .peek()
                .filter(|(_, n)| n.bytes().all(|b| b.is_ascii_digit()))
            {
                if let Some(pk) = extract_part_token(&format!("{tok} {number}")) {
                    terms.next();
                    part_key = Some(pk);
                    continue;
                }
            }
            if let Some(pk) = is_part_only_token(tok) {
                part_key = Some(pk);
                continue;
            }
        }
        content_tokens.push(tok.to_owned());
    }

    if content_tokens.len() == 1 && year_hint.is_some() {
        let first_lower = tokens[0].to_ascii_lowercase();
        let only_lower = content_tokens[0].to_ascii_lowercase();
        if let (Some(y0), Some(y1)) = (
            parse_year_token(&first_lower, max_year),
            parse_year_token(&only_lower, max_year),
        ) {
            if year_hint == Some(y0) {
                content_tokens[0] = tokens[0].to_owned();
                year_hint = Some(y1);
            }
        }
    }

    if content_tokens.is_empty() {
        let first = tokens[0].to_owned();
        if year_hint.is_some() && parse_year_token(&first.to_ascii_lowercase(), max_year).is_some()
        {
            year_hint = None;
        } else if kind_hint.is_some() && parse_kind_token(&first.to_ascii_lowercase()).is_some() {
            kind_hint = None;
        } else if region_hint.is_some() && parse_region_token(&first.to_ascii_lowercase()).is_some()
        {
            region_hint = None;
        }
        content_tokens.push(first);
        for (idx, tok) in deferred_modifiers {
            if idx == 0 {
                continue;
            }
            let lower = tok.to_ascii_lowercase();
            if year_hint.is_none() {
                if let Some(y) = parse_year_token(&lower, max_year) {
                    year_hint = Some(y);
                }
            }
        }
    }

    let all_ascii = content_tokens
        .iter()
        .all(|t| t.bytes().all(|b| b.is_ascii()));
    let (primary_term, extra_terms) = if all_ascii && content_tokens.len() > 1 {
        (content_tokens.join(" "), Vec::new())
    } else {
        let mut iter = content_tokens.into_iter();
        let first = iter.next().unwrap_or_default();
        (first, iter.collect())
    };

    let (norm_primary, extracted_part) = normalize_title_and_part(&primary_term, false);
    if part_key.is_none() {
        part_key = extracted_part;
    }

    let intent = if intent_from_tok != QueryIntent::Default {
        intent_from_tok
    } else {
        detect_query_intent(&raw_lower, kind_hint)
    };

    ParsedQuery {
        raw: trimmed.to_owned(),
        primary_term,
        norm_primary,
        part_key,
        year_hint,
        kind_hint,
        region_hint,
        extra_terms,
        intent,
    }
}

pub fn matches_parsed_query(film: &Film, parsed: &ParsedQuery) -> bool {
    if parsed.primary_term.is_empty() {
        return true;
    }
    let primary_compact = compact_norm(&parsed.primary_term);
    if primary_compact.is_empty() {
        return true;
    }

    fn lazy(slot: &mut Option<String>, init: impl FnOnce() -> String) -> &str {
        slot.get_or_insert_with(init).as_str()
    }

    let mut title_c: Option<String> = None;
    let mut sub_c: Option<String> = None;
    let mut en_c: Option<String> = None;
    let mut cast_c: Option<String> = None;
    let mut dir_c: Option<String> = None;
    let mut area_c: Option<String> = None;
    let mut tags_c: Option<String> = None;
    let mut year_c: Option<String> = None;

    let primary_hit = lazy(&mut title_c, || compact_norm(&film.title)).contains(&primary_compact)
        || lazy(&mut sub_c, || {
            film.sub_title
                .as_deref()
                .map(compact_norm)
                .unwrap_or_default()
        })
        .contains(&primary_compact)
        || lazy(&mut en_c, || {
            film.en.as_deref().map(compact_norm).unwrap_or_default()
        })
        .contains(&primary_compact)
        || lazy(&mut cast_c, || compact_norm(&film.cast)).contains(&primary_compact)
        || lazy(&mut dir_c, || {
            film.director
                .as_deref()
                .map(compact_norm)
                .unwrap_or_default()
        })
        .contains(&primary_compact)
        || film.canonical.as_ref().is_some_and(|c| {
            !c.norm_title.is_empty() && compact_norm(&c.norm_title).contains(&primary_compact)
        });
    if !primary_hit {
        return false;
    }

    for extra in &parsed.extra_terms {
        let e = compact_norm(extra);
        if e.is_empty() {
            continue;
        }
        let hit = lazy(&mut title_c, || compact_norm(&film.title)).contains(&e)
            || lazy(&mut sub_c, || {
                film.sub_title
                    .as_deref()
                    .map(compact_norm)
                    .unwrap_or_default()
            })
            .contains(&e)
            || lazy(&mut en_c, || {
                film.en.as_deref().map(compact_norm).unwrap_or_default()
            })
            .contains(&e)
            || lazy(&mut cast_c, || compact_norm(&film.cast)).contains(&e)
            || lazy(&mut dir_c, || {
                film.director
                    .as_deref()
                    .map(compact_norm)
                    .unwrap_or_default()
            })
            .contains(&e)
            || lazy(&mut area_c, || compact_norm(&film.area)).contains(&e)
            || lazy(&mut tags_c, || compact_norm(&film.tags)).contains(&e)
            || lazy(&mut year_c, || compact_norm(&film.year)).contains(&e);
        if !hit {
            return false;
        }
    }

    if let Some(y) = parsed.year_hint {
        let ys = y.to_string();
        let canonical_year = film.canonical.as_ref().and_then(|c| c.year);
        let year_ok = canonical_year == Some(y)
            || film.year.contains(&ys)
            || film
                .release_date
                .as_deref()
                .is_some_and(|d| d.starts_with(&ys));
        if !year_ok {
            return false;
        }
    }

    if let Some(kind) = parsed.kind_hint {
        if let Some(meta) = &film.canonical {
            let kind_ok = (meta.content_class == ContentClass::Feature
                || meta.content_class == ContentClass::Archive)
                && (meta.primary_kind == kind || meta.secondary_kinds.contains(&kind));
            if !kind_ok {
                return false;
            }
        }
    }

    if let Some(region) = &parsed.region_hint {
        let region_ok = film
            .canonical
            .as_ref()
            .is_some_and(|c| matches_region(&c.regions, region))
            || area_c
                .get_or_insert_with(|| compact_norm(&film.area))
                .contains(&compact_norm(region));
        if !region_ok {
            return false;
        }
    }

    if let Some(pk) = &parsed.part_key {
        if let Some(meta) = &film.canonical {
            if meta.part_key.as_deref() != Some(pk.as_str()) {
                return false;
            }
        }
    }

    true
}
