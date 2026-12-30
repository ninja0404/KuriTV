use crate::normalize::{
    bigram_dice, clean_douban_id, compact_norm, has_overlap, split_aliases,
    split_fingerprint_parts, split_people,
};
use crate::ontology::{canonicalize_film, is_trailer_episode};
use crate::query::{matches_region, parse_query, ParsedQuery, QueryIntent};
use kuritv_domain::{
    CanonicalMeta, CatalogGroup, Confidence, ContentClass, Film, PrimaryKind, ReleaseStatus,
    SearchMode, Source,
};
use std::collections::{HashMap, HashSet};

pub fn merge_bucket(meta: &CanonicalMeta) -> &'static str {
    match meta.content_class {
        ContentClass::Live => "live",
        ContentClass::Archive => "archive",
        ContentClass::Sports => "sports",
        ContentClass::Recap => "recap",
        ContentClass::Promo => "promo",
        ContentClass::Feature | ContentClass::Unknown => match meta.primary_kind {
            PrimaryKind::Movie => "movie",
            PrimaryKind::Tv => "tv",
            PrimaryKind::ShortDrama => "short_drama",
            PrimaryKind::Anime => "anime",
            PrimaryKind::Variety => "variety",
            PrimaryKind::Documentary => "documentary",
            PrimaryKind::Other => "other",
        },
    }
}

fn part_key_compatible_path_a(a: Option<&str>, b: Option<&str>) -> bool {
    a == b
        || matches!(
            (a, b),
            (None, Some("s1")) | (Some("s1"), None) | (None, Some("p1")) | (Some("p1"), None)
        )
}

fn canonical_of(film: &Film) -> CanonicalMeta {
    film.canonical.clone().unwrap_or_else(|| {
        let kind = film.source.as_ref().map_or("cms", |s| s.kind.as_str());
        canonicalize_film(film, kind)
    })
}

fn has_corroboration(a: &Film, ma: &CanonicalMeta, b: &Film, mb: &CanonicalMeta) -> bool {
    let dir_a = a.director.as_deref().map(split_people).unwrap_or_default();
    let dir_b = b.director.as_deref().map(split_people).unwrap_or_default();
    let cast_a = split_people(&a.cast);
    let cast_b = split_people(&b.cast);

    if !dir_a.is_empty()
        && !dir_b.is_empty()
        && !has_overlap(&dir_a, &dir_b)
        && !cast_a.is_empty()
        && !cast_b.is_empty()
        && !has_overlap(&cast_a, &cast_b)
    {
        return false;
    }

    if has_overlap(&dir_a, &dir_b) || has_overlap(&cast_a, &cast_b) {
        return true;
    }

    let aliases_a = split_aliases(a.sub_title.as_deref(), a.en.as_deref());
    let aliases_b = split_aliases(b.sub_title.as_deref(), b.en.as_deref());
    if aliases_a.contains(&mb.norm_title)
        || aliases_b.contains(&ma.norm_title)
        || has_overlap(&aliases_a, &aliases_b)
    {
        return true;
    }

    if let (Some(fa), Some(fb)) = (ma.fingerprint.as_deref(), mb.fingerprint.as_deref()) {
        let (ia, sa) = split_fingerprint_parts(fa);
        let (ib, sb) = split_fingerprint_parts(fb);
        if (ia.is_some() && ia == ib) || (sa.is_some() && sa == sb) {
            return true;
        }
    }

    has_overlap(&ma.regions, &mb.regions) || has_overlap(&ma.genres, &mb.genres)
}

fn can_merge_with_rep(
    rep: &Film,
    mr: &CanonicalMeta,
    db_r: Option<&str>,
    cand: &Film,
    mc: &CanonicalMeta,
    db_c: Option<&str>,
) -> bool {
    let bucket_r = merge_bucket(mr);
    let bucket_c = merge_bucket(mc);
    if bucket_r != bucket_c {
        return false;
    }

    if bucket_r == "live" {
        return !mr.norm_title.is_empty() && mr.norm_title == mc.norm_title;
    }

    if bucket_r == "archive" {
        let same_kind = rep.source.as_ref().map(|s| s.kind.as_str())
            == cand.source.as_ref().map(|s| s.kind.as_str());
        if same_kind && rep.key == cand.key {
            return true;
        }
        return !mr.norm_title.is_empty()
            && mr.norm_title == mc.norm_title
            && mr.year.is_some()
            && mr.year == mc.year;
    }

    if let (Some(dr), Some(dc)) = (db_r, db_c) {
        if dr != dc {
            return false;
        }
        if !part_key_compatible_path_a(mr.part_key.as_deref(), mc.part_key.as_deref()) {
            return false;
        }
        if let (Some(yr), Some(yc)) = (mr.year, mc.year) {
            if (i32::from(yr) - i32::from(yc)).abs() > 2 {
                return false;
            }
        }
        let aliases_r = split_aliases(rep.sub_title.as_deref(), rep.en.as_deref());
        let aliases_c = split_aliases(cand.sub_title.as_deref(), cand.en.as_deref());
        let title_or_alias = mr.norm_title == mc.norm_title
            || aliases_r.contains(&mc.norm_title)
            || aliases_c.contains(&mr.norm_title)
            || has_overlap(&aliases_r, &aliases_c)
            || bigram_dice(&mr.norm_title, &mc.norm_title) >= 0.6;
        let dir_r = rep
            .director
            .as_deref()
            .map(split_people)
            .unwrap_or_default();
        let dir_c = cand
            .director
            .as_deref()
            .map(split_people)
            .unwrap_or_default();
        let cast_r = split_people(&rep.cast);
        let cast_c = split_people(&cand.cast);
        let people_hit = has_overlap(&dir_r, &dir_c) || has_overlap(&cast_r, &cast_c);
        return title_or_alias || people_hit;
    }

    if mr.norm_title.is_empty() || mr.norm_title != mc.norm_title {
        return false;
    }
    if mr.part_key != mc.part_key {
        return false;
    }

    if bucket_r == "short_drama" {
        let cast_r = split_people(&rep.cast);
        let cast_c = split_people(&cand.cast);
        if !cast_r.is_empty() && !cast_c.is_empty() && !has_overlap(&cast_r, &cast_c) {
            return false;
        }
    }

    match (mr.year, mc.year) {
        (Some(yr), Some(yc)) => {
            let diff = (i32::from(yr) - i32::from(yc)).abs();
            if diff == 0 {
                true
            } else if diff == 1 {
                has_corroboration(rep, mr, cand, mc)
            } else {
                false
            }
        }
        (Some(_), None) | (None, Some(_)) => has_corroboration(rep, mr, cand, mc),
        (None, None) => has_corroboration(rep, mr, cand, mc) || mr.norm_title.chars().count() >= 3,
    }
}

fn rep_priority(
    film: &Film,
    meta: &CanonicalMeta,
    db: Option<&str>,
) -> (u8, u8, u8, u8, usize, String) {
    let has_db = u8::from(db.is_some());
    let has_year = u8::from(meta.year.is_some());
    let has_people = u8::from(film.director.is_some() || !film.cast.is_empty());
    let has_rating = u8::from(film.rating.is_some());
    let line_count = film.lines.len();
    let tie = format!(
        "{}|{}",
        film.source.as_ref().map_or("", |s| s.url.as_str()),
        film.key
    );
    (has_db, has_year, has_people, has_rating, line_count, tie)
}

fn source_origin(source: Option<&Source>) -> String {
    let Some(src) = source else {
        return String::new();
    };
    let raw = src
        .url
        .trim()
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_end_matches('/');
    if let Some(pos) = raw.find("://") {
        let rest = &raw[pos + 3..];
        return format!("{}://{}", src.kind, rest.to_ascii_lowercase());
    }
    format!("{}://{}", src.kind, raw.to_ascii_lowercase())
}

fn partition_independent_clusters(members: &[(Film, CanonicalMeta)]) -> Vec<Vec<usize>> {
    let n = members.len();
    if n == 0 {
        return Vec::new();
    }
    let mut parent: Vec<usize> = (0..n).collect();
    fn find(parent: &mut [usize], mut x: usize) -> usize {
        while parent[x] != x {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        x
    }
    fn union(parent: &mut [usize], a: usize, b: usize) {
        let ra = find(parent, a);
        let rb = find(parent, b);
        if ra != rb {
            parent[rb] = ra;
        }
    }

    let origins: Vec<String> = members
        .iter()
        .map(|(f, _)| source_origin(f.source.as_ref()))
        .collect();
    let fps: Vec<(Option<&str>, Option<&str>)> = members
        .iter()
        .map(|(_, m)| {
            m.fingerprint
                .as_deref()
                .map(split_fingerprint_parts)
                .unwrap_or((None, None))
        })
        .collect();

    for i in 0..n {
        for j in (i + 1)..n {
            let same_origin = !origins[i].is_empty() && origins[i] == origins[j];
            let same_img = fps[i].0.is_some() && fps[i].0 == fps[j].0;
            let same_sum = fps[i].1.is_some() && fps[i].1 == fps[j].1;
            if same_origin || same_img || same_sum {
                union(&mut parent, i, j);
            }
        }
    }

    let mut groups: HashMap<usize, Vec<usize>> = HashMap::new();
    for i in 0..n {
        let r = find(&mut parent, i);
        groups.entry(r).or_default().push(i);
    }
    let mut out: Vec<Vec<usize>> = groups.into_values().collect();
    out.sort_by_key(|v| v[0]);
    out
}

fn quorum_threshold(non_empty_clusters: usize) -> usize {
    if non_empty_clusters >= 3 {
        (35 * non_empty_clusters).div_ceil(100).max(2)
    } else {
        1
    }
}

fn count_cluster_votes<'a, T: Eq + std::hash::Hash>(
    clusters: &[Vec<usize>],
    members: &'a [(Film, CanonicalMeta)],
    mut collect: impl FnMut(&'a (Film, CanonicalMeta), &mut HashSet<T>),
) -> (usize, HashMap<T, (usize, usize)>) {
    let mut non_empty = 0usize;
    let mut votes: HashMap<T, (usize, usize)> = HashMap::new();
    let mut order_seq = 0usize;
    for cluster in clusters {
        let mut seen: HashSet<T> = HashSet::new();
        for &idx in cluster {
            collect(&members[idx], &mut seen);
        }
        if !seen.is_empty() {
            non_empty += 1;
            for val in seen {
                let entry = votes.entry(val).or_insert_with(|| {
                    let seq = order_seq;
                    order_seq += 1;
                    (0, seq)
                });
                entry.0 += 1;
            }
        }
    }
    (non_empty, votes)
}

fn quorum_facets<'a>(
    clusters: &[Vec<usize>],
    members: &'a [(Film, CanonicalMeta)],
    extract: impl Fn(&'a CanonicalMeta) -> &'a [String],
) -> Vec<String> {
    let (non_empty_clusters, votes) = count_cluster_votes(clusters, members, |(_, meta), seen| {
        for val in extract(meta) {
            seen.insert(val.as_str());
        }
    });
    let threshold = quorum_threshold(non_empty_clusters);
    let mut accepted: Vec<(&'a str, usize, usize)> = votes
        .into_iter()
        .filter(|(_, (count, _))| *count >= threshold)
        .map(|(k, (count, seq))| (k, count, seq))
        .collect();
    accepted.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.2.cmp(&b.2)));
    accepted.into_iter().map(|(k, _, _)| k.to_owned()).collect()
}

fn median_f64(mut vals: Vec<f64>) -> Option<f64> {
    if vals.is_empty() {
        return None;
    }
    vals.sort_by(|a, b| a.total_cmp(b));
    let n = vals.len();
    let med = if n % 2 == 1 {
        vals[n / 2]
    } else {
        (vals[n / 2 - 1] + vals[n / 2]) / 2.0
    };
    Some((med * 10.0).round() / 10.0)
}

fn cluster_median_rating(
    clusters: &[Vec<usize>],
    members: &[(Film, CanonicalMeta)],
) -> Option<f64> {
    let mut cluster_ratings = Vec::new();
    for cluster in clusters {
        let local: Vec<f64> = cluster
            .iter()
            .filter_map(|&idx| members[idx].0.rating)
            .filter(|&r| r.is_finite() && (0.1..=10.0).contains(&r))
            .collect();
        if let Some(m) = median_f64(local) {
            cluster_ratings.push(m);
        }
    }
    median_f64(cluster_ratings)
}

fn consensus_douban(clusters: &[Vec<usize>], members: &[(Film, CanonicalMeta)]) -> Option<String> {
    let (_, votes) = count_cluster_votes(clusters, members, |(film, _), seen| {
        if let Some(id) = film.douban.as_deref().and_then(clean_douban_id) {
            seen.insert(id);
        }
    });
    let rep_db = members[0].0.douban.as_deref().and_then(clean_douban_id);
    votes
        .into_iter()
        .max_by(|(id_a, (ca, _)), (id_b, (cb, _))| {
            ca.cmp(cb)
                .then_with(|| (Some(id_a) == rep_db.as_ref()).cmp(&(Some(id_b) == rep_db.as_ref())))
                .then_with(|| id_b.cmp(id_a))
        })
        .map(|(id, _)| id)
}

fn consensus_year(clusters: &[Vec<usize>], members: &[(Film, CanonicalMeta)]) -> Option<u16> {
    let (_, votes) = count_cluster_votes(clusters, members, |(_, meta), seen| {
        if let Some(y) = meta.year {
            seen.insert(y);
        }
    });
    let rep_year = members[0].1.year;
    votes
        .into_iter()
        .max_by(|(ya, (ca, _)), (yb, (cb, _))| {
            ca.cmp(cb)
                .then_with(|| (Some(*ya) == rep_year).cmp(&(Some(*yb) == rep_year)))
                .then_with(|| yb.cmp(ya))
        })
        .map(|(y, _)| y)
}

fn consensus_secondary_kinds(
    clusters: &[Vec<usize>],
    members: &[(Film, CanonicalMeta)],
    primary_kind: PrimaryKind,
) -> Vec<PrimaryKind> {
    let (non_empty, votes) = count_cluster_votes(clusters, members, |(_, meta), seen| {
        for &k in &meta.secondary_kinds {
            if k != primary_kind {
                seen.insert(k);
            }
        }
    });
    let threshold = quorum_threshold(non_empty);
    let mut out: Vec<(PrimaryKind, usize)> = votes
        .into_iter()
        .filter(|&(_, (c, _))| c >= threshold)
        .map(|(k, (c, _))| (k, c))
        .collect();
    out.sort_by_key(|a| std::cmp::Reverse(a.1));
    out.into_iter().map(|(k, _)| k).collect()
}

fn consensus_status(
    clusters: &[Vec<usize>],
    members: &[(Film, CanonicalMeta)],
) -> Option<ReleaseStatus> {
    let mut completed = 0usize;
    let mut ongoing = 0usize;
    for cluster in clusters {
        let mut c_flag = false;
        let mut o_flag = false;
        for &idx in cluster {
            match members[idx].1.status {
                Some(ReleaseStatus::Completed) => c_flag = true,
                Some(ReleaseStatus::Ongoing) => o_flag = true,
                None => {}
            }
        }
        if c_flag {
            completed += 1;
        } else if o_flag {
            ongoing += 1;
        }
    }
    if completed == 0 && ongoing == 0 {
        None
    } else if completed >= ongoing {
        Some(ReleaseStatus::Completed)
    } else {
        Some(ReleaseStatus::Ongoing)
    }
}

fn best_release_date(
    clusters: &[Vec<usize>],
    members: &[(Film, CanonicalMeta)],
    year: Option<u16>,
) -> Option<String> {
    let (_, votes) = count_cluster_votes(clusters, members, |(film, _), seen| {
        if let Some(d) = film.release_date.as_deref() {
            seen.insert(d);
        }
    });
    let year_prefix = year.map(|y| y.to_string());
    votes
        .into_iter()
        .max_by(|(da, (ca, _)), (db, (cb, _))| {
            let ma = year_prefix.as_deref().is_some_and(|yp| da.starts_with(yp));
            let mb = year_prefix.as_deref().is_some_and(|yp| db.starts_with(yp));
            ma.cmp(&mb)
                .then_with(|| ca.cmp(cb))
                .then_with(|| db.cmp(da))
        })
        .map(|(d, _)| d.to_owned())
}

fn stable_group_id(canonical: &CanonicalMeta, douban: Option<&str>, rep: &Film) -> String {
    let bucket = merge_bucket(canonical);
    let title = &canonical.norm_title;
    if bucket == "live" && !title.is_empty() {
        return format!("live:{title}");
    }
    if bucket == "archive"
        || title.is_empty()
        || (douban.is_none() && canonical.year.is_none() && title.chars().count() < 3)
    {
        let source = rep.source.as_ref().expect("catalog member has a source");
        return format!("film:{}|{}|{}", source.kind, source.url, rep.key);
    }
    let mut id = match douban {
        Some(db) => format!("douban:{bucket}:{db}"),
        None => format!("work:{bucket}:{title}"),
    };
    if let Some(pk) = &canonical.part_key {
        id.push(':');
        id.push_str(pk);
    }
    if douban.is_none() {
        if let Some(y) = canonical.year {
            id.push(':');
            id.push_str(&y.to_string());
        }
        if bucket == "short_drama" {
            if let Some(actor) = split_people(&rep.cast).into_iter().min() {
                id.push_str(":cast:");
                id.push_str(&actor);
            }
        }
    }
    id
}

fn disambiguate_douban_ids(groups: &mut [DraftGroup]) {
    let mut seen = HashMap::new();
    let mut conflicts = HashSet::new();
    for (i, group) in groups.iter().enumerate() {
        if group.douban.is_some() {
            if let Some(other) = seen.insert(&group.id, i) {
                conflicts.extend([other, i]);
            }
        }
    }
    for i in conflicts {
        let group = &mut groups[i];
        let year = group.members[0].canonical.as_ref().and_then(|m| m.year);
        group.id.push(':');
        if let Some(year) = year {
            group.id.push_str(&year.to_string());
        }
        group.id.push(':');
        group.id.push_str(&group.canonical.norm_title);
    }
}

struct DraftGroup {
    id: String,
    canonical: CanonicalMeta,
    douban: Option<String>,
    independent_sources: usize,
    rating: Option<f64>,
    release_date: Option<String>,
    members: Vec<Film>,
}

fn build_draft_group(mut cluster: Vec<(Film, CanonicalMeta)>) -> DraftGroup {
    cluster.sort_by_cached_key(|(fa, ma)| {
        let db = fa.douban.as_deref().and_then(clean_douban_id);
        std::cmp::Reverse(rep_priority(fa, ma, db.as_deref()))
    });
    let independent_clusters = partition_independent_clusters(&cluster);
    let independent_sources = independent_clusters.len();

    let rep_film = &cluster[0].0;
    let rep_meta = &cluster[0].1;

    let douban = consensus_douban(&independent_clusters, &cluster);
    let year = consensus_year(&independent_clusters, &cluster);
    let genres = quorum_facets(&independent_clusters, &cluster, |m| &m.genres);
    let regions = quorum_facets(&independent_clusters, &cluster, |m| &m.regions);
    let secondary_kinds =
        consensus_secondary_kinds(&independent_clusters, &cluster, rep_meta.primary_kind);
    let status = consensus_status(&independent_clusters, &cluster);
    let rating = cluster_median_rating(&independent_clusters, &cluster);
    let release_date = best_release_date(&independent_clusters, &cluster, year);

    let max_conf = cluster
        .iter()
        .map(|(_, m)| m.confidence)
        .max()
        .unwrap_or(Confidence::Low);
    let confidence = if max_conf == Confidence::High {
        Confidence::High
    } else if independent_sources >= 2 || max_conf == Confidence::Medium {
        Confidence::Medium
    } else {
        Confidence::Low
    };

    let canonical = CanonicalMeta {
        content_class: rep_meta.content_class,
        primary_kind: rep_meta.primary_kind,
        secondary_kinds,
        confidence,
        genres,
        regions,
        year,
        status,
        part_key: rep_meta.part_key.clone(),
        norm_title: rep_meta.norm_title.clone(),
        fingerprint: rep_meta.fingerprint.clone(),
    };
    let id = stable_group_id(rep_meta, douban.as_deref(), rep_film);
    let members = cluster
        .into_iter()
        .map(|(mut f, m)| {
            f.canonical = Some(m);
            f
        })
        .collect();

    DraftGroup {
        id,
        canonical,
        douban,
        independent_sources,
        rating,
        release_date,
        members,
    }
}

fn popularity_lookup(groups: &[DraftGroup]) -> HashMap<String, HashMap<u64, f64>> {
    let mut per_source: HashMap<String, Vec<u64>> = HashMap::new();
    for g in groups {
        for m in &g.members {
            if let Some(hits) = m.hits.filter(|&h| h > 0) {
                let key = m.source.as_ref().map(|s| s.url.clone()).unwrap_or_default();
                per_source.entry(key).or_default().push(hits);
            }
        }
    }
    let mut ranks = HashMap::new();
    for (url, mut vals) in per_source {
        vals.sort_unstable();
        vals.dedup();
        let len = vals.len();
        let mut map = HashMap::with_capacity(len);
        for (i, hits) in vals.into_iter().enumerate() {
            let pct = if len == 1 {
                0.5
            } else {
                (i + 1) as f64 / len as f64
            };
            map.insert(hits, pct);
        }
        ranks.insert(url, map);
    }
    ranks
}

fn group_text_score(
    g: &DraftGroup,
    parsed: &ParsedQuery,
    q_compact: &str,
    extra_compact: &[String],
) -> (f64, bool) {
    if parsed.norm_primary.is_empty() {
        return (0.0, false);
    }
    let q_norm = &parsed.norm_primary;
    let q_compact_len = q_compact.chars().count();
    let title = &g.canonical.norm_title;
    let title_compact = compact_norm(title);

    let exact_title =
        (title == q_norm || title_compact == q_compact) && parsed.part_key == g.canonical.part_key;

    let mut base: f64 = 0.0;
    if exact_title {
        base = 500.0;
    } else if (title == q_norm || title_compact == q_compact) && g.canonical.part_key.is_some() {
        base = 240.0;
    } else {
        let mut alias_exact = false;
        let mut alias_prefix_diff: Option<usize> = None;
        let mut alias_sub_diff: Option<usize> = None;

        for m in &g.members {
            for alias in split_aliases(m.sub_title.as_deref(), m.en.as_deref()) {
                let ac = compact_norm(&alias);
                if alias == *q_norm || ac == q_compact {
                    alias_exact = true;
                    break;
                } else if ac.starts_with(q_compact) {
                    let diff = ac.chars().count().saturating_sub(q_compact_len);
                    alias_prefix_diff = Some(alias_prefix_diff.map_or(diff, |d| d.min(diff)));
                } else if ac.contains(q_compact) {
                    let diff = ac.chars().count().saturating_sub(q_compact_len);
                    alias_sub_diff = Some(alias_sub_diff.map_or(diff, |d| d.min(diff)));
                }
            }
            if alias_exact {
                break;
            }
        }

        if alias_exact {
            base = 420.0;
        } else if title_compact.starts_with(q_compact) {
            let diff = title_compact.chars().count().saturating_sub(q_compact_len);
            base = (260.0 - (diff as f64 * 12.0).min(120.0)).max(140.0);
        } else if let Some(diff) = alias_prefix_diff {
            base = (240.0 - (diff as f64 * 10.0).min(100.0)).max(130.0);
        } else if title_compact.contains(q_compact) {
            let diff = title_compact.chars().count().saturating_sub(q_compact_len);
            base = (120.0 - (diff as f64 * 2.0).min(60.0)).max(60.0);
        } else if let Some(diff) = alias_sub_diff {
            base = (110.0 - (diff as f64 * 2.0).min(50.0)).max(50.0);
        } else {
            let dir_hit = g.members.iter().any(|m| {
                m.director
                    .as_deref()
                    .is_some_and(|d| compact_norm(d).contains(q_compact))
            });
            let cast_hit = g
                .members
                .iter()
                .any(|m| compact_norm(&m.cast).contains(q_compact));
            if dir_hit {
                base = 220.0;
            } else if cast_hit {
                base = 180.0;
            }
        }
    }

    let mut bonus = 0.0;
    for e in extra_compact {
        let dir_hit = g.members.iter().any(|m| {
            m.director
                .as_deref()
                .is_some_and(|d| compact_norm(d).contains(e.as_str()))
        });
        let cast_hit = g
            .members
            .iter()
            .any(|m| compact_norm(&m.cast).contains(e.as_str()));
        if dir_hit {
            bonus += 120.0;
        } else if cast_hit {
            bonus += 100.0;
        } else if title_compact.contains(e.as_str())
            || g.members.iter().any(|m| {
                compact_norm(&m.tags).contains(e.as_str())
                    || compact_norm(&m.area).contains(e.as_str())
            })
        {
            bonus += 60.0;
        }
    }
    if parsed.year_hint.is_some() && parsed.year_hint == g.canonical.year {
        bonus += 80.0;
    }
    if let Some(kh) = parsed.kind_hint {
        if g.canonical.primary_kind == kh {
            bonus += 120.0;
        } else if g.canonical.secondary_kinds.contains(&kh) {
            bonus += 80.0;
        }
    }
    if let Some(ref rh) = parsed.region_hint {
        if matches_region(&g.canonical.regions, rh) {
            bonus += 50.0;
        }
    }

    (base + bonus, exact_title)
}

fn channel_weight(meta: &CanonicalMeta, intent: QueryIntent, exact_title: bool) -> f64 {
    match intent {
        QueryIntent::Sports => match meta.content_class {
            ContentClass::Sports => 1100.0,
            ContentClass::Feature if meta.primary_kind == PrimaryKind::ShortDrama => 400.0,
            ContentClass::Feature => 700.0,
            ContentClass::Live => 800.0,
            ContentClass::Archive => 500.0,
            ContentClass::Unknown => 350.0,
            ContentClass::Recap => 150.0,
            ContentClass::Promo => 50.0,
        },
        QueryIntent::Recap => match meta.content_class {
            ContentClass::Recap => 1100.0,
            ContentClass::Feature if meta.primary_kind == PrimaryKind::ShortDrama => 500.0,
            ContentClass::Feature => 700.0,
            ContentClass::Archive => 500.0,
            ContentClass::Unknown => 350.0,
            ContentClass::Sports => 250.0,
            ContentClass::Promo => 100.0,
            ContentClass::Live => 400.0,
        },
        QueryIntent::Promo => match meta.content_class {
            ContentClass::Promo => 1100.0,
            ContentClass::Feature => 700.0,
            _ => 300.0,
        },
        QueryIntent::ShortDrama => match meta.content_class {
            ContentClass::Feature if meta.primary_kind == PrimaryKind::ShortDrama => 1100.0,
            ContentClass::Feature => 800.0,
            ContentClass::Archive => 500.0,
            ContentClass::Unknown => 400.0,
            ContentClass::Sports => 250.0,
            ContentClass::Recap => 150.0,
            ContentClass::Promo => 50.0,
            ContentClass::Live => 600.0,
        },
        QueryIntent::Default => match meta.content_class {
            ContentClass::Live => 850.0,
            ContentClass::Feature if meta.primary_kind == PrimaryKind::ShortDrama => {
                if exact_title {
                    900.0
                } else {
                    600.0
                }
            }
            ContentClass::Feature if meta.primary_kind == PrimaryKind::Other => 400.0,
            ContentClass::Feature => 1000.0,
            ContentClass::Archive => 500.0,
            ContentClass::Unknown => 400.0,
            ContentClass::Sports => 250.0,
            ContentClass::Recap => 150.0,
            ContentClass::Promo => 50.0,
        },
    }
}

fn quality_weight(g: &DraftGroup) -> f64 {
    let mut w = 0.0;
    if g.douban.is_some() {
        w += 70.0;
    }
    if let Some(r) = g.rating {
        if r >= 7.0 {
            w += (r - 6.0) * 20.0;
        }
    }
    let has_poster = g.members.iter().any(|m| !m.image.trim().is_empty());
    let all_episodes: Vec<&str> = g
        .members
        .iter()
        .flat_map(|m| m.lines.iter())
        .flat_map(|l| l.episodes.iter())
        .map(|ep| ep.name.as_str())
        .collect();
    let has_direct_lines = !all_episodes.is_empty();
    let only_trailers =
        has_direct_lines && all_episodes.iter().all(|name| is_trailer_episode(name));
    let is_archive = g.canonical.content_class == ContentClass::Archive;

    if (!has_direct_lines && !is_archive) || only_trailers {
        w -= 200.0;
    } else if has_poster {
        w += 40.0;
    } else {
        w += 20.0;
    }
    w
}

fn browse_recency_bonus(g: &DraftGroup) -> f64 {
    if let Some(y) = g.canonical.year {
        let now = crate::normalize::current_year();
        let age = now.saturating_sub(y);
        match age {
            0..=1 => 40.0,
            2..=3 => 25.0,
            4..=7 => 12.0,
            _ => 0.0,
        }
    } else {
        0.0
    }
}

pub fn aggregate_groups(
    items: &[(Source, Film)],
    query: &str,
    mode: SearchMode,
) -> Vec<CatalogGroup> {
    let mut dedup: HashMap<(String, String, String), (Film, CanonicalMeta)> = HashMap::new();
    for (src, film) in items {
        let k = (src.kind.clone(), src.url.clone(), film.key.clone());
        dedup.entry(k).or_insert_with(|| {
            let mut cloned = film.clone();
            let meta = cloned
                .canonical
                .clone()
                .unwrap_or_else(|| canonicalize_film(&cloned, &src.kind));
            cloned.canonical = Some(meta.clone());
            cloned.source = Some(src.clone());
            (cloned, meta)
        });
    }
    aggregate_prepared(dedup.into_values().collect(), query, mode)
}

fn aggregate_prepared(
    prepared: Vec<(Film, CanonicalMeta)>,
    query: &str,
    mode: SearchMode,
) -> Vec<CatalogGroup> {
    let mut items: Vec<(Film, CanonicalMeta, Option<String>)> = prepared
        .into_iter()
        .map(|(film, meta)| {
            let db = film.douban.as_deref().and_then(clean_douban_id);
            (film, meta, db)
        })
        .collect();
    items.sort_by_cached_key(|(fa, ma, db)| std::cmp::Reverse(rep_priority(fa, ma, db.as_deref())));

    let mut clusters: Vec<Vec<(Film, CanonicalMeta)>> = Vec::new();
    let mut cluster_dbs: Vec<Option<String>> = Vec::new();
    let mut by_douban: HashMap<(&'static str, String), Vec<usize>> = HashMap::new();
    let mut by_title: HashMap<(&'static str, String), Vec<usize>> = HashMap::new();
    let mut by_archive_key: HashMap<(Option<String>, String), Vec<usize>> = HashMap::new();

    for (film, meta, db) in items {
        let bucket = merge_bucket(&meta);
        let mut best: Option<usize> = None;
        let mut scan = |indices: &[usize]| {
            for &idx in indices {
                if best.is_some_and(|b| idx >= b) {
                    break;
                }
                let rep = &clusters[idx][0];
                if can_merge_with_rep(
                    &rep.0,
                    &rep.1,
                    cluster_dbs[idx].as_deref(),
                    &film,
                    &meta,
                    db.as_deref(),
                ) {
                    best = Some(idx);
                    break;
                }
            }
        };

        if bucket == "archive" {
            let key = (
                film.source.as_ref().map(|s| s.kind.clone()),
                film.key.clone(),
            );
            if let Some(indices) = by_archive_key.get(&key) {
                scan(indices);
            }
            if !meta.norm_title.is_empty() {
                if let Some(indices) = by_title.get(&(bucket, meta.norm_title.clone())) {
                    scan(indices);
                }
            }
        } else if bucket == "live" {
            if !meta.norm_title.is_empty() {
                if let Some(indices) = by_title.get(&(bucket, meta.norm_title.clone())) {
                    scan(indices);
                }
            }
        } else {
            if let Some(ref d) = db {
                if let Some(indices) = by_douban.get(&(bucket, d.clone())) {
                    scan(indices);
                }
            }
            if !meta.norm_title.is_empty() {
                if let Some(indices) = by_title.get(&(bucket, meta.norm_title.clone())) {
                    scan(indices);
                }
            }
        }

        if let Some(idx) = best {
            clusters[idx].push((film, meta));
        } else {
            let idx = clusters.len();
            if bucket == "archive" {
                let key = (
                    film.source.as_ref().map(|s| s.kind.clone()),
                    film.key.clone(),
                );
                by_archive_key.entry(key).or_default().push(idx);
            } else if bucket != "live" {
                if let Some(ref d) = db {
                    by_douban.entry((bucket, d.clone())).or_default().push(idx);
                }
            }
            if !meta.norm_title.is_empty() {
                by_title
                    .entry((bucket, meta.norm_title.clone()))
                    .or_default()
                    .push(idx);
            }
            cluster_dbs.push(db);
            clusters.push(vec![(film, meta)]);
        }
    }

    let mut drafts: Vec<DraftGroup> = clusters.into_iter().map(build_draft_group).collect();
    disambiguate_douban_ids(&mut drafts);
    let pop_ranks = popularity_lookup(&drafts);
    let parsed = parse_query(query);
    let is_search = mode == SearchMode::Search && !parsed.norm_primary.is_empty();
    let q_compact = if is_search {
        compact_norm(&parsed.primary_term)
    } else {
        String::new()
    };
    let extra_compact: Vec<String> = if is_search {
        parsed
            .extra_terms
            .iter()
            .map(|e| compact_norm(e))
            .filter(|e| !e.is_empty())
            .collect()
    } else {
        Vec::new()
    };

    let text_scores: Vec<(f64, bool)> = drafts
        .iter()
        .map(|g| {
            if is_search {
                group_text_score(g, &parsed, &q_compact, &extra_compact)
            } else {
                (0.0, false)
            }
        })
        .collect();

    let effective_intent = if is_search && parsed.intent == QueryIntent::Default {
        let best_feature_text = drafts
            .iter()
            .zip(&text_scores)
            .filter(|(g, _)| g.canonical.content_class == ContentClass::Feature)
            .map(|(_, (s, _))| *s)
            .fold(0.0_f64, f64::max);
        let best_sports_text = drafts
            .iter()
            .zip(&text_scores)
            .filter(|(g, _)| g.canonical.content_class == ContentClass::Sports)
            .map(|(_, (s, _))| *s)
            .fold(0.0_f64, f64::max);
        let best_recap_text = drafts
            .iter()
            .zip(&text_scores)
            .filter(|(g, _)| g.canonical.content_class == ContentClass::Recap)
            .map(|(_, (s, _))| *s)
            .fold(0.0_f64, f64::max);

        if best_sports_text >= 60.0 && best_feature_text < 60.0 {
            QueryIntent::Sports
        } else if best_recap_text >= 60.0 && best_feature_text < 60.0 {
            QueryIntent::Recap
        } else {
            QueryIntent::Default
        }
    } else {
        parsed.intent
    };

    let mut ranked: Vec<CatalogGroup> = drafts
        .into_iter()
        .zip(text_scores)
        .map(|(g, (w_text, exact_title))| {
            let w_channel = channel_weight(&g.canonical, effective_intent, exact_title);
            let w_consensus = 80.0 * (1.0 + g.independent_sources as f64).log2();
            let w_quality = quality_weight(&g);
            let w_pop = g
                .members
                .iter()
                .filter_map(|m| {
                    let hits = m.hits?;
                    let url = m.source.as_ref().map(|s| s.url.as_str()).unwrap_or("");
                    pop_ranks.get(url)?.get(&hits).copied()
                })
                .fold(0.0_f64, f64::max)
                * 30.0;
            let browse_extra = if is_search {
                0.0
            } else {
                browse_recency_bonus(&g)
            };
            let raw_score = w_channel + w_text + w_consensus + w_quality + w_pop + browse_extra;
            let score = (raw_score * 100.0).round() / 100.0;
            CatalogGroup {
                id: g.id,
                canonical: g.canonical,
                independent_sources: g.independent_sources,
                rating: g.rating,
                release_date: g.release_date,
                score,
                members: g.members,
            }
        })
        .collect();

    ranked.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| b.independent_sources.cmp(&a.independent_sources))
            .then_with(|| a.id.cmp(&b.id))
    });
    ranked
}

pub struct CatalogAggregator {
    query: String,
    mode: SearchMode,
    items: Vec<(Film, CanonicalMeta)>,
    seen: HashSet<(String, String, String)>,
}

impl CatalogAggregator {
    pub fn new(query: impl Into<String>, mode: SearchMode) -> Self {
        Self {
            query: query.into(),
            mode,
            items: Vec::new(),
            seen: HashSet::new(),
        }
    }

    pub fn ingest(&mut self, source: &Source, films: &[Film]) -> usize {
        let mut added = 0;
        for film in films {
            let key = (source.kind.clone(), source.url.clone(), film.key.clone());
            if self.seen.insert(key) {
                let mut f = film.clone();
                f.source = Some(source.clone());
                let meta = f.canonical.clone().unwrap_or_else(|| canonical_of(&f));
                f.canonical = Some(meta.clone());
                self.items.push((f, meta));
                added += 1;
            }
        }
        added
    }

    pub fn has_items(&self) -> bool {
        !self.items.is_empty()
    }

    pub fn snapshot(&self) -> Vec<CatalogGroup> {
        aggregate_prepared(self.items.clone(), &self.query, self.mode)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::taxonomy::{build_source_taxonomy, RawCategory};
    use kuritv_domain::{Episode, Line};

    fn src(name: &str, url: &str) -> Source {
        Source {
            name: name.into(),
            kind: "cms".into(),
            url: url.into(),
        }
    }

    fn line_ep(ep_name: &str, url: &str) -> Vec<Line> {
        vec![Line {
            name: "m3u8".into(),
            episodes: vec![Episode {
                name: ep_name.into(),
                url: url.into(),
            }],
        }]
    }

    fn make_film(key: &str, title: &str, genre: &str) -> Film {
        Film {
            key: key.into(),
            title: title.into(),
            genre: genre.into(),
            image: format!("https://img.example.test/upload/{key}_poster_unique.jpg"),
            lines: line_ep("正片", &format!("https://cdn.example.test/{key}.m3u8")),
            ..Default::default()
        }
    }

    #[test]
    fn adversarial_kungfu_search_and_sports_intent_boost() {
        let mut items = Vec::new();

        for (idx, (name, url, rating)) in [
            ("魔都资源", "https://mdzy.test/vod", 8.9),
            ("虎牙资源", "https://huya.test/vod", 8.8),
            ("速播资源", "https://subo.test/vod", 8.8),
            ("360资源", "https://zy360.test/vod", 8.9),
        ]
        .into_iter()
        .enumerate()
        {
            let mut f = make_film(&format!("kf_{idx}"), "功夫", "喜剧片");
            f.douban = Some("1291543".into());
            f.rating = Some(rating);
            f.year = "2004".into();
            f.director = Some("周星驰".into());
            f.cast = "周星驰,元秋,元华".into();
            f.area = "中国香港".into();
            f.tags = "喜剧,动作,犯罪".into();
            f.hits = Some(5000 + idx as u64 * 100);
            items.push((src(name, url), f));
        }

        let mut kf2026 = make_film("kf2026", "功夫2026", "动作片");
        kf2026.year = "2026".into();
        kf2026.area = "内地".into();
        items.push((src("源A", "https://a.test/vod"), kf2026));

        let mut kfwomen = make_film("kfwomen", "功夫女足", "喜剧片");
        kfwomen.year = "2025".into();
        kfwomen.area = "中国香港".into();
        items.push((src("源B", "https://b.test/vod"), kfwomen));

        let mut football = make_film("fb1", "11月7日25-26赛季中甲石家庄功夫", "体育赛事");
        football.year = "2025".into();
        items.push((src("源C", "https://c.test/vod"), football));

        let mut football_untyped = make_film("fb2", "11月7日25-26赛季中甲石家庄功夫", "其他");
        football_untyped.year = "2025".into();
        items.push((src("源D", "https://d.test/vod"), football_untyped));

        let mut short_drama = make_film("sd1", "这个神医会功夫", "反转爽剧");
        short_drama.year = "2025".into();
        short_drama.area = "中国大陆".into();
        short_drama.note = "全80集".into();
        items.push((src("源E", "https://e.test/vod"), short_drama));

        let mut recap = make_film("rc1", "三分钟看完功夫", "电影解说");
        recap.year = "2024".into();
        items.push((src("源F", "https://f.test/vod"), recap));

        let groups = aggregate_groups(&items, "功夫", SearchMode::Search);
        assert_eq!(groups[0].id, "douban:movie:1291543");
        assert_eq!(groups[0].canonical.norm_title, "功夫");
        assert_eq!(groups[0].canonical.year, Some(2004));
        assert_eq!(groups[0].independent_sources, 4);

        let sports_idx = groups
            .iter()
            .position(|g| g.canonical.content_class == ContentClass::Sports)
            .expect("sports group must exist");
        let recap_idx = groups
            .iter()
            .position(|g| g.canonical.content_class == ContentClass::Recap)
            .expect("recap group must exist");
        let short_idx = groups
            .iter()
            .position(|g| g.canonical.primary_kind == PrimaryKind::ShortDrama)
            .expect("short drama group must exist");

        assert!(0 < short_idx);
        assert!(short_idx < sports_idx);
        assert!(short_idx < recap_idx);
        assert_eq!(
            groups[sports_idx].canonical.content_class,
            ContentClass::Sports
        );
        assert_eq!(
            groups[recap_idx].canonical.content_class,
            ContentClass::Recap
        );
        assert_eq!(groups[sports_idx].members.len(), 2);

        let sports_search = aggregate_groups(&items, "石家庄功夫", SearchMode::Search);
        assert_eq!(
            sports_search[0].canonical.content_class,
            ContentClass::Sports,
            "direct query for 石家庄功夫 should lift sports to #1"
        );
        assert!(sports_search[0].canonical.norm_title.contains("石家庄功夫"));
    }

    #[test]
    fn compound_query_parser_and_numeric_title_protection() {
        let q1 = parse_query("功夫 周星驰");
        assert_eq!(q1.primary_term, "功夫");
        assert_eq!(q1.extra_terms, vec!["周星驰"]);
        assert_eq!(q1.year_hint, None);

        let q2 = parse_query("功夫 2004");
        assert_eq!(q2.primary_term, "功夫");
        assert_eq!(q2.year_hint, Some(2004));
        assert!(q2.extra_terms.is_empty());

        let q3 = parse_query("功夫 电影");
        assert_eq!(q3.primary_term, "功夫");
        assert_eq!(q3.kind_hint, Some(PrimaryKind::Movie));
        assert!(q3.extra_terms.is_empty());

        let q4 = parse_query("2012");
        assert_eq!(q4.primary_term, "2012");
        assert_eq!(q4.year_hint, None);

        let q5 = parse_query("1984");
        assert_eq!(q5.primary_term, "1984");
        assert_eq!(q5.year_hint, None);

        let q6 = parse_query("2012 电影");
        assert_eq!(q6.primary_term, "2012");
        assert_eq!(q6.year_hint, None);
        assert_eq!(q6.kind_hint, Some(PrimaryKind::Movie));

        let mut film = make_film("1", "功夫", "喜剧片");
        film.year = "2004".into();
        film.director = Some("周星驰".into());
        film.canonical = Some(canonicalize_film(&film, "cms"));
        assert!(crate::query::matches_parsed_query(&film, &q1));
        assert!(crate::query::matches_parsed_query(&film, &q2));
        assert!(crate::query::matches_parsed_query(&film, &q3));

        let mut wrong_dir = make_film("2", "功夫", "喜剧片");
        wrong_dir.year = "2026".into();
        wrong_dir.director = Some("其他导演".into());
        wrong_dir.canonical = Some(canonicalize_film(&wrong_dir, "cms"));
        assert!(!crate::query::matches_parsed_query(&wrong_dir, &q1));
        assert!(!crate::query::matches_parsed_query(&wrong_dir, &q2));
    }

    #[test]
    fn compound_query_matches_countries_in_western_tv_without_broadening_us_tv() {
        let western = parse_query("绝命毒师 欧美剧");
        let us = parse_query("绝命毒师 美剧");
        for (genre, area, matches_western, matches_us) in [
            ("欧美剧", "美国", true, true),
            ("英剧", "英国", true, false),
            ("电视剧", "法国/加拿大", true, false),
            ("欧美剧", "", true, false),
            ("欧美剧", "韩国", false, false),
            ("剧情片", "美国", false, false),
        ] {
            let mut film = make_film("1", "绝命毒师", genre);
            film.area = area.into();
            film.canonical = Some(canonicalize_film(&film, "cms"));
            for (query, expected) in [(&western, matches_western), (&us, matches_us)] {
                assert_eq!(
                    crate::query::matches_parsed_query(&film, query),
                    expected,
                    "{} / {genre} / {area}",
                    query.raw
                );
            }
        }
    }

    #[test]
    fn compound_query_matches_season_numbers_separately_from_parts() {
        let query = parse_query("Game of Thrones Season 2");
        assert_eq!(query.primary_term, "Game of Thrones");
        assert_eq!(query.part_key.as_deref(), Some("s2"));
        for (suffix, expected) in [
            ("Season 2", true),
            ("S02", true),
            ("Season 1", false),
            ("Part 2", false),
        ] {
            let mut film = make_film("1", &format!("Game of Thrones {suffix}"), "欧美剧");
            film.canonical = Some(canonicalize_film(&film, "cms"));
            assert_eq!(
                crate::query::matches_parsed_query(&film, &query),
                expected,
                "{suffix}"
            );
        }
        let chinese = parse_query("权力的游戏 season 2 欧美剧");
        assert_eq!(chinese.part_key, query.part_key);
        assert!(chinese.extra_terms.is_empty());
        assert_eq!(parse_query("功夫 2").part_key.as_deref(), Some("p2"));
    }

    #[test]
    fn incompatible_groups_with_one_douban_id_receive_distinct_stable_ids() {
        let mut items = Vec::new();
        for (key, title, genre, year) in [
            ("1", "功夫", "喜剧片", "2004"),
            ("2", "功夫", "喜剧片", "2014"),
            ("3", "少林足球", "喜剧片", "2004"),
            ("4", "功夫", "国产剧", "2004"),
        ] {
            let mut film = make_film(key, title, genre);
            film.douban = Some("1291543".into());
            film.year = year.into();
            items.push((src("源", "https://a.test/vod"), film));
        }
        let ids = |items: &[(Source, Film)]| {
            aggregate_groups(items, "", SearchMode::Search)
                .into_iter()
                .map(|g| g.id)
                .collect::<HashSet<_>>()
        };
        let expected = HashSet::from([
            "douban:movie:1291543:2004:功夫".to_owned(),
            "douban:movie:1291543:2014:功夫".to_owned(),
            "douban:movie:1291543:2004:少林足球".to_owned(),
            "douban:tv:1291543".to_owned(),
        ]);
        assert_eq!(ids(&items), expected);
        items.reverse();
        assert_eq!(ids(&items), expected);
        assert_ne!(ids(&items[..1]), ids(&items[3..]));
    }

    #[test]
    fn guardrailed_er_and_anti_pollution_fusion() {
        assert_eq!(clean_douban_id("1"), None);
        assert_eq!(clean_douban_id("42"), None);
        assert_eq!(clean_douban_id("1234567"), None);
        assert_eq!(clean_douban_id("12345678"), None);
        assert_eq!(clean_douban_id("1111111"), None);
        assert_eq!(clean_douban_id("1291543"), Some("1291543".into()));

        let mut movie = make_film("m1", "功夫", "喜剧片");
        movie.douban = Some("1291543".into());
        movie.year = "2004".into();
        let mut recap = make_film("r1", "三分钟看完功夫", "电影解说");
        recap.douban = Some("1291543".into());
        recap.year = "2004".into();
        let cross_bucket = aggregate_groups(
            &[
                (src("s1", "https://s1.test/vod"), movie),
                (src("s2", "https://s2.test/vod"), recap),
            ],
            "功夫",
            SearchMode::Search,
        );
        assert_eq!(cross_bucket.len(), 2);

        let mut s1 = make_film("q1", "庆余年 第一季", "国产剧");
        s1.douban = Some("25853071".into());
        s1.year = "2019".into();
        let mut s2 = make_film("q2", "庆余年 第二季", "国产剧");
        s2.douban = Some("25853071".into());
        s2.year = "2024".into();
        let season_split = aggregate_groups(
            &[
                (src("a", "https://a.test/vod"), s1),
                (src("b", "https://b.test/vod"), s2),
            ],
            "庆余年",
            SearchMode::Search,
        );
        assert_eq!(season_split.len(), 2);

        let mut y2004 = make_film("k1", "功夫", "喜剧片");
        y2004.year = "2004".into();
        y2004.director = Some("周星驰".into());
        y2004.area = "中国香港".into();
        let mut y2005 = make_film("k2", "功夫", "喜剧片");
        y2005.year = "2005".into();
        y2005.director = Some("周星驰".into());
        y2005.area = "中国香港".into();
        let merged_cross_year = aggregate_groups(
            &[
                (src("a", "https://a.test/vod"), y2004),
                (src("b", "https://b.test/vod"), y2005),
            ],
            "功夫",
            SearchMode::Search,
        );
        assert_eq!(merged_cross_year.len(), 1);
        assert_eq!(merged_cross_year[0].members.len(), 2);

        let shared_summary =
            "二十世纪四十年代的中国广东，有一名无可药救的小混混阿星一心想要加入斧头帮";
        let shared_poster_path = "/upload/vod/20240501-1/mirrorhash98765.jpg";

        let mut clean1 = make_film("c1", "功夫", "喜剧片");
        clean1.douban = Some("1291543".into());
        clean1.year = "2004".into();
        clean1.rating = Some(8.8);
        clean1.tags = "喜剧,动作,犯罪".into();
        clean1.area = "中国香港".into();
        clean1.summary = "独立站一的完整简介内容讲述阿星成长的故事与武林高手对决".into();

        let mut clean2 = make_film("c2", "功夫", "喜剧片");
        clean2.douban = Some("1291543".into());
        clean2.year = "2004".into();
        clean2.rating = Some(8.9);
        clean2.tags = "喜剧,动作".into();
        clean2.area = "中国香港".into();
        clean2.summary = "独立站二的另一段完全不同开头的电影介绍文字用来测试独立来源".into();

        let mut sybil_items = vec![
            (src("独立源1", "https://ind1.test/vod"), clean1),
            (src("独立源2", "https://ind2.test/vod"), clean2),
        ];

        for i in 0..4 {
            let mut dirty = make_film(&format!("m{i}"), "功夫", "喜剧片");
            dirty.douban = Some("1291543".into());
            dirty.year = "2004".into();
            dirty.rating = Some(9.9);
            dirty.tags = "喜剧,垃圾广告标签,伪造标签".into();
            dirty.area = "中国香港,火星".into();
            dirty.image = format!("https://cdn{i}.mirror.test{shared_poster_path}");
            dirty.summary = shared_summary.into();
            sybil_items.push((
                src(&format!("镜像{i}"), &format!("https://mirror{i}.test/vod")),
                dirty,
            ));
        }

        let fused = aggregate_groups(&sybil_items, "功夫", SearchMode::Search);
        assert_eq!(fused.len(), 1);
        assert_eq!(
            fused[0].independent_sources, 3,
            "4 mirrors sharing poster/summary fingerprint must fold into 1 independent source"
        );
        assert_eq!(
            fused[0].rating,
            Some(8.9),
            "median across 3 independent clusters [8.8, 8.9, 9.9] must reject single dirty 9.9"
        );
        assert!(fused[0].canonical.genres.contains(&"喜剧".to_owned()));
        assert!(fused[0].canonical.genres.contains(&"动作".to_owned()));
        assert!(
            !fused[0]
                .canonical
                .genres
                .contains(&"垃圾广告标签".to_owned()),
            "Quorum (K=3 -> >=2) must block 1-cluster dirty tag"
        );
        assert!(!fused[0].canonical.genres.contains(&"伪造标签".to_owned()));
    }

    #[test]
    fn anti_false_positive_ontology_checks() {
        let mut shaolin = make_film("sl", "少林足球", "喜剧片");
        shaolin.tags = "喜剧,动作,运动".into();
        shaolin.year = "2001".into();
        let shaolin_meta = canonicalize_film(&shaolin, "cms");
        assert_eq!(shaolin_meta.content_class, ContentClass::Feature);
        assert_eq!(shaolin_meta.primary_kind, PrimaryKind::Movie);

        let mut slamdunk = make_film("sd", "灌篮高手", "日韩动漫");
        slamdunk.tags = "热血,运动,校园".into();
        slamdunk.year = "1993".into();
        let slamdunk_meta = canonicalize_film(&slamdunk, "cms");
        assert_eq!(slamdunk_meta.content_class, ContentClass::Feature);
        assert_eq!(slamdunk_meta.primary_kind, PrimaryKind::Anime);

        let mut prophecy = make_film("pr", "预告犯", "悬疑片");
        prophecy.tags = "悬疑,犯罪,剧情".into();
        prophecy.year = "2015".into();
        prophecy.note = "HD".into();
        let prophecy_meta = canonicalize_film(&prophecy, "cms");
        assert_eq!(prophecy_meta.content_class, ContentClass::Feature);
        assert_eq!(prophecy_meta.primary_kind, PrimaryKind::Movie);

        let mut panda = make_film("kp", "功夫熊猫", "动画电影");
        panda.tags = "喜剧,动作,动画,冒险".into();
        panda.year = "2008".into();
        let panda_meta = canonicalize_film(&panda, "cms");
        assert_eq!(panda_meta.content_class, ContentClass::Feature);
        assert_eq!(panda_meta.primary_kind, PrimaryKind::Movie);
        assert_eq!(panda_meta.secondary_kinds, vec![PrimaryKind::Anime]);

        let mut panda_alt = make_film("kp2", "功夫熊猫", "喜剧片");
        panda_alt.tags = "喜剧,动画,冒险".into();
        let panda_alt_meta = canonicalize_film(&panda_alt, "cms");
        assert_eq!(panda_alt_meta.primary_kind, PrimaryKind::Movie);
        assert_eq!(panda_alt_meta.secondary_kinds, vec![PrimaryKind::Anime]);
    }

    #[test]
    fn taxonomy_handles_dangling_pid_and_parent_child_compliance_blocking() {
        let raw = vec![
            RawCategory {
                type_id: 1,
                type_pid: 0,
                type_name: "电影片".into(),
            },
            RawCategory {
                type_id: 6,
                type_pid: 1,
                type_name: "动作片".into(),
            },
            RawCategory {
                type_id: 7,
                type_pid: 1,
                type_name: "喜剧片".into(),
            },
            RawCategory {
                type_id: 2,
                type_pid: 0,
                type_name: "连续剧".into(),
            },
            RawCategory {
                type_id: 13,
                type_pid: 2,
                type_name: "国产剧".into(),
            },
            RawCategory {
                type_id: 40,
                type_pid: 0,
                type_name: "倫理片".into(),
            },
            RawCategory {
                type_id: 41,
                type_pid: 40,
                type_name: "日韩动作片".into(),
            },
            RawCategory {
                type_id: 42,
                type_pid: 41,
                type_name: "喜剧片".into(),
            },
            RawCategory {
                type_id: 99,
                type_pid: 999,
                type_name: "悬疑片".into(),
            },
        ];

        let tax = build_source_taxonomy("https://site.test/vod", 1_700_000_000, &raw);
        assert_eq!(tax.parents.get("电影"), Some(&1));
        assert_eq!(tax.parents.get("电视剧"), Some(&2));
        assert_eq!(tax.categories.get("动作"), Some(&vec![6]));
        assert_eq!(tax.categories.get("喜剧"), Some(&vec![7]));
        assert_eq!(tax.categories.get("国产剧"), Some(&vec![13]));
        assert_eq!(tax.categories.get("悬疑"), Some(&vec![99]));
        assert_eq!(tax.children_by_parent.get("1"), Some(&vec![6, 7]));

        assert!(!tax.parents.values().any(|&id| (40..=42).contains(&id)));
        assert!(!tax
            .categories
            .values()
            .flatten()
            .any(|&id| (40..=42).contains(&id)));
        assert!(!tax.children_by_parent.contains_key("40"));
        assert!(!tax.children_by_parent.contains_key("41"));
        assert!(!tax
            .children_by_parent
            .values()
            .flatten()
            .any(|&id| (40..=42).contains(&id)));

        let cyclic = vec![
            RawCategory {
                type_id: 10,
                type_pid: 11,
                type_name: "动作片".into(),
            },
            RawCategory {
                type_id: 11,
                type_pid: 10,
                type_name: "喜剧片".into(),
            },
        ];
        let cyclic_tax = build_source_taxonomy("https://cycle.test/vod", 1_700_000_000, &cyclic);
        assert_eq!(cyclic_tax.categories.get("动作"), Some(&vec![10]));
        assert_eq!(cyclic_tax.categories.get("喜剧"), Some(&vec![11]));
    }

    #[test]
    fn uncredited_sources_cannot_bridge_conflicting_short_dramas() {
        let mut films = Vec::new();
        for (key, cast) in [("a", ""), ("b", "演员甲"), ("c", "演员乙")] {
            let mut film = make_film(key, "闪婚后", "反转爽剧");
            film.year = "2025".into();
            film.cast = cast.into();
            films.push((src(key, &format!("https://{key}.test/vod")), film));
        }
        for with_ids in [false, true] {
            if with_ids {
                films[1].1.douban = Some("30294581".into());
                films[2].1.douban = Some("36166112".into());
                films[2].1.cast = films[1].1.cast.clone();
            }
            let groups = aggregate_groups(&films, "闪婚后", SearchMode::Search);
            assert_eq!(groups.len(), 2);
            assert_ne!(groups[0].id, groups[1].id);
            for group in groups {
                assert_eq!(
                    group.members.iter().filter(|f| !f.cast.is_empty()).count(),
                    1
                );
            }
        }
    }

    #[test]
    fn short_drama_l2_guards_and_star_er_boundaries() {
        let mut collection_sd = make_film("csd", "这个神医会功夫", "其他");
        collection_sd.area = "内地".into();
        collection_sd.note = "全集".into();
        collection_sd.tags = "爽剧,逆袭".into();
        collection_sd.lines = line_ep("全集", "https://cdn.test/csd.m3u8");
        let meta_csd = canonicalize_film(&collection_sd, "cms");
        assert_eq!(meta_csd.primary_kind, PrimaryKind::ShortDrama);

        let mut normal_tv = make_film("tv1", "狂飙", "国产剧");
        normal_tv.area = "中国大陆".into();
        normal_tv.douban = Some("35465232".into());
        normal_tv.rating = Some(8.5);
        normal_tv.duration = Some(2700);
        normal_tv.note = "全39集".into();
        normal_tv.cast = "张译,张颂文".into();
        let meta_tv = canonicalize_film(&normal_tv, "cms");
        assert_eq!(meta_tv.primary_kind, PrimaryKind::Tv);

        let mut ai_comic = make_film("ai1", "重生之龙王归来(动态漫)", "短剧");
        ai_comic.area = "内地".into();
        ai_comic.note = "全60集".into();
        let meta_ai = canonicalize_film(&ai_comic, "cms");
        assert_eq!(meta_ai.primary_kind, PrimaryKind::Anime);

        let mut sd_a = make_film("sda", "闪婚后", "反转爽剧");
        sd_a.year = "2025".into();
        sd_a.cast = "演员甲,演员乙".into();
        let mut sd_b = make_film("sdb", "闪婚后", "反转爽剧");
        sd_b.year = "2025".into();
        sd_b.cast = "演员丙,演员丁".into();
        let mut items = [
            (src("s1", "https://s1.test/vod"), sd_a),
            (src("s2", "https://s2.test/vod"), sd_b),
        ];
        let sd_groups = aggregate_groups(&items, "闪婚后", SearchMode::Search);
        assert_eq!(sd_groups.len(), 2);
        assert_ne!(sd_groups[0].id, sd_groups[1].id);
        let first = aggregate_groups(&items[..1], "闪婚后", SearchMode::Search);
        let second = aggregate_groups(&items[1..], "闪婚后", SearchMode::Search);
        assert_ne!(first[0].id, second[0].id);
        items[1].1.cast = "演员乙、演员甲".into();
        let reordered = aggregate_groups(&items[1..], "闪婚后", SearchMode::Search);
        assert_eq!(first[0].id, reordered[0].id);

        let mut y2020 = make_film("t1", "时空旅人", "剧情片");
        y2020.year = "2020".into();
        y2020.area = "内地".into();
        y2020.douban = Some("20201234".into());
        let mut y2021 = make_film("t2", "时空旅人", "剧情片");
        y2021.year = "2021".into();
        y2021.area = "内地".into();
        let mut y2022 = make_film("t3", "时空旅人", "剧情片");
        y2022.year = "2022".into();
        y2022.area = "内地".into();
        let star = aggregate_groups(
            &[
                (src("a", "https://a.test/vod"), y2020),
                (src("b", "https://b.test/vod"), y2021),
                (src("c", "https://c.test/vod"), y2022),
            ],
            "时空旅人",
            SearchMode::Search,
        );
        assert_eq!(
            star.len(),
            2,
            "2022 must not transitively merge into 2020 representative via 2021"
        );
    }

    #[test]
    fn normalization_handles_traditional_chinese_part_keys_and_durations() {
        use crate::normalize::{normalize_title_and_part, parse_duration_seconds};

        assert_eq!(
            normalize_title_and_part("復仇者聯盟 (2012) HD中字", false),
            ("复仇者联盟".into(), None)
        );
        assert_eq!(
            normalize_title_and_part("慶餘年 第二季 [4K修复版]", false),
            ("庆余年".into(), Some("s2".into()))
        );
        assert_eq!(
            normalize_title_and_part("鬼灭之刃 剧场版", false),
            ("鬼灭之刃".into(), Some("movie".into()))
        );
        assert_eq!(
            normalize_title_and_part("功夫2026", false),
            ("功夫2026".into(), None)
        );
        assert_eq!(parse_duration_seconds("95"), Some(5700));
        assert_eq!(parse_duration_seconds("1小时35分"), Some(5700));
        assert_eq!(parse_duration_seconds("01:35:20"), Some(5720));
        assert_eq!(parse_duration_seconds("45:30"), Some(2730));
        assert_eq!(parse_duration_seconds("0"), None);
    }

    #[test]
    fn reversal_short_drama_alias_and_collection_variants_are_recognized() {
        let tax = build_source_taxonomy(
            "https://xigua.test/vod",
            1_700_000_000,
            &[
                RawCategory {
                    type_id: 36,
                    type_pid: 0,
                    type_name: "短剧".into(),
                },
                RawCategory {
                    type_id: 42,
                    type_pid: 36,
                    type_name: "反转爽文".into(),
                },
                RawCategory {
                    type_id: 62,
                    type_pid: 0,
                    type_name: "反转爽文".into(),
                },
                RawCategory {
                    type_id: 58,
                    type_pid: 0,
                    type_name: "短剧大全".into(),
                },
            ],
        );
        assert_eq!(tax.categories.get("反转爽剧"), Some(&vec![42, 62]));
        assert_eq!(tax.categories.get("短剧"), Some(&vec![36, 58]));

        let mut wujin = make_film("wj1", "玩脱了，随手一撩竟是顶级大佬", "反转爽剧");
        wujin.year = "2026".into();
        wujin.area = "中国大陆".into();
        wujin.cast = "左铭＆周嘉怡".into();
        let mut juliang = make_film("jl1", "玩脱了，随手一撩竟是顶级大佬", "反转爽剧");
        juliang.year = "2026".into();
        juliang.area = "中国大陆".into();
        juliang.cast = "左铭 / 周嘉怡".into();
        let merged = aggregate_groups(
            &[
                (src("无尽", "https://wj.test/vod"), wujin),
                (src("巨量", "https://jl.test/vod"), juliang),
            ],
            "玩脱了，随手一撩竟是顶级大佬",
            SearchMode::Search,
        );
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].members.len(), 2);

        let mut film = make_film("fsw", "我的老公是少帅", "反转爽文");
        film.area = "大陆".into();
        film.note = "更新全集".into();
        let meta = canonicalize_film(&film, "cms");
        assert_eq!(meta.primary_kind, PrimaryKind::ShortDrama);
        assert!(meta.genres.iter().any(|g| g == "反转爽剧"));
        assert_eq!(meta.status, Some(ReleaseStatus::Completed));

        let mut compiled = make_film("hc", "这个神医会功夫", "其他");
        compiled.area = "内地".into();
        compiled.note = "全84集（合全集）".into();
        compiled.tags = "爽剧".into();
        compiled.lines = line_ep("这个神医会功夫-合成版", "https://cdn.test/hc.m3u8");
        let meta_compiled = canonicalize_film(&compiled, "cms");
        assert_eq!(meta_compiled.primary_kind, PrimaryKind::ShortDrama);
        assert_eq!(meta_compiled.status, Some(ReleaseStatus::Completed));
    }
}
