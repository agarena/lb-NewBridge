'use strict';
// 把 2999 Live Client Data 组装成 relay 的 STATE_SCHEMA v1
// 主数据源：/liveclientdata/allgamedata；事件源：/liveclientdata/eventdata
// 经济为本地估值（不依赖 LB 安装目录的静态表），仅供手机端看经济差趋势。

const { liveRequest } = require('./lcu.cjs');

const EVENT_TYPE_MAP = {
  FirstBlood: 'kill',
  Kill: 'kill',
  Multikill: 'kill',
  TurretKill: 'tower',
  InhibitorKill: 'inhib',
  DragonKill: 'dragon',
  BaronKill: 'baron',
  HeraldKill: 'herald',
  Ace: 'ace',
};

function roughGold(p) {
  const scores = p.scores || {};
  const cs = Number(scores.creepScore) || 0;
  const k = Number(scores.kills) || 0;
  const a = Number(scores.assists) || 0;
  const lv = Number(p.level) || 1;
  const items = Array.isArray(p.items) ? p.items.length : 0;
  // 装备 itemId < 100000 视为有效装备
  const validItems = Array.isArray(p.items) ? p.items.filter((it) => Number(it.itemID || it) < 100000).length : 0;
  return Math.round(cs * 20 + k * 300 + a * 150 + (lv - 1) * 260 + validItems * 450 + items * 0);
}

function buildState(all, eventData, phase) {
  const gameData = (all && all.gameData) || {};
  const players = Array.isArray(all && all.allPlayers) ? all.allPlayers : [];
  const ally = [], enemy = [];
  for (const p of players) {
    const scores = p.scores || {};
    const row = {
      name: p.riotIdGameName || p.summonerName || '',
      champion: p.championName || p.rawChampionName || '',
      level: Number(p.level) || 0,
      k: Number(scores.kills) || 0,
      d: Number(scores.deaths) || 0,
      a: Number(scores.assists) || 0,
      cs: Number(scores.creepScore) || 0,
      gold: roughGold(p),
    };
    const team = String(p.team || '').toUpperCase();
    if (team === 'CHAOS') enemy.push(row); else ally.push(row);
  }
  const rawEvents = (eventData && Array.isArray(eventData.Events)) ? eventData.Events : [];
  const events = rawEvents.slice(-40).map((e) => ({
    t: Math.max(0, Math.floor(Number(e.EventTime) || 0)),
    type: EVENT_TYPE_MAP[e.EventName] || 'other',
    text: String(e.EventName || '事件'),
  }));
  return {
    v: 1,
    phase: phase || 'game',
    clock: Math.max(0, Math.floor(Number(gameData.gameTime) || 0)),
    teams: [
      { side: 'ally', name: '我方', players: ally },
      { side: 'enemy', name: '敌方', players: enemy },
    ],
    events,
  };
}

async function collect(options = {}) {
  const phase = options.phase || 'game';
  const all = await liveRequest('/liveclientdata/allgamedata', 1500);
  let events = null;
  try { events = await liveRequest('/liveclientdata/eventdata', 1000); } catch {}
  return buildState(all, events, phase);
}

module.exports = { collect, buildState, roughGold, EVENT_TYPE_MAP };
