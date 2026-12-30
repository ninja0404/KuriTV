pub mod aggregate;
pub mod normalize;
pub mod ontology;
pub mod query;
pub mod taxonomy;

pub use aggregate::{aggregate_groups, merge_bucket, CatalogAggregator};
pub use normalize::{
    clean_douban_id, is_blocked_category, is_blocked_film, normalize_title_and_part,
    parse_duration_seconds, to_simplified,
};
pub use ontology::canonicalize_film;
pub use query::{matches_parsed_query, parse_query, ParsedQuery, QueryIntent};
pub use taxonomy::{build_source_taxonomy, RawCategory};
