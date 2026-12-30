use kuritv_domain::ReleaseStatus;
use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

const TRAD_TO_SIMP: &[(char, char)] = &[
    ('萬', '万'),
    ('與', '与'),
    ('專', '专'),
    ('業', '业'),
    ('叢', '丛'),
    ('東', '东'),
    ('絲', '丝'),
    ('兩', '两'),
    ('嚴', '严'),
    ('喪', '丧'),
    ('個', '个'),
    ('臨', '临'),
    ('為', '为'),
    ('麗', '丽'),
    ('舉', '举'),
    ('義', '义'),
    ('樂', '乐'),
    ('喬', '乔'),
    ('習', '习'),
    ('鄉', '乡'),
    ('書', '书'),
    ('買', '买'),
    ('亂', '乱'),
    ('爭', '争'),
    ('虧', '亏'),
    ('雲', '云'),
    ('亞', '亚'),
    ('產', '产'),
    ('親', '亲'),
    ('億', '亿'),
    ('僅', '仅'),
    ('從', '从'),
    ('侖', '仑'),
    ('倉', '仓'),
    ('儀', '仪'),
    ('們', '们'),
    ('價', '价'),
    ('眾', '众'),
    ('優', '优'),
    ('會', '会'),
    ('傳', '传'),
    ('傷', '伤'),
    ('倫', '伦'),
    ('偽', '伪'),
    ('體', '体'),
    ('餘', '余'),
    ('俠', '侠'),
    ('偵', '侦'),
    ('側', '侧'),
    ('僑', '侨'),
    ('傑', '杰'),
    ('備', '备'),
    ('傢', '家'),
    ('傾', '倾'),
    ('兒', '儿'),
    ('黨', '党'),
    ('蘭', '兰'),
    ('關', '关'),
    ('興', '兴'),
    ('養', '养'),
    ('內', '内'),
    ('岡', '冈'),
    ('冊', '册'),
    ('寫', '写'),
    ('軍', '军'),
    ('農', '农'),
    ('凍', '冻'),
    ('況', '况'),
    ('涼', '凉'),
    ('淨', '净'),
    ('準', '准'),
    ('決', '决'),
    ('憑', '凭'),
    ('凱', '凯'),
    ('擊', '击'),
    ('別', '别'),
    ('刪', '删'),
    ('創', '创'),
    ('劃', '划'),
    ('劇', '剧'),
    ('劉', '刘'),
    ('劍', '剑'),
    ('劑', '剂'),
    ('辦', '办'),
    ('勸', '劝'),
    ('務', '务'),
    ('動', '动'),
    ('勵', '励'),
    ('勁', '劲'),
    ('勞', '劳'),
    ('勢', '势'),
    ('勝', '胜'),
    ('匯', '汇'),
    ('區', '区'),
    ('醫', '医'),
    ('華', '华'),
    ('協', '协'),
    ('單', '单'),
    ('賣', '卖'),
    ('衛', '卫'),
    ('卻', '却'),
    ('廠', '厂'),
    ('歷', '历'),
    ('壓', '压'),
    ('厭', '厌'),
    ('厲', '厉'),
    ('參', '参'),
    ('雙', '双'),
    ('發', '发'),
    ('變', '变'),
    ('臺', '台'),
    ('葉', '叶'),
    ('號', '号'),
    ('嘆', '叹'),
    ('聽', '听'),
    ('啟', '启'),
    ('吳', '吴'),
    ('員', '员'),
    ('嗚', '呜'),
    ('喚', '唤'),
    ('嗎', '吗'),
    ('園', '园'),
    ('圍', '围'),
    ('圖', '图'),
    ('團', '团'),
    ('圓', '圆'),
    ('國', '国'),
    ('聖', '圣'),
    ('場', '场'),
    ('壞', '坏'),
    ('塊', '块'),
    ('堅', '坚'),
    ('報', '报'),
    ('塵', '尘'),
    ('墮', '堕'),
    ('墳', '坟'),
    ('墜', '坠'),
    ('壘', '垒'),
    ('壯', '壮'),
    ('聲', '声'),
    ('處', '处'),
    ('復', '复'),
    ('夠', '够'),
    ('夢', '梦'),
    ('夥', '伙'),
    ('奪', '夺'),
    ('獎', '奖'),
    ('奮', '奋'),
    ('婦', '妇'),
    ('媽', '妈'),
    ('娛', '娱'),
    ('嬰', '婴'),
    ('孫', '孙'),
    ('學', '学'),
    ('寧', '宁'),
    ('實', '实'),
    ('審', '审'),
    ('寬', '宽'),
    ('寵', '宠'),
    ('寶', '宝'),
    ('將', '将'),
    ('尋', '寻'),
    ('對', '对'),
    ('導', '导'),
    ('爾', '尔'),
    ('層', '层'),
    ('屬', '属'),
    ('島', '岛'),
    ('嶺', '岭'),
    ('幣', '币'),
    ('帥', '帅'),
    ('師', '师'),
    ('帶', '带'),
    ('幫', '帮'),
    ('廣', '广'),
    ('莊', '庄'),
    ('慶', '庆'),
    ('庫', '库'),
    ('應', '应'),
    ('廟', '庙'),
    ('廢', '废'),
    ('開', '开'),
    ('異', '异'),
    ('棄', '弃'),
    ('張', '张'),
    ('強', '强'),
    ('彈', '弹'),
    ('歸', '归'),
    ('當', '当'),
    ('錄', '录'),
    ('徹', '彻'),
    ('徵', '征'),
    ('憶', '忆'),
    ('懷', '怀'),
    ('懸', '悬'),
    ('戀', '恋'),
    ('愛', '爱'),
    ('態', '态'),
    ('慘', '惨'),
    ('慣', '惯'),
    ('慮', '虑'),
    ('憂', '忧'),
    ('憐', '怜'),
    ('憲', '宪'),
    ('憤', '愤'),
    ('戲', '戏'),
    ('戰', '战'),
    ('執', '执'),
    ('擴', '扩'),
    ('掃', '扫'),
    ('揚', '扬'),
    ('換', '换'),
    ('揮', '挥'),
    ('損', '损'),
    ('搖', '摇'),
    ('搶', '抢'),
    ('擇', '择'),
    ('擔', '担'),
    ('據', '据'),
    ('擠', '挤'),
    ('擬', '拟'),
    ('擺', '摆'),
    ('擾', '扰'),
    ('攝', '摄'),
    ('攜', '携'),
    ('敵', '敌'),
    ('數', '数'),
    ('斂', '敛'),
    ('斷', '断'),
    ('無', '无'),
    ('時', '时'),
    ('曉', '晓'),
    ('暫', '暂'),
    ('曆', '历'),
    ('殺', '杀'),
    ('雜', '杂'),
    ('權', '权'),
    ('條', '条'),
    ('來', '来'),
    ('楊', '杨'),
    ('極', '极'),
    ('構', '构'),
    ('槍', '枪'),
    ('樓', '楼'),
    ('標', '标'),
    ('樞', '枢'),
    ('樣', '样'),
    ('樹', '树'),
    ('橋', '桥'),
    ('機', '机'),
    ('橫', '横'),
    ('檔', '档'),
    ('檢', '检'),
    ('櫃', '柜'),
    ('櫻', '樱'),
    ('欄', '栏'),
    ('歡', '欢'),
    ('歲', '岁'),
    ('殘', '残'),
    ('毀', '毁'),
    ('畢', '毕'),
    ('氣', '气'),
    ('沒', '没'),
    ('沖', '冲'),
    ('洩', '泄'),
    ('測', '测'),
    ('湯', '汤'),
    ('滅', '灭'),
    ('滿', '满'),
    ('漁', '渔'),
    ('漢', '汉'),
    ('潔', '洁'),
    ('潛', '潜'),
    ('濃', '浓'),
    ('澤', '泽'),
    ('濟', '济'),
    ('濤', '涛'),
    ('濫', '滥'),
    ('濱', '滨'),
    ('灣', '湾'),
    ('災', '灾'),
    ('煉', '炼'),
    ('煙', '烟'),
    ('煩', '烦'),
    ('熱', '热'),
    ('燈', '灯'),
    ('燒', '烧'),
    ('營', '营'),
    ('爛', '烂'),
    ('爺', '爷'),
    ('牆', '墙'),
    ('獨', '独'),
    ('獄', '狱'),
    ('獵', '猎'),
    ('獸', '兽'),
    ('獻', '献'),
    ('現', '现'),
    ('環', '环'),
    ('畫', '画'),
    ('瘋', '疯'),
    ('療', '疗'),
    ('盡', '尽'),
    ('監', '监'),
    ('盤', '盘'),
    ('盧', '卢'),
    ('睜', '睁'),
    ('瞞', '瞒'),
    ('矚', '瞩'),
    ('矯', '矫'),
    ('確', '确'),
    ('碼', '码'),
    ('禮', '礼'),
    ('禍', '祸'),
    ('祿', '禄'),
    ('禪', '禅'),
    ('離', '离'),
    ('種', '种'),
    ('稱', '称'),
    ('穩', '稳'),
    ('積', '积'),
    ('窮', '穷'),
    ('窺', '窥'),
    ('競', '竞'),
    ('筆', '笔'),
    ('築', '筑'),
    ('籌', '筹'),
    ('簽', '签'),
    ('簡', '简'),
    ('節', '节'),
    ('範', '范'),
    ('籃', '篮'),
    ('籬', '篱'),
    ('類', '类'),
    ('糧', '粮'),
    ('紅', '红'),
    ('約', '约'),
    ('級', '级'),
    ('紀', '纪'),
    ('純', '纯'),
    ('紙', '纸'),
    ('紛', '纷'),
    ('納', '纳'),
    ('紐', '纽'),
    ('線', '线'),
    ('組', '组'),
    ('細', '细'),
    ('終', '终'),
    ('經', '经'),
    ('結', '结'),
    ('給', '给'),
    ('絡', '络'),
    ('絕', '绝'),
    ('統', '统'),
    ('綁', '绑'),
    ('維', '维'),
    ('網', '网'),
    ('緊', '紧'),
    ('緒', '绪'),
    ('練', '练'),
    ('編', '编'),
    ('緣', '缘'),
    ('縫', '缝'),
    ('縮', '缩'),
    ('縱', '纵'),
    ('總', '总'),
    ('績', '绩'),
    ('織', '织'),
    ('繞', '绕'),
    ('繪', '绘'),
    ('繼', '继'),
    ('續', '续'),
    ('纏', '缠'),
    ('羅', '罗'),
    ('聯', '联'),
    ('聰', '聪'),
    ('職', '职'),
    ('肅', '肃'),
    ('腦', '脑'),
    ('腳', '脚'),
    ('脫', '脱'),
    ('臉', '脸'),
    ('臘', '腊'),
    ('舊', '旧'),
    ('艦', '舰'),
    ('艙', '舱'),
    ('艱', '艰'),
    ('艷', '艳'),
    ('藝', '艺'),
    ('藍', '蓝'),
    ('藥', '药'),
    ('蘇', '苏'),
    ('蟲', '虫'),
    ('蝕', '蚀'),
    ('螢', '萤'),
    ('蠟', '蜡'),
    ('補', '补'),
    ('裝', '装'),
    ('製', '制'),
    ('複', '复'),
    ('褲', '裤'),
    ('襲', '袭'),
    ('見', '见'),
    ('規', '规'),
    ('覓', '觅'),
    ('視', '视'),
    ('覺', '觉'),
    ('覽', '览'),
    ('觀', '观'),
    ('觸', '触'),
    ('計', '计'),
    ('訊', '讯'),
    ('記', '记'),
    ('設', '设'),
    ('訪', '访'),
    ('評', '评'),
    ('詞', '词'),
    ('話', '话'),
    ('語', '语'),
    ('誤', '误'),
    ('說', '说'),
    ('請', '请'),
    ('諾', '诺'),
    ('讀', '读'),
    ('讓', '让'),
    ('讚', '赞'),
    ('貝', '贝'),
    ('貞', '贞'),
    ('負', '负'),
    ('財', '财'),
    ('貢', '贡'),
    ('貧', '贫'),
    ('貨', '货'),
    ('貫', '贯'),
    ('責', '责'),
    ('貴', '贵'),
    ('費', '费'),
    ('貼', '贴'),
    ('貿', '贸'),
    ('賀', '贺'),
    ('資', '资'),
    ('賦', '赋'),
    ('質', '质'),
    ('賬', '账'),
    ('賭', '赌'),
    ('賴', '赖'),
    ('賺', '赚'),
    ('賽', '赛'),
    ('贈', '赠'),
    ('贊', '赞'),
    ('贏', '赢'),
    ('趙', '赵'),
    ('趕', '赶'),
    ('跡', '迹'),
    ('週', '周'),
    ('進', '进'),
    ('遠', '远'),
    ('違', '违'),
    ('連', '连'),
    ('選', '选'),
    ('遺', '遗'),
    ('還', '还'),
    ('邊', '边'),
    ('達', '达'),
    ('適', '适'),
    ('鄰', '邻'),
    ('釋', '释'),
    ('裏', '里'),
    ('裡', '里'),
    ('針', '针'),
    ('鋼', '钢'),
    ('錢', '钱'),
    ('錯', '错'),
    ('鎮', '镇'),
    ('鏡', '镜'),
    ('鐘', '钟'),
    ('鐵', '铁'),
    ('鑄', '铸'),
    ('鑑', '鉴'),
    ('長', '长'),
    ('門', '门'),
    ('閃', '闪'),
    ('閉', '闭'),
    ('閒', '闲'),
    ('間', '间'),
    ('閣', '阁'),
    ('閱', '阅'),
    ('闡', '阐'),
    ('闢', '辟'),
    ('陽', '阳'),
    ('陰', '阴'),
    ('陣', '阵'),
    ('階', '阶'),
    ('陸', '陆'),
    ('陳', '陈'),
    ('際', '际'),
    ('險', '险'),
    ('隨', '随'),
    ('隱', '隐'),
    ('隻', '只'),
    ('雞', '鸡'),
    ('難', '难'),
    ('電', '电'),
    ('靈', '灵'),
    ('靜', '静'),
    ('響', '响'),
    ('頁', '页'),
    ('頂', '顶'),
    ('項', '项'),
    ('順', '顺'),
    ('須', '须'),
    ('頑', '顽'),
    ('頓', '顿'),
    ('預', '预'),
    ('領', '领'),
    ('頗', '颇'),
    ('頻', '频'),
    ('題', '题'),
    ('額', '额'),
    ('顏', '颜'),
    ('願', '愿'),
    ('顧', '顾'),
    ('顯', '显'),
    ('風', '风'),
    ('飄', '飘'),
    ('飛', '飞'),
    ('飢', '饥'),
    ('飯', '饭'),
    ('飲', '饮'),
    ('飾', '饰'),
    ('飽', '饱'),
    ('館', '馆'),
    ('馬', '马'),
    ('駁', '驳'),
    ('駐', '驻'),
    ('駕', '驾'),
    ('駿', '骏'),
    ('騎', '骑'),
    ('騙', '骗'),
    ('騷', '骚'),
    ('驅', '驱'),
    ('驗', '验'),
    ('驚', '惊'),
    ('髮', '发'),
    ('鬧', '闹'),
    ('鬥', '斗'),
    ('鬱', '郁'),
    ('魚', '鱼'),
    ('魯', '鲁'),
    ('鮮', '鲜'),
    ('鯨', '鲸'),
    ('鱷', '鳄'),
    ('鳥', '鸟'),
    ('鳳', '凤'),
    ('鳴', '鸣'),
    ('鴨', '鸭'),
    ('鴻', '鸿'),
    ('鵝', '鹅'),
    ('鷹', '鹰'),
    ('麥', '麦'),
    ('麵', '面'),
    ('黃', '黄'),
    ('點', '点'),
    ('齊', '齐'),
    ('齒', '齿'),
    ('齡', '龄'),
    ('龍', '龙'),
    ('龜', '龟'),
    ('證', '证'),
    ('証', '证'),
    ('誠', '诚'),
    ('詩', '诗'),
    ('試', '试'),
    ('詳', '详'),
    ('誰', '谁'),
    ('課', '课'),
    ('調', '调'),
    ('談', '谈'),
    ('謀', '谋'),
    ('謊', '谎'),
    ('謎', '谜'),
    ('謝', '谢'),
    ('謹', '谨'),
    ('護', '护'),
    ('譽', '誉'),
    ('許', '许'),
    ('訴', '诉'),
    ('診', '诊'),
    ('討', '讨'),
    ('訓', '训'),
    ('訛', '讹'),
    ('該', '该'),
    ('誅', '诛'),
    ('後', '后'),
    ('過', '过'),
    ('這', '这'),
    ('銀', '银'),
    ('貓', '猫'),
    ('獅', '狮'),
];

fn trad_map() -> &'static HashMap<char, char> {
    static MAP: std::sync::OnceLock<HashMap<char, char>> = std::sync::OnceLock::new();
    MAP.get_or_init(|| {
        let mut m = HashMap::with_capacity(TRAD_TO_SIMP.len());
        for &(k, v) in TRAD_TO_SIMP {
            m.insert(k, v);
        }
        m
    })
}

fn simplify_char(ch: char, map: &HashMap<char, char>) -> char {
    if ch.is_ascii() {
        return ch;
    }
    match ch {
        '\u{3000}' => ' ',
        '\u{FF01}'..='\u{FF5E}' => char::from_u32(ch as u32 - 0xFEE0).unwrap_or(ch),
        _ => *map.get(&ch).unwrap_or(&ch),
    }
}

pub fn to_simplified(input: &str) -> String {
    let map = trad_map();
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        out.push(simplify_char(ch, map));
    }
    out
}

pub fn compact_norm(input: &str) -> String {
    let map = trad_map();
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let mapped = simplify_char(ch, map);
        if mapped.is_alphanumeric() {
            if mapped.is_ascii() {
                out.push(mapped.to_ascii_lowercase());
            } else {
                out.extend(mapped.to_lowercase());
            }
        }
    }
    out
}

pub fn current_year() -> u16 {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(1_767_225_600);
    let days = (secs / 86_400) as i64 + 719_468;
    let era = days.div_euclid(146_097);
    let doe = days.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let mut y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    u16::try_from(y).unwrap_or(2026)
}

pub fn clean_douban_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let id = trimmed.parse::<u64>().ok()?;
    if !(1_000_000..=99_999_999).contains(&id) {
        return None;
    }
    let norm = id.to_string();
    let bytes = norm.as_bytes();
    if bytes.windows(2).all(|w| w[0] == w[1])
        || bytes[1..].iter().all(|&b| b == b'0')
        || bytes.windows(2).all(|w| w[1] == w[0] + 1)
        || bytes.windows(2).all(|w| w[0] == w[1] + 1)
    {
        return None;
    }
    Some(norm)
}

pub(crate) fn contains_ascii_word(haystack: &str, word: &str) -> bool {
    let bytes = haystack.as_bytes();
    let needle = word.as_bytes();
    if needle.is_empty() || bytes.len() < needle.len() {
        return false;
    }
    let mut pos = 0;
    while let Some(idx) = haystack[pos..].find(word) {
        let start = pos + idx;
        let end = start + needle.len();
        let before_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let after_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        pos = start + 1;
    }
    false
}

const BLOCKED_CATEGORY_TERMS: &[&str] = &[
    "理论",
    "伦理",
    "成人",
    "情色",
    "色情",
    "擦边",
    "里番",
    "三级",
    "写真",
    "两性",
    "福利",
    "午夜",
    "限制级",
    "无码",
    "有码",
    "麻豆",
    "糖心",
    "果冻传媒",
    "星空传媒",
    "天美传媒",
    "精东影业",
    "杏吧",
    "91制片",
    "探花",
    "自拍",
    "偷拍",
    "自慰",
    "乱伦",
    "人妻",
    "熟女",
    "巨乳",
    "丝袜",
    "制服诱惑",
    "调教",
    "潮吹",
    "中出",
    "颜射",
    "口交",
    "肛交",
    "群交",
    "露出",
    "约炮",
    "女优",
    "肉番",
    "18禁",
    "r18",
    "18+",
    "激情",
    "香艳",
    "热舞",
    "美女视频",
    "色诱",
    "韩国bj",
    "女主播",
    "大秀",
    "国产传媒",
    "日本av",
    "国产av",
    "欧美av",
    "av解说",
    "h漫",
    "本子",
];

const BLOCKED_CATEGORY_ASCII_WORDS: &[&str] =
    &["av", "jav", "xxx", "porn", "hentai", "adult", "nsfw"];

const BLOCKED_TITLE_TERMS: &[&str] = &[
    "伦理片",
    "理论片",
    "三级片",
    "香港三级",
    "台湾三级",
    "韩国三级",
    "日本三级",
    "成人片",
    "情色片",
    "色情片",
    "里番",
    "无码",
    "有码",
    "麻豆传媒",
    "糖心vlog",
    "果冻传媒",
    "星空传媒",
    "天美传媒",
    "精东影业",
    "91制片",
    "偷拍自拍",
    "自拍偷拍",
    "探花",
    "女优",
    "av女优",
    "日本av",
    "国产av",
    "欧美av",
    "潮吹",
    "颜射",
    "口交",
    "肛交",
    "群交",
    "中出",
    "18禁",
    "r18",
    "两性课堂",
    "写真福利",
    "擦边福利",
    "巨乳",
    "丝袜诱惑",
    "制服诱惑",
    "肉番",
];

const BLOCKED_TITLE_ASCII_WORDS: &[&str] = &["jav", "xxx", "porn", "hentai", "nsfw"];

pub fn is_blocked_category(raw: &str) -> bool {
    let s = to_simplified(raw).to_ascii_lowercase();
    if s.trim().is_empty() {
        return false;
    }
    BLOCKED_CATEGORY_TERMS.iter().any(|t| s.contains(t))
        || BLOCKED_CATEGORY_ASCII_WORDS
            .iter()
            .any(|w| contains_ascii_word(&s, w))
}

pub fn is_blocked_film(title: &str, genre: &str, tags: &str, sub_title: Option<&str>) -> bool {
    if is_blocked_category(genre) || is_blocked_category(tags) {
        return true;
    }
    for field in [Some(title), sub_title].into_iter().flatten() {
        let s = to_simplified(field).to_ascii_lowercase();
        if BLOCKED_TITLE_TERMS.iter().any(|t| s.contains(t))
            || BLOCKED_TITLE_ASCII_WORDS
                .iter()
                .any(|w| contains_ascii_word(&s, w))
        {
            return true;
        }
    }
    false
}

pub fn parse_duration_seconds(raw: &str) -> Option<u32> {
    let s = to_simplified(raw).trim().to_ascii_lowercase();
    if s.is_empty() {
        return None;
    }
    if s.contains(':') {
        let parts: Vec<u32> = s
            .split(':')
            .map(|p| p.trim().parse::<u32>().ok())
            .collect::<Option<Vec<_>>>()?;
        let secs = match parts.as_slice() {
            [m, sec] if *sec < 60 => m.checked_mul(60)?.checked_add(*sec)?,
            [h, m, sec] if *m < 60 && *sec < 60 => h
                .checked_mul(3600)?
                .checked_add(m.checked_mul(60)?)?
                .checked_add(*sec)?,
            _ => return None,
        };
        return (1..=86_400 * 3).contains(&secs).then_some(secs);
    }

    if s.bytes().all(|b| b.is_ascii_digit()) {
        let n = s.parse::<u32>().ok()?;
        if n == 0 {
            return None;
        }
        let secs = if n <= 600 { n * 60 } else { n };
        return (1..=86_400 * 3).contains(&secs).then_some(secs);
    }

    let mut total: f64 = 0.0;
    let mut matched = false;
    let mut idx = 0;
    let bytes = s.as_bytes();
    while idx < bytes.len() {
        if bytes[idx].is_ascii_digit() {
            let start = idx;
            while idx < bytes.len() && (bytes[idx].is_ascii_digit() || bytes[idx] == b'.') {
                idx += 1;
            }
            let num: f64 = s[start..idx].parse().ok()?;
            let rest = s[idx..].trim_start();
            if let Some(after) = rest
                .strip_prefix("小时")
                .or_else(|| rest.strip_prefix("hours"))
                .or_else(|| rest.strip_prefix("hour"))
                .or_else(|| rest.strip_prefix("hrs"))
                .or_else(|| rest.strip_prefix("hr"))
                .or_else(|| rest.strip_prefix('时'))
                .or_else(|| rest.strip_prefix('h'))
            {
                total += num * 3600.0;
                matched = true;
                idx = s.len() - after.len();
            } else if let Some(after) = rest
                .strip_prefix("分钟")
                .or_else(|| rest.strip_prefix("mins"))
                .or_else(|| rest.strip_prefix("min"))
                .or_else(|| rest.strip_prefix('分'))
                .or_else(|| rest.strip_prefix('m'))
            {
                total += num * 60.0;
                matched = true;
                idx = s.len() - after.len();
            } else if let Some(after) = rest
                .strip_prefix("秒钟")
                .or_else(|| rest.strip_prefix("secs"))
                .or_else(|| rest.strip_prefix("sec"))
                .or_else(|| rest.strip_prefix('秒'))
                .or_else(|| rest.strip_prefix('s'))
            {
                total += num;
                matched = true;
                idx = s.len() - after.len();
            }
        } else {
            idx += s[idx..].chars().next().map_or(1, char::len_utf8);
        }
    }
    if !matched {
        return None;
    }
    let secs = total.round() as u32;
    (1..=86_400 * 3).contains(&secs).then_some(secs)
}

pub fn normalize_year(year: &str, release_date: Option<&str>) -> Option<u16> {
    let max_year = current_year().saturating_add(1);
    let parse_candidate = |text: &str| -> Option<u16> {
        let s = to_simplified(text);
        let trimmed = s.trim();
        if trimmed.len() >= 4 && trimmed.as_bytes()[..4].iter().all(u8::is_ascii_digit) {
            let rest = trimmed[4..].trim();
            if rest.is_empty()
                || rest.starts_with('-')
                || rest.starts_with('–')
                || rest.starts_with('年')
                || rest.starts_with('/')
                || rest.starts_with('.')
            {
                let y = trimmed[..4].parse::<u16>().ok()?;
                if (1888..=max_year).contains(&y) {
                    return Some(y);
                }
            }
        }
        None
    };
    parse_candidate(year).or_else(|| release_date.and_then(parse_candidate))
}

fn parse_cn_or_arabic_num(s: &str) -> Option<u16> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return trimmed.parse::<u16>().ok().filter(|&n| n > 0);
    }
    let mut total: u16 = 0;
    let mut current: u16 = 0;
    let mut any = false;
    for ch in trimmed.chars() {
        match ch {
            '零' | '〇' => any = true,
            '一' => {
                current = 1;
                any = true;
            }
            '二' | '两' => {
                current = 2;
                any = true;
            }
            '三' => {
                current = 3;
                any = true;
            }
            '四' => {
                current = 4;
                any = true;
            }
            '五' => {
                current = 5;
                any = true;
            }
            '六' => {
                current = 6;
                any = true;
            }
            '七' => {
                current = 7;
                any = true;
            }
            '八' => {
                current = 8;
                any = true;
            }
            '九' => {
                current = 9;
                any = true;
            }
            '十' => {
                total += if current == 0 { 10 } else { current * 10 };
                current = 0;
                any = true;
            }
            '百' => {
                total += if current == 0 { 100 } else { current * 100 };
                current = 0;
                any = true;
            }
            _ => return None,
        }
    }
    if !any {
        return None;
    }
    let val = total + current;
    (val > 0).then_some(val)
}

const DECORATIVE_TOKENS: &[&str] = &[
    "4k修复版",
    "4k修复",
    "4k蓝光",
    "4k超清",
    "4k",
    "2160p",
    "1080p",
    "720p",
    "hd中字",
    "hd国语",
    "hd粤语",
    "hd高清",
    "bd中字",
    "bd国语",
    "bd粤语",
    "tc抢先版",
    "tc中字",
    "tc清晰版",
    "ts抢先版",
    "抢先版",
    "未删减版",
    "未删减",
    "导演剪辑版",
    "加长版",
    "修复版",
    "重制版",
    "高码版",
    "精校版",
    "完整版",
    "无水印",
    "国粤双语",
    "中英双字",
    "中文字幕",
    "英语中字",
    "日语中字",
    "韩语中字",
    "粤语中字",
    "国语中字",
    "双语字幕",
    "双语",
    "中字",
    "国语版",
    "粤语版",
    "普通话版",
    "原声版",
    "国语",
    "粤语",
    "普通话",
    "原声",
    "蓝光",
    "超清",
    "高清",
    "标清",
    "全集",
    "完结",
    "独播",
    "hd",
    "bd",
    "tc",
    "ts",
    "uhd",
    "fhd",
    "cam",
    "remux",
    "hdr",
    "web-dl",
    "webrip",
];

fn is_decorative_bracket_content(content: &str) -> bool {
    let lower = content.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return true;
    }
    if lower.len() == 4 && lower.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(y) = lower.parse::<u16>() {
            if (1888..=2099).contains(&y) {
                return true;
            }
        }
    }
    DECORATIVE_TOKENS.iter().any(|&tok| lower == tok)
        || lower
            .split(|c: char| c.is_whitespace() || matches!(c, '/' | '|' | '+' | ',' | '·' | '-'))
            .filter(|t| !t.is_empty())
            .all(|t| DECORATIVE_TOKENS.contains(&t))
}

pub(crate) fn extract_part_token(token: &str) -> Option<String> {
    let s = token.trim().to_ascii_lowercase();
    if s.is_empty() {
        return None;
    }
    if matches!(s.as_str(), "剧场版" | "大电影" | "电影版") {
        return Some("movie".into());
    }
    if matches!(s.as_str(), "特别篇" | "番外篇" | "番外" | "sp") {
        return Some("sp".into());
    }
    if matches!(s.as_str(), "ova" | "oad") {
        return Some("ova".into());
    }
    if matches!(s.as_str(), "最终季" | "终章" | "完结篇") {
        return Some("final".into());
    }
    if let Some(inner) = s.strip_prefix('第') {
        if let Some(num) = inner.strip_suffix('季') {
            let n = parse_cn_or_arabic_num(num)?;
            if n <= 50 {
                return Some(format!("s{n}"));
            }
        }
        if let Some(num) = inner
            .strip_suffix('部')
            .or_else(|| inner.strip_suffix('辑'))
        {
            let n = parse_cn_or_arabic_num(num)?;
            if n <= 50 {
                return Some(format!("p{n}"));
            }
        }
    }
    if let Some(rest) = s
        .strip_prefix("season")
        .or_else(|| s.strip_prefix('s'))
        .map(str::trim)
    {
        if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
            let n = rest.parse::<u16>().ok()?;
            if (1..=50).contains(&n) {
                return Some(format!("s{n}"));
            }
        }
    }
    if let Some(rest) = s
        .strip_prefix("part")
        .or_else(|| s.strip_prefix("pt."))
        .or_else(|| s.strip_prefix("pt"))
        .map(str::trim)
    {
        if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
            let n = rest.parse::<u16>().ok()?;
            if (1..=50).contains(&n) {
                return Some(format!("p{n}"));
            }
        }
    }
    match s.as_str() {
        "ⅱ" | "ii" => Some("p2".into()),
        "ⅲ" | "iii" => Some("p3".into()),
        "ⅳ" | "iv" => Some("p4".into()),
        "ⅴ" => Some("p5".into()),
        _ => None,
    }
}

fn strip_brackets(input: &str, part_key: &mut Option<String>) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let close = match chars[i] {
            '(' => Some(')'),
            '[' => Some(']'),
            '【' => Some('】'),
            '〔' => Some('〕'),
            _ => None,
        };
        if let Some(end_ch) = close {
            if let Some(rel_end) = chars[i + 1..].iter().position(|&c| c == end_ch) {
                let inner: String = chars[i + 1..i + 1 + rel_end].iter().collect();
                if let Some(pk) = extract_part_token(&inner) {
                    if part_key.is_none() {
                        *part_key = Some(pk);
                    }
                    i += rel_end + 2;
                    continue;
                }
                if is_decorative_bracket_content(&inner) {
                    i += rel_end + 2;
                    continue;
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn strip_trailing_decorators(mut s: String) -> String {
    loop {
        let trimmed = s.trim_end().to_owned();
        let lower = trimmed.to_ascii_lowercase();
        let mut stripped = false;
        for &tok in DECORATIVE_TOKENS {
            if let Some(prefix) = lower.strip_suffix(tok) {
                let boundary_ok = prefix.is_empty()
                    || prefix.ends_with(|c: char| {
                        c.is_whitespace() || matches!(c, '-' | '_' | '/' | ':' | '·')
                    })
                    || (!tok.is_ascii()
                        && prefix
                            .chars()
                            .last()
                            .is_some_and(|c| !c.is_ascii_alphanumeric()));
                let keep_prefix = trimmed[..prefix.len()].trim_end_matches(|c: char| {
                    c.is_whitespace() || matches!(c, '-' | '_' | '/' | ':' | '·')
                });
                if boundary_ok && !keep_prefix.is_empty() {
                    s = keep_prefix.to_owned();
                    stripped = true;
                    break;
                }
            }
        }
        if !stripped {
            return trimmed;
        }
    }
}

fn extract_trailing_part_key(input: &str) -> (String, Option<String>) {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return (String::new(), None);
    }

    for (suffix, key) in [
        ("剧场版", "movie"),
        ("大电影", "movie"),
        ("电影版", "movie"),
        ("特别篇", "sp"),
        ("番外篇", "sp"),
        ("最终季", "final"),
        ("完结篇", "final"),
    ] {
        if let Some(prefix) = trimmed.strip_suffix(suffix) {
            let base = prefix.trim_end_matches(|c: char| {
                c.is_whitespace() || matches!(c, ':' | '：' | '-' | '_' | '·' | '/')
            });
            if !base.is_empty() {
                return (base.to_owned(), Some(key.into()));
            }
        }
    }

    if let Some(pos) = trimmed.rfind('第') {
        let tail = &trimmed[pos..];
        if let Some(pk) = extract_part_token(tail) {
            let base = trimmed[..pos].trim_end_matches(|c: char| {
                c.is_whitespace() || matches!(c, ':' | '：' | '-' | '_' | '·' | '/')
            });
            if !base.is_empty() {
                return (base.to_owned(), Some(pk));
            }
        }
    }

    let parts: Vec<&str> = trimmed.split_whitespace().collect();
    if parts.len() >= 2 {
        let last = parts[parts.len() - 1];
        if let Some(pk) = extract_part_token(last) {
            let base = parts[..parts.len() - 1].join(" ");
            if !base.is_empty() {
                return (base, Some(pk));
            }
        }
        if parts.len() >= 3 {
            let last_two = format!("{} {}", parts[parts.len() - 2], last);
            if let Some(pk) = extract_part_token(&last_two) {
                let base = parts[..parts.len() - 2].join(" ");
                if !base.is_empty() {
                    return (base, Some(pk));
                }
            }
        }
    }

    for (roman, pk) in [
        ('Ⅱ', "p2"),
        ('Ⅲ', "p3"),
        ('Ⅳ', "p4"),
        ('Ⅴ', "p5"),
        ('ⅱ', "p2"),
        ('ⅲ', "p3"),
        ('ⅳ', "p4"),
        ('ⅴ', "p5"),
    ] {
        if let Some(prefix) = trimmed.strip_suffix(roman) {
            let base = prefix.trim_end();
            if !base.is_empty() {
                return (base.to_owned(), Some(pk.into()));
            }
        }
    }

    let digit_start = trimmed.rfind(|c: char| !c.is_ascii_digit()).map_or(0, |i| {
        i + trimmed[i..].chars().next().map_or(1, char::len_utf8)
    });
    if digit_start > 0 && digit_start < trimmed.len() {
        let num_str = &trimmed[digit_start..];
        let prefix = &trimmed[..digit_start];
        if num_str.len() <= 2 && !prefix.ends_with('-') && !prefix.ends_with('/') {
            if let Ok(n) = num_str.parse::<u16>() {
                if (2..=20).contains(&n) {
                    let base = prefix.trim_end();
                    let prev_char = base.chars().last();
                    let ok_boundary = prefix.ends_with(char::is_whitespace)
                        || prev_char.is_some_and(|c| !c.is_ascii_alphanumeric());
                    if ok_boundary && !base.is_empty() {
                        return (base.to_owned(), Some(format!("p{n}")));
                    }
                }
            }
        }
    }

    (trimmed.to_owned(), None)
}

fn format_norm_title(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_space = false;
    let mut prev_ascii = false;
    for ch in input.chars() {
        if ch.is_alphanumeric() {
            let is_ascii = ch.is_ascii_alphanumeric();
            if prev_space && prev_ascii && is_ascii && !out.is_empty() {
                out.push(' ');
            }
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
            prev_ascii = is_ascii;
        } else if ch == '-' && prev_ascii {
            out.push('-');
            prev_space = false;
            prev_ascii = false;
        } else if ch.is_whitespace() || matches!(ch, '·' | ':' | '/' | '_') {
            prev_space = true;
        }
    }
    out.trim_matches('-').to_owned()
}

pub fn normalize_title_and_part(raw: &str, keep_live_numbers: bool) -> (String, Option<String>) {
    let simp = to_simplified(raw).trim().to_owned();
    if simp.is_empty() {
        return (String::new(), None);
    }
    if keep_live_numbers {
        let mut dummy = None;
        let stripped = strip_brackets(&simp, &mut dummy);
        let cleaned = stripped.trim().to_owned();
        return (cleaned, None);
    }
    let mut part_key = None;
    let without_brackets = strip_brackets(&simp, &mut part_key);
    let without_decorators = strip_trailing_decorators(without_brackets);
    let (base, extracted_part) = if part_key.is_none() {
        extract_trailing_part_key(&without_decorators)
    } else {
        (without_decorators, None)
    };
    if part_key.is_none() {
        part_key = extracted_part;
    }
    let base = strip_trailing_decorators(base);
    let norm = format_norm_title(&base);
    if norm.is_empty() {
        (format_norm_title(&simp), None)
    } else {
        (norm, part_key)
    }
}

fn push_unique(vec: &mut Vec<String>, item: &str) {
    if !item.is_empty() && !vec.iter().any(|x| x == item) {
        vec.push(item.to_owned());
    }
}

fn map_region_token(tok: &str, out: &mut Vec<String>) {
    let t = tok.trim();
    if t.is_empty() {
        return;
    }
    match t {
        "内地" | "大陆" | "中国大陆" | "中国内地" | "中国" | "国产" | "华语" | "china" | "cn" => {
            push_unique(out, "内地")
        }
        "香港" | "中国香港" | "港产" | "港剧" | "hk" => push_unique(out, "中国香港"),
        "台湾" | "中国台湾" | "台剧" | "tw" => push_unique(out, "中国台湾"),
        "澳门" | "中国澳门" => push_unique(out, "中国澳门"),
        "港台" => {
            push_unique(out, "中国香港");
            push_unique(out, "中国台湾");
        }
        "日韩" => {
            push_unique(out, "日本");
            push_unique(out, "韩国");
        }
        "美国" | "美剧" | "usa" | "us" => push_unique(out, "美国"),
        "日本" | "日剧" | "日漫" | "jp" => push_unique(out, "日本"),
        "韩国" | "韩剧" | "南韩" | "kr" => push_unique(out, "韩国"),
        "泰国" | "泰剧" => push_unique(out, "泰国"),
        "英国" | "英剧" | "uk" => push_unique(out, "英国"),
        "法国" | "法剧" => push_unique(out, "法国"),
        "印度" => push_unique(out, "印度"),
        "德国" => push_unique(out, "德国"),
        "加拿大" => push_unique(out, "加拿大"),
        "西班牙" => push_unique(out, "西班牙"),
        "意大利" => push_unique(out, "意大利"),
        "澳大利亚" | "澳洲" => push_unique(out, "澳大利亚"),
        "俄罗斯" | "苏联" => push_unique(out, "俄罗斯"),
        "新西兰" => push_unique(out, "新西兰"),
        "爱尔兰" => push_unique(out, "爱尔兰"),
        "新加坡" | "新马" => push_unique(out, "新加坡"),
        "马来西亚" => push_unique(out, "马来西亚"),
        "印度尼西亚" | "印尼" => push_unique(out, "印度尼西亚"),
        "菲律宾" => push_unique(out, "菲律宾"),
        "越南" => push_unique(out, "越南"),
        "土耳其" => push_unique(out, "土耳其"),
        "伊朗" => push_unique(out, "伊朗"),
        "巴西" => push_unique(out, "巴西"),
        "墨西哥" => push_unique(out, "墨西哥"),
        "阿根廷" => push_unique(out, "阿根廷"),
        "丹麦" => push_unique(out, "丹麦"),
        "瑞典" => push_unique(out, "瑞典"),
        "挪威" => push_unique(out, "挪威"),
        "芬兰" => push_unique(out, "芬兰"),
        "荷兰" => push_unique(out, "荷兰"),
        "瑞士" => push_unique(out, "瑞士"),
        "比利时" => push_unique(out, "比利时"),
        "波兰" => push_unique(out, "波兰"),
        "奥地利" => push_unique(out, "奥地利"),
        "捷克" => push_unique(out, "捷克"),
        "南非" => push_unique(out, "南非"),
        "欧美" => push_unique(out, "欧美"),
        _ => {}
    }
}

pub fn normalize_regions(area: &str, genre: &str) -> Vec<String> {
    let mut out = Vec::new();
    let simp_area = to_simplified(area).to_ascii_lowercase();
    for tok in simp_area.split(|c: char| {
        c.is_whitespace() || matches!(c, ',' | '，' | '、' | '/' | '／' | '|' | '｜' | ';' | '；')
    }) {
        map_region_token(tok, &mut out);
    }
    if out.is_empty() {
        let simp_genre = to_simplified(genre);
        let inferred = match simp_genre.trim() {
            "国产剧" | "大陆剧" | "内地剧" | "国漫" | "国产动漫" | "大陆动漫" | "内地综艺"
            | "大陆综艺" | "国产综艺" => Some("内地"),
            "港剧" | "香港剧" => Some("中国香港"),
            "台剧" | "台湾剧" => Some("中国台湾"),
            "韩剧" | "韩国剧" => Some("韩国"),
            "日剧" | "日本剧" => Some("日本"),
            "泰剧" | "泰国剧" => Some("泰国"),
            "美剧" => Some("美国"),
            "英剧" => Some("英国"),
            "港台综艺" | "港台动漫" => {
                push_unique(&mut out, "中国香港");
                push_unique(&mut out, "中国台湾");
                None
            }
            "日韩动漫" | "日韩综艺" => {
                push_unique(&mut out, "日本");
                push_unique(&mut out, "韩国");
                None
            }
            "欧美剧" | "欧美动漫" | "欧美综艺" => Some("欧美"),
            _ => None,
        };
        if let Some(r) = inferred {
            push_unique(&mut out, r);
        }
    }
    out
}

const SKIP_GENRE_TOKENS: &[&str] = &[
    "电影",
    "电影片",
    "电视剧",
    "连续剧",
    "剧集",
    "动漫",
    "动漫片",
    "综艺",
    "综艺片",
    "短剧",
    "微短剧",
    "分集短剧",
    "爽文短剧",
    "热门短剧",
    "国产剧",
    "大陆剧",
    "内地剧",
    "欧美剧",
    "美剧",
    "韩剧",
    "日剧",
    "港剧",
    "台剧",
    "泰剧",
    "海外剧",
    "国漫",
    "国产动漫",
    "日韩动漫",
    "欧美动漫",
    "港台动漫",
    "内地综艺",
    "港台综艺",
    "日韩综艺",
    "欧美综艺",
    "中国大陆",
    "中国内地",
    "中国香港",
    "中国台湾",
    "内地",
    "大陆",
    "香港",
    "台湾",
    "美国",
    "日本",
    "韩国",
    "泰国",
    "英国",
    "法国",
    "欧美",
    "日韩",
    "港台",
    "国产",
    "华语",
    "未知",
    "暂无",
    "其他",
    "其它",
    "未分类",
    "高清",
    "超清",
    "蓝光",
    "完结",
    "免费",
    "在线观看",
    "电影解说",
    "影视解说",
    "预告片",
    "体育赛事",
    "正片",
    "hd",
    "bd",
    "4k",
];

fn canonical_genre_token(raw: &str) -> Option<&'static str> {
    match raw {
        "动作" | "动作片" | "武打" | "武打片" => Some("动作"),
        "喜剧" | "喜剧片" => Some("喜剧"),
        "搞笑" => Some("搞笑"),
        "爱情" | "爱情片" | "言情" => Some("爱情"),
        "科幻" | "科幻片" => Some("科幻"),
        "恐怖" | "恐怖片" => Some("恐怖"),
        "惊悚" | "惊悚片" => Some("惊悚"),
        "剧情" | "剧情片" => Some("剧情"),
        "战争" | "战争片" => Some("战争"),
        "悬疑" | "悬疑片" => Some("悬疑"),
        "犯罪" | "犯罪片" => Some("犯罪"),
        "灾难" | "灾难片" => Some("灾难"),
        "奇幻" | "奇幻片" | "魔幻" | "魔幻片" => Some("奇幻"),
        "玄幻" => Some("玄幻"),
        "冒险" | "冒险片" => Some("冒险"),
        "武侠" | "武侠片" => Some("武侠"),
        "仙侠" => Some("仙侠"),
        "古装" | "古装片" => Some("古装"),
        "古风" => Some("古风"),
        "都市" | "现代都市" | "现代" => Some("都市"),
        "家庭" | "家庭片" => Some("家庭"),
        "青春" | "青春片" => Some("青春"),
        "校园" => Some("校园"),
        "历史" | "历史片" => Some("历史"),
        "年代" => Some("年代"),
        "谍战" => Some("谍战"),
        "职场" => Some("职场"),
        "医疗" => Some("医疗"),
        "农村" => Some("农村"),
        "传记" | "传记片" => Some("传记"),
        "音乐" | "音乐片" | "歌舞" | "歌舞片" => Some("音乐"),
        "动画" | "动画片" | "动画电影" | "动漫电影" => Some("动画"),
        "热血" => Some("热血"),
        "恋爱" => Some("恋爱"),
        "日常" => Some("日常"),
        "治愈" => Some("治愈"),
        "运动" | "运动片" => Some("运动"),
        "机战" => Some("机战"),
        "少儿" | "儿童" | "儿童片" => Some("少儿"),
        "真人秀" => Some("真人秀"),
        "脱口秀" => Some("脱口秀"),
        "访谈" => Some("访谈"),
        "竞技" => Some("竞技"),
        "选秀" => Some("选秀"),
        "游戏" => Some("游戏"),
        "旅行" | "旅游" => Some("旅行"),
        "生活" => Some("生活"),
        "美食" => Some("美食"),
        "亲子" => Some("亲子"),
        "情感" => Some("情感"),
        "晚会" => Some("晚会"),
        "舞蹈" => Some("舞蹈"),
        "文化" => Some("文化"),
        "相声" => Some("相声"),
        "户外" => Some("户外"),
        "自然" => Some("自然"),
        "动物" => Some("动物"),
        "人文" => Some("人文"),
        "社会" => Some("社会"),
        "科技" => Some("科技"),
        "科学" => Some("科学"),
        "地理" => Some("地理"),
        "人物" => Some("人物"),
        "艺术" => Some("艺术"),
        "军事" => Some("军事"),
        "环境" => Some("环境"),
        "考古" => Some("考古"),
        "教育" => Some("教育"),
        "海洋" => Some("海洋"),
        "宇宙" => Some("宇宙"),
        "生态" => Some("生态"),
        "西部" | "西部片" => Some("西部"),
        "反转爽剧" | "反转爽文" => Some("反转爽剧"),
        "言情总裁" | "女频恋爱" => Some("言情总裁"),
        "穿越年代" | "年代穿越" => Some("穿越年代"),
        "古装仙侠" | "古风仙侠" => Some("古装仙侠"),
        "重生民国" => Some("重生民国"),
        "脑洞悬疑" => Some("脑洞悬疑"),
        "甜宠" => Some("甜宠"),
        "逆袭" => Some("逆袭"),
        "重生" => Some("重生"),
        "穿越" => Some("穿越"),
        "权谋" => Some("权谋"),
        "纪录片" | "记录片" | "纪实" => Some("纪录片"),
        _ => None,
    }
}

pub fn normalize_genres(genre: &str, tags: &str) -> Vec<String> {
    let mut out = Vec::new();
    for src in [genre, tags] {
        let simp = to_simplified(src);
        for raw in simp.split(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    ',' | '，' | '、' | '/' | '／' | '|' | '｜' | ';' | '；' | '#'
                )
        }) {
            let tok = raw.trim();
            if tok.is_empty() || tok.chars().count() > 10 || tok.bytes().all(|b| b.is_ascii_digit())
            {
                continue;
            }
            let lower = tok.to_ascii_lowercase();
            if SKIP_GENRE_TOKENS.contains(&lower.as_str()) || is_blocked_category(tok) {
                continue;
            }
            if let Some(std_tok) = canonical_genre_token(tok) {
                push_unique(&mut out, std_tok);
            } else if out.len() < 12 && tok.chars().count() >= 2 {
                push_unique(&mut out, tok);
            }
            if out.len() >= 12 {
                break;
            }
        }
    }
    out
}

pub fn normalize_status(note: &str) -> Option<ReleaseStatus> {
    let compact: String = to_simplified(note)
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if compact.is_empty() {
        return None;
    }
    if compact.contains("完结")
        || compact.contains("大结局")
        || compact.contains("全剧终")
        || compact.contains("合全集")
        || matches!(
            compact.as_str(),
            "全集"
                | "合集"
                | "合全集"
                | "合成版"
                | "全剧合集"
                | "短剧合集"
                | "更新全集"
                | "更新至全集"
        )
    {
        return Some(ReleaseStatus::Completed);
    }
    if let Some(rest) = compact.strip_prefix('全') {
        if let Some(digits) = rest
            .strip_suffix('集')
            .or_else(|| rest.strip_suffix('话'))
            .or_else(|| rest.strip_suffix('期'))
        {
            if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                return Some(ReleaseStatus::Completed);
            }
        }
    }
    if compact.contains("连载")
        || compact.contains("更新")
        || compact.contains("更至")
        || compact.starts_with("第")
            && (compact.ends_with('集') || compact.ends_with('话') || compact.ends_with('期'))
    {
        return Some(ReleaseStatus::Ongoing);
    }
    None
}

fn fnv1a64(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn extract_poster_sig(image: &str) -> Option<String> {
    let trimmed = image.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_query = trimmed.split(['?', '#']).next().unwrap_or(trimmed);
    let path = if let Some(pos) = without_query.find("://") {
        let rest = &without_query[pos + 3..];
        rest.find('/').map_or("", |slash| &rest[slash..])
    } else {
        without_query
    };
    let lower = path.to_ascii_lowercase();
    if lower.len() < 10 {
        return None;
    }
    let file = lower.rsplit('/').next().unwrap_or("");
    let stem = file.split('.').next().unwrap_or("");
    if stem.len() < 6
        || matches!(
            stem,
            "default" | "nopic" | "noimg" | "noimage" | "placeholder" | "poster" | "cover"
        )
    {
        return None;
    }
    let segs: Vec<&str> = lower.split('/').filter(|s| !s.is_empty()).collect();
    let tail = if segs.len() >= 2 {
        format!("{}/{}", segs[segs.len() - 2], segs[segs.len() - 1])
    } else {
        file.to_owned()
    };
    Some(format!("img:{:016x}", fnv1a64(&tail)))
}

fn extract_summary_sig(summary: &str) -> Option<String> {
    let norm = compact_norm(summary);
    let count = norm.chars().count();
    if count < 16 {
        return None;
    }
    let prefix: String = norm.chars().take(36).collect();
    Some(format!("sum:{:016x}", fnv1a64(&prefix)))
}

pub fn compute_fingerprint(image: &str, summary: &str) -> Option<String> {
    match (extract_poster_sig(image), extract_summary_sig(summary)) {
        (Some(img), Some(sum)) => Some(format!("{img}|{sum}")),
        (Some(img), None) => Some(img),
        (None, Some(sum)) => Some(sum),
        (None, None) => None,
    }
}

pub fn split_fingerprint_parts(fp: &str) -> (Option<&str>, Option<&str>) {
    let mut img = None;
    let mut sum = None;
    for part in fp.split('|') {
        if part.starts_with("img:") {
            img = Some(part);
        } else if part.starts_with("sum:") {
            sum = Some(part);
        }
    }
    (img, sum)
}

const PLACEHOLDER_PEOPLE: &[&str] = &[
    "未知", "暂无", "内详", "不详", "佚名", "无", "待定", "null", "unknown", "n/a", "none",
];

pub fn split_people(raw: &str) -> Vec<String> {
    let simp = to_simplified(raw);
    let mut out = Vec::new();
    for part in simp.split([
        ',', '，', '/', '／', '、', ';', '；', '|', '｜', '&', '＆', '\n', '\t',
    ]) {
        let cleaned = part.trim();
        let lower = cleaned.to_ascii_lowercase();
        if cleaned.is_empty()
            || cleaned.chars().all(|c| c == '-' || c == '_')
            || PLACEHOLDER_PEOPLE.contains(&lower.as_str())
        {
            continue;
        }
        let norm = compact_norm(cleaned);
        if !norm.is_empty() && !out.contains(&norm) {
            out.push(norm);
        }
    }
    out
}

pub fn split_aliases(sub_title: Option<&str>, en: Option<&str>) -> Vec<String> {
    let mut out = Vec::new();
    for raw in [sub_title, en].into_iter().flatten() {
        let simp = to_simplified(raw);
        for part in simp.split([',', '，', '/', '／', '、', ';', '；', '|', '｜']) {
            let (norm, _) = normalize_title_and_part(part, false);
            if !norm.is_empty() && !out.contains(&norm) {
                out.push(norm);
            }
        }
    }
    out
}

pub fn bigram_dice(a: &str, b: &str) -> f64 {
    let ac: Vec<char> = a.chars().filter(|c| !c.is_whitespace()).collect();
    let bc: Vec<char> = b.chars().filter(|c| !c.is_whitespace()).collect();
    if ac.len() < 2 || bc.len() < 2 {
        return if ac == bc && !ac.is_empty() { 1.0 } else { 0.0 };
    }
    let set_a: HashSet<(char, char)> = ac.windows(2).map(|w| (w[0], w[1])).collect();
    let set_b: HashSet<(char, char)> = bc.windows(2).map(|w| (w[0], w[1])).collect();
    let inter = set_a.intersection(&set_b).count();
    (2.0 * inter as f64) / (set_a.len() + set_b.len()) as f64
}

pub fn has_overlap(a: &[String], b: &[String]) -> bool {
    !a.is_empty() && !b.is_empty() && a.iter().any(|x| b.contains(x))
}
