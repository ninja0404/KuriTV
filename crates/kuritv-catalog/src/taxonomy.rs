use crate::normalize::{is_blocked_category, to_simplified};
use kuritv_domain::SourceTaxonomy;
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RawCategory {
    pub type_id: u32,
    pub type_pid: u32,
    pub type_name: String,
}

fn match_parent_channel(name: &str) -> Option<&'static str> {
    match name {
        "电影" | "电影片" | "影片" | "影视" => Some("电影"),
        "电视剧" | "连续剧" | "剧集" => Some("电视剧"),
        "短剧" | "爽文短剧" | "微短剧" | "热门短剧" | "竖屏短剧" | "抖音短剧" => {
            Some("短剧")
        }
        "动漫" | "动漫片" | "动画" | "动画片" | "番剧" => Some("动漫"),
        "综艺" | "综艺片" | "综艺节目" => Some("综艺"),
        "纪录片" | "记录片" | "纪实" | "纪录" => Some("纪录片"),
        _ => None,
    }
}

fn match_standard_category(name: &str, parent_channel: Option<&str>) -> Option<&'static str> {
    if [
        "体育",
        "体育赛事",
        "足球",
        "篮球",
        "电影解说",
        "影视解说",
        "解说",
        "预告片",
        "预告",
        "花絮",
        "资讯",
        "明星",
    ]
    .iter()
    .any(|skip| name.contains(skip))
    {
        return None;
    }

    if parent_channel == Some("短剧") {
        if let Some(cat) = match name {
            "反转爽剧" | "反转爽文" | "爽文短剧" | "逆袭短剧" | "男频逆袭" | "战神归来" => {
                Some("反转爽剧")
            }
            "分集短剧" | "短剧" | "微短剧" | "热门短剧" | "竖屏短剧" | "短剧大全" => {
                Some("短剧")
            }
            "现代都市" | "都市" | "都市短剧" | "都市脑洞" | "都市日常" => {
                Some("现代都市")
            }
            "言情总裁" | "女频恋爱" | "现代言情" | "甜宠短剧" | "霸总短剧" | "言情" => {
                Some("言情总裁")
            }
            "穿越年代" | "年代穿越" | "穿越" | "年代" => Some("穿越年代"),
            "古装仙侠" | "古风仙侠" | "古风权谋" | "古装" | "仙侠" => {
                Some("古装仙侠")
            }
            "重生民国" | "民国短剧" | "重生" | "民国" => Some("重生民国"),
            "脑洞悬疑" | "脑洞短剧" | "悬疑" | "脑洞" => Some("脑洞悬疑"),
            _ => None,
        } {
            return Some(cat);
        }
    }

    match name {
        "国产剧" | "大陆剧" | "内地剧" | "中国剧" => Some("国产剧"),
        "欧美剧" | "美剧" | "英剧" => Some("欧美剧"),
        "韩剧" | "韩国剧" => Some("韩剧"),
        "日剧" | "日本剧" => Some("日剧"),
        "港剧" | "香港剧" => Some("港剧"),
        "台剧" | "台湾剧" => Some("台剧"),
        "泰剧" | "泰国剧" => Some("泰剧"),
        "海外剧" | "其他剧" | "新马剧" | "东南亚剧" => Some("海外剧"),

        "剧情" | "剧情片" => Some("剧情"),
        "科幻" | "科幻片" => Some("科幻"),
        "动作" | "动作片" | "武侠片" => Some("动作"),
        "喜剧" | "喜剧片" => Some("喜剧"),
        "爱情" | "爱情片" => Some("爱情"),
        "恐怖" | "恐怖片" | "惊悚片" | "惊悚" => Some("恐怖"),
        "战争" | "战争片" => Some("战争"),
        "悬疑" | "悬疑片" => Some("悬疑"),
        "犯罪" | "犯罪片" => Some("犯罪"),
        "灾难" | "灾难片" => Some("灾难"),

        "反转爽剧" | "反转爽文" | "爽文短剧" | "逆袭短剧" | "男频逆袭" => {
            Some("反转爽剧")
        }
        "分集短剧" | "微短剧" | "短剧" | "热门短剧" | "竖屏短剧" | "抖音短剧" | "短剧大全" => {
            Some("短剧")
        }
        "现代都市" | "都市短剧" | "都市脑洞" | "都市日常" => Some("现代都市"),
        "言情总裁" | "女频恋爱" | "现代言情" | "甜宠短剧" | "霸总短剧" => {
            Some("言情总裁")
        }
        "穿越年代" | "年代穿越" => Some("穿越年代"),
        "古装仙侠" | "古风仙侠" | "古风权谋" => Some("古装仙侠"),
        "重生民国" | "民国短剧" => Some("重生民国"),
        "脑洞悬疑" | "脑洞短剧" => Some("脑洞悬疑"),

        "国漫" | "国产动漫" | "大陆动漫" | "中国动漫" => Some("国漫"),
        "日韩动漫" | "日本动漫" | "韩国动漫" | "日漫" => Some("日韩动漫"),
        "欧美动漫" => Some("欧美动漫"),
        "动画电影" | "动漫电影" | "剧场版动画" => Some("动画电影"),
        "港台动漫" | "香港动漫" | "台湾动漫" => Some("港台动漫"),

        "内地综艺" | "大陆综艺" | "国产综艺" => Some("内地综艺"),
        "港台综艺" => Some("港台综艺"),
        "日韩综艺" => Some("日韩综艺"),
        "欧美综艺" => Some("欧美综艺"),

        "纪录片" | "记录片" | "纪实" | "纪录" => Some("纪录片"),
        _ => None,
    }
}

fn is_node_blocked(id: u32, nodes: &HashMap<u32, &RawCategory>) -> bool {
    let mut visited = HashSet::new();
    let mut cur = id;
    while visited.insert(cur) {
        let Some(node) = nodes.get(&cur) else {
            return false;
        };
        if is_blocked_category(&node.type_name) {
            return true;
        }
        if node.type_pid == 0 || node.type_pid == cur {
            return false;
        }
        cur = node.type_pid;
    }
    false
}

fn root_channel_of(id: u32, nodes: &HashMap<u32, &RawCategory>) -> Option<&'static str> {
    let mut visited = HashSet::new();
    let mut cur = id;
    while visited.insert(cur) {
        let node = nodes.get(&cur)?;
        let name = to_simplified(&node.type_name).trim().to_owned();
        if node.type_pid == 0 || !nodes.contains_key(&node.type_pid) {
            return match_parent_channel(&name);
        }
        if let Some(ch) = match_parent_channel(&name) {
            return Some(ch);
        }
        if node.type_pid == cur {
            break;
        }
        cur = node.type_pid;
    }
    None
}

pub fn build_source_taxonomy(
    url: &str,
    probed_at: u64,
    raw_categories: &[RawCategory],
) -> SourceTaxonomy {
    let mut by_id: HashMap<u32, &RawCategory> = HashMap::new();
    for cat in raw_categories {
        if cat.type_id > 0 {
            by_id.entry(cat.type_id).or_insert(cat);
        }
    }

    let mut valid_ids: Vec<u32> = by_id
        .keys()
        .copied()
        .filter(|&id| !is_node_blocked(id, &by_id))
        .collect();
    valid_ids.sort_unstable();

    let mut children_by_parent: BTreeMap<String, Vec<u32>> = BTreeMap::new();
    for &id in &valid_ids {
        let node = by_id[&id];
        if node.type_pid > 0 && node.type_pid != id && by_id.contains_key(&node.type_pid) {
            let mut visited = HashSet::new();
            let mut cur_pid = node.type_pid;
            while cur_pid > 0 && cur_pid != id && visited.insert(cur_pid) {
                if !by_id.contains_key(&cur_pid) || is_node_blocked(cur_pid, &by_id) {
                    break;
                }
                let list = children_by_parent.entry(cur_pid.to_string()).or_default();
                if !list.contains(&id) {
                    list.push(id);
                }
                cur_pid = by_id[&cur_pid].type_pid;
            }
        }
    }
    for list in children_by_parent.values_mut() {
        list.sort_unstable();
        list.dedup();
    }

    let mut parents: BTreeMap<String, u32> = BTreeMap::new();
    for &id in &valid_ids {
        let node = by_id[&id];
        let name = to_simplified(&node.type_name).trim().to_owned();
        let is_top_or_parent =
            node.type_pid == 0 || children_by_parent.contains_key(&id.to_string());
        if is_top_or_parent {
            if let Some(ch) = match_parent_channel(&name) {
                parents.entry(ch.to_owned()).or_insert(id);
            }
        }
    }

    let mut categories: BTreeMap<String, Vec<u32>> = BTreeMap::new();
    for &id in &valid_ids {
        let node = by_id[&id];
        let name = to_simplified(&node.type_name).trim().to_owned();
        let parent_ch = if node.type_pid > 0 {
            root_channel_of(node.type_pid, &by_id)
        } else {
            None
        };
        let is_parent_container = children_by_parent.contains_key(&id.to_string())
            && match_parent_channel(&name).is_some();
        if is_parent_container && name != "纪录片" && name != "记录片" && name != "短剧" {
            continue;
        }
        if let Some(std_cat) = match_standard_category(&name, parent_ch) {
            let entry = categories.entry(std_cat.to_owned()).or_default();
            if !entry.contains(&id) {
                entry.push(id);
            }
        }
    }
    for list in categories.values_mut() {
        list.sort_unstable();
        list.dedup();
    }

    SourceTaxonomy {
        url: url.to_owned(),
        probed_at,
        categories,
        parents,
        children_by_parent,
    }
}
