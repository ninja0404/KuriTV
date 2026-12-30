use crate::normalize::{
    clean_douban_id, compute_fingerprint, contains_ascii_word, normalize_genres, normalize_regions,
    normalize_status, normalize_title_and_part, normalize_year, split_people, to_simplified,
};
use kuritv_domain::{CanonicalMeta, Confidence, ContentClass, Film, Line, PrimaryKind};

fn has_date_in_title(s: &str) -> bool {
    let chars: Vec<char> = s.chars().collect();
    for i in 0..chars.len() {
        if chars[i] == '月' && i > 0 && chars[i - 1].is_ascii_digit() {
            let mut j = i + 1;
            let mut digits = 0;
            while j < chars.len() && chars[j].is_ascii_digit() && digits < 2 {
                j += 1;
                digits += 1;
            }
            if digits > 0 && j < chars.len() && matches!(chars[j], '日' | '号') {
                return true;
            }
        }
    }
    let bytes = s.as_bytes();
    if bytes.len() >= 8 {
        for i in 0..=bytes.len() - 8 {
            if bytes[i..i + 4].iter().all(u8::is_ascii_digit)
                && matches!(bytes[i + 4], b'-' | b'.' | b'/')
                && bytes[i + 5].is_ascii_digit()
            {
                return true;
            }
        }
    }
    false
}

fn has_season_or_round(s: &str) -> bool {
    if [
        "赛季",
        "常规赛",
        "季后赛",
        "总决赛",
        "小组赛",
        "淘汰赛",
        "半决赛",
        "1/4决赛",
        "1/8决赛",
        "预选赛",
        "热身赛",
        "友谊赛",
        "附加赛",
        "排位赛",
        "资格赛",
        "联赛第",
    ]
    .iter()
    .any(|k| s.contains(k))
    {
        return true;
    }
    let chars: Vec<char> = s.chars().collect();
    for i in 0..chars.len() {
        if chars[i] == '第' {
            let mut j = i + 1;
            let mut digits = 0;
            while j < chars.len() && chars[j].is_ascii_digit() && digits < 3 {
                j += 1;
                digits += 1;
            }
            if digits > 0 && j < chars.len() && chars[j] == '轮' {
                return true;
            }
        }
    }
    false
}

fn has_league_token(s: &str) -> bool {
    const CN_LEAGUES: &[&str] = &[
        "中甲",
        "中超",
        "中乙",
        "足协杯",
        "亚冠",
        "欧冠",
        "欧联",
        "英超",
        "西甲",
        "意甲",
        "德甲",
        "法甲",
        "世界杯",
        "欧洲杯",
        "美洲杯",
        "亚洲杯",
        "世乒赛",
        "苏迪曼杯",
        "汤姆斯杯",
        "全运会",
        "奥运会",
        "冬奥会",
        "亚运会",
        "f1大奖赛",
        "世锦赛",
    ];
    const ASCII_LEAGUES: &[&str] = &[
        "nba", "cba", "wnba", "ncaa", "ufc", "wwe", "atp", "wta", "lpl", "kpl",
    ];
    CN_LEAGUES.iter().any(|k| s.contains(k))
        || ASCII_LEAGUES.iter().any(|w| contains_ascii_word(s, w))
}

fn has_vs_matchup(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 4 {
        return false;
    }
    let mut pos = 0;
    while let Some(idx) = s[pos..].find("vs") {
        let start = pos + idx;
        let end = start + 2;
        let before_ok = start > 0 && !bytes[start - 1].is_ascii_alphabetic();
        let after_ok = end < bytes.len() && !bytes[end].is_ascii_alphabetic();
        if before_ok && after_ok {
            return true;
        }
        pos = start + 1;
    }
    false
}

fn is_recap_film(title: &str, genre: &str, tags: &str) -> bool {
    if [
        "解说",
        "影视解说",
        "电影解说",
        "短剧解说",
        "动漫解说",
        "速看",
        "影评",
        "剧评",
        "拉片",
    ]
    .iter()
    .any(|k| genre.contains(k))
    {
        return true;
    }
    if ["电影解说", "影视解说", "短剧解说", "动漫解说"]
        .iter()
        .any(|k| tags.contains(k))
    {
        return true;
    }
    if [
        "分钟看完",
        "分钟读懂",
        "分钟带你看",
        "分钟带你看完",
        "分钟讲完",
        "分钟解说",
        "分钟速看",
        "分钟聊完",
        "电影解说",
        "影视解说",
        "剧集解说",
        "动漫解说",
        "一口气看完",
        "深度解析",
        "深度解说",
        "影评解说",
        "速看电影",
        "快速看完",
        "几分钟看完",
        "带你看完",
        "解说版",
        "图解电影",
        "(解说)",
        "[解说]",
        "【解说】",
    ]
    .iter()
    .any(|k| title.contains(k))
    {
        return true;
    }
    title.ends_with("解说") && title.chars().count() > 2
}

pub fn is_trailer_episode(name: &str) -> bool {
    let s = to_simplified(name).trim().to_ascii_lowercase();
    if s.is_empty() {
        return false;
    }
    [
        "预告",
        "片花",
        "先导",
        "花絮",
        "特辑",
        "宣传片",
        "trailer",
        "teaser",
    ]
    .iter()
    .any(|k| s.contains(k))
        || s == "pv"
}

fn is_promo_film(title: &str, genre: &str, note: &str, lines: &[Line]) -> bool {
    if [
        "预告",
        "预告片",
        "片花",
        "花絮",
        "宣传片",
        "先导片",
        "特辑",
        "影视资讯",
    ]
    .iter()
    .any(|k| genre.contains(k))
    {
        return true;
    }
    if [
        "预告片",
        "先导预告",
        "终极预告",
        "正式预告",
        "定档预告",
        "首发预告",
        "官方预告",
        "国际版预告",
        "中字预告",
        "概念预告",
        "片花",
        "幕后花絮",
        "拍摄花絮",
        "先导片",
        "宣传片",
        "制作特辑",
        "定档特辑",
        "开机特辑",
        "杀青特辑",
        "(预告)",
        "[预告]",
        "【预告】",
        "(预告片)",
        "(花絮)",
        "(pv)",
        "[pv]",
    ]
    .iter()
    .any(|k| title.contains(k))
    {
        return true;
    }
    if (title.ends_with("预告") && title.chars().count() > 2)
        || contains_ascii_word(title, "trailer")
        || contains_ascii_word(title, "teaser")
    {
        return true;
    }
    let total_eps: usize = lines.iter().map(|l| l.episodes.len()).sum();
    if total_eps > 0
        && lines
            .iter()
            .flat_map(|l| l.episodes.iter())
            .all(|ep| is_trailer_episode(&ep.name))
    {
        return true;
    }
    if total_eps == 0 && is_trailer_episode(note) {
        return true;
    }
    false
}

fn is_sports_film(title: &str, genre: &str) -> bool {
    if [
        "体育",
        "体育赛事",
        "足球",
        "篮球",
        "赛事",
        "球类",
        "英超",
        "西甲",
        "意甲",
        "德甲",
        "法甲",
        "欧冠",
        "中超",
        "中甲",
        "世界杯",
        "网球",
        "羽毛球",
        "乒乓球",
        "排球",
        "斯诺克",
        "搏击",
        "拳击",
        "电竞赛事",
    ]
    .iter()
    .any(|k| genre.contains(k))
        || ["nba", "cba", "ufc", "wwe", "f1"]
            .iter()
            .any(|w| contains_ascii_word(genre, w))
    {
        return true;
    }
    if [
        "全场录像",
        "全场回放",
        "比赛录像",
        "赛事回放",
        "比赛集锦",
        "全场集锦",
        "高光集锦",
        "五佳球",
        "十佳球",
        "国语录像",
        "原声录像",
        "直播回放",
    ]
    .iter()
    .any(|k| title.contains(k))
    {
        return true;
    }
    let signals = usize::from(has_date_in_title(title))
        + usize::from(has_season_or_round(title))
        + usize::from(has_league_token(title))
        + usize::from(has_vs_matchup(title));
    signals >= 2
}

fn is_ai_or_comic_drama(title: &str, tags: &str, cast: &str, note: &str) -> bool {
    let combined = format!("{title} {tags} {cast} {note}");
    [
        "漫剧",
        "动态漫",
        "动态漫画",
        "沙雕动画",
        "沙雕漫",
        "ai漫剧",
        "ai短剧",
        "(ai)",
        "[ai]",
    ]
    .iter()
    .any(|k| combined.contains(k))
}

fn explicit_l1(genre: &str) -> Option<(PrimaryKind, Vec<PrimaryKind>)> {
    let g = genre.trim();
    if g.is_empty() {
        return None;
    }
    if matches!(g, "动画电影" | "动漫电影" | "剧场版动画") {
        return Some((PrimaryKind::Movie, vec![PrimaryKind::Anime]));
    }
    if matches!(
        g,
        "短剧"
            | "爽文短剧"
            | "反转爽剧"
            | "反转爽文"
            | "分集短剧"
            | "微短剧"
            | "抖音短剧"
            | "快手短剧"
            | "竖屏短剧"
            | "热门短剧"
            | "女频恋爱"
            | "男频逆袭"
            | "年代穿越"
            | "现代都市"
            | "言情总裁"
            | "穿越年代"
            | "古装仙侠"
            | "重生民国"
            | "脑洞悬疑"
            | "战神归来"
            | "都市脑洞"
            | "都市日常"
            | "古风仙侠"
            | "古风权谋"
            | "现代言情"
            | "甜宠短剧"
            | "逆袭短剧"
            | "霸总短剧"
    ) || g.contains("短剧")
        || g.contains("爽剧")
    {
        return Some((PrimaryKind::ShortDrama, Vec::new()));
    }
    if matches!(
        g,
        "电影"
            | "电影片"
            | "动作片"
            | "喜剧片"
            | "爱情片"
            | "科幻片"
            | "恐怖片"
            | "剧情片"
            | "战争片"
            | "悬疑片"
            | "犯罪片"
            | "灾难片"
            | "惊悚片"
            | "奇幻片"
            | "冒险片"
            | "武侠片"
            | "古装片"
            | "家庭片"
            | "历史片"
            | "传记片"
            | "歌舞片"
            | "音乐片"
            | "西部片"
            | "动作"
            | "喜剧"
            | "爱情"
            | "科幻"
            | "恐怖"
            | "剧情"
            | "战争"
            | "悬疑"
            | "犯罪"
            | "灾难"
            | "院线电影"
            | "网络电影"
            | "微电影"
            | "4k电影"
            | "蓝光电影"
            | "邵氏电影"
    ) {
        return Some((PrimaryKind::Movie, Vec::new()));
    }
    if matches!(
        g,
        "电视剧"
            | "连续剧"
            | "剧集"
            | "国产剧"
            | "大陆剧"
            | "内地剧"
            | "欧美剧"
            | "美剧"
            | "英剧"
            | "韩剧"
            | "韩国剧"
            | "日剧"
            | "日本剧"
            | "港剧"
            | "香港剧"
            | "台剧"
            | "台湾剧"
            | "泰剧"
            | "泰国剧"
            | "海外剧"
            | "新马剧"
            | "其他剧"
            | "年代剧"
            | "古装剧"
            | "现代剧"
            | "都市剧"
            | "悬疑剧"
            | "军旅剧"
            | "谍战剧"
            | "武侠剧"
            | "仙侠剧"
            | "言情剧"
    ) {
        return Some((PrimaryKind::Tv, Vec::new()));
    }
    if matches!(
        g,
        "动漫"
            | "动漫片"
            | "动画"
            | "动画片"
            | "国漫"
            | "国产动漫"
            | "大陆动漫"
            | "日韩动漫"
            | "日本动漫"
            | "韩国动漫"
            | "欧美动漫"
            | "港台动漫"
            | "海外动漫"
            | "番剧"
            | "动态漫"
            | "动态漫画"
            | "漫剧"
            | "少儿动漫"
            | "少儿动画"
            | "亲子动画"
    ) || g.contains("动漫")
        || g.contains("番剧")
    {
        return Some((PrimaryKind::Anime, Vec::new()));
    }
    if matches!(
        g,
        "综艺"
            | "综艺片"
            | "内地综艺"
            | "大陆综艺"
            | "国产综艺"
            | "港台综艺"
            | "日韩综艺"
            | "欧美综艺"
            | "海外综艺"
            | "脱口秀"
            | "真人秀"
            | "晚会"
            | "相声"
            | "小品"
            | "演唱会"
            | "音乐现场"
            | "曲艺"
            | "戏曲"
    ) || g.contains("综艺")
    {
        return Some((PrimaryKind::Variety, Vec::new()));
    }
    if matches!(
        g,
        "纪录片"
            | "记录片"
            | "纪实"
            | "纪录"
            | "记录"
            | "人文纪实"
            | "自然纪录片"
            | "历史纪录片"
            | "美食纪录片"
            | "太空纪实"
            | "探索发现"
    ) || g.contains("纪录")
        || g.contains("记录片")
    {
        return Some((PrimaryKind::Documentary, Vec::new()));
    }
    None
}

fn is_single_collection_line(film_note: &str, line: &Line) -> bool {
    if line.episodes.len() != 1 {
        return false;
    }
    let check = |s: &str| {
        let c = to_simplified(s).trim().to_owned();
        matches!(
            c.as_str(),
            "全集"
                | "合集"
                | "合全集"
                | "合成版"
                | "全剧合集"
                | "全集完结"
                | "合集完结"
                | "全集完整版"
                | "短剧合集"
                | "更新全集"
                | "更新至全集"
                | "完整版"
        ) || c.contains("合全集")
            || c.ends_with("合成版")
            || (c.starts_with('全') && c.ends_with('集'))
    };
    check(&line.episodes[0].name) || check(&line.name) || check(film_note)
}

fn note_high_episode_count(note: &str) -> bool {
    let chars: Vec<char> = note.chars().collect();
    for i in 0..chars.len() {
        if matches!(chars[i], '全' | '至' | '第') {
            let mut j = i + 1;
            let start = j;
            while j < chars.len() && chars[j].is_ascii_digit() {
                j += 1;
            }
            if j > start && j < chars.len() && chars[j] == '集' {
                let s: String = chars[start..j].iter().collect();
                if let Ok(n) = s.parse::<u32>() {
                    if n >= 60 {
                        return true;
                    }
                }
            }
        }
    }
    false
}

const SHORT_DRAMA_TROPES: &[&str] = &[
    "神医",
    "赘婿",
    "霸总",
    "总裁",
    "闪婚",
    "替嫁",
    "团宠",
    "萌宝",
    "奶团",
    "王妃",
    "弃妃",
    "休夫",
    "重生",
    "穿书",
    "穿成",
    "逆袭",
    "战神",
    "龙王",
    "首富",
    "千金",
    "豪门",
    "夫人",
    "宠妻",
    "娇妻",
    "追妻",
    "读心",
    "白月光",
    "前夫",
    "后妈",
    "下山",
    "师尊",
    "老祖",
    "退婚",
    "离婚后",
    "复仇千金",
    "这个神医",
];

fn short_drama_signals(
    film: &Film,
    title: &str,
    tags: &str,
    note: &str,
    regions: &[String],
) -> usize {
    let has_valid_douban = film.douban.as_deref().and_then(clean_douban_id).is_some();
    if has_valid_douban && film.rating.is_some() && film.duration.is_some_and(|d| d >= 1800) {
        return 0;
    }
    if !regions.is_empty() && !regions.iter().any(|r| r == "内地") {
        return 0;
    }
    let mut signals = 0;
    if SHORT_DRAMA_TROPES.iter().any(|t| title.contains(t)) {
        signals += 1;
    }
    let max_eps = film
        .lines
        .iter()
        .map(|l| l.episodes.len())
        .max()
        .unwrap_or(0);
    let many_short_eps =
        (max_eps >= 40 && film.duration.is_none_or(|d| d <= 600) && !has_valid_douban)
            || (note_high_episode_count(note) && !has_valid_douban);
    let collection_short = film
        .lines
        .iter()
        .any(|l| is_single_collection_line(note, l))
        && (tags.contains("短剧")
            || tags.contains("爽剧")
            || note.contains("短剧")
            || title.contains("短剧")
            || SHORT_DRAMA_TROPES.iter().any(|t| title.contains(t)));
    if many_short_eps || collection_short {
        signals += 1;
    }
    if [
        "短剧",
        "微短剧",
        "爽剧",
        "反转",
        "竖屏",
        "女频",
        "男频",
        "甜宠",
        "逆袭",
        "霸总",
        "赘婿",
        "战神",
        "脑洞",
    ]
    .iter()
    .any(|k| tags.contains(k) || note.contains(k))
    {
        signals += 1;
    }
    if film.duration.is_some_and(|d| (30..=600).contains(&d)) && max_eps >= 10 {
        signals += 1;
    }
    signals
}

fn infer_l2(
    film: &Film,
    title: &str,
    tags: &str,
    note: &str,
    regions: &[String],
    ai_comic: bool,
) -> Option<(PrimaryKind, Vec<PrimaryKind>)> {
    if !ai_comic && short_drama_signals(film, title, tags, note, regions) >= 2 {
        return Some((PrimaryKind::ShortDrama, Vec::new()));
    }

    let max_eps = film
        .lines
        .iter()
        .map(|l| l.episodes.len())
        .max()
        .unwrap_or(0);
    let single_feature_ep = max_eps == 1
        && film.lines.iter().any(|l| {
            l.episodes.first().is_some_and(|ep| {
                let n = to_simplified(&ep.name).to_ascii_lowercase();
                ["正片", "hd", "超清", "蓝光", "bd", "tc", "1080p", "4k"]
                    .iter()
                    .any(|k| n.contains(k))
            })
        });

    let anime_signals = usize::from(ai_comic) * 2
        + usize::from(
            ["动漫", "动画", "番剧", "国漫", "日漫", "声优"]
                .iter()
                .any(|k| tags.contains(k) || title.contains(k)),
        )
        + usize::from(note.contains('话'));

    let movie_signals = usize::from(single_feature_ep)
        + usize::from(film.duration.is_some_and(|d| d >= 3600))
        + usize::from(
            ["hd", "bd", "tc", "超清", "蓝光", "正片", "1080p"]
                .iter()
                .any(|k| note.contains(k)),
        )
        + usize::from(
            ["动作", "喜剧", "科幻", "恐怖", "悬疑", "灾难", "电影"]
                .iter()
                .any(|k| tags.contains(k)),
        );

    let tv_signals = usize::from(max_eps >= 2)
        + usize::from(note.contains('集') && !note.contains("合集"))
        + usize::from(film.duration.is_some_and(|d| (1500..=4500).contains(&d)))
        + usize::from(
            ["连续剧", "电视剧", "国产剧", "韩剧", "美剧", "日剧"]
                .iter()
                .any(|k| tags.contains(k)),
        );

    let variety_signals = usize::from(
        ["真人秀", "脱口秀", "综艺", "访谈", "晚会", "选秀"]
            .iter()
            .any(|k| tags.contains(k) || title.contains(k)),
    ) + usize::from(note.contains('期'));

    let doc_signals = usize::from(
        ["纪录片", "记录片", "纪实", "bbc", "nhk", "国家地理"]
            .iter()
            .any(|k| tags.contains(k) || title.contains(k)),
    ) + usize::from(
        ["纪录片", "记录片", "纪实"]
            .iter()
            .any(|k| to_simplified(&film.summary).contains(k)),
    );

    if movie_signals >= 2 && anime_signals >= 1 && max_eps <= 1 {
        return Some((PrimaryKind::Movie, vec![PrimaryKind::Anime]));
    }
    if anime_signals >= 2 {
        return Some((PrimaryKind::Anime, Vec::new()));
    }
    if variety_signals >= 2 {
        return Some((PrimaryKind::Variety, Vec::new()));
    }
    if doc_signals >= 2 {
        return Some((PrimaryKind::Documentary, Vec::new()));
    }
    if movie_signals >= 2 && max_eps <= 1 {
        return Some((PrimaryKind::Movie, Vec::new()));
    }
    if tv_signals >= 2 {
        return Some((PrimaryKind::Tv, Vec::new()));
    }
    None
}

pub fn canonicalize_film(film: &Film, source_kind: &str) -> CanonicalMeta {
    let title_l = to_simplified(&film.title).to_ascii_lowercase();
    let genre_l = to_simplified(&film.genre).to_ascii_lowercase();
    let tags_l = to_simplified(&film.tags).to_ascii_lowercase();
    let note_l = to_simplified(&film.note).to_ascii_lowercase();
    let cast_l = to_simplified(&film.cast).to_ascii_lowercase();

    let is_live = source_kind == "m3u";
    let (norm_title, part_key) = normalize_title_and_part(&film.title, is_live);
    let genres = normalize_genres(&film.genre, &film.tags);
    let regions = normalize_regions(&film.area, &film.genre);
    let year = normalize_year(&film.year, film.release_date.as_deref());
    let status = normalize_status(&film.note);
    let fingerprint = compute_fingerprint(&film.image, &film.summary);

    if is_live {
        return CanonicalMeta {
            content_class: ContentClass::Live,
            primary_kind: PrimaryKind::Other,
            secondary_kinds: Vec::new(),
            confidence: Confidence::High,
            genres,
            regions: if regions.is_empty() {
                vec!["内地".into()]
            } else {
                regions
            },
            year: None,
            status: None,
            part_key: None,
            norm_title,
            fingerprint: None,
        };
    }

    if matches!(source_kind, "nasa" | "archive") {
        let primary_kind = if source_kind == "nasa" {
            PrimaryKind::Documentary
        } else {
            PrimaryKind::Other
        };
        return CanonicalMeta {
            content_class: ContentClass::Archive,
            primary_kind,
            secondary_kinds: Vec::new(),
            confidence: Confidence::High,
            genres,
            regions,
            year,
            status: None,
            part_key,
            norm_title,
            fingerprint,
        };
    }

    let non_feature_class = if is_recap_film(&title_l, &genre_l, &tags_l) {
        Some(ContentClass::Recap)
    } else if is_promo_film(&title_l, &genre_l, &note_l, &film.lines) {
        Some(ContentClass::Promo)
    } else if is_sports_film(&title_l, &genre_l) {
        Some(ContentClass::Sports)
    } else {
        None
    };

    if let Some(content_class) = non_feature_class {
        return CanonicalMeta {
            content_class,
            primary_kind: PrimaryKind::Other,
            secondary_kinds: Vec::new(),
            confidence: Confidence::High,
            genres,
            regions,
            year,
            status,
            part_key,
            norm_title,
            fingerprint,
        };
    }

    let ai_comic = is_ai_or_comic_drama(&title_l, &tags_l, &cast_l, &note_l);
    let (content_class, mut primary_kind, mut secondary_kinds, confidence) =
        if let Some((l1_kind, l1_sec)) = explicit_l1(&genre_l) {
            let mut pk = l1_kind;
            let mut sec = l1_sec;
            let mut conf = Confidence::High;

            if pk == PrimaryKind::ShortDrama && ai_comic {
                pk = PrimaryKind::Anime;
                sec.clear();
                conf = Confidence::Medium;
            } else if pk == PrimaryKind::Tv
                && !ai_comic
                && short_drama_signals(film, &title_l, &tags_l, &note_l, &regions) >= 2
            {
                let has_credited_tv_cast = !split_people(&film.cast).is_empty()
                    && film.douban.as_deref().and_then(clean_douban_id).is_some();
                if !has_credited_tv_cast {
                    pk = PrimaryKind::ShortDrama;
                    conf = Confidence::Medium;
                }
            }
            (ContentClass::Feature, pk, sec, conf)
        } else if let Some((l2_kind, l2_sec)) =
            infer_l2(film, &title_l, &tags_l, &note_l, &regions, ai_comic)
        {
            (ContentClass::Feature, l2_kind, l2_sec, Confidence::Medium)
        } else {
            (
                ContentClass::Unknown,
                PrimaryKind::Other,
                Vec::new(),
                Confidence::Low,
            )
        };

    if primary_kind == PrimaryKind::Movie
        && (genre_l.contains("动画")
            || genre_l.contains("动漫")
            || tags_l.contains("动画")
            || tags_l.contains("动漫"))
        && !secondary_kinds.contains(&PrimaryKind::Anime)
    {
        secondary_kinds.push(PrimaryKind::Anime);
    }

    if primary_kind == PrimaryKind::Anime {
        let max_eps = film
            .lines
            .iter()
            .map(|l| l.episodes.len())
            .max()
            .unwrap_or(0);
        let movie_like_anime = part_key.as_deref() == Some("movie")
            || (max_eps <= 1
                && (tags_l.contains("电影")
                    || tags_l.contains("动画电影")
                    || film.duration.is_some_and(|d| d >= 3600))
                && !note_l.contains("更新至")
                && !note_l.contains("连载"));
        if movie_like_anime {
            primary_kind = PrimaryKind::Movie;
            if !secondary_kinds.contains(&PrimaryKind::Anime) {
                secondary_kinds.push(PrimaryKind::Anime);
            }
        }
    }

    secondary_kinds.retain(|&k| k != primary_kind);

    CanonicalMeta {
        content_class,
        primary_kind,
        secondary_kinds,
        confidence,
        genres,
        regions,
        year,
        status,
        part_key,
        norm_title,
        fingerprint,
    }
}
