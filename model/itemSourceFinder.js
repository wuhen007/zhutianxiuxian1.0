import { SHENGXU_DUNGEONS } from './shengxuContent.js';

const DROP_FIELDS = ['one', 'two', 'three', 'four'];

const SHENGXU_SOURCES = Object.freeze({
  普通进化花粉: ['花粉路·感应异变', '圣墟副本·太行山', '圣墟副本·昆仑山', '圣墟副本·武当山', '圣墟势力·菩提基因'],
  灵性进化花粉: ['花粉路·感应异变', '圣墟副本·龙虎山', '圣墟副本·嵩山', '圣墟副本·终南山', '圣墟副本·泰山', '圣墟副本·顺天玉虚宫', '圣墟副本·大雷音寺遗址', '圣墟势力·大梦净土'],
  神性进化花粉: ['花粉路·感应异变', '圣墟副本·小阴间星路', '圣墟副本·阳间名山', '圣墟势力·阳间第一山'],
  无暇进化花粉: ['花粉路·感应异变', '圣墟副本·魂河古地'],
  净化花露: ['花粉路·感应异变', '圣墟势力俸禄'],
  形意呼吸法: ['圣墟副本·太行山', '圣墟副本·昆仑山', '圣墟副本·顺天玉虚宫'],
  太极呼吸法: ['圣墟副本·武当山', '圣墟副本·龙虎山'],
  大雷音呼吸法: ['圣墟副本·嵩山', '圣墟副本·大雷音寺遗址'],
  道引呼吸法: ['圣墟副本·终南山', '圣墟副本·泰山', '圣墟副本·小阴间星路', '圣墟副本·阳间名山'],
  盗引呼吸法: ['圣墟副本·魂河古地'],
  神秘石罐: ['全服唯一机缘·追寻石罐'],
});

const PLACE_SOURCES = [
  ['didian_list', '秘境'],
  ['guildSecrets_list', '宗门秘境'],
  ['forbiddenarea_list', '禁地'],
  ['Fairyrealm_list', '仙境'],
  ['timeplace_list', '仙府'],
  ['zhetian_list', '遮天位面'],
  ['xiajie_list', '下界八域'],
  ['jiutianshidi_list', '九天十地'],
  ['jiehai_list', '界海'],
  ['shangcang_list', '上苍之上'],
  ['shenjie', '神界'],
  ['mojie', '魔界'],
  ['shop_list', '坊市'],
];

const FLAT_SOURCES = [
  ['commodities_list', '柠檬堂'],
  ['tianjige_list', '天机阁'],
  ['tianjige2_list', '天机阁符楼'],
  ['shitujifen', '师徒积分商城'],
  ['tianditang', '天地堂'],
  ['yaochishangdian', '瑶池商店'],
  ['yaoguangshangdian', '摇光商店'],
  ['jianyunhaishangdian', '剑云海商店'],
  ['suiyunjianGongshangdian', '岁云剑宫商店'],
  ['xingge', '星阁拍卖行'],
  ['xingge2', '星阁内场拍卖行'],
  ['xianchonxunbao', '仙宠探索'],
  ['bapin', '残卷兑换'],
  ['hecheng_list', '合成'],
  ['fuhua_list', '孵化'],
  ['danfang_list', '炼丹'],
  ['zhizuo_list', '制符'],
  ['tuzhi_list', '锻造'],
  ['changzhu', '常驻卡池'],
  ['xianding', '限定卡池'],
  ['changzhuxianchon', '仙宠卡池'],
  ['tuanbenjiangli', '团本奖励'],
];

function containsNamedItem(value, itemName) {
  if (Array.isArray(value)) {
    return value.some(item => containsNamedItem(item, itemName));
  }
  if (!value || typeof value !== 'object') return false;
  if (value.name === itemName) return true;
  return Object.values(value).some(item => containsNamedItem(item, itemName));
}

function hasNamedItem(items, itemName) {
  return Array.isArray(items) && items.some(item => item?.name === itemName);
}

function formatPlace(label, placeName) {
  return !placeName || placeName === label ? label : `${label}·${placeName}`;
}

export function parseItemSearchQuery(message) {
  return String(message || '').replace(/^#(?:哪里有|查物品|物品来源)\s*/, '').trim();
}

export function findItemSources(data, itemName) {
  const target = String(itemName || '').trim();
  if (!target) return [];

  const sources = new Set();
  for (const source of SHENGXU_SOURCES[target] || []) sources.add(source);
  for (const dungeon of SHENGXU_DUNGEONS) {
    if (dungeon.skills?.some(skill => skill.name === target)) {
      sources.add(`圣墟副本·${dungeon.name}`);
    }
  }
  for (const [key, label] of PLACE_SOURCES) {
    for (const place of Array.isArray(data?.[key]) ? data[key] : []) {
      if (DROP_FIELDS.some(field => hasNamedItem(place?.[field], target))) {
        sources.add(formatPlace(label, place?.name));
      }
      if (place?.inheritance?.scripture === target) {
        sources.add(`${formatPlace(label, place?.name)}·传承`);
      }
    }
  }

  for (const place of Array.isArray(data?.jingshenyuzhou_list)
    ? data.jingshenyuzhou_list
    : []) {
    for (const layer of Array.isArray(place?.layers) ? place.layers : []) {
      if (hasNamedItem(layer?.drops, target)) {
        sources.add(`精神宇宙·${place.name}·${layer.name}`);
      }
    }
  }

  for (const map of Object.values(data?.xunbao_list?.treasureMaps || {})) {
    if (containsNamedItem(map?.rewards, target)) {
      sources.add(`寻宝·${map.name}`);
    }
  }

  for (const [key, label] of FLAT_SOURCES) {
    if (hasNamedItem(data?.[key], target)) {
      sources.add(label);
    }
  }

  const processingRecipes = Array.isArray(data?.jiagong_list)
    ? data.jiagong_list
    : [];
  for (const recipe of processingRecipes) {
    if (hasNamedItem(recipe?.outputs, target)) {
      sources.add(`加工·${recipe.name}`);
    }
  }

  if (
    (Array.isArray(data?.GroupBossReward_list)
      ? data.GroupBossReward_list
      : []
    ).some(boss => hasNamedItem(boss?.one, target))
  ) {
    sources.add('若陀龙王团本');
  }

  return [...sources];
}

// ---------- 带价格与配方细节的查询（#哪里有 用） ----------

const CURRENCY_HINTS = Object.freeze({
  天地榜积分: '每周挑战天地榜获得，周一结算后清零',
  师徒积分: '带徒弟完成师徒任务获得',
  灵石: '日常玩法与出售物品获得',
  仙兽玉: '宠物玩法与小世界产出',
  命运仙轮: '旧神印章、仙王残魂、轮回印合成（#创造命运仙轮）',
});

// 商店类来源：key → [显示名, 从条目读价格]
const PRICE_SOURCES = [
  ['tianjige_list', '天机阁', row => daibiPrice(row)],
  ['tianjige2_list', '天机阁符楼', row => daibiPrice(row)],
  ['tianditang', '天地堂', row => row?.积分 ? money(row.积分, '天地榜积分') : null],
  ['shitujifen', '师徒积分商城', row => row?.积分 ? money(row.积分, '师徒积分') : null],
  ['commodities_list', '柠檬堂', row => row?.出售价 ? money(row.出售价, '灵石') : null],
  ['yaochishangdian', '瑶池商店', row => lingshiPrice(row)],
  ['yaoguangshangdian', '摇光商店', row => lingshiPrice(row)],
  ['jianyunhaishangdian', '剑云海商店', row => lingshiPrice(row)],
  ['suiyunjianGongshangdian', '岁云剑宫商店', row => lingshiPrice(row)],
];

// 配方类来源：产出里能翻到这个物品，就把材料带上
const RECIPE_SOURCES = [
  ['hecheng_list', '合成', 'materials'],
  ['fuhua_list', '孵化', 'materials'],
  ['jiagong_list', '加工', 'inputs', 'outputs'],
];

function fmtNum(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num.toLocaleString('zh-CN') : String(value ?? '');
}

function money(amount, currency) {
  return { text: `${fmtNum(amount)} ${currency}`, currencies: [currency] };
}

function daibiPrice(row) {
  if (!row?.daibi || !row?.出售价) return null;
  const amount = fmtNum(row.出售价);
  const currencies = [row.daibi, row.daibi2].filter(Boolean);
  const text = row.daibi2 ? `${amount} ${row.daibi} 或 ${amount} ${row.daibi2}` : `${amount} ${row.daibi}`;
  return { text, currencies };
}

function lingshiPrice(row) {
  if (!row?.出售价) return null;
  const prefix = row.要求 ? `${row.要求} · ` : '';
  return { text: `${prefix}${fmtNum(row.出售价)} 灵石`, currencies: ['灵石'] };
}

// 拍卖行没有固定价格，但归类上仍属商店
const EXTRA_SHOP_LABELS = new Set(['星阁拍卖行', '星阁内场拍卖行']);

function sourceGroup(label) {
  if (EXTRA_SHOP_LABELS.has(label) || PRICE_SOURCES.some(([, name]) => name === label)) return 'shop';
  if (/卡池/.test(label)) return 'gacha';
  if (/团本|若陀/.test(label)) return 'boss';
  if (/合成|孵化|加工|炼丹|制符|锻造|残卷/.test(label)) return 'recipe';
  return 'drop';
}

const GROUP_TITLES = Object.freeze({
  shop: '▍商店兑换',
  drop: '▍掉落与产出',
  recipe: '▍合成与加工',
  gacha: '▍卡池',
  boss: '▍团本',
});
const GROUP_ORDER = ['shop', 'drop', 'recipe', 'gacha', 'boss'];
const GROUP_LIMIT = 6;
const TOTAL_LINE_LIMIT = 20;

function priceFor(data, itemName) {
  const found = new Map();
  for (const [key, label, readPrice] of PRICE_SOURCES) {
    const rows = Array.isArray(data?.[key]) ? data[key] : [];
    for (const row of rows) {
      if (row?.name !== itemName || found.has(label)) continue;
      const price = readPrice(row);
      if (price) found.set(label, price);
    }
  }
  return found;
}

function recipesFor(data, itemName) {
  const out = [];
  for (const [key, label, materialField, outputField] of RECIPE_SOURCES) {
    const rows = Array.isArray(data?.[key]) ? data[key] : [];
    for (const row of rows) {
      const produced = outputField
        ? hasNamedItem(row?.[outputField], itemName)
        : row?.name === itemName;
      if (!produced) continue;
      const materials = (row?.[materialField] || [])
        .filter(item => Number(item?.amount) > 0)
        .map(item => `${item.name}×${item.amount}`);
      if (materials.length) out.push(`${label}·${row.name}（${materials.join('、')}）`);
    }
  }
  return out;
}

// 货币来源：只展开一层，货币本身是道具时再查一次渠道
function currencyHints(data, prices) {
  const lines = [];
  const currencies = new Set();
  for (const price of prices.values()) {
    for (const name of price.currencies || []) {
      if (name === '灵石') continue;
      currencies.add(name);
    }
  }
  for (const name of currencies) {
    const places = findItemSources(data, name).slice(0, 3);
    const hint = CURRENCY_HINTS[name];
    if (places.length) {
      // 表里的渠道可能不全（部分产出在代码里），命中后再补一句手写提示
      lines.push(`${name}：${[...places, ...(hint ? [hint] : [])].join('、')}`);
    } else {
      lines.push(`${name}：${hint || '暂未收录固定渠道'}`);
    }
  }
  return lines;
}

export function describeItemSources(data, itemName) {
  const target = String(itemName || '').trim();
  if (!target) return [];

  const labels = findItemSources(data, target);
  const prices = priceFor(data, target);
  const recipes = recipesFor(data, target);
  if (!labels.length && !recipes.length) return [];

  const grouped = new Map();
  let listed = 0;
  const push = (group, line) => {
    if (!grouped.has(group)) grouped.set(group, []);
    grouped.get(group).push(line);
    listed++;
  };
  // 配方能给出材料时，就不再单列一个光秃秃的「合成」
  const recipeBases = new Set(recipes.map(line => line.split('·')[0]));
  for (const label of labels) {
    if (recipeBases.has(label)) continue;
    const price = prices.get(label);
    push(sourceGroup(label), price ? `- ${label} · ${price.text}` : `- ${label}`);
  }
  for (const line of recipes) push('recipe', `- ${line}`);

  const lines = [`【${target}】共 ${listed} 处可得`, ''];
  let total = 0;
  for (const group of GROUP_ORDER) {
    const items = grouped.get(group);
    if (!items?.length) continue;
    lines.push(GROUP_TITLES[group]);
    for (const line of items.slice(0, GROUP_LIMIT)) {
      lines.push(line);
      total++;
    }
    if (items.length > GROUP_LIMIT) lines.push(`- 另有 ${items.length - GROUP_LIMIT} 处未列出`);
    lines.push('');
  }

  const hints = currencyHints(data, prices);
  if (hints.length) {
    lines.push('▍货币怎么来');
    for (const hint of hints.slice(0, 4)) lines.push(`└ ${hint}`);
    lines.push('');
  }
  lines.push('以上信息免费查询');
  return lines.slice(0, TOTAL_LINE_LIMIT + 6);
}
