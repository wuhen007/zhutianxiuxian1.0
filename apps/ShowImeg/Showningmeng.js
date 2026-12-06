import { plugin, verc } from '../../api/api.js';
import { __PATH } from '../../model/xiuxian.js';
import { replyImageWithButtons } from '../../model/officialMessage.js';
import { createAnnouncementWebLink } from '../../model/endlessWebServer.js';
import { buildAnnouncePage, loadAnnouncement } from '../../model/announcePresentation.js';
import {
  get_gongfa_img,
  get_duanzaocailiao_img,
  get_danyao_img,
  get_wuqi_img,
  get_daoju_img,
   get_yaoguang_img,
  get_XianChong_img,
  get_valuables_img,
  get_ningmenghome_img,
  get_hecheng_img,
  get_xigen_img,
  get_duihuan_img,
  get_wmtj_img,
  get_chengjiu_img,
  get_character_img,
  get_announce_img,
  get_lqpf_img,
  get_linggen_img,
  get_mingge_img,
  get_jianyunhai_img,
  get_weimian_img,
  get_yaochi_img
} from '../../model/xiuxian.js';

const ATLAS_BUTTONS = [
  [
    { text: '装备楼', command: '#装备楼', permission: false },
    { text: '功法楼', command: '#功法楼', permission: false },
  ],
  [
    { text: '锻造材料楼', command: '#锻造材料楼', permission: false },
    { text: '丹药楼', command: '#丹药楼', permission: false },
  ],
  [
    { text: '道具楼', command: '#道具楼', permission: false },
    { text: '仙宠楼', command: '#仙宠楼', permission: false },
  ],
  [
    { text: '位面图鉴', command: '#位面图鉴', permission: false },
    { text: '合成图鉴', command: '#合成图鉴', permission: false },
  ],
];

export class Showningmeng extends plugin {
  constructor(e) {
    super({
      name: 'Showningmeng',
      dsc: '修仙存档展示',
      event: 'message',
      priority: 600,
      rule: [
        {
          reg: '^#万宝楼$',
          fnc: 'show_valuables',
        },
        {
          reg: '^#装备楼$',
          fnc: 'Show_WuQi',
        },
        {
          reg: '^#丹药楼$',
          fnc: 'Show_DanYao',
        },
        {
          reg: '^#功法楼$',
          fnc: 'Show_GongFa',
        },
        {
          reg: '^#锻造材料楼$',
          fnc: 'Show_DuanzhaoCailiao',
        },
          {
          reg: '^#合成图鉴$',
          fnc: 'Show_hecheng',
        },
                  {
          reg: '^#洗根榜$',
          fnc: 'Show_xigen',
        },
        {
          reg: '^#兑换码图鉴$',
          fnc: 'Show_duihuan',
        },
          {
          reg: '^#位面天骄图鉴$',
          fnc: 'Show_wmtj',
        },
          {
          reg: '^#成就图鉴$',
          fnc: 'Show_chengjiu',
        },
                  {
          reg: '^#位面图鉴$',
          fnc: 'Show_weimian',
        },
                  {
          reg: '^#练气皮肤图鉴$',
          fnc: 'Show_lianqipifu',
        },
        {
          reg: '^#道具楼$',
          fnc: 'Show_DaoJu',
        },
        {
          reg: '^#仙宠楼$',
          fnc: 'Show_XianChong',
        },
        {
          reg: '^#柠檬堂(装备|丹药|功法|道具|草药|武器|护具|法宝|血量|修为|血气|天赋)?$',
          fnc: 'show_ningmenghome',
        },
         {
          reg: '^#瑶池仙楼$',
          fnc: 'show_yaochi',
        },
                 {
          reg: '^#摇光宝库$',
          fnc: 'show_yaoguang',
        },
         {
          reg: '^#剑云海剑阁$',
          fnc: 'show_jianyunhai',
        },
         {
          reg: '^#灵根图鉴(?:\\s+.*)?$',
          fnc: 'show_linggen',
        },
        {
          reg: '^#命格图鉴$',
          fnc: 'show_mingge',
        },
         {
          reg: '^#剧情人物图鉴$',
          fnc: 'Show_character',
        },
          {
          reg: '^#更新公告\\s*(\\d*)$',
          fnc: 'Show_announce',
        },
        {
          reg: '^#(?:公告网页|更新公告\\s*(?:网页|[Hh][Tt][Mm][Ll]))$',
          fnc: 'Show_announce_web',
        },
      ],
    });
    this.path = __PATH.player_path;
  }
  async show_linggen(e) {
    if (!verc({ e })) return false;
    let thing_type = e.msg.replace('#灵根图鉴', '');
    let img = await get_linggen_img(e, thing_type);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
  async show_mingge(e) {
    if (!verc({ e })) return false;
    const img = await get_mingge_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
  
  //柠檬堂
  async show_ningmenghome(e) {
    if (!verc({ e })) return false;
    let thing_type = e.msg.replace('#柠檬堂', '');
    let img = await get_ningmenghome_img(e, thing_type);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
   //瑶池仙楼
  async show_yaochi(e) {
    if (!verc({ e })) return false;
    let thing_type = e.msg.replace('#瑶池仙楼', '');
    let img = await get_yaochi_img(e, thing_type);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
   //摇光宝库
  async show_yaoguang(e) {
    if (!verc({ e })) return false;
    let thing_type = e.msg.replace('#摇光宝库', '');
    let img = await get_yaoguang_img(e, thing_type);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
  async show_jianyunhai(e) {
    if (!verc({ e })) return false;
    let thing_type = e.msg.replace('#剑云海剑阁', '');
    let img = await get_jianyunhai_img(e, thing_type);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
  //万宝楼
  async show_valuables(e) {
    if (!verc({ e })) return false;
    let img = await get_valuables_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
  //仙宠楼
  async Show_XianChong(e) {
    if (!verc({ e })) return false;
    let img = await get_XianChong_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }

  //武器楼
  async Show_WuQi(e) {
    if (!verc({ e })) return false;
    let img = await get_wuqi_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }

  //丹药楼
  async Show_DanYao(e) {
    if (!verc({ e })) return false;
    let img = await get_danyao_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
  //功法楼
  async Show_GongFa(e) {
    if (!verc({ e })) return false;
    let img = await get_gongfa_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
  //锻造材料楼
  async Show_DuanzhaoCailiao(e) {
    if (!verc({ e })) return false;
    const img = await get_duanzaocailiao_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
  //合成图鉴
  async Show_hecheng(e) {
    if (!verc({ e })) return false;
    let img = await get_hecheng_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
    //洗根榜
  async Show_xigen(e) {
    if (!verc({ e })) return false;
    let img = await get_xigen_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
    //合成图鉴
  async Show_duihuan(e) {
    if (!verc({ e })) return false;
    let img = await get_duihuan_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
    //位面天骄图鉴
  async Show_wmtj(e) {
    if (!verc({ e })) return false;
    let img = await get_wmtj_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
    //成就图鉴
  async Show_chengjiu(e) {
    if (!verc({ e })) return false;
    let img = await get_chengjiu_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
    //位面图鉴
  async Show_weimian(e) {
    if (!verc({ e })) return false;
    let img = await get_weimian_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
  //练气皮肤图鉴
    async Show_lianqipifu(e) {
    if (!verc({ e })) return false;
    let img = await get_lqpf_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
    //剧情人物图鉴
  async Show_character(e) {
    if (!verc({ e })) return false;
    let img = await get_character_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
    // #更新公告 的翻页按钮：原来误用了图鉴按钮（装备楼/功法楼…），点下去会跑偏
  buildAnnounceButtons(page, totalPages) {
    const rows = [];
    const nav = [];
    if (page > 1) nav.push({ text: '上一页', command: `#更新公告${page - 1}`, permission: false });
    if (page < totalPages) nav.push({ text: '下一页', command: `#更新公告${page + 1}`, permission: false });
    if (nav.length) rows.push(nav);
    rows.push([
      { text: '公告网页', command: '#公告网页', permission: false },
      { text: '第一页', command: '#更新公告', permission: false },
    ]);
    return rows;
  }

  //更新公告
  async Show_announce(e) {
    let img = await get_announce_img(e);
    // 页码从指令里取（#更新公告3），总页数按当前公告内容算
    const requested = Number.parseInt(String(e.msg || '').match(/#更新公告\s*(\d+)/)?.[1] || 1, 10) || 1;
    let page = requested;
    let totalPages = 1;
    try {
      const built = buildAnnouncePage(loadAnnouncement(), requested);
      page = built.page;
      totalPages = built.totalPages;
    } catch (err) {
      globalThis.logger?.warn?.(`[更新公告] 页数计算失败：${err.message}`);
    }
    await replyImageWithButtons(e, { image: img, buttons: this.buildAnnounceButtons(page, totalPages) });
    return false;
  }
  async Show_announce_web(e) {
    try {
      const url = await createAnnouncementWebLink();
      await e.reply(`【诸天修仙 · 更新公告】\n${url}\n按章节翻页，支持目录跳转与历史查阅。\n群内图文：#更新公告 / #更新公告2`);
    } catch (error) {
      globalThis.logger?.warn?.(`[更新公告] 网页入口暂未就绪：${error.message}`);
      await e.reply('公告网页暂未就绪，请管理员检查公共网页配置并更新网关。\n仍可发送 #更新公告 查看本期分页图文。');
    }
    return false;
  }
  //道具楼
  async Show_DaoJu(e) {
    if (!verc({ e })) return false;
    let img = await get_daoju_img(e);
    replyImageWithButtons(e, { image: img, buttons: ATLAS_BUTTONS });
    return false;
  }
}
