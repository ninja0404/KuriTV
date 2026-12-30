use kuritv_domain::{ChartEntry, ChartKind, Film, Query, SourceTaxonomy};
use moka::{future::Cache, Expiry};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

const MAX_CHART_CACHE_ENTRIES: u64 = 16;
const MAX_SEARCH_CACHE_ENTRIES: u64 = 1024;
const MAX_TAXONOMY_CACHE_ENTRIES: u64 = 256;
const CHART_TTL: Duration = Duration::from_secs(15 * 60);
const TAXONOMY_TTL: Duration = Duration::from_secs(12 * 60 * 60);
const M3U_SEARCH_TTL: Duration = Duration::from_secs(10 * 60);
const DEFAULT_SEARCH_TTL: Duration = Duration::from_secs(90);
const M3U_SEARCH_LIMIT: usize = 400;
const DEFAULT_SEARCH_LIMIT: usize = 100;

struct TimedRows<T> {
    rows: Arc<Vec<T>>,
    ttl: Duration,
}

impl<T> Clone for TimedRows<T> {
    fn clone(&self) -> Self {
        Self {
            rows: Arc::clone(&self.rows),
            ttl: self.ttl,
        }
    }
}

#[derive(Clone, Copy)]
struct DynamicExpiry;

impl<K, T> Expiry<K, TimedRows<T>> for DynamicExpiry {
    fn expire_after_create(
        &self,
        _key: &K,
        value: &TimedRows<T>,
        _created_at: Instant,
    ) -> Option<Duration> {
        Some(value.ttl)
    }

    fn expire_after_update(
        &self,
        _key: &K,
        value: &TimedRows<T>,
        _updated_at: Instant,
        _duration_until_expiry: Option<Duration>,
    ) -> Option<Duration> {
        Some(value.ttl)
    }
}

fn search_policy(query: &Query) -> (usize, Duration) {
    if query.kind == "m3u" {
        (M3U_SEARCH_LIMIT, M3U_SEARCH_TTL)
    } else {
        (DEFAULT_SEARCH_LIMIT, DEFAULT_SEARCH_TTL)
    }
}

fn normalize_query_key(mut query: Query) -> Query {
    if let Some(ref mut ids) = query.allowed_categories {
        ids.sort_unstable();
        ids.dedup();
        if ids.is_empty() {
            query.allowed_categories = None;
        }
    }
    query
}

fn build_cache<K, T>(capacity: u64) -> Cache<K, TimedRows<T>>
where
    K: Eq + std::hash::Hash + Send + Sync + 'static,
    T: Send + Sync + 'static,
{
    Cache::builder()
        .max_capacity(capacity)
        .expire_after(DynamicExpiry)
        .build()
}

pub(super) struct ResponseCache {
    charts: Cache<ChartKind, TimedRows<ChartEntry>>,
    searches: Cache<Query, TimedRows<Film>>,
    taxonomies: Cache<String, Arc<SourceTaxonomy>>,
}

impl Default for ResponseCache {
    fn default() -> Self {
        Self {
            charts: build_cache(MAX_CHART_CACHE_ENTRIES),
            searches: build_cache(MAX_SEARCH_CACHE_ENTRIES),
            taxonomies: Cache::builder()
                .max_capacity(MAX_TAXONOMY_CACHE_ENTRIES)
                .time_to_live(TAXONOMY_TTL)
                .build(),
        }
    }
}

impl ResponseCache {
    pub(super) fn clear(&self) {
        self.charts.invalidate_all();
        self.searches.invalidate_all();
        self.taxonomies.invalidate_all();
    }

    pub(super) async fn get_chart(&self, kind: ChartKind) -> Option<Arc<Vec<ChartEntry>>> {
        self.charts.get(&kind).await.map(|entry| entry.rows)
    }

    pub(super) async fn put_chart(&self, kind: ChartKind, rows: Arc<Vec<ChartEntry>>) {
        if rows.is_empty() {
            return;
        }
        self.charts
            .insert(
                kind,
                TimedRows {
                    rows,
                    ttl: CHART_TTL,
                },
            )
            .await;
    }

    pub(super) async fn get_search(&self, query: &Query) -> Option<Arc<Vec<Film>>> {
        let key = normalize_query_key(query.clone());
        self.searches.get(&key).await.map(|entry| entry.rows)
    }

    pub(super) async fn put_search(&self, query: Query, films: Arc<Vec<Film>>) {
        let key = normalize_query_key(query);
        let (limit, ttl) = search_policy(&key);
        if films.is_empty() || films.len() >= limit {
            return;
        }
        self.searches
            .insert(key, TimedRows { rows: films, ttl })
            .await;
    }

    pub(super) async fn get_taxonomy(&self, url: &str) -> Option<Arc<SourceTaxonomy>> {
        self.taxonomies.get(url).await
    }

    pub(super) async fn put_taxonomy(&self, url: String, taxonomy: Arc<SourceTaxonomy>) {
        self.taxonomies.insert(url, taxonomy).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn sample_query(kind: &str, page: u32) -> Query {
        Query {
            kind: kind.into(),
            url: "https://example.test/api".into(),
            query: String::new(),
            page,
            category: None,
            allowed_categories: None,
            key: None,
        }
    }

    #[test]
    fn dynamic_expiry_preserves_chart_m3u_and_default_ttls() {
        let now = Instant::now();
        let chart_entry = TimedRows {
            rows: Arc::new(vec![ChartEntry {
                id: "1".into(),
                title: "Test".into(),
                rate: 8.5,
            }]),
            ttl: CHART_TTL,
        };
        assert_eq!(
            DynamicExpiry.expire_after_create(&ChartKind::Tv, &chart_entry, now),
            Some(Duration::from_secs(15 * 60))
        );

        let (m3u_limit, m3u_ttl) = search_policy(&sample_query("m3u", 1));
        assert_eq!(m3u_limit, 400);
        assert_eq!(m3u_ttl, Duration::from_secs(10 * 60));

        let (cms_limit, cms_ttl) = search_policy(&sample_query("cms", 1));
        assert_eq!(cms_limit, 100);
        assert_eq!(cms_ttl, Duration::from_secs(90));

        let m3u_entry = TimedRows {
            rows: Arc::new(vec![Film::default()]),
            ttl: m3u_ttl,
        };
        assert_eq!(
            DynamicExpiry.expire_after_update(
                &sample_query("m3u", 1),
                &m3u_entry,
                now,
                Some(Duration::from_secs(5))
            ),
            Some(Duration::from_secs(10 * 60))
        );
    }

    #[tokio::test]
    async fn excludes_empty_oversized_and_expired_rows_and_bounds_capacity() {
        let cache = ResponseCache::default();
        cache.put_chart(ChartKind::Tv, Arc::new(Vec::new())).await;
        assert_eq!(cache.get_chart(ChartKind::Tv).await, None);

        let cms_query = sample_query("cms", 1);
        cache
            .put_search(cms_query.clone(), Arc::new(Vec::new()))
            .await;
        assert_eq!(cache.get_search(&cms_query).await, None);

        let oversized_cms = Arc::new(vec![Film::default(); DEFAULT_SEARCH_LIMIT]);
        cache.put_search(cms_query.clone(), oversized_cms).await;
        assert_eq!(cache.get_search(&cms_query).await, None);

        let m3u_query = sample_query("m3u", 1);
        let under_m3u_limit = Arc::new(vec![Film::default(); DEFAULT_SEARCH_LIMIT]);
        cache.put_search(m3u_query.clone(), under_m3u_limit).await;
        assert_eq!(
            cache.get_search(&m3u_query).await.map(|v| v.len()),
            Some(DEFAULT_SEARCH_LIMIT)
        );

        let oversized_m3u = Arc::new(vec![Film::default(); M3U_SEARCH_LIMIT]);
        let m3u_over_query = sample_query("m3u", 2);
        cache
            .put_search(m3u_over_query.clone(), oversized_m3u)
            .await;
        assert_eq!(cache.get_search(&m3u_over_query).await, None);

        let tax = Arc::new(SourceTaxonomy {
            url: "https://site.test/vod".into(),
            probed_at: 1_700_000_000,
            categories: BTreeMap::new(),
            parents: BTreeMap::new(),
            children_by_parent: BTreeMap::new(),
        });
        cache.put_taxonomy(tax.url.clone(), Arc::clone(&tax)).await;
        assert_eq!(cache.get_taxonomy(&tax.url).await.as_deref(), Some(&*tax));

        let bounded: Cache<usize, TimedRows<usize>> = build_cache(MAX_SEARCH_CACHE_ENTRIES);
        bounded
            .insert(
                0,
                TimedRows {
                    rows: Arc::new(vec![1]),
                    ttl: Duration::ZERO,
                },
            )
            .await;
        assert!(bounded.get(&0).await.is_none());

        for i in 1..=(MAX_SEARCH_CACHE_ENTRIES as usize + 16) {
            bounded
                .insert(
                    i,
                    TimedRows {
                        rows: Arc::new(vec![i]),
                        ttl: Duration::from_secs(60),
                    },
                )
                .await;
        }
        bounded.run_pending_tasks().await;
        assert!(bounded.entry_count() <= MAX_SEARCH_CACHE_ENTRIES);
    }
}
