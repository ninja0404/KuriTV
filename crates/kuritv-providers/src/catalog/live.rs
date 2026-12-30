use super::{join, normalized, single};
use anyhow::{ensure, Result};
use kuritv_domain::{Film, Query};
use kuritv_net::{remote, text};
use regex::Regex;
use reqwest::Client;
use std::{
    collections::{BTreeMap, HashMap},
    sync::LazyLock,
};
use url::Url;

const MAX_LINES: usize = 6;

const CENTRAL: &[(&str, &str)] = &[
    ("CCTV-1 综合", "CCTV1"),
    ("CCTV-2 财经", "CCTV2"),
    ("CCTV-3 综艺", "CCTV3"),
    ("CCTV-4", "CCTV4"),
    ("CCTV-5 体育", "CCTV5"),
    ("CCTV-5+ 体育赛事", "CCTV5+|CCTV5Plus"),
    ("CCTV-6 电影", "CCTV6"),
    ("CCTV-7 国防军事", "CCTV7"),
    ("CCTV-8 电视剧", "CCTV8"),
    ("CCTV-9 纪录", "CCTV9|CCTV9纪录片"),
    ("CCTV-10 科教", "CCTV10"),
    ("CCTV-11 戏曲", "CCTV11"),
    ("CCTV-12 社会与法", "CCTV12"),
    ("CCTV-13 新闻", "CCTV13"),
    ("CCTV-14 少儿", "CCTV14"),
    ("CCTV-15 音乐", "CCTV15"),
    ("CCTV-16 奥林匹克", "CCTV16"),
    ("CCTV-17 农业农村", "CCTV17"),
    ("CCTV-4K", "CCTV4K超高清"),
    ("CCTV-8K", "CCTV8K超高清"),
];

const SATELLITE: &[(&str, &str)] = &[
    ("北京卫视", "BeijingSatelliteTV|BRTV北京卫视"),
    ("东方卫视", "DragonTV|上海东方卫视"),
    ("湖南卫视", "HunanTV|HunanSatelliteTV"),
    ("浙江卫视", "ZhejiangSatelliteTV"),
    ("江苏卫视", "JiangsuSatelliteTV"),
    ("广东卫视", "GuangdongSatelliteTV"),
    ("深圳卫视", "ShenzhenSatelliteTV"),
    ("安徽卫视", "AnhuiTV|AnhuiSatelliteTV"),
    ("天津卫视", "TianjinTV|TianjinSatelliteTV"),
    ("山东卫视", "ShandongTV|ShandongSatelliteTV"),
    ("东南卫视", "SoutheastTV|福建东南卫视"),
    ("河南卫视", "HenanSatelliteTV"),
    ("河北卫视", "HebeiTV|HebeiSatelliteTV"),
    ("湖北卫视", "HubeiSatelliteTV"),
    ("江西卫视", "JiangxiTV|JiangxiSatelliteTV"),
    ("辽宁卫视", "LiaoningTV|LiaoningSatelliteTV"),
    ("吉林卫视", "JilinSatelliteTV"),
    ("黑龙江卫视", "HeilongjiangTV|HeilongjiangSatelliteTV"),
    ("山西卫视", "ShanxiSatelliteTV"),
    ("陕西卫视", "ShaanxiSatelliteTV"),
    ("四川卫视", "SichuanSatelliteTV"),
    ("重庆卫视", "ChongqingSatelliteTV"),
    ("云南卫视", "YunnanSatelliteTV"),
    ("贵州卫视", "GuizhouTV|GuizhouSatelliteTV"),
    ("广西卫视", "GuangxiSatelliteTV"),
    ("海南卫视", "HainanSatelliteTV"),
    ("甘肃卫视", "GansuSatelliteTV"),
    ("青海卫视", "QinghaiTV|QinghaiSatelliteTV"),
    ("宁夏卫视", "NingxiaSatelliteChannel|NingxiaSatelliteTV"),
    ("内蒙古卫视", "NeiMonggolTV|InnerMongoliaSatelliteTV"),
    ("新疆卫视", "XinjiangTV1|XinjiangSatelliteTV"),
    ("西藏卫视", "XizangTVChinese"),
    ("兵团卫视", "BingtuanSatelliteTV"),
    ("延边卫视", "YanbianSatelliteTV"),
    ("三沙卫视", "SanshaSatelliteTV"),
    ("厦门卫视", "XiamenStarTVChina"),
];

const LOCAL: &[(&str, &str)] = &[
    ("金鹰卡通", "GoldenEagleCartoon"),
    ("北京卡酷少儿", "BRTVKakuChildrensChannel|卡酷少儿"),
    ("湖南经视", "HunanEconomyChannel"),
    ("湖南娱乐", "HunanEntertainmentChannel"),
    ("湖南新闻", "HunanNewsChannel"),
    ("湖南政法", "HunanPoliticsLawChannel"),
    ("湖南女性", "HunanWomensChannel"),
    ("长沙新闻", "ChangshaNewsChannel"),
    ("浙江少儿", "ZhejiangChildrensChannel"),
    ("浙江经济", "ZhejiangEconomicChannel"),
    ("浙江教育科技", "ZhejiangEducationTechnologyChannel"),
    ("浙江民生休闲", "ZhejiangMinshengLeisure"),
    ("江苏城市", "JiangsuCityChannel"),
    ("江苏教育", "JiangsuEducationalChannel"),
    ("江苏影视", "JiangsuMovieChannel"),
    ("江苏公共新闻", "JiangsuPublicNewsChannel"),
    ("江苏体育休闲", "JiangsuSportsLeisureChannel"),
    ("江苏综艺", "JiangsuVarietyChannel"),
    ("山东齐鲁", "ShandongTVQiluChannel|齐鲁频道"),
    ("山东生活", "ShandongTVLifeChannel"),
    ("山东少儿", "ShandongTVChildrensChannel"),
    ("山东体育", "ShandongTVSportsChannel"),
    ("山东综艺", "ShandongTVVarietyChannel"),
    ("山东农科", "ShandongTVAgriculturalScienceChannel"),
    ("江西少儿", "JiangxiChildrensChannel"),
    ("江西都市", "JiangxiCityChannel"),
    ("江西经济生活", "JiangxiEconomyLifeChannel"),
    ("江西影视", "JiangxiMovieChannel"),
    ("江西公共农业", "JiangxiPublicAgricultureChannel"),
    ("吉林都市", "JilinCityChannel"),
    ("吉林生活", "JilinLifestyleChannel"),
    ("吉林影视", "JilinMovieChannel"),
    ("吉林乡村", "JilinRuralChannel"),
    ("福建综合", "FujianComprehensiveChannel"),
    ("福建少儿", "FujianChildrensChannel"),
    ("四川妇女儿童", "SichuanTVWomenandChildrenChannel"),
    ("广西综艺旅游", "GuangxiVarietyTravelChannel"),
    ("安顺新闻综合", "AnshunComprehensiveNewsChannel"),
    ("楚雄新闻", "ChuxiongNewsChannel"),
    ("赤峰新闻综合", "ChifengComprehensiveNewsChanel"),
    ("滁州新闻", "ChuzhouNewsChannel"),
    ("滁州公共", "ChuzhouPublicChannel"),
    ("滁州科教", "ChuzhouScienceEducationChannel"),
    ("潮州公共", "ChaozhouPublicChannel"),
    ("东莞新闻综合", "DongguanComprehensiveNewsChannel"),
    ("哈尔滨新闻综合", "HarbinComprehensiveNewsChannel"),
    ("哈尔滨影视", "HarbinMovieChannel"),
    ("哈尔滨生活", "HarbinLifestyleChannel"),
    ("鹤壁新闻", "HebiNewsChannel"),
    ("荆门新闻综合", "JingmenComprehensiveNewsChannel"),
    ("酒泉新闻综合", "JiuquanTVNewsComprehensiveChannel"),
    ("兰州新闻综合", "LanzhouComprehensiveNewsChannel"),
    ("兰州文化旅游", "LanzhouCultureTourismChannel"),
    ("南昌新闻综合", "NanchangNewsGeneralistChannel"),
    ("萍乡新闻", "PingxiangTVNewsChannel"),
    ("朔州新闻综合", "ShuozhouNewsComprehensiveChannel"),
    ("西安丝路", "XianSilkRoadChannel"),
    ("西安商务资讯", "XianBusinessInformationChannel"),
    ("徐州经济生活", "XuzhouEconomicLifeChannel"),
    ("延边汉语综合", "YanbianCineseComprehensiveChannel"),
    ("宜昌三峡综合", "YichangSanxiaGeneralChannel"),
    ("宜昌三峡旅游生活", "YichangSanxiaTravelLifeChannel"),
    ("广州电视台", "GuangzhouTV"),
    ("白城电视台", "BaichengTV"),
    ("敦煌电视台", "DunhuangTV"),
    ("和政电视台", "HezhengTV"),
    ("凉山电视台", "LiangshanTV"),
    ("四平电视台", "SipingTV"),
    ("通化电视台", "TonghuaTV"),
];

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
struct Channel {
    order: usize,
    title: &'static str,
    genre: &'static str,
}

fn key(text: &str) -> String {
    normalized(text)
        .replace(['-', '－', '_', '&', '\''], "")
        .replace('＋', "+")
        .replace("中央电视台", "cctv")
        .replace("央视", "cctv")
        .replace("中央", "cctv")
}

static CHANNELS: LazyLock<HashMap<String, Channel>> = LazyLock::new(|| {
    let mut names = HashMap::new();
    for (genre, rows) in [("央视", CENTRAL), ("卫视", SATELLITE), ("地方台", LOCAL)] {
        for &(title, aliases) in rows {
            let channel = Channel {
                order: names.len(),
                title,
                genre,
            };
            names.insert(key(title), channel);
            for alias in aliases.split('|') {
                names.insert(key(alias), channel);
            }
        }
    }
    names
});

fn label(text: &str) -> Option<Channel> {
    static QUALITY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)(?:\s*(?:\[(?:not 24/7|geo-blocked)\]|[（(]\d{3,4}[pi][）)]|",
            r"[（(]?(?:超高清|高清|标清|uhd|fhd|hd|sd)[）)]?))+$"
        ))
        .unwrap()
    });
    let clean = key(QUALITY.replace(text.trim(), "").as_ref());
    CHANNELS.get(&clean).copied()
}

static EXCLUDED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)海外|境外|国际|國際|香港|台湾|台灣|臺灣|澳门|澳門|港澳|港台|凤凰|鳳凰|",
        r"成人|情色|宗教|购物|購物|youtube|googlevideo|18\+|xxx|adult|porn|religio|shopping|",
        r"hong\s*kong|taiwan|maca[ou]|international|overseas|cctv\s*(?:\+|plus)|",
        r"\b(?:hk|tw|mo|us|uk|jp|kr)\b"
    ))
    .unwrap()
});

#[derive(Default)]
struct Metadata<'a> {
    title: &'a str,
    group: &'a str,
    country: &'a str,
    id: &'a str,
    name: &'a str,
    logo: &'a str,
}

fn metadata(info: &str) -> Option<Metadata<'_>> {
    static ATTRIBUTE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)\s([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))"#).unwrap()
    });
    let mut meta = Metadata::default();
    let mut end = 0;
    for found in ATTRIBUTE.captures_iter(info) {
        let all = found.get(0)?;
        if info[end..all.start()].contains(',') {
            break;
        }
        let value = found
            .get(2)
            .or(found.get(3))
            .or(found.get(4))?
            .as_str()
            .trim();
        match found[1].to_ascii_lowercase().as_str() {
            "group-title" => meta.group = value,
            "tvg-country" => meta.country = value,
            "tvg-id" => meta.id = value,
            "tvg-name" => meta.name = value,
            "tvg-logo" => meta.logo = value,
            _ => (),
        }
        end = all.end();
    }
    meta.title = info[end..].split_once(',')?.1.trim();
    Some(meta)
}

fn identify(meta: &Metadata<'_>) -> Option<Channel> {
    if !matches!(
        key(meta.country).as_str(),
        "" | "cn" | "chn" | "china" | "中国" | "中国大陆" | "mainlandchina"
    ) {
        return None;
    }
    if [meta.group, meta.id, meta.name, meta.title]
        .iter()
        .any(|v| EXCLUDED.is_match(v))
    {
        return None;
    }
    let canonical = label(if meta.title.is_empty() {
        meta.name
    } else {
        meta.title
    })?;
    let id = meta.id.split_once('@').map_or(meta.id, |(base, _)| base);
    if let Some((station, region)) = id.rsplit_once('.') {
        if !region.eq_ignore_ascii_case("cn") || label(station)? != canonical {
            return None;
        }
    } else if label(id).is_some_and(|other| other != canonical) {
        return None;
    }
    Some(canonical)
}

fn blocked(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    if [".hk", ".mo", ".tw"]
        .iter()
        .any(|suffix| host.ends_with(suffix))
    {
        return true;
    }
    static PLATFORM: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)youtube|youtu\.be|googlevideo|ytimg\.com|twitch\.tv|twitchcdn|vimeo\.com|",
            r"dailymotion|facebook\.com|tiktok|douyin|bilibili|bilivideo|huya\.com|douyu\.com"
        ))
        .unwrap()
    });
    PLATFORM.is_match(url.as_str())
        || url
            .query_pairs()
            .any(|(_, value)| PLATFORM.is_match(&value))
}

fn priority(url: &Url) -> (bool, bool) {
    let host = url.host_str().unwrap_or_default();
    let official = [
        "cctv.com",
        "cntv.cn",
        "yangshipin.cn",
        "mgtv.com",
        "gdtv.cn",
        "sztv.com.cn",
        "cztv.com",
        "jstv.com",
        "iqilu.com",
        "brtv.com",
        "ahtv.cn",
        "sctv.com",
        "cqtv.com",
    ]
    .iter()
    .any(|domain| host == *domain || host.strip_suffix(domain).is_some_and(|p| p.ends_with('.')));
    (url.scheme() != "https", !official)
}

#[derive(Default)]
struct Streams {
    urls: Vec<Url>,
    image: String,
}

fn matches(channel: Channel, term: &str) -> bool {
    let title = key(channel.title);
    if term.strip_prefix("cctv").is_some_and(|suffix| {
        let number = suffix.trim_end_matches(['+', 'k']);
        !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())
    }) {
        return key(channel.title.split_whitespace().next().unwrap()) == term;
    }
    title.contains(term) || key(channel.genre).contains(term)
}

pub(super) async fn search(client: &Client, q: &Query) -> Result<Vec<Film>> {
    let (base, data) = text(client, remote(&q.url)?).await?;
    playlist(&base, &data, &q.query)
}

pub(super) async fn check(client: &Client, raw_url: &str) -> Result<()> {
    let (base, data) = text(client, remote(raw_url)?).await?;
    playlist(&base, &data, "")?;
    Ok(())
}

fn playlist(base: &Url, body: &str, query: &str) -> Result<Vec<Film>> {
    let body = body.trim_start_matches('\u{feff}').trim_start();
    ensure!(
        body.split_ascii_whitespace().next() == Some("#EXTM3U")
            && !body.contains("#EXT-X-TARGETDURATION")
            && !body.contains("#EXT-X-STREAM-INF"),
        "需要 M3U 频道列表，请将单个视频链接放到「打开链接」"
    );
    let term = key(query);
    ensure!(
        query.trim().is_empty() || !term.is_empty(),
        "请输入有效频道名"
    );
    let mut channels = BTreeMap::<Channel, Streams>::new();
    let mut meta = None;
    for line in body.lines().map(str::trim) {
        if line.starts_with("#EXTINF:") {
            meta = metadata(line);
        } else if line.starts_with("#EXTGRP:") && EXCLUDED.is_match(line) {
            meta = None;
        }
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some(info) = meta.take() else { continue };
        let Some(mut url) = join(base, line) else {
            continue;
        };
        if !url.path().to_ascii_lowercase().ends_with(".m3u8") || blocked(&url) {
            continue;
        }
        let Some(channel) = identify(&info) else {
            continue;
        };
        url.set_fragment(None);
        let streams = channels.entry(channel).or_default();
        if streams.urls.contains(&url) {
            continue;
        }
        if streams.image.is_empty() {
            streams.image = join(base, info.logo)
                .filter(|logo| !blocked(logo))
                .map(String::from)
                .unwrap_or_default();
        }
        let score = priority(&url);
        let index = streams
            .urls
            .partition_point(|other| priority(other) <= score);
        if index < MAX_LINES {
            streams.urls.insert(index, url);
            streams.urls.truncate(MAX_LINES);
        }
    }
    ensure!(
        !channels.is_empty(),
        "订阅中没有可识别的中国大陆电视频道，请检查台名和 HTTP(S) M3U8 直播地址"
    );
    Ok(channels
        .into_iter()
        .filter(|(channel, _)| matches(*channel, &term))
        .map(|(channel, streams)| {
            let mut film = Film {
                key: channel.title.into(),
                title: channel.title.into(),
                genre: channel.genre.into(),
                note: "直播".into(),
                image: streams.image,
                lines: streams
                    .urls
                    .into_iter()
                    .enumerate()
                    .map(|(n, url)| single(&format!("线路 {}", n + 1), url.into()))
                    .collect(),
                ..Default::default()
            };
            film.canonical = Some(kuritv_catalog::canonicalize_film(&film, "m3u"));
            film
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn m3u_handles_duplicates_and_relative_paths() {
        let m="#EXTM3U\n#EXTINF:-1 group-title=\"综合\",CCTV-1\n#EXTVLCOPT:test\nlive/1.m3u8\n#EXTINF:-1,CCTV-1\nlive/1.m3u8";
        let base = remote("https://site.test/tv/index.m3u").unwrap();
        let films = playlist(&base, m, "央视1").unwrap();
        assert_eq!(films.len(), 1);
        assert_eq!(films[0].key, "CCTV-1 综合");
        assert_eq!(films[0].lines.len(), 1);
        assert_eq!(
            films[0].lines[0].episodes[0].url,
            "https://site.test/tv/live/1.m3u8"
        );
        assert!(playlist(&base, "<html>", "").is_err());
    }

    #[test]
    fn rejects_single_hls_and_bad_playlists() {
        let base = remote("https://site.test/tv/index.m3u").unwrap();
        for body in [
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nlow.m3u8",
            "#EXTM3U\n#EXTINF:3,video\nfile:///a.mp4",
            "#EXTM3U\n",
        ] {
            assert!(playlist(&base, body, "").is_err());
        }
        let body = "#EXTM3U\n#EXTINF:-1 group-title=\"News, Local\",CCTV-1 综合\nstream.m3u8\n#EXTINF:-1,CCTV-10\n10.m3u8";
        let rows = playlist(&base, body, "央视 1").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "CCTV-1 综合");
        assert!(playlist(&base, body, "不匹配").unwrap().is_empty());
    }

    fn parse(body: &str, query: &str) -> Result<Vec<Film>> {
        playlist(
            &Url::parse("https://station.test/live/list.m3u").unwrap(),
            body,
            query,
        )
    }

    #[test]
    fn exact_cctv_numbers_and_variants_are_separate() {
        let body = r#"#EXTM3U
#EXTINF:-1 tvg-id="CCTV1.cn@HD",CCTV-1 HD (1080p)
one.m3u8
#EXTINF:-1,CCTV-10
ten.m3u8
#EXTINF:-1,CCTV4
four.m3u8
#EXTINF:-1 tvg-name="CCTV4",CCTV4K
four-k.m3u8
#EXTINF:-1,CCTV-5
five.m3u8
#EXTINF:-1 tvg-name="CCTV5",CCTV5+
five-plus.m3u8
#EXTINF:-1,CCTV-8
eight.m3u8
#EXTINF:-1 tvg-id="CCTV8K.cn@HD",CCTV-8K HD (1080p)
eight-k.m3u8"#;
        for (term, expected) in [
            ("央视 1", "CCTV-1 综合"),
            ("cctv-10", "CCTV-10 科教"),
            ("中央4", "CCTV-4"),
            ("CCTV4k", "CCTV-4K"),
            ("央视5", "CCTV-5 体育"),
            ("央视 5＋", "CCTV-5+ 体育赛事"),
            ("中央电视台8", "CCTV-8 电视剧"),
            ("CCTV-8K", "CCTV-8K"),
        ] {
            let rows = parse(body, term).unwrap();
            assert_eq!(rows.len(), 1, "{term}");
            assert_eq!(rows[0].title, expected);
            assert_eq!(rows[0].genre, "央视");
        }
    }

    #[test]
    fn exact_chinese_channels_merge_variants_and_prefer_https_broadcasters() {
        let body = r#"#EXTM3U
#EXTINF:-1 tvg-id="HunanTV.cn@SD" group-title="News, Local",Hunan TV (2160p)
http://other.test/stream.m3u8
#EXTINF:-1,湖南卫视高清
local.m3u8
#EXTINF:-1,湖南卫视
local.m3u8#duplicate
#EXTINF:-1 tvg-logo="https://i.ytimg.com/invalid.jpg",湖南卫视
https://channel.mgtv.com/stream.M3U8?token=a%2Bb&amp;x=1
#EXTINF:-1 tvg-id="ShandongTVQiluChannel.cn@SD",Shandong TV Qilu Channel (1080p) [Geo-blocked]
qilu.m3u8"#;
        let rows = parse(body, "").unwrap();
        assert_eq!(rows.len(), 2);
        let station = &rows[0];
        assert_eq!(station.key, "湖南卫视");
        assert_eq!(station.genre, "卫视");
        assert!(station.image.is_empty());
        assert_eq!(station.lines.len(), 3);
        for (i, line) in station.lines.iter().enumerate() {
            assert_eq!(line.name, format!("线路 {}", i + 1));
            assert_eq!(line.episodes.len(), 1);
            assert_eq!(line.episodes[0].name, "正片");
        }
        assert_eq!(
            station.lines[0].episodes[0].url,
            "https://channel.mgtv.com/stream.M3U8?token=a%2Bb&x=1"
        );
        assert_eq!(rows[1].title, "山东齐鲁");
        assert_eq!(rows[1].genre, "地方台");
        assert_eq!(parse(body, "湖南").unwrap().len(), 1);
        assert!(parse(body, "不匹配").unwrap().is_empty());
    }

    #[test]
    fn rejects_unverified_or_conflicting_channel_metadata() {
        for info in [
            "tvg-id=\"Unknown.cn@HD\",Unknown",
            "tvg-id=\"VoATVChina.cn@SD\",VoA TV China",
            "tvg-id=\"CCTVPlus1.cn@SD\",CCTV+ 1",
            "tvg-id=\"CCTV1.tw@HD\",CCTV-1",
            "tvg-id=\"CCTV10.cn@HD\",CCTV-1",
            "TVG-COUNTRY='HK',湖南卫视",
            "GROUP-TITLE=\"XXX\",CCTV-1",
            "group-title=\"Religious\",CCTV-1",
            "group-title=\"海外频道\",北京卫视",
            "group-title=\"卫视台\",凤凰中文",
            ",CCTV国际",
            ",CCTV-1\n#EXTGRP:港澳台",
            ",台湾新闻",
            ",澳门卫视",
        ] {
            let error = parse(&format!("#EXTM3U\n#EXTINF:-1 {info}\nstream.m3u8"), "").unwrap_err();
            assert!(error.to_string().contains("中国大陆"), "{info}");
        }
    }

    #[test]
    fn only_public_direct_hls_streams_survive() {
        for url in [
            "https://www.youtube.com/live.m3u8",
            "https://youtu.be/video.m3u8",
            "https://manifest.googlevideo.com/live.m3u8",
            "https://video.test/x.m3u8?url=https%3A%2F%2Fyou%74ube.com",
            "https://station.tw/stream.m3u8",
            "https://example.test/live.php?redirect=stream.m3u8",
            "https://example.test/watch",
            "https://example.test/movie.mp4",
            "file:///stream.m3u8",
            "rtmp://example.test/stream.m3u8",
            "http://127.0.0.1/stream.m3u8",
        ] {
            assert!(parse(&format!("#EXTM3U\n#EXTINF:-1,CCTV1\n{url}"), "").is_err());
        }
    }

    #[test]
    fn retains_better_lines_even_if_the_limit_was_reached() {
        let mut body = String::from("#EXTM3U\n");
        for i in 0..MAX_LINES + 5 {
            body.push_str(&format!("#EXTINF:-1,CCTV1\nhttp://stream.test/{i}.m3u8\n"));
        }
        body.push_str("#EXTINF:-1,CCTV-1\nhttps://live.cctv.com/main.m3u8");
        let rows = parse(&body, "").unwrap();
        assert_eq!(rows[0].lines.len(), MAX_LINES);
        assert_eq!(
            rows[0].lines[0].episodes[0].url,
            "https://live.cctv.com/main.m3u8"
        );
    }
}
