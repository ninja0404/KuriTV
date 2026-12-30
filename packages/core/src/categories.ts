export const channels = ['精选', '电视剧', '电影', '短剧', '动漫', '综艺', '纪录片', '直播']
export const liveGroups = ['全部', '央视', '卫视', '地方台']

export const types = {
  电视剧: ['国产剧', '欧美剧', '韩剧', '日剧', '港剧', '台剧', '泰剧', '海外剧'],
  电影: ['剧情', '科幻', '动作', '喜剧', '爱情', '恐怖', '战争', '悬疑', '犯罪', '灾难'],
  短剧: ['反转爽剧', '现代都市', '言情总裁', '穿越年代', '古装仙侠', '重生民国', '脑洞悬疑'],
  动漫: ['国漫', '日韩动漫', '欧美动漫', '动画电影', '港台动漫'],
  综艺: ['内地综艺', '港台综艺', '日韩综艺', '欧美综艺'],
  纪录片: ['纪录片'],
} as const

export const extraCategories = ['短剧'] as const

export type Category = (typeof types)[keyof typeof types][number] | (typeof extraCategories)[number]

export function categoriesFor(page: string): readonly Category[] {
  return Object.hasOwn(types, page) ? types[page as keyof typeof types] : []
}
