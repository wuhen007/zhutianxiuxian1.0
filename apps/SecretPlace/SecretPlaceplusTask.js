import { plugin, config, data } from '../../api/api.js';
import fs from 'fs';
import {__PATH, Read_equipment} from '../../model/xiuxian.js';
import {
  Add_najie_thing,
  foundthing,
  Add_修为,
  Add_血气,
  Set_HP,
  Add_寿元,
  Add_player_学习功法,
  Reduse_player_学习功法,
  getMonsterByLocation,
  bigNumberTransform,
  exist_najie_thing,
  Write_player,
  Read_player,
  Read_najie,
  Read_danyao,
  Write_danyao,
  Read_temp,
  Write_temp,
  zd_battle,
  get_log_img,
  get_addictionharvest_img,
} from '../../model/xiuxian.js';
import { AppName } from '../../app.config.js';
import { runTaskOnce } from '../../utils/taskGuard.js';
import { withPlayerMutationLock } from '../../utils/playerMutationLock.js';
import { getLocationId, getLocationName, PLACE_LOCATION_MAP, rollDailyDungeonCoordinate } from '../../model/weimianTravel.js';
import { consumeBlackEmperorBattleFormation, rollBlackEmperorDungeonEncounter, rollDuanDeEncounter } from '../../model/blackEmperor.js';
import { rollSuLingDungeonEncounter } from '../../model/suLing.js';
import { rollPlaneStoryCharacterEncounter } from '../../model/planeStoryCharacters.js';
import { tryNpcProtectorIntervention } from '../../model/npcProtector.js';
import {
  recordWenXianTaskProgress,
  rollDailyDungeonWenXianClue,
} from '../../model/wenxianling.js';
import { revokeBreakKingEmperorEligibility } from '../../model/realmAuthority.js';
import {
  getDungeonFortuneMultiplier,
  getSeekingFortuneMultipliers,
} from '../../model/redDustFortune.js';
import RealmEvents from '../tasks/RealmEvents.js';
import { getInnateDungeonRewardMultiplier } from '../../model/innateTreasure.js';
import { getSuiyunEffects } from '../../model/suiyun.js';
import { settleSuiyunGiftDrop } from '../../model/suiyunGiftDrop.js';
import { getMemoryEffects, recordMemoryDungeon } from '../../model/memoryPath.js';
import { addMemoryLootBonus } from '../../model/suiyunLoot.js';
import { isItemPermanentlyNonTradeable } from '../../model/equipmentTransfer.js';
import { rollAndGrantSuiyunRemnant } from '../../model/suiyunRegistry.js';
import { rollAndGrantMemoryData } from '../../model/memoryRegistry.js';
import {
  awardDungeonGongfaProficiency,
  formatGongfaProficiency,
} from '../../model/gongfaProficiency.js';
import {
  normalizeLegacySecretPlaceAddictionAction,
  withSecretPlaceSettlementLock,
} from '../../model/secretPlaceAddiction.js';
import { rollDahuangPupilEncounter } from '../../model/supremePath.js';
import { resolveZhetianDungeonVictory } from '../../model/zhetianInheritance.js';
import { rollShengfaDungeonEncounter } from '../../model/shengfaFragment.js';
import { shouldTriggerDungeonMalignantEvent } from '../../model/dungeonMalignantEvent.js';
import { getRealmEventWorldYear } from '../../model/realmEventClock.js';
import { runWithAddictionReward, captureAddictionReward } from '../../model/addictionRewardContext.js';
import {
  applyTianjiaoDungeonSneakAttack,
  selectHostileTianjiao,
} from '../../model/tianjiaoHostility.js';
import {
  discoverNajieDropMemory,
  formatNajieMemoryDiscovery,
} from '../../model/najieDropMemory.js';
import { sendSecretPlaceNotification } from '../../model/secretPlaceNotification.js';
import { isShangcangAction } from '../../model/shangcangDungeon.js';
import {
  getFashanActionKey,
  getFashanHistoryKey,
  requireActorAtPlane,
} from '../../model/fashanProxy.js';

const FASHAN_TASK_RETENTION_SECONDS = 24 * 60 * 60;
const FASHAN_ADDITIVE_PLAYER_FIELDS = new Set(['修为', '血气', '寿元']);
const writePlayerRecord = Write_player;

function getFashanTaskRedisOptions(action) {
  const active = action?.Place_actionplus == '0' || action?.Place_action == '0';
  return active ? null : { EX: FASHAN_TASK_RETENTION_SECONDS };
}

async function writeTaskJson(key, value, action, preserveTaskTtl = false) {
  const json = JSON.stringify(value);
  if (!preserveTaskTtl) return redis.set(key, json);
  const redisOptions = getFashanTaskRedisOptions(action);
  return redisOptions ? redis.set(key, json, redisOptions) : redis.set(key, json);
}

/** 纳戒按物品名聚合数量：沉迷开始/结束各取一次，差值即为全部获得物（含所有发放路径） */
function najieCountMap(najie) {
  const map = new Map();
  for (const value of Object.values(najie || {})) {
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      const name = String(item?.name || '');
      if (!name) continue;
      map.set(name, (map.get(name) || 0) + (Number(item?.数量) || 0));
    }
  }
  return map;
}

export class SecretPlaceplusTask extends plugin {
  constructor() {
    super({
      name: 'SecretPlaceplusTask',
      dsc: '定时任务',
      event: 'message',
      priority: 300,
      rule: [],
    });
    this.set = config.getConfig('task', 'task');
    // 过程推送开关：默认关闭，过程文案攒到结算完成时一次性发，避免每5分钟刷长图
    this.processPush = this.set.secretPlaceProcessPush === true;
    this.task = {
      cron: this.set.actionplus_task,
      name: 'SecretPlaceplusTask',
      fnc: () => runTaskOnce('SecretPlaceplusTask', async () => {
        // 只在结算调用链内记录发放来源；卖东西/管理员发奖等并发指令不在这个上下文里
        const rewardCtx = { rewards: new Map() };
        await runWithAddictionReward(rewardCtx, async () => {
          await this.Secretplaceplustask();
          await this.settleFashanProxies();
        });
        // 每轮定时任务的奖励按玩家累计进 addiction_history（保留原有 TTL）
        for (const [qq, list] of rewardCtx.rewards) {
          try {
            const key = `xiuxian:player:${qq}:addiction_history`;
            const raw = await redis.get(key);
            if (!raw) continue;
            const history = JSON.parse(raw);
            const acc = new Map((history.als_items_gained || []).map(it => [it.name, { ...it }]));
            for (const it of list.values()) {
              const prev = acc.get(it.name);
              if (prev) prev.count += it.count;
              else acc.set(it.name, { ...it });
            }
            history.als_items_gained = [...acc.values()];
            const ttl = await redis.ttl(key);
            await redis.set(key, JSON.stringify(history));
            if (ttl > 0) await redis.expire(key, ttl);
          } catch (err) {
            console.warn(`[沉迷结算] 奖励累计落盘失败 ${qq}：${err?.message || err}`);
          }
        }
      }),
    };
  }

  async Secretplaceplustask(targetPlayerId = null, options = {}) {
    //获取缓存中人物列表
    let playerList = targetPlayerId == null ? [] : [String(targetPlayerId)];
    if (targetPlayerId == null) {
      let files = fs
        .readdirSync('./plugins/zhutianxiuxian1.0/resources/data/xiuxian_player')
        .filter(file => file.endsWith('.json'));
      for (let file of files) {
        file = file.replace('.json', '');
        playerList.push(file);
      }
    }
    let targetResult;
    for (let player_id of playerList) {
      let result;
      try {
        result = await withSecretPlaceSettlementLock(player_id, async () => {
      let log_mag = ''; //查询当前人物动作日志信息
      log_mag = log_mag + '查询' + player_id + '是否有动作,';
      const actionKey = options.actionKey || ('xiuxian:player:' + player_id + ':action');
      const historyKey = options.historyKey || ('xiuxian:player:' + player_id + ':addiction_history');
      const preserveTaskTtl = options.preserveTaskTtl === true;
      //得到动作
      let action = await redis.get(actionKey);
      action = await JSON.parse(action);
      if (options.taskId && action?.taskId !== options.taskId) return false;
      const ownsAction = async () => {
        if (!options.taskId) return true;
        const currentRaw = await redis.get(actionKey);
        if (!currentRaw) return false;
        try {
          return JSON.parse(currentRaw)?.taskId === options.taskId;
        } catch {
          return false;
        }
      };
      const writeAction = async value => await ownsAction()
        ? writeTaskJson(actionKey, value, value, preserveTaskTtl)
        : false;
      const writeHistory = async value => {
        if (options.taskId && value?.taskId && value.taskId !== options.taskId) return false;
        return await ownsAction()
          ? writeTaskJson(historyKey, value, action, preserveTaskTtl)
          : false;
      };
      const recordItemToHistory = async (id, itemName, itemClass, count = 1) => {
        if (!(await ownsAction())) return false;
        return recordItemToHistoryAtKey(
          historyKey,
          id,
          itemName,
          itemClass,
          count,
          action,
          preserveTaskTtl,
        );
      };
      const normalizedAction = normalizeLegacySecretPlaceAddictionAction(action);
      if (normalizedAction !== action) {
        action = normalizedAction;
        if (!await writeAction(action)) return false;
      }
      //不为空，存在动作
      if (action != null) {
        if (isShangcangAction(action)) return false;
        //最后发送的消息
        let msg = [];
        // 首次结算时存纳戒快照：结算完成用差值算出全部获得物品（覆盖所有 Add_najie_thing 路径）
        try {
          const snapRaw = await redis.get(historyKey);
          if (snapRaw) {
            const snapHistory = JSON.parse(snapRaw);
            if (!snapHistory.najie_snapshot) {
              snapHistory.najie_snapshot = await Read_najie(player_id);
              await writeHistory(snapHistory);
            }
          }
        } catch (err) {
          console.warn(`[沉迷结算] 纳戒快照记录失败，结算时回退埋点明细：${err?.message || err}`);
        }
        //动作结束时间
        let end_time = action.end_time;
        //现在的时间
        let now_time = new Date().getTime();
         let usr_qq = player_id; //
        //用户信息
        let player = await Read_player(player_id);
        const proxyActor = options.actor === 'fashan';
        const actorState = options.actorState && typeof options.actorState === 'object'
          ? options.actorState
          : {};
        const actorMaxHp = Math.max(1, Number(player.血量上限) || 1);
        if (proxyActor) {
          const savedActorHp = Number(options.actorCurrentHp ?? player.法身当前血量);
          player.当前血量 = Number.isFinite(savedActorHp)
            ? Math.min(actorMaxHp, Math.max(0, savedActorHp))
            : actorMaxHp;
          actorState.currentHp = player.当前血量;
        }
        let actorBaseline = proxyActor ? structuredClone(player) : null;
        const Write_player = proxyActor
          ? async (id, nextPlayer) => {
            if (options.taskId && !(await ownsAction())) return false;
            const storedPlayer = await Read_player(id);
            const mergedPlayer = { ...storedPlayer };
            const keys = new Set([
              ...Object.keys(actorBaseline || {}),
              ...Object.keys(nextPlayer || {}),
            ]);
            for (const key of keys) {
              if (key === '当前血量' || key === '法身当前血量') continue;
              if (JSON.stringify(actorBaseline?.[key]) === JSON.stringify(nextPlayer?.[key])) continue;
              const before = Number(actorBaseline?.[key]);
              const after = Number(nextPlayer?.[key]);
              const current = Number(storedPlayer?.[key]);
              if (FASHAN_ADDITIVE_PLAYER_FIELDS.has(key)
                && Number.isFinite(before) && Number.isFinite(after) && Number.isFinite(current)) {
                mergedPlayer[key] = current + after - before;
              } else if (Object.hasOwn(nextPlayer, key)) {
                mergedPlayer[key] = structuredClone(nextPlayer[key]);
              } else {
                delete mergedPlayer[key];
              }
            }
            const nextActorHp = Number(nextPlayer?.当前血量);
            actorState.currentHp = Number.isFinite(nextActorHp)
              ? Math.min(actorMaxHp, Math.max(0, nextActorHp))
              : 0;
            mergedPlayer.法身当前血量 = actorState.currentHp;
            await writePlayerRecord(id, mergedPlayer);
            actorBaseline = structuredClone(nextPlayer);
          }
          : writePlayerRecord;
        const settlementPlane = getLocationId(options.actorPlane ?? player.power_place);
        //有秘境状态:这个直接结算即可
        if (action.Place_actionplus == '0') {
        let now_time = new Date().getTime();
         const settleTime = action.next_settle_time - (60 * 1000); // 提前1分钟
         const totalEndTime = Number(action.start_time) + Number(action.total_time) * 60 * 1000;
        // 检查是否到达结算时间
        if (now_time > settleTime || now_time >= totalEndTime) {
            // 缺少地点的行动（如灵界裂缝探索）不归秘境结算处理，避免读取 undefined.name 抛错
            if (action.action === '探索灵界裂缝' || !action.Place_address) return false;
            let weizhi = action.Place_address;
          let xf = action.XF ?? -1;

            if (player.当前血量 < 0.3 * player.血量上限) {
              if (await exist_najie_thing(player_id, '起死回生丹', '丹药')) {
                player.当前血量 = player.血量上限;
                await Add_najie_thing(player_id, '起死回生丹', '丹药', -1);
                await Write_player(player_id, player);
              }
            }
            let A_player = {
              id: player.id || player_id,
              名号: player.名号,
              攻击: player.攻击,
              防御: player.防御,
              当前血量: player.当前血量,
              血量上限: player.血量上限,
              暴击率: player.暴击率,
              灵根: player.灵根,
              法球倍率: player.灵根.法球倍率,
              学习的功法: player.学习的功法,
              功法熟练度: player.功法熟练度,
              功法熟练度每日: player.功法熟练度每日,
              战斗技能配置: player.战斗技能配置,
              命运终章已领悟: player.命运终章已领悟,
              神慧: player.神慧,
              圣法碎片: player.圣法碎片,
              记忆命途: structuredClone(player.记忆命途),
              生命本源: player.生命本源,
              速度: player.速度,
              mijinglevel_id: player.mijinglevel_id,
              xiangulevel_id: player.xiangulevel_id,
            };
           let monster = getMonsterByLocation(weizhi, xf);
            let B_player = {
              名号: monster.名号,
              攻击: parseInt(monster.攻击),
              防御: parseInt(monster.防御),
              当前血量: parseInt(monster.当前血量),
              暴击率: monster.暴击率,
              法球倍率: 0.1,
            };
            const blackEmperorFormation = consumeBlackEmperorBattleFormation(player, A_player, B_player);
            let Data_battle = await zd_battle(A_player, B_player);
            player.功法熟练度 = A_player.功法熟练度;
            player.功法熟练度每日 = A_player.功法熟练度每日;
            const proficiencyGains = awardDungeonGongfaProficiency(player);
            player.当前血量 = proxyActor
              ? Math.min(actorMaxHp, Math.max(0, Number(Data_battle.A_hp) || 0))
              : await Set_HP(player_id, Data_battle.A_hp);
            await Write_player(player_id, player);
            let msgg = Data_battle.msg;
            var thing_name;
            var thing_class;
            const cf = config.getConfig('xiuxian', 'xiuxian');
            var x = cf.SecretPlace.one;
            let random1 = Math.random();
            var y = cf.SecretPlace.two;
            let random2 = Math.random();
            var z = cf.SecretPlace.three;
            let random3 = Math.random();
            let random4;
            var m = '';
            let fyd_msg = '';
            //查找秘境
            let t1;
            let t2;
            let r = 0;
            for (let i = 0; i < 5; i++) {
              if (Math.random() < 1 / 2) {
                r++;
              } else {
                break;
              }
            }
           
            var n = 1;
            let dungeonFortuneMultiplier = 1;
            let last_msg = '';
            last_msg += await settleSuiyunGiftDrop(player, {
              token: `round:${player_id}:${action.taskId || action.start_time || action.end_time}:${weizhi.name}:${action.settled_count}`,
              won: Data_battle.winner === 'A',
              save: () => Write_player(player_id, player),
              grant: async (reward, options) => {
                const added = await Add_najie_thing(player_id, reward.name, reward.class, reward.amount, undefined, 1, options);
                if (added !== 0) await recordItemToHistory(player_id, reward.name, reward.class, reward.amount);
              },
            });
            if (blackEmperorFormation.message) last_msg += blackEmperorFormation.message;
            const suLingEncounter = rollSuLingDungeonEncounter(player, { dungeon: weizhi?.name });
            if (suLingEncounter.encountered) {
              last_msg += suLingEncounter.message;
              await Write_player(player_id, player);
            }
            let final_msg = '';
               if (player.出金次数 >0 ) {
            player.出金次数 -= 1;
             if (player.出金次数 != 0) {
                  x = 1
                    y = 1; 
                    z+= player.出金率 / 100;       
      let 最终出金 = Math.round(z * 100) ;
            last_msg += `本次出金率提升${player.出金率}%,高级奖励概率为${最终出金}%,丹药加持效果剩余${player.出金次数}次 `;
                } else {
                  fyd_msg = `   本次探索后，丹药的加持效果已失效 `;
                   z += player.出金 / 100; 
                  player.出金率 = 0;
                }
             await Write_player(usr_qq, player);
          }
               if (player.灵根.type === "魔法少女" ) {
            random1 = Math.max(0.1, random1 - 0.15);
            z += 0.5;
            last_msg += '你是魔法少女，晓美焰不断轮回重启世界线叠加的因果使你能够在秘境中出金率提升 ';
          }
               if ((player.灵根.type === "圆环之理" || getSuiyunEffects(player).madoka) ) {
            y+=0.5
            last_msg += '你是超越宇宙法则的存在，圆环之理的秩序力量能使你看透秘境 ';
          }

            if (random1 <= x) {
              if (random2 <= y) {
                //random2=0到1随机数,y=0.6
                if (random3 <= z) {
                  random4 = Math.floor(Math.random() * weizhi.three.length);
                  thing_name = weizhi.three[random4].name;
                  thing_class = weizhi.three[random4].class;
                    if (player.灵根.type === "神慧者") {
                  n *= 10;
                  m = '抬头一看，金光一闪！以神慧之光洞察天地大道，把握一切造化机缘，拿到了[' + thing_name;
                }
         // 检查副本奖励庇护
if (player["player.剑云海庇护"] && player["player.剑云海庇护"].副本奖励 > 0) {
    n *= 5;
    m = `以剑云海庇护之力把握造化机缘，捡到了[${thing_name}]`;
    player["player.剑云海庇护"].副本奖励--;
    await Write_player(usr_qq, player);
}

                  m = `抬头一看，金光一闪！有什么东西从天而降，定睛一看，原来是：[${thing_name}`;
                    if (player.天地气运&& Math.random()<0.5) {
                  n *= 2;
                  m = '抬头一看，金光一闪！受到天地气运加持，拿到了[' + thing_name;
                }

                  t1 = 2 + Math.random();
                  t2 = 2 + Math.random();
                } else {
                  random4 = Math.floor(Math.random() * weizhi.two.length);
                  thing_name = weizhi.two[random4].name;
                  thing_class = weizhi.two[random4].class;
                  m = `在洞穴中拿到[${thing_name}`;
                  t1 = 1 + Math.random();
                  t2 = 1 + Math.random();
             // 检查副本奖励庇护
if (player["player.剑云海庇护"] && player["player.剑云海庇护"].副本奖励 > 0) {
    n *= 5;
    m = `以剑云海庇护之力把握造化机缘，捡到了[${thing_name}]`;
    // 消耗一次副本奖励庇护
    player["player.剑云海庇护"].副本奖励--;
    await Write_player(usr_qq, player);
}
                  if (weizhi.name == '须弥') {
                  n *= 80;
                  m = '捡到了[' + thing_name;
                }
                 if (player.灵根.type === "神慧者") {
                  n *= 10;
                  m = '以神慧之光洞察天地大道，把握一切造化机缘，找寻到了[' + thing_name;
                }
                   if (player.天地气运&& Math.random()<0.5) {
                  n *= 2;
                  m = '受到天地气运加持，拿到了[' + thing_name;
                }

                  if (weizhi.name == '太极之阳' || weizhi.name == '太极之阴') {
                    n = 5;
                    m = '捡到了[' + thing_name;
                  }
                }
              } else {
                random4 = Math.floor(Math.random() * weizhi.one.length);
                thing_name = weizhi.one[random4].name;
                thing_class = weizhi.one[random4].class;
                m = `捡到了[${thing_name}`;
                t1 = 0.5 + Math.random() * 0.5;
                t2 = 0.5 + Math.random() * 0.5;
                if (weizhi.name == '诸神黄昏·旧神界') {
                  n = 1;
                  if (thing_name == '洗根水') n = 130;
                     if (thing_name == '冰心丹') n = 80;
                  if (thing_name == '大力丸') n = 80;
                  if (thing_name == '七彩墨树') n = 5;
                  m = '捡到了[' + thing_name;
                }
                  if (weizhi.name == '诸天'|| weizhi.name == '真魔殿') {
                  n = 1;
                  if (thing_name == '圣品福源丹') n = 10;
                  if (thing_name == '圣品仙缘丹') n = 10;
                  m = '捡到了[' + thing_name;
                }
                if (weizhi.name == '太极之阳' || weizhi.name == '太极之阴') {
                  n = 5;
                  m = '捡到了[' + thing_name;
                }
                  if (weizhi.name == '须弥') {
                  n *= 5;
                  m = '捡到了[' + thing_name;
                }
                 if (player.剑云海庇护 && player.剑云海庇护.副本奖励 > 0) {
                n *= 5;
                m = `以剑云海庇护之力把握造化机缘，捡到了[${thing_name}]`;
                player.剑云海庇护.副本奖励--;
                await Write_player(usr_qq, player);
            }
                if (player.天地气运&& Math.random()<0.5) {
                  n *= 2;
                  m = '抬头一看，金光一闪！受到天地气运加持，拿到了[' + thing_name;
                }

                 if (player.灵根.type === "神慧者") {
                  n *= 10;
                  m = '以神慧之光洞察天地大道，把握一切造化机缘，找寻到了[' + thing_name;
                }
              }
            } else {
              m = '走在路上看见了一只蚂蚁！蚂蚁大仙送了你[起死回生丹';
              await Add_najie_thing(player_id, '起死回生丹', '丹药', 1);
              await recordItemToHistory(player_id, '起死回生丹', '丹药', 1);
              t1 = 0.5 + Math.random() * 0.5;
              t2 = 0.5 + Math.random() * 0.5;
            }
    if (player.灵根.type === "愿望化身") {
    const oneReward = weizhi.one[Math.floor(Math.random() * weizhi.one.length)];
    await Add_najie_thing(player_id, oneReward.name, oneReward.class, 3);
    await recordItemToHistory(player_id, oneReward.name, oneReward.class, 3);
    last_msg += `额外获得[${oneReward.name}]x3`;
  } 
    if (player.灵根.type === "希望化身") {
    const oneReward = weizhi.one[Math.floor(Math.random() * weizhi.one.length)];
    const twoReward = weizhi.two[Math.floor(Math.random() * weizhi.two.length)];
    
    await Add_najie_thing(player_id, oneReward.name, oneReward.class, 6);
    await Add_najie_thing(player_id, twoReward.name, twoReward.class, 6);
    await recordItemToHistory(player_id, oneReward.name, oneReward.class, 6);
    await recordItemToHistory(player_id, twoReward.name, twoReward.class, 6);
    last_msg += `额外获得[${oneReward.name}][${twoReward.name}]x6`;
  }          
    if ((player.灵根.type === "圆环之理" || getSuiyunEffects(player).madoka)) {
    const oneReward = weizhi.one[Math.floor(Math.random() * weizhi.one.length)];
    const twoReward = weizhi.two[Math.floor(Math.random() * weizhi.two.length)];
    const threeReward = weizhi.three[Math.floor(Math.random() * weizhi.three.length)];
    await Add_najie_thing(player_id, oneReward.name, oneReward.class, 9);
    await Add_najie_thing(player_id, twoReward.name, twoReward.class, 9);
    await Add_najie_thing(player_id, threeReward.name, threeReward.class, 9);
    await recordItemToHistory(player_id, oneReward.name, oneReward.class, 9);
    await recordItemToHistory(player_id, twoReward.name, twoReward.class, 9);
    await recordItemToHistory(player_id, threeReward.name, threeReward.class, 9);
    last_msg += `额外获得[${oneReward.name}][${twoReward.name}][${threeReward.name}]x9`;
  }


            
                    // 太玄门探索事件
                    if (weizhi.name === "太玄门") {
                        let random = Math.random();
                        // 根据玩家的幸运值调整概率
                        let putizi = await exist_najie_thing(usr_qq, "菩提子", "道具");
                        
                        if (!putizi || putizi < 1) {
                            last_msg += '你登临拙峰绝顶，见山石斑驳，古木苍苍。九秘道痕隐于天地，然凡胎肉眼难窥真谛，终是大道如青天，我独不得出。';
                        }else{                
                        if (random < 0.05) {
                            // 检查全服是否已有人习得皆字秘
                            const isLearned = await checkGongfaInServer('皆字秘');
                            
                            if (isLearned) {
                                last_msg += '菩提子引动拙峰道痕，九秘真义如星河倒灌！然天地间道痕已散，皆字秘真谛已被他人参透，万古机缘唯此一次！';
                            } else {
                                last_msg += '菩提子于掌心绽放清辉，引动拙峰沉寂万古的道痕。刹那间，九秘真义如星河倒灌，皆字秘奥义烙印神魂——战天斗地，十倍战力！';
                                             player.学习的功法 = player.学习的功法 || [];
                        player.学习的功法.push('皆字秘');
                        await recordItemToHistory(player_id, '皆字秘', '功法', 1);
                        await Write_player(usr_qq, player);
                            }
                        } else {
                            last_msg += '菩提道韵勾动天地，拙峰石壁显化荒古道图。然九秘真义如镜花水月，指尖触及刹那崩散，唯留道痕余韵在苦海沉浮。';
                        }
                    }
                  }
                    // 瑶池旧址探索事件
                    if (weizhi.name === "瑶池旧址") {
                        let random = Math.random();
                        let putizi = await exist_najie_thing(usr_qq, "菩提子", "道具");
                        
                        if (!putizi || putizi < 1) {
                            last_msg += '你立于残破仙池畔，见断壁残垣间道痕隐现。西皇母遗刻如雾里看花，纵有千般玄妙，终是仙缘未至，大道如渊不可渡。';
        
                        }else{ 
                        if (random < 0.05) {
                            // 检查全服是否已有人习得西皇经·道宫卷
                            const isLearned = await checkGongfaInServer('西皇经·道宫卷');
                            
                            if (isLearned) {
                                last_msg += '菩提道韵勾动仙池古壁，西皇母虚影显化！然道宫真义已被他人参透，虚影拈花而叹："大道唯一，不可复得"！';
                            } else {
                                last_msg += '菩提子绽混沌清辉，引动仙池古壁嗡鸣！刹那间，道宫五神藏显化虚空：心之神藏燃离火，肺之神藏凝庚金...西皇经真义如天河倒卷，尽归汝身！';                   
                        player.学习的功法 = player.学习的功法 || [];
                        player.学习的功法.push('西皇经·道宫卷');
                        await recordItemToHistory(player_id, '西皇经·道宫卷', '功法', 1);
                        await Write_player(usr_qq, player);
                            }
                        } else {
                            last_msg += '菩提道韵勾动残碑，仙泪绿金映照万古道痕。忽有冥雾翻涌，西皇母虚影拈花而叹："遍访成仙路，唯见血与骨！"道宫真义随雾霭消散，唯留道心震颤。';
                        }
                    }}
                    // 大夏祖庙探索事件 - 太皇经获取
                    if (weizhi.name === "大夏祖庙") {
                        let random = Math.random();
                        let longjin = await exist_najie_thing(usr_qq, "龙纹黑金残块", "材料");
                        
                        if (!longjin || longjin < 1) {
                            last_msg += '你踏入阴森祖庙，太皇剑意如龙蛰伏。壁画中化龙九变的道痕游走，然无龙气媒介，皇道经文如镜花水月。';
                        } else { 
                            if (random < 0.05) {
                                // 检查全服是否已有人习得太皇经·化龙卷
                                const isLearned = await checkGongfaInServer('太皇经·化龙卷');
                                
                                if (isLearned) {
                                    last_msg += '龙纹黑金引动剑鸣，太皇虚影显化！帝剑横空："皇道龙气已尽归他人"，祖庙壁画寸寸龟裂！';
                                } else {
                                    last_msg += '龙纹黑金与祖庙共鸣，太皇剑影破壁而出！脊柱大龙应声长吟：尾闾起，仙台落，九节龙骨绽放皇道龙气！';
                        player.学习的功法 = player.学习的功法 || [];
                        player.学习的功法.push('太皇经·化龙卷');
                        await recordItemToHistory(player_id, '太皇经·化龙卷', '功法', 1);
                        await Write_player(usr_qq, player);
                                }
                                // 消耗龙纹黑金
                                await Add_najie_thing(usr_qq, "龙纹黑金残块", "材料", -1);
                            } else {
                                last_msg += '龙纹黑金引动皇道龙气，脊柱大龙昂首欲腾！忽闻太皇怒喝："非我血脉，也敢化龙？"一道剑意斩断龙气连接！';
                            }
                        }
                    }
// 紫薇星域八景宫事件 - 一气化三清获取
if (weizhi.name === "紫薇星域") {
    try {
        // 前置条件检查
        const daoDeJing = await exist_najie_thing(usr_qq, "道德经残页", "道具");
        const hasDaoDeJing = daoDeJing >= 1;
        const isGongfaLearned = await checkGongfaInServer('一气化三清');
        const successRate = 0.05; // 5%成功概率

        // 无道德经残页的通用剧情[5](@ref)
        const noEntryMsg = ` 
【八景宫禁地｜紫气东来三万里】
老子西出函谷关，踏五色祭坛降临紫薇星域，于此留下道痕。
你立于玄都洞前，但见：
  - 宫门混沌雾霭缭绕，地脉道纹暗合周天星辰
  - 青铜古炉沉寂，炉火已熄万载，炉壁隐现阴阳二气
  - 殿前石碑刻「道可道，非常道」，道韵如天河倒悬

老子道痕显化虚空：
  "玄都非俗地，八景自洞天。非持经悟道者，不入此门！"
`;

        // 有残页但未触发传承的分支
        const failedEntryMsg = ` 
【道痕反噬｜阴阳逆乱】
道德经残页引动宫门阵纹，八景宫门裂开一线！
骤变突生：
  - 炼丹炉阴阳二气化太极图，镇断时空长河
  - 老子道音如雷："道不可轻传，法不授二主！"
  - 逆转之力将你推出玄都洞天，宫门闭合刹那...
    炉壁「一气化三清」五字道文如星湮灭
`;

        // 功法已被习得的剧情[4](@ref)
        const gongfaTakenMsg = ` 
【道韵已逝｜传承有主】
道德经残页绽放清光，宫门轰然洞开！
殿内景象：
  - 紫气氤氲中，老子炼丹炉道纹黯淡
  - 炉壁「一气化三清」刻痕正化为飞灰
  - 虚空传来叹息：
    "后来者...此术已择主，大道唯一，不可复刻矣！"
`;

        // 成功获取功法的剧情[3,4](@ref)
        const successMsg = ` 
【道衍三生｜一气贯鸿蒙】
道德经残页化作流光，八景宫阵眼洞开！
老子炼丹炉轰鸣震动，炉壁《道德经》全文显化洪荒星图：
  ■ 一道清气破炉而出，分化三尊道身：
    玉清执拂尘，演化开天辟地之象
    上清持经卷，阐述宇宙生灭至理
    太清握古剑，斩断时空命运长河
  ■ 三道身影结印长吟：
    "道生一，一生二，二生三，三生万物！"

清气贯入你紫府道基，周天星辰为之共鸣...
▶ 无上秘术【一气化三清】已烙印神魂！
`;

        // 逻辑分支重组
        let eventMsg = [];
        if (!hasDaoDeJing) {
            eventMsg.push(noEntryMsg);
        } else {
            if (isGongfaLearned) {
                eventMsg.push(gongfaTakenMsg);
            } else if (Math.random() < successRate) {
                eventMsg.push(successMsg);
                // 添加功法并公告
                player.学习的功法.push('一气化三清');
                await recordItemToHistory(player_id, '一气化三清', '功法', 1);
                await sendSecretPlaceNotification(
                  action,
                  usr_qq,
                  `【紫气浩荡·道衍诸天】${player.name}于八景宫得老子传承，周天星辰共贺！`,
                );
            } else {
                eventMsg.push(failedEntryMsg);
            }
            // 统一消耗道具[7](@ref)
            await Add_najie_thing(usr_qq, "道德经残页", "道具", -1);
            eventMsg.push(`> 消耗「道德经残页」×1`);
        }

        // 保存数据并发送消息
        await Write_player(usr_qq, player);
        const finalMsg = eventMsg.join('\n');
        await sendSecretPlaceNotification(action, usr_qq, [segment.at(usr_qq), finalMsg]);

    } catch (err) {
        console.error("八景宫事件异常:", err);
        await sendSecretPlaceNotification(action, usr_qq, '周天星辰紊乱！推演中断');
    }
}
                   // 万龙巢探索事件 - 万龙古经与龙皇印获取
        if (weizhi.name === "万龙巢") {
            // 检查玩家是否为妖体
            if (player.灵根.type === "妖体") {
                let random = Math.random();
                
                if (random < 0.05) { // 15%概率获得万龙古经
                    // 检查全服是否已有人习得万龙古经
                    const isLearned = await checkGongfaInServer('万龙古经');
                    
                    if (isLearned) {
                        last_msg += '万龙巢深处，太古王族的威压如渊似海。你体内妖血沸腾，引动龙气共鸣。忽闻一声龙吟："皇经已归真龙主，妖血何敢窥天机？"万道龙气化作枷锁将你震退！';
                    } else {
                        last_msg += '万龙巢中龙气翻涌，你体内妖血与太古龙气共鸣！虚空裂开，一道混沌龙影显化："妖血通玄，可承吾道！"万道龙纹化作《万龙古经》没入你识海！';
                        
                        // 直接学习功法
                        player.学习的功法 = player.学习的功法 || [];
                        if (!player.学习的功法.includes('万龙古经')) {
                            player.学习的功法.push('万龙古经');
                            await recordItemToHistory(player_id, '万龙古经', '功法', 1);
                            await Write_player(usr_qq, player);
                        }
                    }
                } else if (random < 0.3) { // 15%概率获得龙皇印
                    last_msg += '万龙巢深处，太古龙皇虚影显化！龙目如日月："妖体通灵，可传吾术！"一道龙皇印记烙入你眉心，龙皇印秘术已成！';
                    
                    // 直接学习功法
                    player.学习的功法 = player.学习的功法 || [];
                    if (!player.学习的功法.includes('龙皇印')) {
                        player.学习的功法.push('龙皇印');
                        await recordItemToHistory(player_id, '龙皇印', '功法', 1);
                        await Write_player(usr_qq, player);
                    }
                } else {
                    // 70%概率触发其他事件
                    const events = [
                        `龙巢深处，太古王族的气息如渊似海。你体内妖血翻涌，引动万龙共鸣！一道苍老龙吟响彻："妖体未纯，难承皇道！"龙气化作天刀斩落，你吐血倒飞！`,
                        `万龙巢中混沌气弥漫，你妖体发光，试图沟通太古龙皇道痕。忽闻一声冷哼："区区小妖，也敢觊觎皇术？"一道龙尾虚影将你抽飞！`,
                        `你盘坐龙气泉眼，妖血与龙气交融。虚空突然裂开，一只龙爪探出："妖血通玄，赐你造化！"三滴真龙精血没入你体内！`,
                        `万龙巢震动，太古王族即将苏醒！你妖体发光，化作一道血光遁走，身后传来震天龙吟："妖血小辈，下次必取你神魂祭旗！"`
                    ];
                    last_msg += events[Math.floor(Math.random() * events.length)];
                    
                    // 30%概率获得真龙精血
                    if (Math.random() < 0.3) {
                        await Add_najie_thing(player_id, '真龙精血', '丹药', 1);
                        await recordItemToHistory(player_id, '真龙精血', '丹药', 1);
                    }
                }
            } else {
                // 非妖体玩家
                last_msg += '万龙巢龙气冲天，太古王族的威压令你寸步难行！一道苍老龙吟响彻："人族蝼蚁，也敢窥视龙皇道统？"你被龙威震得口吐鲜血！';
            }
        }
        // 瑞泽云海探索事件 - 白泽奇遇
        if (weizhi.name === "瑞泽云海") {
            let random = Math.random();
            let hasBaihao = await exist_najie_thing(usr_qq, "白毫", "仙宠");
            
            if (hasBaihao && hasBaihao > 0) {
                // 已有白毫，触发其他祥瑞
                if (random < 0.02) {
                    last_msg += '你在云海深处再次见到白泽一族的身影，白毫感应到同族气息，欢鸣不已。一道祥瑞之光落入你怀中，白泽祖灵赐福于你！';
                    player.制符成功率 = (player.制符成功率 || 0) + 0.02;
                    await Write_player(usr_qq, player);
                }
            } else {
                if (random < 0.04) {
                    last_msg += [
                        '【瑞泽云海·白泽现世】',
                        '你在云海深处踏霞而行，忽见前方瑞气千条，祥光如瀑倾泻而下——',
                        '一只通体雪白的小兽立于云端，眉心一点墨色胎记，眸子灵动如星辰流转。',
                        '它静静注视着你，眼中竟映出万千符文的倒影，仿佛在看透你的道心。',
                        '「我观道友周身道韵天成，非池中之物……」',
                        '那幼兽竟口吐人言，声如清泉击玉：',
                        '「吾乃白泽后裔，名唤白毫。自上古时代便在此云海等候有缘之人。」',
                        '「道友可愿携我同行，共参天道符箓之秘？」',
                        '白毫轻鸣一声，化作一道白光没入你的眉心——',
                        '你识海中顿时浮现万卷天书虚影，三千符道隐隐有了共鸣。',
                        '从此，这方天地的符箓之法，对你再无秘密可言。',
                        '【获得仙宠：白毫（制符·仙胎）】'
                    ].join('\n');
                    await Add_najie_thing(player_id, "白毫", "仙宠", 1);
                    await recordItemToHistory(player_id, "白毫", "仙宠", 1);
                } else if (random < 0.08) {
                    // 看到白泽虚影但未能获得
                    last_msg += '你在云海深处瞥见一道雪白身影，眉心墨色一闪而逝。白泽幼兽似乎察觉了你的气息，回头望了你一眼便消失在祥云之中。白毫似在等待……但道缘未至。';
                }
            }
        }
        if (settlementPlane == PLACE_LOCATION_MAP.遮天位面 && player.古地府 && player.灵根.type === "圣体" && Math.random() < 0.3 && player.mijinglevel_id < 14) {
            try {
                let penaltyMsg = [
                    '【古地府惊魂·圣体劫难】',
                    '你不小心勿入古地府深处，阴风骤起！',
                    '黄泉路上阴兵列阵，鬼门关开：',
                    '"圣体余孽，当诛！"',
                    '地府判官挥动生死簿：',
                    '"圣体一脉，地府不容！"',
                    '牛头马面手持锁魂链扑来：',
                    '「咔嚓！」锁链贯穿圣体道躯',
                    '你催动圣体金血抵抗：',
                    '"轰！"圣血染黄泉，激起地府震动',
                    '判官冷笑："圣体余孽，也敢猖狂！"',
                    '生死簿上射出道道幽冥神光：',
                    '圣体金身寸寸崩裂，金色圣血染红地府',
                    '你被镇压在黄泉河底：',
                    '"圣体一脉，永世不得超生！"',
                    '三日后，你挣扎爬出黄泉：',
                    '圣体本源受损（当前血量=0）',
                    '纳戒被洗劫'
                ];
                
                // 将当前血量设为0
                player.当前血量 = 0;
                
                // 抢走纳戒物品（特别针对圣体资源）
                const najie = await Read_najie(usr_qq);
                let stolenItems = [];
                const itemCategories = ["丹药", "道具", "盒子", "仙宠口粮", "功法", "草药", "材料"];
                
                // 优先抢走圣体相关资源
                const saintItems = najie.材料?.filter(item => 
                    item.name.includes("圣血") || 
                    item.name.includes("金身") ||
                    item.name.includes("圣骨")
                ) || [];
                
                if (saintItems.length > 0) {
                    // 抢走所有圣体相关资源
                    for (const item of saintItems) {
                        const currentQuantity = await exist_najie_thing(usr_qq, item.name, "材料");
                        if (currentQuantity > 0) {
                            await Add_najie_thing(usr_qq, item.name, "材料", -currentQuantity);
                            stolenItems.push({
                                name: item.name,
                                quantity: currentQuantity,
                                category: "材料"
                            });
                        }
                    }
                    penaltyMsg.push('地府夺走资源：');
                } else {
                    // 随机抢走其他资源
                    const affectedCategories = [...itemCategories]
                        .sort(() => Math.random() - 0.5)
                        .slice(0, Math.floor(Math.random() * 3) + 2);
                    
                    for (const category of affectedCategories) {
                        const categoryItems = najie[category] || [];
                        if (!categoryItems.length) continue;
                        
                        const itemsToSteal = [...categoryItems]
                            .sort(() => Math.random() - 0.5)
                            .slice(0, Math.floor(Math.random() * 3) + 1);
                        
                        for (const item of itemsToSteal) {
                            const currentQuantity = await exist_najie_thing(usr_qq, item.name, category);
                            if (currentQuantity <= 0) continue;
                            
                            const stealAmount = Math.max(1, Math.floor(
                                currentQuantity * (0.3 + Math.random() * 0.5)
                            ));
                            const actualStolen = Math.min(stealAmount, currentQuantity);
                            
                            await Add_najie_thing(usr_qq, item.name, category, -actualStolen);
                            stolenItems.push({
                                name: item.name,
                                quantity: actualStolen,
                                category
                            });
                        }
                    }
                    penaltyMsg.push('被抢物品：');
                }
                
                // 添加被抢物品到消息
                if (stolenItems.length > 0) {
                    penaltyMsg.push(
                        ...stolenItems.map(item => `• ${item.name} ×${item.quantity}`)
                    );
                } else {
                    penaltyMsg.push('※ 纳戒中无值钱物品，地府不屑');
                }
                
                penaltyMsg.push(
                    '你拖着残躯逃出地府，耳边回荡：',
                    '"圣体一脉，永世为奴！"'
                );
                
                // 保存玩家数据
                await Write_player(usr_qq, player);
                
                // 发送消息
                await sendSecretPlaceNotification(action, usr_qq, [
                    segment.at(usr_qq),
                    penaltyMsg.join('\n')
                ]);
                
            } catch (err) {
                console.error("古地府事件处理失败:", err);
                await sendSecretPlaceNotification(action, usr_qq, '地府阴气扰乱天机！事件处理失败');
            }
        }
        if (settlementPlane == PLACE_LOCATION_MAP.遮天位面 && Math.random() < 0.01) {
    try {
        // 检查是否已经解锁张五爷
        let hasZhangwuye = false;
        if (player.剧情人物 && Array.isArray(player.剧情人物)) {
            hasZhangwuye = player.剧情人物.some(np => np.张五爷);
        }
        
        // 只有未解锁张五爷时才触发事件
        if (!hasZhangwuye) {
            let eventMsg = [];
            
            eventMsg.push('【荒古禁地·偶遇源天师后人】');
            eventMsg.push('你在荒古禁地边缘探索时，发现一位须发皆白的老者正在勘测地势。');
            eventMsg.push('老者手持罗盘，口中念念有词："龙脉潜行，源气汇聚，此地必有大源！"');
            eventMsg.push('你上前询问，老者抬头打量你一番：');
            eventMsg.push('"老夫张五，源天师一脉传人。观小友气运不凡，可愿听老夫一言？"');
            eventMsg.push('你点头应允，张五爷便开始讲解源术奥秘。');
            
            // 给予源师转职凭证
            await Add_najie_thing(usr_qq, "源师转职凭证", "道具", 1);
            await recordItemToHistory(player_id, "源师转职凭证", "道具", 1);
            eventMsg.push('张五爷赠你「源师转职凭证」："持此凭证可前往源术世家转职为源师。"');
            
            // 初始化张五爷关系
            if (!player.剧情人物) {
                player.剧情人物 = [];
            }
            player.剧情人物.push({
                "张五爷": 1,
                "关系": 1, // 1表示初识关系
                "好感度": 0,
                "解锁时间": new Date().getTime(),
                "事件记录": ["荒古禁地初遇"]
            });
            
            // 保存玩家数据
            await Write_player(usr_qq, player);
            
            // 发送消息
            await sendSecretPlaceNotification(action, usr_qq, [
                segment.at(usr_qq),
                eventMsg.join('\n')
            ]);
        }
        
    } catch (err) {
        console.error("源天师事件处理失败:", err);
        await sendSecretPlaceNotification(action, usr_qq, '源气紊乱，天机不显！事件处理失败');
    }
}
             if (((player.灵根.type === "圆环之理" || getSuiyunEffects(player).madoka) ||player.灵根.type === "圣体道胎" ||player.灵根.type === "圣体" || player.灵根.type === "小成圣体" || player.灵根.type === "大成圣体"||player.灵根.type === "神慧者") && weizhi.name === "荒古禁地") {
              let random = Math.random();
              // 根据玩家的幸运值调整概率
              let adjustedProbability = random < player.幸运 ? random * player.幸运 : random;
          
              // 不死神泉的概率判断
              if (adjustedProbability < 0.005) {
                last_msg += ' 你在五色祭坛处发现了九条散发着恐怖气息的真龙遗骸拖着一副巨大的铜棺，你艰难的将它们身上的龙血取了出来，并拿走了铜棺。';
                await Add_najie_thing(player_id, '三世铜棺', '道具', 1);
                await Add_najie_thing(player_id, '真龙之血', '丹药', 1);
                await recordItemToHistory(player_id, '三世铜棺', '道具', 1);
                await recordItemToHistory(player_id, '真龙之血', '丹药', 1);
              }
                // 不死神泉的概率判断
               if (adjustedProbability < 0.015) {
                last_msg += ' 你偶然发现了一株悟道古茶树幼苗，它成熟后的茶叶能够帮助修士悟道。';
                await Add_najie_thing(player_id, '悟道古茶树幼苗', '草药', 1);
                await recordItemToHistory(player_id, '悟道古茶树幼苗', '草药', 1);
              }
              // 悟道古茶树的概率判断
              if (adjustedProbability < 0.025 && adjustedProbability >= 0.02) {
                last_msg += ' 在一片神秘的圣山之中，你摘得了一枚圣山神果，它蕴含着强大的力量，似乎服用后能令人脱胎换骨。';
                await Add_najie_thing(player_id, '圣山神果', '丹药', 1);
                await recordItemToHistory(player_id, '圣山神果', '丹药', 1);
              }
          
              // 圣山神果的概率判断
              if (adjustedProbability < 0.035 && adjustedProbability >= 0.03) {
                last_msg += ' 在荒古禁地的深处，你发现了传说中的不死神泉，它赋予了你无尽的生机，能够生死人肉白骨，甚至可以些微抵抗生命禁区的岁月侵蚀。';
                await Add_najie_thing(player_id, '不死神泉', '道具', 1);
                await recordItemToHistory(player_id, '不死神泉', '道具', 1);
              }
          }
          if (((player.灵根.type === "圆环之理" || getSuiyunEffects(player).madoka) ||player.灵根.type === "圣体道胎" ||player.灵根.type === "圣体" || player.灵根.type === "小成圣体" || player.灵根.type === "大成圣体"||player.灵根.type === "神慧者") && weizhi.name === "北斗星紫山") {
            let random = Math.random();
            // 根据玩家的幸运值调整概率
            let adjustedProbability = random;
            if (adjustedProbability < 0.05) {
              last_msg += ' 你无意间在紫山内部触发禁制，被传送到了一处神秘质地，在那里找到了源天师一脉最为重要的传承源天书，这本书早已在世上遗失多年，今日却被你机缘巧合下所得。';
              await Add_najie_thing(player_id, '源天书', '道具', 1);
              await recordItemToHistory(player_id, '源天书', '道具', 1);
            }
    
    if (adjustedProbability < 0.05) {
        // 检查全服是否已有人习得斗字秘
        const isLearned = await checkGongfaInServer('斗字秘');
        
        if (isLearned) {
            last_msg += ' 你在紫山深处找到了几千年前被困在此地快要油尽灯枯的神王姜太虚。他感知到斗字秘真谛已被他人参透，长叹一声："九秘归源，唯此一道..."';
        } else {
                                last_msg += ' 你在紫山深处找到了几千年前被困在此地快要油尽灯枯的神王姜太虚，奈何此处的禁制太过可怕，你有心想救出这位神王却也无奈，他不忍心斗字秘在自己手上失传，于是化出神念传授于你。';
            player.学习的功法 = player.学习的功法 || [];
                        player.学习的功法.push('斗字秘');
                        await recordItemToHistory(player_id, '斗字秘', '功法', 1);
                        await Write_player(usr_qq, player);
        }
    }
}
           // 在荒古禁地探索事件中添加行字秘唯一性检查和天资要求
                if (settlementPlane == PLACE_LOCATION_MAP.遮天位面) {
                    let random = Math.random();
                    // 根据玩家的幸运值调整概率
                    let adjustedProbability = random ;
                    
                    // 定义天资等级序列
                    const aptitudeSequence = [
                        '无化如是',
                        '生而愚痴',
                        '天弃之人',
                        '先天不足',
                        '平庸之资',
                        '超凡资质',
                        '天纵之资',
                        '旷世奇才',
                        '绝世天骄',
                        '万古无双',
                        '无演无尽'
                    ];
                    
                    // 获取玩家当前天资等级索引
                    const currentAptitudeIndex = aptitudeSequence.indexOf(player.天资等级 === '岁云' ? '无演无尽' : player.天资等级);
                    // 最低要求天资等级索引（天纵之资，索引6）
                    const minAptitudeIndex = 6;
                     const tianxuanbufa = await checkGongfaInServer('天璇步法');
                             // 只有天资达到天纵之资及以上才可能触发
                    if (currentAptitudeIndex >= minAptitudeIndex&&!tianxuanbufa) {
                        // 概率调整：天资越高，概率越大
                        const aptitudeBonus = (currentAptitudeIndex - 3) * 0.025;
                        const finalProbability = 0.002 + aptitudeBonus; // 基础概率0.001 + 天资加成
                        
                        if (adjustedProbability < finalProbability) {
                            // 检查全服是否已有人习得行字秘
                            const isLearned = await checkGongfaInServer('天璇步法');
                           
 
                            if (isLearned) {
                                last_msg += ' 你在荒古禁地深处遇见一位疯疯癫癫的老人，他步履蹒跚却一步踏出便横跨万里。';
                                last_msg += ' 你欲上前请教，他却摇头叹息："天璇步法已传他人，此道残缺，九秘归一..."';
                                last_msg += ' 言罢，他身形一晃，化作一道流光消失在宇宙深处，只留下你独自怅然。';
                            } else {
                                last_msg += ' 你在荒古禁地深处遇见一位疯疯癫癫的老人，他步履蹒跚却一步踏出便横跨万里。';
                                
                                // 根据天资等级显示不同文案
                                if (currentAptitudeIndex >= 9) { // 万古无双及以上
                                    last_msg += ' 老疯子浑浊的眸子突然清明："万古岁月，竟有如此天资！此秘术当传于你！"';
                                    last_msg += ' 他一步踏出，时空扭曲，直接出现在你面前，一指轻点你的眉心。';
                                } else if (currentAptitudeIndex >= 7) { // 旷世奇才及以上
                                    last_msg += ' 老疯子停下脚步，眼中闪过一丝惊讶："如此天资，倒也有资格承我衣钵..."';
                                    last_msg += ' 他隔空一指，一道神光没入你的识海。';
                                } else { // 天纵之资
                                    last_msg += ' 老疯子突然停下脚步，浑浊的眸子中闪过一丝清明："岁月悠悠，大道独行...此秘术当传于有缘人！"';
                                    last_msg += ' 他伸出一指，点向你的眉心。';
                                }
                                
                                last_msg += ' 刹那间，残缺的九秘真谛涌入识海！';
                                last_msg += ' 「天璇步法」——脱胎自行字秘的无上极速残篇，踏光阴、缩山河，一步踏出星月倒转！';
                                last_msg += ' 待你回神，老人已化流光遁入宇宙，唯留残缺行字秘之道韵在神魂中流转不息。';
                                player.学习的功法.push('天璇步法');
                                await recordItemToHistory(player_id, '天璇步法', '功法', 1);
                                await Write_player(usr_qq, player);
                            }
                        }
                    } else {
                        if (adjustedProbability < 0.01) { // 较低概率提示
                         last_msg += ' 你感知到一缕涉及时空的残缺道韵，似为某位存在遗留的步法痕迹...';
                         last_msg += ' 然其玄奥远超你当前境界，天资不足难以参透。（需「天纵之资」以上方可领悟天璇步法）';
                        }
                    }
                }
if (weizhi.name == '荧惑古星' && Math.random()< 0.1 && player.火星圣体道痕 !== 1) {
    player.火星圣体道痕 = 1;
    await Write_player(usr_qq, player);
    await recordItemToHistory(player_id, '火星圣体道痕', '道痕', 1);
    last_msg += ' 你在荧惑古星的残骸深处，踏足一座尘封的五色祭坛。祭坛斑驳，铭刻着太古的星图，中央一道微弱的火星圣体道痕苏醒，没入你的苦海，低语着圣体一脉的宿命与终极法门的召唤。';
}
if (weizhi.name === "霸体祖星") {
    // 检查触发条件
    const isMinorBati = player.灵根.type === "小成霸体";
    const hasNotBeenBaptized = !player.霸体祖星洗礼;
    
    if (isMinorBati && hasNotBeenBaptized) {
        // 构建辰东风格文案
        let eventMsg = [];
        
        // ==== 事件开篇 ====
        eventMsg.push(` 紫气东来三万里，霸星横亘星河间！`);
        eventMsg.push(`你踏上霸体祖星，顿时感到血脉沸腾，紫色血气不受控制地冲天而起，`);
        eventMsg.push(`与整颗古星共鸣，惊动了沉睡在祖地深处的古老存在...`);
        eventMsg.push(``);
        
        // ==== 年迈霸体现身 ====
        eventMsg.push(` 祖地深处，一道枯槁身影缓缓走出，虽气血衰败如残烛，`);
        eventMsg.push(`但那双眸子却如紫色星辰般璀璨，透出睥睨天下的霸气！`);
        eventMsg.push(`"多少万年了...终于等到一个像样的后辈..."苍老的声音震动虚空，`);
        eventMsg.push(`"吾乃霸体一脉第七代传人，苟延残喘至今，只为守护祖地传承..."`);
        eventMsg.push(``);
        
        // ==== 传功过程 ====
        eventMsg.push(` 老者突然出手，一指洞穿虚空，紫色血气化作九条真龙，`);
        eventMsg.push(`直贯你的仙台！"接吾最后一滴霸血精华！"`);
        eventMsg.push(`刹那间，你体内霸血沸腾如海，紫色神光冲破云霄，`);
        eventMsg.push(`整颗霸体祖星都在震颤，万道法则哀鸣！`);
        eventMsg.push(``);
        eventMsg.push(` 苦海中紫浪滔天，轮海秘境自主演化，`);
        eventMsg.push(`道宫五脏齐鸣，四极通天彻地，化龙脊柱铮铮作响！`);
        eventMsg.push(`"这便是...真正的霸体本源么？"你感受到前所未有的力量在体内奔涌。`);
        eventMsg.push(``);
        
        // ==== 祖地洗礼指引 ====
        eventMsg.push(` 老者身形愈发虚幻，却目光如炬："这点精华只够引路，`);
        eventMsg.push(`真正的造化在祖地最深处——霸血祖池！"`);
        eventMsg.push(`他指向星空中一条紫色古路："踏上这条先祖血路，`);
        eventMsg.push(`接受万古霸血的洗礼，方成真正的大成霸体！"`);
        eventMsg.push(``);
        eventMsg.push(` 话音未落，老者身影化作点点紫光消散，`);
        eventMsg.push(`唯留一道神念烙印在你识海："莫负霸体之名...护我人族星域..."`);
        eventMsg.push(``);
        
        // ==== 洗礼完成 ====
        eventMsg.push(` 你遵循指引，踏上紫色古路，来到霸血祖池前。`);
        eventMsg.push(`池中紫色神液沸腾，万古霸血精华凝聚，`);
        eventMsg.push(`你一踏入其中，顿时感到浑身血肉重组，骨骼重塑！`);
        eventMsg.push(``);
        eventMsg.push(` 紫色血气化作真龙、神凰、麒麟等九大异象，`);
        eventMsg.push(`环绕祖池飞舞，整片星空都被映照成紫色！`);
        eventMsg.push(`"啊——"你忍不住长啸，声震九霄，`);
        eventMsg.push(`霸体本源在这一刻彻底觉醒，真正的小成霸体就此诞生！`);
        eventMsg.push(``);
        
        // ==== 结局 ====
        eventMsg.push(` 【霸体祖星洗礼完成】`);
        eventMsg.push(`你感受到体内流淌着最纯粹的霸血，`);
        eventMsg.push(`举手投足间可碎星辰，紫色血气贯穿古今未来！`);
        eventMsg.push(`那位逝去的先祖，将他最后的精华与期望，都传承给了你...`);
        
        // 更新玩家状态
        player.霸体祖星洗礼 = 1;
        player.攻击加成 += 5000000000; 
        player.防御加成 += 5000000000; 
        player.生命加成 += 5000000000; 
        player.修为 += 50000000; // 增加修为
        player.血气 += 50000000; // 增加修为
        player.道伤 = 0;
        // 解锁霸体专属能力
        if (!player.学习的功法.includes("苍穹霸印")) {
            player.学习的功法.push("苍穹霸印");
            await recordItemToHistory(player_id, "苍穹霸印", "功法", 1);
        }
        if (!player.学习的功法.includes("霸血焚天诀")) {
            player.学习的功法.push("霸血焚天诀");
            await recordItemToHistory(player_id, "霸血焚天诀", "功法", 1);
        }
        
        // 保存玩家数据
        await Write_player(usr_qq, player);
        
        // 合并消息数组为字符串
        const finalMsg = eventMsg.join('\n');
        
        // ==== 消息推送 ====
        await sendSecretPlaceNotification(action, usr_qq, [
            segment.at(usr_qq),
            finalMsg
        ]);
    } else if (!isMinorBati) {
        last_msg += ' 你来霸体祖星深处，忽然法则轰鸣，紫色血气如天渊般将你拒之门外：非霸体血脉，不得入内！';
    } else if (player.霸体祖星洗礼) {
        last_msg += ' 你已接受过霸血祖池洗礼，祖地深处只余那位先祖的淡淡回音：莫负霸体之名...!';
    }
                if (weizhi.name === "圣崖") {
                    // 严苛的前置条件检查
                    const isMatureSaintBody = ["小成圣体", "大成圣体"].includes(player.灵根.type);
                    const hasMarsAltar =  player.火星圣体道痕 == 1;// 前置引子：已触发荧惑古星事件
                    
                    const hasPutiSeed = await exist_najie_thing(usr_qq, "菩提子", "道具");
                
                    // 全服唯一性检查
                    const isUltimateTechniqueLearned = await checkGongfaInServer('终极圣体秘术');
                
                    if (isMatureSaintBody && hasMarsAltar  && hasPutiSeed && !isUltimateTechniqueLearned) {
                        let random = Math.random();

                        if (random < 0.95) { // 基础概率极低，彰显珍贵
                let shengtimsg ="";
                // ==== 辰东风格传承文案（精简版）====
                shengtimsg += `圣崖之巅，终极传承现！你苦海中的火星圣体道痕与山巅大成圣体残尸共鸣，引动封神榜剧震，帝威如海！`;
                shengtimsg += `东荒天道交感，垂落无尽秩序神链集纳于虚空。四灵显化，铺就横贯星域的金光大道！火星圣体神祇念借来前世道果，再现君临天下的无上风采！`;
                shengtimsg += `"圣体传承断绝了吗？"悲怆道音跨越时空传来。"横扫了九天十地，逆转了天地轮回，无敌天上地下又如何？看故友红颜尽化黄土，唯我独存不朽..."神祇念黯然叹息。`;
                shengtimsg += `"此乃圣体一脉真正的无敌资本，莫令蒙尘。"他一指洞穿虚空，将《终极圣体秘术》打入你的仙台！`;
                shengtimsg += `无数奥义如星河倒卷，冲刷你的神识。待你回神，那道悲凉身影已一步迈出，径直朝着生命禁区而去，继续未尽的征战...`;
                            // 学习功法
                            player.学习的功法.push('终极圣体秘术');
                            await recordItemToHistory(player_id, '终极圣体秘术', '功法', 1);
                            await Write_player(usr_qq, player);
                                       // ==== 消息推送 ====
            await sendSecretPlaceNotification(action, usr_qq, [
                segment.at(usr_qq),
                shengtimsg
            ]);
                        } else {
                            // 概率触发但未获得的感悟
                            last_msg += ` 你手握菩提子，隐约感应到圣崖之巅与荧惑古星间存在着一条由圣血铺就的无形古路，一道悲凉的目光似乎跨越星海注视着你...（机缘未至，或可尝试提升天资以加深感应）`;
                        }
                    } else if (isMatureSaintBody && !isUltimateTechniqueLearned) {
                        // 条件不足的提示
                        if (!hasMarsAltar) {
                            last_msg += ` 你感到圣崖的大成圣体残尸内蕴藏着惊天奥秘，却缺乏关键引子，难以窥其门径。（提示：或与荧惑古星的秘密有关）`;
                        } else if (!hasPutiSeed) {
                            last_msg += ` 圣血轰鸣，道痕隐现，然仙台混沌，灵光难明。（需「菩提子」助你悟道，沟通火星圣体道痕）`;
                        } else if (isUltimateTechniqueLearned) {
                            last_msg += ` 你触及圣崖奥秘的瞬间，一道威严的道音震响："大道唯一，此法已择主，后来者止步！" 终极圣体秘术的传承已被人捷足先登。`;
                        }
                    }
                }}
                // 圣崖探索事件 - 菩提子感悟行字秘
 if (weizhi.name === "圣崖") {
     let putizi = await exist_najie_thing(usr_qq, "菩提子", "道具");
     
     if (putizi && putizi >= 1) { // 持有菩提子方可触发
         let random = Math.random();
         // 天资越高触发概率越大（万古无双+5%，旷世奇才+3%）
         const aptitudeBonus = player.天资等级 === "万古无双" ? 0.05 : 
                              player.天资等级 === "旷世奇才" ? 0.03 : 0;
         const baseProbability = 0.02; // 基础概率2%
         
         if (random < baseProbability + aptitudeBonus) {
             // 检查全服是否已有人习得行字秘
             const isLearned = await checkGongfaInServer('行字秘');
             
             // ==== 辰东风格文案 - 分三层意境构建 ====
             last_msg += '圣崖之巅，封神榜金光刺破九重冥雾，映照出山体上干涸的圣血。';
             
             if (isLearned) {
                 last_msg += '你掌中菩提子忽生感应，引动崖顶帝阵轰鸣！一道跨越时空的叹息响彻云霄：';
                 last_msg += '"行字秘踏光阴逆岁月，然大道唯一...此路已绝！"';
                 last_msg += '封神榜骤然迸发亿万缕帝威，将时空道痕彻底碾碎！';
             } else {
                 last_msg += '菩提子突绽混沌清辉，与山巅圣血共鸣！封神榜隆隆作响，竟显化出一条金光大道直通虚空。';
                 
                 // 天资分级文案
                 if (player.天资等级 === "万古无双") {
                     last_msg += '大成圣体残念自血痕中复苏："菩提明心，圣血为引...此子当承极速真谛！"';
                     last_msg += '枯寂的圣崖骤然浮现光阴长河，他脚踏星骸而来，一指洞穿时空！';
                 } else if (player.天资等级 === "旷世奇才") {
                     last_msg += '虚空裂开，老疯子身影踏光阴而至："菩提照前路，可窥行秘一角！"';
                     last_msg += '他双手撕开无始阵纹，将镇压万古的时空道痕接引入你识海！';
                 } else {
                     last_msg += '菩提道韵勾动圣尸棺椁，绿毛古棺剧震！棺盖缝隙迸射仙光，残缺的九秘真义如天河倒卷。';
                 }
                 
                 last_msg += '霎时天地失色！';
                 last_msg += '「行」字秘奥义化作光阴洪流冲霄而起：';
                 last_msg += '一步踏出，山河倒转；二步踏出，星月成灰；三步踏出，万古皆在脚下！';
                 last_msg += '待神光散尽，唯见菩提子表面多了一道横跨星域的刻痕...';
                 
                 // 功法学习（唯一性）
                  await Reduse_player_学习功法(player_id, '天璇步法');
                                                player.学习的功法.push('行字秘');
                                await recordItemToHistory(player_id, '行字秘', '功法', 1);
                                await Write_player(usr_qq, player);
             }
         } else {
             // 未触发时的道韵感悟
             last_msg += '菩提子映照封神榜金光，隐约窥见一道身影脚踏星骸、逆溯光阴长河。';
             last_msg += '然无始阵纹骤然轰鸣，将时空道痕彻底封锁！唯留一句道喝回荡：';
             last_msg += '"未历圣血染苍穹，何谈极速破万古？"';
         }
     } else {
         // 无菩提子提示
         last_msg += '圣崖之巅，封神榜垂落亿万缕帝威。';
         last_msg += '你隐约感知到棺椁中蕴藏着涉及时空的奥义，却如雾里看花终隔一层。';
         last_msg += '（需「菩提子」为引方有机会参悟）';
     }
 }
 if (weizhi.name === "圣崖") {
    if (shouldTriggerDungeonMalignantEvent(player)) {
        try {
            // ==== 辰东风格文案 - 分三层意境 ====
            let penaltyMsg = [
                '【大帝阵纹·圣崖惊变】',
                '你踏入圣崖核心区域，忽感天地倒悬！',
                '封神榜骤然迸发亿万缕帝威，',
                '山体上无始大帝刻下的阵纹复苏：',
                '一道金光扫过，护体法宝尽碎',
                '二道帝纹绞杀，肉身龟裂血染圣崖',
                '三道封神榜垂落，元神几近崩散',
                '「大帝阵纹，非圣不可触！」',
                '虚空中响起无始大帝的道喝：',
                '"圣崖葬圣躯，岂容凡躯亵渎！"',
                '你燃烧精血施展禁忌遁术：',
                '折损三件秘宝（随机丢失三样纳戒物品）',
                '自斩三成道基（修为血气减少30%）',
                '仍被一缕帝威侵入紫府，留下大道暗伤（道伤+1）',
                '劫后余生的你回望圣崖：',
                '封神榜猎猎作响，圣血在阵纹中流淌',
                '山巅传来大成圣体残念的叹息：',
                '"未成圣...莫踏帝阵..."'
            ].join('\n');

            // 执行基础惩罚
            player.道伤 += 1;
            player.修为 *= 0.7;
            player.血气 *= 0.7;
            // 检查道伤是否加剧
            let daoShangMsg = ''; // 单独存储道伤加剧的消息
            if (player.道伤 > 1) {
                daoShangMsg = [
                    '\n\n【道伤加剧·道基崩解】',
                    '你原本的道伤在帝威冲击下骤然恶化！',
                    '紫府中大道根基寸寸崩裂，',
                    '体内道则秩序链纷纷断裂：',
                    '「噗——」一口道血喷出，染红圣崖石壁',
                    '境界跌落！肉身衰败！秘境崩塌！仙古道痕消散！',
                    '虚空中回荡着无始大帝的叹息：',
                    '"道基崩解，仙路已断..."',
                    '你以残存道力护住本源，',
                    '勉强保住最后一丝根基（等级不会低于1级）',
                    '但道伤已深入骨髓，仙路艰难...'
                ].join('\n');
                
                // 定义需要惩罚的属性列表
                const levelProperties = [
                    'level_id', 
                    'Physique_id', 
                    'mijinglevel_id', 
                    'xiangulevel_id'
                ];
                
                // 对每个属性随机扣除1-3级（不低于1级）
                levelProperties.forEach(prop => {
                    if (player[prop] > 1) {
                        const reduction = Math.floor(Math.random() * 3) + 1; // 随机1-3
                        const newLevel = Math.max(1, player[prop] - reduction);
                        daoShangMsg += `\n${getPropertyName(prop)}: ${player[prop]} → ${newLevel} (跌落${reduction}级)`;
                        player[prop] = newLevel;
                        // 道基崩解削帝路资格：秘境/仙古跌落需重渡破王成帝劫
                        if (prop === 'mijinglevel_id') revokeBreakKingEmperorEligibility(player, 'mijing');
                        if (prop === 'xiangulevel_id') revokeBreakKingEmperorEligibility(player, 'xiangu');
                    }
                });
            } else {
                // 基础惩罚（每个等级扣除1级，不低于1级）
                player.level_id = Math.max(1, player.level_id - 1);
                player.Physique_id = Math.max(1, player.Physique_id - 1);
                player.mijinglevel_id = Math.max(1, player.mijinglevel_id - 1);
                player.xiangulevel_id = Math.max(1, player.xiangulevel_id - 1);
                // 道基崩解削帝路资格：需重渡破王成帝劫
                revokeBreakKingEmperorEligibility(player, 'mijing');
                revokeBreakKingEmperorEligibility(player, 'xiangu');
            }
            
            // 合并消息
            penaltyMsg += daoShangMsg;
            
            await Write_player(usr_qq, player);
            // ==== 纳戒物品损失逻辑（基于过去身暴露事件优化）====
            const najie = await Read_najie(usr_qq);
            let lostItems = [];
            const itemCategories = ["丹药", "道具","盒子","仙宠口粮", "功法", "草药", "材料"];

            // 随机选择1-4个受影响分类（增强随机性）
            const affectedCategories = [...itemCategories]
                .sort(() => Math.random() - 0.5)
                .slice(0, Math.floor(Math.random() * 4) + 1);

            // 处理每个受影响分类
            for (const category of affectedCategories) {
                const categoryItems = najie[category] || [];
                if (!categoryItems.length) continue;

                // 随机选择1-3件物品
                const itemsToAffect = [...categoryItems]
                    .sort(() => Math.random() - 0.5)
                    .slice(0, Math.floor(Math.random() * 3) + 1);

                for (const item of itemsToAffect) {
                    const currentQuantity = await exist_najie_thing(usr_qq, item.name, category);
                    if (currentQuantity <= 0) continue;

                    // 损失比例10%-50%（至少1个）
                    const lostAmount = Math.max(1, Math.floor(
                        currentQuantity * (0.1 + Math.random() * 0.4)
                    ));
                    const actualLost = Math.min(lostAmount, currentQuantity);

                    await Add_najie_thing(usr_qq, item.name, category, -actualLost);
                    lostItems.push({
                        name: item.name,
                        quantity: actualLost,
                        category
                    });
                }
            }

            // 添加损失物品到消息
            if (lostItems.length > 0) {
                penaltyMsg += `\n损失物品：${
                    lostItems.map(item => `${item.name} x${item.quantity}`).join('，')
                }`;
            } else {
                penaltyMsg += `\n※ 纳戒空间震荡但未丢失物品`;
            }

            // ==== 消息推送 ====
            await sendSecretPlaceNotification(action, usr_qq, [
                segment.at(usr_qq),
                penaltyMsg
            ]);
            
        } catch (err) {
            console.error("圣崖事件处理失败:", err);
            // 错误处理（避免崩溃）
            await sendSecretPlaceNotification(action, usr_qq, '帝阵反噬过强，天机紊乱！请稍后再试');
        }
    }
}
if (weizhi.name === "北斗星紫山") {
    if (shouldTriggerDungeonMalignantEvent(player)) {
        try {
            // 三重惩罚
            player.当前血量 *= 0.5; // 血量减半
            player.修为 *= 0.7;    // 修为损失30%
            player.道伤 += 2;      // 双重道伤

            // 文案
            const penaltyMsg = [
                '【紫山·帝阵绞杀】',
                '你靠近紫山，封神榜骤然绽放仙光！',
                '无始钟声震碎山河：',
                '"咚——"',
                '帝阵复苏，一道仙光削去你半条性命',
                '太古王族的诅咒侵入道基：',
                '「呃啊！」七窍流血，修为暴跌',
                '山体裂开缝隙，伸出苍白巨手：',
                '"人族...成为我等血食..."',
                '你祭出禁器自爆才挣脱束缚',
                '逃出百里回望：',
                '紫山云雾缭绕，钟声余韵未绝',
                '（道伤+2，精血亏损）'
            ].join('\n');



            await Write_player(usr_qq, player);
            // ==== 消息推送 ====
            await sendSecretPlaceNotification(action, usr_qq, [
                segment.at(usr_qq),
                penaltyMsg
            ]);
            
        } catch (err) {
            console.error("紫山事件处理失败:", err);
            await sendSecretPlaceNotification(action, usr_qq, '无始钟波扰乱天机！推演失败');
        }
    }
}

if (weizhi.name === "荒古禁地") {
    if (shouldTriggerDungeonMalignantEvent(player)) {
        try {
            // 基础惩罚
            const ageIncrease =  Math.floor(Math.random() * player.寿元); // 增加10-30岁
            player.寿元 -= ageIncrease;
            player.level_id = Math.max(1, player.level_id - 1); // 境界跌落1级

            // 文案
            let penaltyMsg = [
                '【荒古禁地·时间牢笼】',
                '你踏入禁地外围，瞬间被时间之力笼罩！',
                '青丝变白发，容颜顷刻衰老：',
                `寿元削减${ageIncrease}载！`,
                '一道白衣荒奴从深渊浮现，',
                '抬手间削去你一层境界！',
                '你祭出法宝抵挡，道器在时间侵蚀下化为飞灰',
                '燃烧本源精血才逃出禁地...',
                '回望深渊，九座圣山在雾霭中若隐若现'
            ].join('\n');

            // 30%概率重伤（道伤+1）
            if (Math.random() < 0.3) {
                player.道伤 += 1;
                penaltyMsg += '\n道躯被时间道则侵蚀（道伤+1）';
            }

            await Write_player(usr_qq, player);
            // ==== 消息推送 ====
            await sendSecretPlaceNotification(action, usr_qq, [
                segment.at(usr_qq),
                penaltyMsg
            ]);
            
        } catch (err) {
            console.error("荒古禁地事件处理失败:", err);
            await sendSecretPlaceNotification(action, usr_qq, '时间道则反噬！推演中断');
        }
    }
}
if (weizhi.name === "太初古矿") {
    if (shouldTriggerDungeonMalignantEvent(player)) {
        try {
            // 基础惩罚
            const lostPercent = 0.4 + Math.random() * 0.3; // 流失40%-70%修为和血气
            player.修为 *= (1 - lostPercent);
            player.血气 *= (1 - lostPercent);
            player.道伤 += 1;

            // 文案
            let penaltyMsg = [
                '【太初古矿·生命禁区】',
                '你踏入太初古矿边缘，忽觉天地倒转！',
                '矿脉中弥漫的混沌雾气吞噬你的生命精气：',
                '「呃啊——」你感到修为飞速流逝',
                '太古生物的低语在矿洞中回荡：',
                '"人族...血食..."',
                '一道黑影掠过，利爪撕裂你的道躯：',
                `修为流失${(lostPercent*100).toFixed(0)}%，血气枯竭`,
                '道基受损（道伤+1）',
                '你燃烧精血逃出古矿，回望时：',
                '矿洞深处亮起无数猩红眼眸...'
            ].join('\n');

            // 随机丢失物品（30%概率）
            if (Math.random() < 0.3) {
                const najie = await Read_najie(usr_qq);
                const categories = Object.keys(najie).filter(cat => najie[cat]?.length > 0);
                if (categories.length > 0) {
                    const randCat = categories[Math.floor(Math.random() * categories.length)];
                    const items = najie[randCat];
                    const lostItem = items[Math.floor(Math.random() * items.length)];
                    const lostQty = Math.min(lostItem.数量, Math.floor(Math.random() * 5) + 1);
                    
                    await Add_najie_thing(usr_qq, lostItem.name, randCat, -lostQty);
                    penaltyMsg += `\n逃遁中遗失：${lostItem.name}×${lostQty}`;
                }
            }

            await Write_player(usr_qq, player);
             // ==== 消息推送 ====
            await sendSecretPlaceNotification(action, usr_qq, [
                segment.at(usr_qq),
                penaltyMsg
            ]);
            
        } catch (err) {
            console.error("太初古矿事件处理失败:", err);
            await sendSecretPlaceNotification(action, usr_qq, '太初之气紊乱！推演失败');
        }
    }
}
if (weizhi.name === "石国皇都") {
    if (shouldTriggerDungeonMalignantEvent(player)) {
        try {
            let penaltyMsg = [];
            let obtainedBone = false;
            
            // 基础惩罚
            const lostPercent = 0.3 + Math.random() * 0.3; // 流失30%-60%修为和血气
            player.修为 *= (1 - lostPercent);
            player.血气 *= (1 - lostPercent);
            player.道伤 += 1;

            // 10%概率获得万灵图残骨一
            if (Math.random() < 0.1) {
                await Add_najie_thing(usr_qq, "万灵图残骨一", "材料", 1);
                obtainedBone = true;
            }

            // 文案
            penaltyMsg.push(
                '【皇都风云·拍卖风波】',
                '你踏入石国皇都拍卖场，欲竞拍万灵图残骨一',
            );
            
            if (obtainedBone) {
                penaltyMsg.push(
                    '竞价至白热化时，你灵机一动：',
                    '暗中施展秘术替换了拍卖品！',
                    '成功获取万灵图残骨一！',
                    '但被武王府强者察觉：',
                    '"大胆贼子！竟敢在皇都行窃！"',
                    '一道皇道龙气击中后背：',
                    `修为流失${(lostPercent*100).toFixed(0)}%，血气枯竭`,
                    '道基受损（道伤+1）',
                    '你燃烧精血遁出皇都，怀中紧握残骨',
                    '石昊在城头带着赞许的眼神望着你："有点意思..."'
                );
            } else {
                penaltyMsg.push(
                    '竞价至白热化时，一股恐怖威压降临：',
                    '"哼！区区蝼蚁也敢觊觎人皇秘宝？"',
                    '武王府强者现身，一掌拍碎拍卖台：',
                    '「噗——」你被皇道龙气震飞，口吐鲜血',
                    `修为流失${(lostPercent*100).toFixed(0)}%，血气枯竭`,
                    '石皇虚影浮现，声如洪钟：',
                    '"皇都重地，岂容宵小放肆！"',
                    '一道人皇印余波扫过，道基受损（道伤+1）',
                    '你仓皇逃出皇都，回望城楼：',
                    '武王府旌旗猎猎，混乱中你瞥见石昊的身影，他正若有所思地看着这场闹剧'
                );
            }

            await Write_player(usr_qq, player);
            // ==== 消息推送 ====
            await sendSecretPlaceNotification(action, usr_qq, [
                segment.at(usr_qq),
                penaltyMsg.join('\n')
            ]);
            
        } catch (err) {
            console.error("石国皇都事件处理失败:", err);
            await sendSecretPlaceNotification(action, usr_qq, '人皇威压扰乱天机！推演失败');
        }
    }
}
if (weizhi.name === "西陵界") {
    if (shouldTriggerDungeonMalignantEvent(player)) {
        try {
            let penaltyMsg = [];
            let obtainedBone = false;
            
            // 基础惩罚
            const hpLoss = player.当前血量 * (0.4 + Math.random() * 0.3); // 损失40%-70%血量
            player.当前血量 -= hpLoss;
            player.道伤 += 2; // 双重道伤

            // 15%概率获得万灵图残骨三（西陵界更危险但机会更大）
            if (Math.random() < 0.15) {
                await Add_najie_thing(usr_qq, "万灵图残骨三", "材料", 1);
                obtainedBone = true;
            }

            // 文案
            penaltyMsg.push(
                '【西陵惊魂·葬士苏醒】',
                '你潜入西陵界深处，欲寻万灵图残骨三',
            );
            
            if (obtainedBone) {
                penaltyMsg.push(
                    '在葬土深处，你发现万灵图残骨三！',
                    '但触碰瞬间，葬士苏醒：',
                    '"亵渎葬地者，永世为奴！"',
                    '枯爪撕裂虚空，你拼死抵抗：',
                    `生命精气流失${hpLoss.toFixed(0)}点！`,
                    '双重死亡诅咒侵入道基（道伤+2）',
                    '燃烧本源精血逃出葬地，',
                    '怀中紧握万灵图残骨三！',
                    '葬士在深渊咆哮："吾必上穷碧落下黄泉将你诛杀！"'
                );
            } else {
                penaltyMsg.push(
                    '阴风骤起，葬土翻涌：',
                    '"擅闯葬地者，永世为奴！"',
                    '上古葬士从棺椁中苏醒，',
                    '枯爪撕裂虚空，死亡道则侵蚀：',
                    `生命精气流失${hpLoss.toFixed(0)}点！`,
                    '你祭出法宝抵挡：',
                    '「咔嚓！」道器在葬气中化为飞灰',
                    '葬士吟诵古老葬经：',
                    '"以汝之血，祭奠诸天！"',
                    '双重死亡诅咒侵入道基（道伤+2）',
                    '燃烧精血逃出葬地，回望时：',
                    '万灵图残骨三在葬土深处闪烁幽光'
                );
            }

  

            await Write_player(usr_qq, player);
            // ==== 消息推送 ====
            await sendSecretPlaceNotification(action, usr_qq, [
                segment.at(usr_qq),
                penaltyMsg.join('\n')
            ]);
            
        } catch (err) {
            console.error("西陵界事件处理失败:", err);
            await sendSecretPlaceNotification(action, usr_qq, '葬地死气扰乱天机！推演失败');
        }
    }
}
if (weizhi.name === "石村") {
    // 检查是否达到搬血极境
    if (player.极境 && player.极境.includes("2")) {
        // 检查是否已经获得柳神赏识
        let hasLiushang = false;
        if (player.剧情人物 && Array.isArray(player.剧情人物)) {
            hasLiushang = player.剧情人物.some(np => np.柳神);
        }
        
        if (!hasLiushang) {
            // 首次触发柳神赏识事件
            last_msg += '你重返石村，周身血气如龙，十万八千斤神力内蕴而不发。';
            last_msg += '村口焦黑的柳树桩忽生异象，一抹嫩绿新芽破桩而出，散发出浩瀚生命精气！';
            last_msg += '虚空颤动，一道朦胧身影自柳树中显化，眸若星辰，俯瞰苍生：';
            last_msg += '"搬血极境，肉身成圣...想不到在这荒僻之地，竟有如此根基之人。"';
            last_msg += '"吾乃柳神，曾历大劫，蛰伏于此。汝既达极境，可愿承吾之道统？"';
            
            // 初始化柳神关系
            if (!player.剧情人物) {
                player.剧情人物 = [];
            }
            player.剧情人物.push({
                "柳神": 1,
                "关系": 1, // 1表示赏识关系
                "好感度": 0,
                "解锁时间": new Date().getTime(),
                "事件记录": ["搬血极境得赏识"]
            });
            
            // 额外奖励（根据原著柳神赐福）
            const rewardExp = Math.floor(player.修为 * 0.1); // 修为提升10%
            player.修为 = (Number(player.修为) || 0) + rewardExp;
            
            last_msg += '柳神指尖轻点，一缕生命精气没入你体内，修为暴涨！';
            last_msg += `获得修为：${bigNumberTransform(rewardExp)}`;
            last_msg += '剧情人物「柳神」关系已建立，好感度：0';
            
            // 保存玩家数据
            await Write_player(usr_qq, player);
        } else {
            // 已建立关系后的互动
            const liuShen = player.剧情人物.find(np => np.柳神);
            const randomEvent = Math.random();
            
            if (randomEvent < 0.3) {
                // 柳神指点修行
                last_msg += '你于柳树下静坐，柳神虚影再现："极境非终点，大道在前方..."';
                last_msg += '柳枝轻拂，道韵流转，你对修行的理解更加深刻了';
                
                // 增加好感度
                liuShen.好感度 += 5;
                 if (liuShen.好感度>=120) {
                 const newRelationLevel = Math.min(3, Math.floor(liuShen.好感度 / 120) + 1);
                  liuShen.关系 = newRelationLevel;
                  }
                await Write_player(usr_qq, player);
            } else if (randomEvent < 0.6) {
                // 柳神讲述上古秘辛
                last_msg += '柳神声音缥缈："上古年间，大劫起于界海，仙王喋血，天地崩裂..."';
                last_msg += '你聆听上古秘辛，道心更加坚定';
                
                // 增加好感度
                liuShen.好感度 += 3;
                 if (liuShen.好感度>=120) {
                 const newRelationLevel = Math.min(3, Math.floor(liuShen.好感度 / 120) + 1);
                  liuShen.关系 = newRelationLevel;
                  }
                await Write_player(usr_qq, player);
            } else {
                // 普通问候
                last_msg += '柳树嫩芽轻轻摇曳，散发出温和的生命气息，滋养你的肉身';
            }
        }
    } else {
        // 未达搬血极境的普通石村事件
        last_msg += '石村宁静祥和，村口焦黑的柳树桩毫无生机，村民们过着朴实的生活。';
        last_msg += '老族长看着你感叹道："孩子，若你能达到传说中的极境，或许能唤醒柳神大人的一丝灵识..."';
    }
}
            if (weizhi.name != '诸神黄昏·旧神界') {
              //判断是不是旧神界
              let random = Math.random();
              if (random < player.幸运) {
                if (random < player.addluckyNo) {
                  last_msg += '福源丹生效，所以在';
                } else if (player.仙宠.type == '幸运') {
                  last_msg += '仙宠使你在探索中欧气满满，所以在';
                }
                n *= 2;
                last_msg +=
                  '探索过程中意外发现了两份机缘,最终获取机缘数量将翻倍 ';
              }
              if (player.islucky > 0) {
                player.islucky--;
                if (player.islucky != 0) {
                  fyd_msg = `   福源丹的效力将在${player.islucky}次探索后失效 `;
                } else {
                  fyd_msg = `   本次探索后，福源丹已失效 `;
                  player.幸运 -= player.addluckyNo;
                  player.addluckyNo = 0;
                }
                data.setData('player', player_id, player);
              }
                                          if (player.灵根.type === "魔卡少女" ) {
              n += 1;
              last_msg += '你是魔卡少女，集天地万千宠爱于一身，所以在本次探索中额外获得一件奖励 ';
            }
if (player.灵根.type === "魔卡少女·觉醒") {
  n += 2;
  last_msg += '「星之力啊，请赐予我光辉！」 ';
  last_msg += '星之杖闪耀着璀璨光芒，小樱牌的力量完全解放，本次探索中额外获得两件奖励 ';
}

if (player.灵根.type === "魔卡少女·完全") {
  n += 3;
  last_msg += '「所有的心，成为我的力量！」 ';
  last_msg += '梦之杖绽放出彩虹般的光辉，透明牌的力量让探索中额外获得三件奖励 ';
}
            }
            const redDustDungeonMultiplier = getDungeonFortuneMultiplier(player);
            player.副本通关次数 = (Number(player.副本通关次数) || 0) + 1;
            recordWenXianTaskProgress(player, 'dungeon');
            const innateDungeonMultiplier = getInnateDungeonRewardMultiplier(player) * getSuiyunEffects(player).lootMultiplier;
            dungeonFortuneMultiplier = redDustDungeonMultiplier * innateDungeonMultiplier;
            n *= dungeonFortuneMultiplier;
            n *= getMemoryEffects(player).lootMultiplier;
            if (redDustDungeonMultiplier > 1) last_msg += '红尘历练签显化，副本物品收益再度翻倍。';
            if (innateDungeonMultiplier > 1) last_msg += '先天至宝权柄显化，副本物品收益获得加成。';
            if (player.先天权柄?.盘古开天待用) delete player.先天权柄.盘古开天待用;
           
            // 条件：玩家境界>42，炼体>42，秘境<21，仙古<21，33%概率
if (player.level_id > 42 && player.Physique_id > 42 && 
    player.mijinglevel_id < 14 && player.xiangulevel_id < 14 && 
    Math.random() < 0.33) {
    
    // 计算被夺走的数量（向下取整，确保是整数）
    let jianshao = Math.floor(n * 0.5);
    
    // 确保至少保留1个
    if (n - jianshao < 1) {
        jianshao = n - 1; // 如果夺走一半后不足1个，就只保留1个
    }
    
    const stolenAmount = jianshao;
    n = n - jianshao; // 玩家实际获得的数量
    // 构建夺宝消息
    last_msg += `虚空裂开，一道黑影如鬼魅般降临！诸天道贼显化，气息如渊似狱，压得你动弹不得！`;
    last_msg += `蝼蚁也配染指此等神物？本座便替你保管了！`;
    last_msg += `黑影袖袍一卷，将你探索所得的[${stolenAmount}个${thing_name}]夺走！`;
    last_msg += `你拼死抵抗，最终保住了[${n}个${thing_name}]。`;
}
 if (thing_name) n = addMemoryLootBonus(player, await foundthing(thing_name, { readOnly: true }), n);
 m += `]×${n}个。`;
            let xiuwei = 0;
            //默认结算装备数
            let now_level_id;
            let now_physique_id;
            now_level_id = player.level_id;
            now_physique_id = player.Physique_id;
            //结算
            let qixue = 0;
            if (Data_battle.winner === 'A') {
              xiuwei = Math.trunc(
                2000 + (100 * now_level_id * now_level_id * t1 * 0.1) / 5
              );
              qixue = Math.trunc(
                2000 + 100 * now_physique_id * now_physique_id * t2 * 0.1
              );
              if (thing_name) {
                await Add_najie_thing(player_id, thing_name, thing_class, n);
              }
              last_msg += `${m}不巧撞见[${
                B_player.名号
              }],经过一番战斗，击败对手,获得修为${xiuwei},气血${qixue},剩余血量${
    Data_battle.A_hp
              },剩余次数${action.total_count - action.settled_count - 1}`;
              for (const tier of getMemoryEffects(player).guaranteedDrops) {
                const pool = (weizhi?.[tier] || []).filter(item => !isItemPermanentlyNonTradeable(item));
                if (!pool.length || (n > 0 && pool.some(item => item.name === thing_name))) continue;
                const token = `memory-law:${action.taskId || action.start_time || action.end_time}:${weizhi.name}:${action.settled_count}:${tier}`;
                const seed = [...token].reduce((value, char) => (value * 31 + char.charCodeAt(0)) >>> 0, 0);
                const item = pool[seed % pool.length];
                const amount = addMemoryLootBonus(player, item, getMemoryEffects(player).lootMultiplier);
                await Add_najie_thing(player_id, item.name, item.class, amount, undefined, 1, { idempotencyKey: token });
                await recordItemToHistory(player_id, item.name, item.class, amount);
                last_msg += ` 律法因子保底获得【${item.name}】×${amount}。`;
              }
              const zhetianResult = resolveZhetianDungeonVictory(player, {
                dungeon: weizhi?.name,
                hasCrystal: weizhi?.name === '火域'
                  ? Number(await exist_najie_thing(player_id, '七彩火晶', '道具')) > 0
                  : false,
              });
              if (zhetianResult.consumeCrystal) {
                await Add_najie_thing(player_id, '七彩火晶', '道具', -1);
              }
              for (const learned of zhetianResult.learned) {
                await recordItemToHistory(player_id, learned, '功法', 1);
              }
              if (zhetianResult.changed) {
                await Write_player(player_id, player);
              }
              if (zhetianResult.message) {
                last_msg += `\n${zhetianResult.message}`;
              }
              const pupilOpponent = rollDahuangPupilEncounter(player, {
                dungeon: weizhi?.name,
                hasSource: Boolean(await exist_najie_thing(player_id, '重瞳本源', '材料')),
              });
              if (pupilOpponent) {
                last_msg += ' 正欲离开大荒峡谷，一名重瞳者拦住去路，双瞳开阖间天地失色！';
                const pupilBattle = await zd_battle(player, pupilOpponent);
                player.当前血量 = proxyActor
                  ? Math.min(actorMaxHp, Math.max(1, Number(pupilBattle.A_hp) || 1))
                  : await Set_HP(player_id, Math.max(1, pupilBattle.A_hp));
                if (pupilBattle.winner === 'A') {
                  await Add_najie_thing(player_id, '重瞳本源', '材料', 1);
                  last_msg += ' 你以至尊骨镇压重瞳神光，将其击败，获得【重瞳本源】×1。';
                } else {
                  last_msg += ' 你不敌重瞳开天之威，燃烧至尊血才得以重伤遁走。';
                }
              }
              const blackEmperorEncounter = rollBlackEmperorDungeonEncounter(player, {
                dungeon: weizhi?.name,
                plane: settlementPlane,
              });
              if (blackEmperorEncounter.encountered) {
                last_msg += blackEmperorEncounter.message;
                await Write_player(player_id, player);
              }
              const planeStoryEncounter = rollPlaneStoryCharacterEncounter(player, {
                dungeon: weizhi?.name,
                plane: settlementPlane,
              });
              if (planeStoryEncounter.encountered) {
                last_msg += planeStoryEncounter.message;
                await Write_player(player_id, player);
              }
              const duandeEncounter = rollDuanDeEncounter(player, {
                plane: settlementPlane,
              });
              if (duandeEncounter.encountered) {
                await Add_najie_thing(player_id, duandeEncounter.item.name, duandeEncounter.item.class, duandeEncounter.item.amount);
                last_msg += duandeEncounter.message;
              }
              const suiyunEncounter = await rollAndGrantSuiyunRemnant(
                { ...player, id: player_id },
                ({ idempotencyKey }) => Add_najie_thing(player_id, '岁云的残念', '道具', 1, undefined, undefined, { idempotencyKey }),
                { location: weizhi?.name },
              );
              if (suiyunEncounter.encountered) last_msg += '\n往世星海深处，一缕【岁云的残念】落入纳戒。使用后可开启月华之体。';
              const memoryEncounter = await rollAndGrantMemoryData(
                { ...player, id: player_id },
                ({ idempotencyKey }) => Add_najie_thing(player_id, '奇怪的数据', '道具', 1, undefined, undefined, { idempotencyKey }),
                { location: weizhi?.name },
              );
              if (memoryEncounter.encountered) last_msg += '\n往世星海中捕获【奇怪的数据】×1，消耗后开启记忆命途。';
              const shengfaEncounter = rollShengfaDungeonEncounter(player);
              if (shengfaEncounter.encountered) {
                await Add_najie_thing(player_id, '圣法碎片', '道具', 1);
                await Write_player(player_id, player);
                last_msg += ` ${shengfaEncounter.message}`;
              }
              const seekingMultipliers = getSeekingFortuneMultipliers(player);
              const coordinateDrop = rollDailyDungeonCoordinate(player, {
                chanceMultiplier: seekingMultipliers.coordinate,
              });
              const wenxianDrop = rollDailyDungeonWenXianClue(player, {
                chanceMultiplier: seekingMultipliers.wenxian,
              });
              if (coordinateDrop.attempted || wenxianDrop.attempted) {
                await Write_player(player_id, player);
                if (coordinateDrop.location) {
                  last_msg += ` 你在副本残卷中拼出了一条完整星路，成功记住「${coordinateDrop.location}」的位面坐标！`;
                }
                if (wenxianDrop.found) {
                  last_msg += ` 你从副本深处寻得一道问仙残痕，问仙试炼已经开启！发送 #问仙令 查看详情。`;
                }
              }
              const realmEvent = await RealmEvents.triggerDungeonEvent({
                era: config.getConfig('xiuxian', 'xiuxian')?.Era?.current,
                discoveredBy: {
                  qq: String(player_id),
                  name: player.名号,
                  dungeon: weizhi.name || '未知秘境'
                },
                chanceMultiplier: seekingMultipliers.realmEvent,
                preferredPlane: seekingMultipliers.realmEvent > 1 ? getLocationName(settlementPlane) : null,
              });
              if (realmEvent) {
                await RealmEvents.broadcastEvent(realmEvent.message);
                last_msg += ` 你的这次历练意外引动了【${RealmEvents.getEventTypeName(realmEvent.eventData.type)}】，发送 #大事件 可查看详情。`;
              }
              let random = Math.random(); //万分之一出神迹
              let newrandom = 0.995;
              let dy = await Read_danyao(player_id);
              newrandom -= dy.beiyong1;
              if (dy.ped > 0) {
                dy.ped--;
              } else {
                dy.beiyong1 = 0;
                dy.ped = 0;
              }
              await Write_danyao(player_id, dy);
              if (random > newrandom) {
                let length = data.xianchonkouliang.length;
                let index = Math.trunc(Math.random() * length);
                let kouliang = data.xianchonkouliang[index];
                last_msg +=
                  ' 七彩流光的神奇仙谷[' +
                  kouliang.name +
                  ']深埋在土壤中，是仙兽们的最爱。';
                await Add_najie_thing(player_id, kouliang.name, '仙宠口粮', 1);
              }
              let random_pifu= Math.random()
              if(random_pifu>0.999999){
                let najie_random = Math.random()
                if(najie_random>0.5){
                  let length_najie=data.kamian.length
                  let index_najie=Math.trunc(Math.random() * length_najie);
                  let Get_najie=data.kamian[index_najie]
                  last_msg +=
                  ' 历经九九八十一难，在历练中练就出了一道玄影[' +
                  Get_najie.name +
                  ']';
                  await Add_najie_thing(player_id, Get_najie.name, '道具', 1);
                }else{
                  let length_lianqi=data.kamian3.length
                  let index_lianqi=Math.trunc(Math.random() * length_lianqi);
                  let Get_lianqi=data.kamian3[index_lianqi]
                  last_msg +=
                  ' 历经九九八十一难，在历练中练就出了一道玄影[' +
                  Get_lianqi.name +
                  ']';
                  await Add_najie_thing(player_id, Get_lianqi.name, '道具', 1);
                }
              }
                            if ( weizhi.name == '荧惑古星' && random <0.1&& player.五色祭坛 !== 1) {
          player.五色祭坛 = 1
          await Write_player(usr_qq, player);
            last_msg += '你在荧惑古星找到了一处五色祭坛，五色祭坛散发着神秘光芒，似乎可以通往其他位面';
          }

                   // 定义特殊灵根类型数组
const specialLinggenTypes = ["九转轮回体", "九重魔功", "命运神道体", "极道天魔", "终焉神魔体"];

// 检查玩家是否拥有特殊灵根
const hasSpecialLinggen = specialLinggenTypes.includes(player.灵根.name);
              if (random < 0.1 && hasSpecialLinggen)  {
              last_msg += `无意卷入时空漩涡，见到了初入旧神界的叶箫！他告诉你整个凡俗和修仙界是邪神设立的囚牢，现世大道已经被其污染，一定要想办法超脱出去并给了你【旧神印章】*1`;
              await Add_najie_thing(player_id, '旧神印章', '材料', 1);
              }
              if (random < 0.15 && random >= 0.1&&hasSpecialLinggen) {
              last_msg += `忽然天地摇晃，遭遇恐怖大能跨越时间长河要将你扼杀摇篮之中！关键时刻，一道巨大的拳印出现，将他打的灰飞烟灭，你暗道虚惊一场，刚要离开却发现了【仙王残魂】*1`;
              await Add_najie_thing(player_id, '仙王残魂', '材料', 1);
              }
              if ( random < 0.2 && random >= 0.16&&hasSpecialLinggen) {
             last_msg += `你仿佛梦回仙古，在仙古中你与那个时代的无数绝世天骄争雄，与他们结交，相互论道，其乐融融，但好景不长，恐怖的邪神入侵仙古，将仙古打的支离破碎，你的好友全都牺牲在那场大战中，你无力扭转这一切，心中有万般痛苦和愤怒也随着这场大梦苏醒而忘却，手中多了一道【轮回印】*1`;
             await Add_najie_thing(player_id, '轮回印', '材料', 1);
             }
aptitudeEncounter: {
if (random < 0.0001) {
    // 完整的天资等级序列（包含所有等级）
    const aptitudeSequence = [
        '无化如是',      // 索引0 - 新增
        '生而愚痴',      // 索引1
        '天弃之人',      // 索引2
        '先天不足',      // 索引3
        '平庸之资',      // 索引4
        '超凡资质',      // 索引5
        '天纵之资',      // 索引6
        '旷世奇才',      // 索引7
        '绝世天骄',      // 索引8
        '万古无双',      // 索引9
        '无演无尽'       // 索引10
    ];
    
    // 获取当前天资位置
    const currentIndex = aptitudeSequence.indexOf(player.天资等级 === '岁云' ? '无演无尽' : player.天资等级);
    
    // 如果玩家天资不在序列中（可能是旧数据），统一修正到轮回最低档
    if (currentIndex === -1) {
        player.天资等级 = '生而愚痴';
        player.天资评价 = '天生愚笨，修炼难如登天';
        await Write_player(usr_qq, player);
        last_msg += `${B_player.名号}倒下后，你的旧天资被天地法则重新厘定为「生而愚痴」。`;
        break aptitudeEncounter;
    }
    
    // 特殊处理：无化如是无法提升
    if (player.天资等级 === '无化如是') {
        last_msg += `${B_player.名号}倒下后，你转身瞧见一位仙风道骨的老者。\n他凝视你片刻，长叹一声："无化如是，无用之人，此乃天道所封。老朽虽为地仙，亦不敢逆天而行。"\n语罢，老者身影逐渐淡去，唯留一声叹息："天命如此，好自为之..."`;
        break aptitudeEncounter;
    }
    
    // 特殊处理：生而愚痴最多提升到天弃之人
    if (player.天资等级 === '生而愚痴') {
        if (Math.random() < 0.3) { // 30%概率可突破
            let newAptitude = '天弃之人';
            const aptitudeEvaluations = {
                '天弃之人': '被天道抛弃，修炼必遭反噬',
                '生而愚痴': '天生愚笨，修炼难如登天'
            };
            
            last_msg += `
${B_player.名号}倒下后，你转身瞧见一位仙风道骨的老者。
老者眉头微皱："生而愚痴，本无仙缘...但念你心诚，老夫便以毕生修为，为你强行开窍！"
老者双指并剑，点在泥丸宫上，顿时天雷滚滚，乌云压顶。
"开！"老者一声暴喝，口吐鲜血，却见一道金光冲破你天灵盖。
片刻后，天雷散去，老者面色苍白："老夫强行逆天为你开智，损了百年修为。你已从痴傻突破至天弃之人，好自为之..."
天资蜕变：
原资质：『生而愚痴』→ 新资质：『天弃之人』
${aptitudeEvaluations['天弃之人']}
`;
            
            player.天资等级 = '天弃之人';
            player.天资评价 = aptitudeEvaluations['天弃之人'];
            await Write_player(usr_qq, player);
        } else {
            last_msg += `${B_player.名号}倒下后，你转身瞧见一位仙风道骨的老者。\n老者探查你资质后，摇头叹息："生而愚痴，愚昧如石，纵是仙丹妙药亦难回天。"\n说完化作青烟散去。`;
        }
        break aptitudeEncounter;
    }
    
    // 天资评价库
    const aptitudeEvaluations = {
        '无演无尽': '亘古绝今从未有，演尽诸天万界，此等天资已超脱天道束缚',
        '万古无双': '横推古今未来无对手，为修道而生，为应劫而至，永恒无敌',
        '绝世天骄': '惊才绝艳，具备帝姿，注定为一个时代的天地主角',
        '旷世奇才': '万年难遇，此等资质放眼九天十地也是难寻',
        '天纵之资': '天赋异禀，媲美上古大教的天才',
        '超凡资质': '资质超凡，注定异于常人',
        '平庸之资': '资质平平，勉勉强强',
        '先天不足': '先天有缺，修炼事倍功半',
        '天弃之人': '被天道抛弃，修炼必遭反噬，但仍有希望',
        '生而愚痴': '天生愚笨，修炼难如登天',
        '无化如是': '无用之人，命中注定难有所作为，任何外力都无法改变'
    };
    
    // 不同天资对应的提升描述
    const upgradeDescriptions = {
        '天弃之人': '老者挥袖间，一道混沌之气注入你体内，洗去了部分天道诅咒。',
        '先天不足': '老者取出一枚七窍玲珑丹喂你服下，先天缺损逐渐愈合。',
        '平庸之资': '老者以无上法力为你易经伐髓，剔除体内杂质。',
        '超凡资质': '老者引动星辰之力，为你开启灵台方寸，顿悟大道。',
        '天纵之资': '老者展现三千大道虚影，任你观摩领悟，境界飞升。',
        '旷世奇才': '时空倒转，老者带你神游太古，观天地初开之景。',
        '绝世天骄': '老者召唤出上古帝影，为你烙印下大帝道纹。',
        '万古无双': '老者撕裂时间长河，引来未来身与你共鸣，万古唯一。',
        '无演无尽': '天地共鸣，万道臣服，超越时间与空间的界限。'
    };
    
    // 最高提升到万古无双（索引9），无演无尽不可通过此途径获得
    let newIndex = Math.min(currentIndex + 1, 9);
    
    // 如果已经是万古无双，不再提升
    if (currentIndex >= 9) {
        last_msg += `${B_player.名号}倒下后，你转身瞧见一位仙风道骨的老者。他目光如渊，仿佛能洞穿万古时空："小友资质已臻至境，老朽亦无可指点。"话音未落，身影已如梦幻泡影般消散。`;
        break aptitudeEncounter;
    }
    
    let newAptitude = aptitudeSequence[newIndex];
    let description = upgradeDescriptions[player.天资等级] || '老者施展无上神通，为你重铸道基。';
    
    // 构建提升消息
    last_msg += `
${B_player.名号}倒下后，你转身瞧见一位仙风道骨的老者。
他目光如渊，仿佛能洞穿万古时空："小友根骨尚可，却未脱樊笼。老朽观你与道有缘，便助你一臂之力。"
${description}
只见老者袖袍轻拂，九天星河倒悬，鸿蒙紫气自虚空裂缝奔涌而出，将你笼罩其中。
你感到浑身经脉如被重塑，识海中浮现无尽道韵，仿佛经历了万世轮回。
待光华散尽，老者身影已如梦幻泡影般消散，只余一缕道音回荡：
"万古弹指间，大梦几千秋。他日若得道，莫忘此日缘..."

天资蜕变：
原资质：『${player.天资等级}』→ 新资质：『${newAptitude}』
${aptitudeEvaluations[newAptitude]}

获得【如梦道痕】*1
`;
    
    // 更新玩家天资
    player.天资等级 = newAptitude;
    player.天资评价 = aptitudeEvaluations[newAptitude];
    await Write_player(usr_qq, player);
    
    // 添加特殊道具
    await Add_najie_thing(player_id, '如梦道痕', '道具', 1);
  
}
}
              if (random > 0.1 && random < 0.1002) {
                last_msg +=
                  ' ' +
                  B_player.名号 +
                  '倒下后,你正准备离开此地，看见路边草丛里有个长相奇怪的石头，顺手放进了纳戒。';
                await Add_najie_thing(player_id, '长相奇怪的小石头', '道具', 1);
              }
       if ( random < 0.0005&& !player.剑云海奇遇) {
    last_msg += [
        `${B_player.名号}倒下后，你正欲离去，`,
        `忽见九天云海翻涌，一道白衣身影踏空而至！`,
        `来人剑眉星目，神姿卓绝，周身道韵流转，气息悠远如亘古星河。`,
        `他负手立于虚空，眸中带着一丝欣赏：道友天赋异禀，日后可持此令来剑云海寻我。`,
        `话音未落，一块令牌破空而来，入手温润如玉,`,
        `正面刻有"剑云海"三个道文，背面则是一柄贯穿九天的神剑图案！`,
    ].join(' ');
    player.剑云海奇遇 = true;
    await Add_najie_thing(player_id, '剑云海令牌', '道具', 1);
    await Write_player(usr_qq, player);
}
              let random2 = Math.random();
            let caoyao = '';
            if (A_player.职业 == '采药师') {
              if (random2 > 0.95 && random2 <= 1) {
                caoyao += '"仙蕴花"';
                await Add_najie_thing(action.usr_id, '仙蕴花', '草药', 1);
              } else if (random2 > 0.9 && random2 <= 0.95) {
                caoyao += '"魔蕴花"';
                await Add_najie_thing(action.usr_id, '魔蕴花', '草药', 1);
              } else if (random2 > 0.88 && random2 < 0.885) {
                caoyao += '"太玄仙草"';
                await Add_najie_thing(action.usr_id, '太玄仙草', '草药', 1);
              } else if (random2 > 0.83 && random2 <= 0.88) {
                caoyao += '"古神藤"';
                await Add_najie_thing(action.usr_id, '古神藤', '草药', 1);
              }  else if (random2 > 0.80 && random2 <= 0.83) {
                caoyao += '"炼骨花"';
                await Add_najie_thing(action.usr_id, '炼骨花', '草药', 1);
              } else if (random2 > 0.005 && random2 <= 0.01) {
                caoyao += '"仙缘草"';
                await Add_najie_thing(action.usr_id, '仙缘草', '草药', 1);
              }
              if (
                random2 > 0.95 && random2 <= 1 ||
                random2 > 0.9 && random2 <= 0.95 ||
                random2 > 0.88 && random2 < 0.885 ||
                random2 > 0.83 && random2 <= 0.88 ||
                random2 > 0 && random2 <= 0.005 ||
                random2 > 0.80 && random2 <= 0.83 ||
                random2 > 0.005 && random2 <= 0.01
              ) {
                last_msg +=
                  '  ' +
                  '身为采药师的你发现了' +
                  caoyao +
                  '并把它放进了口袋';
              }
            }
            } else if (Data_battle.winner === 'B') {
  // === 添加大帝庇护逻辑开始 ===
  const npcProtection = await tryNpcProtectorIntervention(player, B_player, zd_battle);
  if (npcProtection.triggered) {
    msg.push(...npcProtection.messages);
    if (npcProtection.won) {
      if (thing_name) await Add_najie_thing(player_id, thing_name, thing_class, n);
      xiuwei = 1600;
      qixue = 1200;
      last_msg = `${m},${npcProtection.name}应护道之约抹去了${B_player.名号}的胜果，获得修为${xiuwei},气血${qixue}`;
    } else {
      xiuwei = 800;
      last_msg = `${m},${npcProtection.name}护你脱离险境，只获得了修为${xiuwei}`;
    }
    await Write_player(player_id, player);
  } else if (player.大帝庇护 === 1 && player.庇护人) {
    const protectorQQ = player.庇护人; // 庇护人的QQ号
    
    try {
      // 读取庇护人数据
      const protector = await Read_player(protectorQQ);
      const protectorEquipment = await Read_equipment(protectorQQ);
      
      // === 添加战斗开场文案 ===
      const battleStart = [
        `${player.名号}不巧撞见${B_player.名号}，被其重创！`,
        `就在这危在旦夕之际！`
      ];
      msg = msg.concat(battleStart);
      
      // 构建庇护人战斗数据
      const protectorBattleData = {
        名号: protector.名号,
        攻击: protector.攻击,
        防御: protector.防御,
        当前血量: protector.当前血量,
        暴击率: protector.暴击率,
        法球倍率: protector.灵根.法球倍率,
        学习的功法: protector.学习的功法,
        灵根: protector.灵根,
        仙宠: protector.仙宠,
        mijinglevel_id: protector.mijinglevel_id
      };
      
      // 根据境界选择出场方式
      const protectorLevel = protector.mijinglevel_id;
      
      // === 境界专属出场方式 ===
      if (protectorLevel >= 19) {
        // 准仙帝 (level_id: 19-20)
        if (protectorLevel >= 19 && protectorLevel <= 20) {
          msg.push(` 时间长河下游，一道身影逆流而上！`);
          msg.push(`${protector.名号}的声音贯穿古今：`);
          msg.push(`"伤本座庇护之人？此间因果非你能承受！"`);
        } 
        // 仙帝 (level_id: 21)
        else if (protectorLevel === 21) {
          msg.push(` 忽然古今未来断裂,天地大道炸开！`);
          msg.push(`${protector.名号}道则与符文交织出的朦胧形体显化在诸天间!：`);
          msg.push(`"伤我庇护之人，古今未来都无你葬身之地！"`);
        } 
        // 祭道 (level_id: 22)
        else if (protectorLevel === 22) {
          msg.push(` 忽然诸天之外,一道目光自虚无之中投来！`);
          msg.push(`${protector.名号}自超脱现世之外的永恒未知之地转身，凝视整片古史：`);
          msg.push(`"祭！"`);
        } 
        // 祭道之上 (level_id: 23)
        else if (protectorLevel === 23) {
          msg.push(` 天地未动，万道沉寂。`);
          msg.push(`${protector.名号}眸光微抬，亿万宇宙在眼中生灭：`);
          msg.push(`"存在，本为虚妄。"`);
        }
      } 
      // === 仙帝以下境界出场 ===
      else {
        msg.push(` 一道金光从天而降！`);
        msg.push(`${protector.名号}的声音响彻天地：`);
        
        // 根据不同境界定制台词
        if (protectorLevel === 15) { // 准帝
          msg.push(`"准帝不可辱！安敢伤我庇护之人？"`);
        } else if (protectorLevel === 16) { // 大帝
          msg.push(`"帝威浩荡，岂容尔等放肆！"`);
        } else if (protectorLevel === 17) { // 红尘仙
          msg.push(`"红尘为仙，当镇世间一切敌！"`);
        } else if (protectorLevel === 18) { // 仙王
          msg.push(`"王不可辱！伤我庇护之人，当受永世镇压！"`);
        } else {
          msg.push(`"何苦为难后辈？若要战便与本座一战！"`);
        }
      }
      
      // === 添加庇护人出手保护文案 ===
      msg.push(`${protector.名号}对${player.名号}说："小友莫慌，一切有我！"`);
      
      let protectorBattle;
      // 仙帝及以上境界 - 概念级秒杀
      if (protectorLevel >= 19) {
        // 添加战斗细节
        if (protectorLevel <= 20) { // 准仙帝
          msg.push(`${protector.名号}一掌覆盖整片古史，${B_player.名号}瞬间化为劫灰！`);
        } else if (protectorLevel === 21) { // 仙帝
          msg.push(`${protector.名号}一缕念头流露而出，如至高规则般覆盖打击整片古史，${B_player.名号}的过去现在未来身都被彻底磨灭！`);
        } else if (protectorLevel === 22) { // 祭道
          msg.push(`一字出，万道瓦解，${B_player.名号}从未存在！`);
        } else { // 祭道之上
          msg.push(`话音未落，${B_player.名号}如梦幻泡影般消散！`);
        }
        
        // 直接秒杀怪物
        B_player.当前血量 = 0;
        
        // 构建战斗结果
        protectorBattle = {
          msg: msg,
          A_hp: protectorBattleData.当前血量,
          B_hp: 0 // 怪物死亡
        };
      } 
      // 仙帝以下境界 - 正常战斗
      else {
        // 添加战斗细节
        msg.push(`${protector.名号}施展「一气化三清」，三花聚顶凝聚出道身！`);
        
        // 进行正常战斗
        protectorBattle = await zd_battle(protectorBattleData, B_player);
        msg = msg.concat(protectorBattle.msg);
      }
      B_player.当前血量 = protectorBattle.B_hp;
      
      // === 战斗结果处理 ===
      if (protectorBattle.B_hp <= 0) {
        // 庇护人胜利
         if (protectorLevel < 19) {
          msg.push(`${protector.名号}转身对${player.名号}说："修行之路凶险，下次务必小心！"言罢顺手治好了${player.名号}的伤势，潇洒离去`);
        }
            if (thing_name) {
                await Add_najie_thing(player_id, thing_name, thing_class, n);
              }
             player.当前血量 = player.血量上限;
          await Write_player(player_id, player);
        
        // 玩家获得部分奖励
        const baseReward = protectorLevel >= 19 ? 2000 : 1500;
        xiuwei = Math.trunc(baseReward * 0.8);
        qixue = Math.trunc(baseReward * 0.6);
        
        last_msg = `${m},${protector.名号}及时出现击退了${B_player.名号},获得修为${xiuwei},气血${qixue}`;
      } else {
        // 庇护人战败
        if (protectorLevel < 19) {
          msg.push(`${protector.名号}竟也不敌${B_player.名号}！两人双双败退`);
        }
        
        xiuwei = 800;
        last_msg = `${m},不巧撞见[${B_player.名号}],经过一番战斗，败下阵来，还好跑得快,只获得了修为${xiuwei}`;
      }
      
      await Write_player(player_id, player);
    } catch (err) {
      // 读取庇护人存档失败
      console.error(`读取庇护人存档失败: ${protectorQQ}`, err);
      msg.push(` ${player.名号}呼唤庇护人相助，但庇护人似乎已不在世间...`);
      xiuwei = 800;
      last_msg = `${m},
      不巧撞见[${B_player.名号}],
      经过一番战斗，败下阵来，还好跑得快,只获得了修为${xiuwei}`;
    }
  } else {
    // 没有庇护的正常战败逻辑
    xiuwei = 800;
    last_msg = `${m},不巧撞见[${B_player.名号}],经过一番战斗，败下阵来，还好跑得快,只获得了修为${xiuwei}`;
  }
}
            if (dungeonFortuneMultiplier > 1) {
              xiuwei *= dungeonFortuneMultiplier;
              qixue *= dungeonFortuneMultiplier;
              last_msg += ` 红尘历练签显化，最终获得修为${xiuwei}、血气${qixue}。`;
            }
            for (const [name, gained] of Object.entries(proficiencyGains)) {
              last_msg += ` 功法参悟：${formatGongfaProficiency(player, name)}（+${gained}）。`;
            }
            const tianjiaoSneakAttack = await selectHostileTianjiao({
              redis,
              tianjiaoList: data.weimiantianjiao_list,
              playerId: player_id,
              minimumLevel: '仇恨',
              event: 'dungeon',
              worldYear: getRealmEventWorldYear(),
            });
            if (tianjiaoSneakAttack) {
              const sneakDamage = applyTianjiaoDungeonSneakAttack(player);
              last_msg += ` 【旧怨偷袭】${tianjiaoSneakAttack.name}趁连续探索结算时暗中出手，额外削去${bigNumberTransform(sneakDamage.damage)}点气血，当前仅余${bigNumberTransform(sneakDamage.remainingHp)}。`;
            }
            const memoryDiscovery = await discoverNajieDropMemory(redis, player);
            if (memoryDiscovery) last_msg += ` ${formatNajieMemoryDiscovery(memoryDiscovery)}`;
            msg.push(player.名号 + last_msg+fyd_msg);

  // 结算后更新动作状态
action.settled_count++;
if (!action.memoryEntryRecorded) recordMemoryDungeon(player, {
  token: `round:${action.taskId || action.start_time || action.end_time}:${weizhi?.name}:${action.settled_count}`,
  escaped: action.escaped || Data_battle?.escaped,
});

  if (options.taskId && !(await ownsAction())) return false;

  // ==== 更新沉迷历史记录 ====
  const addictionHistory = await redis.get(historyKey);
  if (addictionHistory) {
    const history = JSON.parse(addictionHistory);
    history.settled_count = action.settled_count;
    history.xiuwei_gained += xiuwei;
    history.xueqi_gained += qixue;
    
    // 记录获得的道具
    if (thing_name && thing_class) {
      const existingItem = history.items_gained.find(item => item.name === thing_name);
      if (existingItem) {
        existingItem.count += n;
      } else {
        history.items_gained.push({
          name: thing_name,
          class: thing_class,
          count: n
        });
      }
    }
    
    // 记录死亡（如果战斗失败）
    if (Data_battle?.A_hp <= 0) {
      history.death_count++;
    }
    
    await writeHistory(history);
  }

if (action.settled_count >= action.total_count) {
    // 所有结算完成，结束动作
    action.Place_actionplus = '1';
    action.end_time = Date.now();
    action.remaining_time = 0;
    
    // ==== 完成沉迷历史记录 ====
    const addictionHistory = await redis.get(historyKey);
    if (addictionHistory) {
      const history = JSON.parse(addictionHistory);
      history.status = 'completed';
      history.end_time = new Date().getTime();
      await writeHistory(history);
    }
    
    // 关闭其他状态
    action.shutup = 1; // 闭关状态
    action.working = 1; // 降妖状态
    action.power_up = 1; // 渡劫状态
    action.Place_action = 1; // 秘境
    
    // 保存更新后的动作状态
    if (!await writeAction(action)) return false;
    // 先保存本轮事件状态，再追加结算属性，避免旧快照覆盖增量奖励
    await Write_player(player_id, player);
    await Add_血气(player_id, qixue);
    await Add_修为(player_id, xiuwei);
    // 静默模式：结算完成只发一张「沉迷收获」图，过程文案一条不推；开关打开时保留原来的长图
    if (!this.processPush) {
      const rawHistory = await redis.get(historyKey);
      const h = rawHistory ? JSON.parse(rawHistory) : {};
      const fmt = t => {
        if (!t) return '';
        const d = new Date(t);
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
      };
      const harvestData = {
        nickname: player.名号 || player_id,
        location: h.location,
        location_type: h.location_type,
        settled_count: h.settled_count ?? action.settled_count,
        total_count: h.total_count ?? action.total_count,
        death_count: Number(h.death_count) || 0,
        xiuwei_gained: (Number(h.xiuwei_gained) || 0).toLocaleString(),
        xueqi_gained: (Number(h.xueqi_gained) || 0).toLocaleString(),
        start_time: fmt(h.start_time),
        status: h.status || 'completed',
        items_gained: Array.isArray(h.items_gained) ? h.items_gained : [],
      };
      // 优先级：ALS 上下文（精确按发放来源）> 纳戒快照差值 > 原有埋点
      const rewardCtxNow = captureAddictionReward();
      const thisRound = rewardCtxNow?.rewards?.get(String(player_id));
      const alsAcc = Array.isArray(h.als_items_gained) ? h.als_items_gained : [];
      if (alsAcc.length || thisRound?.size) {
        const merged = new Map(alsAcc.map(it => [it.name, { ...it }]));
        for (const it of thisRound?.values() || []) {
          const prev = merged.get(it.name);
          if (prev) prev.count += it.count;
          else merged.set(it.name, { ...it });
        }
        harvestData.items_gained = [...merged.values()];
      } else if (h.najie_snapshot) {
        try {
          const before = najieCountMap(h.najie_snapshot);
          const after = najieCountMap(await Read_najie(player_id));
          const gained = [];
          for (const [name, count] of after) {
            const delta = count - (before.get(name) || 0);
            if (delta > 0) gained.push({ name, count: delta });
          }
          harvestData.items_gained = gained;
        } catch (err) {
          console.warn(`[沉迷结算] 纳戒差值失败，回退埋点明细：${err?.message || err}`);
        }
      }
      if (h.end_time) {
        harvestData.end_time = fmt(h.end_time);
        const dur = h.end_time - h.start_time;
        const hours = Math.floor(dur / 3600000);
        const minutes = Math.floor((dur % 3600000) / 60000);
        harvestData.duration = hours > 0 ? `${hours}小时${minutes}分钟` : `${minutes}分钟`;
      }
      // 与 #沉迷收获 共用同一套模板；定时任务没有事件对象，Show 基类允许传空对象
      const img = await get_addictionharvest_img({}, harvestData);
      await sendSecretPlaceNotification(action, player_id, img);
    } else {
      msg = await get_log_img(msg);
      await sendSecretPlaceNotification(action, player_id, msg);
    }
} else {
    // 还有下一次结算，设置新的结算时间
    action.next_settle_time = Number(action.next_settle_time) + action.interval;
    
    // 保存更新后的动作状态
    if (!await writeAction(action)) return false;
              // 先保存本轮事件状态，再追加增量奖励
              await Write_player(player_id, player);
              await Add_血气(player_id, qixue);
              await Add_修为(player_id, xiuwei);
              if (weizhi?.name !== '岁云殿堂') await Add_寿元(player_id,-Math.max(x,1))
              // 过程推送：关闭时把本轮文案攒进任务状态，结算完成时一次性合并发图；
              // 开启时恢复原行为（每轮进 temp 队列，由 temp_task 每5分钟批量发）
              const roundLog = player.名号 + last_msg + fyd_msg;
              if (this.processPush) {
                try {
                  let temp = await Read_temp();
                  temp.push({
                    msg: roundLog,
                    qq: player_id,
                    qq_group: action.group_id,
                    notify_bot_id: action.notify_bot_id,
                    notify_type: action.notify_type,
                    notify_target: action.notify_target,
                  });
                  await Write_temp(temp);
                } catch {
                  await Write_temp([]);
                  let temp = await Read_temp();
                  temp.push({
                    msg: roundLog,
                    qq: player_id,
                    qq_group: action.group_id,
                    notify_bot_id: action.notify_bot_id,
                    notify_type: action.notify_type,
                    notify_target: action.notify_target,
                  });
                  await Write_temp(temp);
                }
              }
            }
          }
        }
      }
        }, options);
      } catch (error) {
        console.error(`[沉迷秘境结算] 玩家${player_id}结算失败，本轮继续处理其他玩家:`, error);
        if (targetPlayerId != null) targetResult = false;
        continue;
      }
      if (targetPlayerId != null) targetResult = result;
    }
    return targetResult;
  }

  async settleFashanProxies(targetPlayerId = null) {
    let playerList = targetPlayerId == null ? [] : [String(targetPlayerId)];
    if (targetPlayerId == null) {
      playerList = fs
        .readdirSync('./plugins/zhutianxiuxian1.0/resources/data/xiuxian_player')
        .filter(file => file.endsWith('.json'))
        .map(file => file.slice(0, -5));
    }

    for (const playerId of playerList) {
      try {
        await withSecretPlaceSettlementLock(playerId, () => withPlayerMutationLock(playerId, async () => {
          const proxyActionKey = getFashanActionKey(playerId);
          const proxyHistoryKey = getFashanHistoryKey(playerId);
          const proxyRaw = await redis.get(proxyActionKey);
          if (!proxyRaw) return false;

          let proxyAction;
          try {
            proxyAction = JSON.parse(proxyRaw);
          } catch {
            await redis.del(proxyActionKey);
            await redis.expire(proxyHistoryKey, FASHAN_TASK_RETENTION_SECONDS);
            const corruptedPlayer = await Read_player(playerId);
            if (corruptedPlayer.法身状态 === '行动中') {
              corruptedPlayer.法身状态 = '空闲中';
              corruptedPlayer.法身行动 = '无行动';
              await writePlayerRecord(playerId, corruptedPlayer);
            }
            return false;
          }
          if (!proxyAction?.isFashan || isShangcangAction(proxyAction)
            || proxyAction.time_river == '0' || proxyAction.eternal_guard === '1') return false;

          const player = await Read_player(playerId);
          proxyAction.taskId ||= `fashan:${playerId}:${Number(proxyAction.start_time) || 0}`;
          const taskId = proxyAction.taskId;
          const readOwnedAction = async () => {
            const raw = await redis.get(proxyActionKey);
            if (!raw) return null;
            try {
              const current = JSON.parse(raw);
              if (current?.taskId) return current.taskId === taskId ? current : null;
              if (Number(current?.start_time) !== Number(proxyAction.start_time)) return null;
              const currentLocation = current.Place_address?.name ?? current.Place_address;
              const expectedLocation = proxyAction.Place_address?.name ?? proxyAction.Place_address;
              const sameLocation = (currentLocation == null && expectedLocation == null)
                || (currentLocation != null && expectedLocation != null
                  && String(currentLocation) === String(expectedLocation));
              return sameLocation ? current : null;
            } catch {
              return null;
            }
          };
          const writeProxyAction = async value => await readOwnedAction()
            ? writeTaskJson(proxyActionKey, value, value, true)
            : false;
          const writeProxyHistory = async value => {
            if (value?.taskId && value.taskId !== taskId) return false;
            return await readOwnedAction()
              ? writeTaskJson(proxyHistoryKey, value, proxyAction, true)
              : false;
          };
          if (proxyAction.Place_actionplus != '0') {
            if (!await writeProxyAction(proxyAction)) return false;
            await redis.expire(proxyHistoryKey, FASHAN_TASK_RETENTION_SECONDS);
            if (player.法身状态 === '行动中') {
              player.法身状态 = '空闲中';
              player.法身行动 = '无行动';
              await writePlayerRecord(playerId, player);
            }
            return false;
          }

          if (!await writeProxyAction(proxyAction)) return false;
          const expectedPlane = proxyAction.actorPlane ?? proxyAction.法身位置;
          if (!requireActorAtPlane(player, expectedPlane, 'fashan').ok) {
            if (!await readOwnedAction()) return false;
            proxyAction.Place_actionplus = '1';
            proxyAction.end_time = Date.now();
            if (!await writeProxyAction(proxyAction)) return false;
            player.法身状态 = '空闲中';
            player.法身行动 = '无行动';
            await writePlayerRecord(playerId, player);
            const historyRaw = await redis.get(proxyHistoryKey);
            if (historyRaw) {
              try {
                const history = JSON.parse(historyRaw);
                if (!history.taskId || history.taskId === taskId) {
                  history.status = 'stopped';
                  history.stop_reason = '法身已离开副本所在位面';
                  history.end_time = Date.now();
                  await writeProxyHistory(history);
                }
              } catch {
              }
            }
            return false;
          }

          const maxHp = Math.max(1, Number(player.血量上限) || 1);
          const savedFashanHp = Number(player.法身当前血量 ?? proxyAction.fashanCurrentHp);
          const actorState = {
            currentHp: Number.isFinite(savedFashanHp)
              ? Math.min(maxHp, Math.max(0, savedFashanHp))
              : maxHp,
          };
          let processedAction = proxyAction;
          try {
            await this.Secretplaceplustask(playerId, {
              skipRedisLock: true,
              actionKey: proxyActionKey,
              historyKey: proxyHistoryKey,
              preserveTaskTtl: true,
              actor: 'fashan',
              actorPlane: expectedPlane,
              actorCurrentHp: actorState.currentHp,
              actorState,
              taskId,
            });
          } finally {
            const ownedAction = await readOwnedAction();
            if (ownedAction) {
              processedAction = ownedAction;
              const settledPlayer = await Read_player(playerId);
              const settledHp = Number(actorState.currentHp);
              const fashanHp = Number.isFinite(settledHp)
                ? Math.min(maxHp, Math.max(0, settledHp))
                : 0;
              settledPlayer.法身当前血量 = fashanHp;
              if (processedAction.Place_actionplus != '0') {
                settledPlayer.法身状态 = '空闲中';
                settledPlayer.法身行动 = '无行动';
              }
              await writePlayerRecord(playerId, settledPlayer);
              if (await readOwnedAction()) {
                processedAction.fashanCurrentHp = fashanHp;
                await writeProxyAction(processedAction);
              }
            }
          }
          return true;
        }));
      } catch (error) {
        console.error(`[法身沉迷结算] 玩家${playerId}结算失败:`, error);
      }
    }
  }

}
   async function checkGongfaInServer(gongfaName) {
                let File = fs.readdirSync(__PATH.player_path);
                File = File.filter(file => file.endsWith(".json"));
                
                for (let i = 0; i < File.length; i++) {
                    let this_qq = File[i].replace(".json", '');
                    let otherPlayer = await Read_player(this_qq);
                    
                    // 检查其他玩家是否已习得该功法
                    if (otherPlayer.学习的功法 && otherPlayer.学习的功法.includes(gongfaName)) {
                        return true; // 功法已被他人习得
                    }
                }
                return false; // 功法未被习得
            }

            /**
             * 记录物品到沉迷历史中
             * @param {string} player_id 玩家ID
             * @param {string} itemName 物品名称
             * @param {string} itemClass 物品类别
             * @param {number} count 数量
             */
            async function recordItemToHistoryAtKey(
              historyKey,
              player_id,
              itemName,
              itemClass,
              count = 1,
              action = null,
              preserveTaskTtl = false,
            ) {
                try {
                    const addictionHistory = await redis.get(historyKey);
                    if (addictionHistory) {
                        const history = JSON.parse(addictionHistory);
                        if (action?.taskId) {
                            if (history.taskId && history.taskId !== action.taskId) return;
                            if (!history.taskId) {
                                const location = action.Place_address?.name || action.Place_address;
                                if (Number(history.start_time) !== Number(action.start_time)
                                  || (history.location && location && history.location !== location)) return;
                                history.taskId = action.taskId;
                            }
                        }
                        if (!history.items_gained) {
                            history.items_gained = [];
                        }
                        
                        const existingItem = history.items_gained.find(item => item.name === itemName);
                        if (existingItem) {
                            existingItem.count += count;
                        } else {
                            history.items_gained.push({
                                name: itemName,
                                class: itemClass || '道具',
                                count: count
                            });
                        }
                        
                        await writeTaskJson(historyKey, history, action, preserveTaskTtl);
                    }
                } catch (err) {
                    console.error('记录物品到沉迷历史失败:', err);
                }
            }

            /**
             * 记录特殊奖励到沉迷历史中
             * @param {string} player_id 玩家ID
             * @param {Array} rewards 奖励列表 [{name, class, count}]
             */
            async function recordSpecialRewards(player_id, rewards) {
                for (const reward of rewards) {
                    await recordItemToHistoryAtKey(
                      'xiuxian:player:' + player_id + ':addiction_history',
                      player_id,
                      reward.name,
                      reward.class,
                      reward.count,
                    );
                }
            }
            // 辅助函数：获取属性名称
function getPropertyName(prop) {
    const names = {
        'level_id': '练气',
        'Physique_id': '炼体',
        'mijinglevel_id': '人体秘境体系',
        'xiangulevel_id': '仙古今世法'
    };
    return names[prop] || prop;
}
