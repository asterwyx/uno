'use strict';

/** UNO 规则核心：纯逻辑，不涉及网络。 */

const COLORS = ['red', 'yellow', 'green', 'blue'];
const COLOR_NAMES = { red: '红色', yellow: '黄色', green: '绿色', blue: '蓝色' };

let seq = 0;
const mk = (c, t, v) => ({ id: 'c' + ++seq, c, t, v });

function buildDeck() {
  const deck = [];
  for (const c of COLORS) {
    deck.push(mk(c, 'num', 0));
    for (let v = 1; v <= 9; v++) deck.push(mk(c, 'num', v), mk(c, 'num', v));
    for (const t of ['skip', 'rev', 'd2']) deck.push(mk(c, t), mk(c, t));
  }
  for (let i = 0; i < 4; i++) deck.push(mk('wild', 'wild'), mk('wild', 'wd4'));
  return deck;
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function isPlayable(card, top, color) {
  if (!top) return true;
  if (card.c === 'wild') return true;
  if (card.c === color) return true; // 与当前颜色相同
  if (top.c === 'wild') return false; // 顶牌是变色牌时只认颜色
  // 与顶牌同数字 / 同功能，颜色不限
  if (card.t === 'num' && top.t === 'num') return card.v === top.v;
  return card.t !== 'num' && card.t === top.t;
}

const CARD_LABEL = { skip: '⊘', rev: '⇄', d2: '+2', wild: 'W', wd4: '+4' };

class Room {
  constructor(id) {
    this.id = id;
    this.phase = 'lobby'; // lobby | playing | ended
    this.players = []; // { id, name, token, hand, connected, unoCalled, unoReadyAt }
    this.deck = [];
    this.discard = [];
    this.turn = 0;
    this.dir = 1;
    this.color = null;
    this.winner = null;
    this.drawnCardId = null;
    this.log = [];
    this.createdAt = Date.now();
  }

  addLog(msg) {
    this.log.push({ t: Date.now(), msg });
    if (this.log.length > 120) this.log.shift();
  }

  top() {
    return this.discard[this.discard.length - 1] || null;
  }

  player(id) {
    return this.players.find((p) => p.id === id) || null;
  }

  idx(id) {
    return this.players.findIndex((p) => p.id === id);
  }

  /* ---------- 房间成员 ---------- */

  join(name, token, newToken) {
    name = String(name || '').trim().slice(0, 12);
    let p = token ? this.players.find((x) => x.token === token) : null;
    if (p) {
      p.connected = true;
      if (name) p.name = name;
      this.addLog(`${p.name} 回到房间`);
      return p;
    }
    if (this.phase !== 'lobby') throw new Error('这局游戏已经开始了，等下一局再进吧');
    if (this.players.length >= 8) throw new Error('房间满了（最多 8 人）');
    if (!name) throw new Error('请填写昵称');
    if (this.players.some((x) => x.name === name)) throw new Error('这个昵称已经有人用了');
    p = {
      id: 'p' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3),
      name,
      token: newToken,
      hand: [],
      connected: true,
      unoCalled: false,
      unoReadyAt: 0,
    };
    this.players.push(p);
    this.addLog(`${name} 加入了房间`);
    return p;
  }

  leave(id) {
    const i = this.idx(id);
    if (i < 0) return;
    const p = this.players[i];
    p.connected = false;
    this.addLog(`${p.name} 离开了`);
    if (this.phase === 'playing') {
      // 保留座位，允许重连；空手牌则视作退出本局
      if (p.hand.length === 0) {
        this.players.splice(i, 1);
        if (i < this.turn) this.turn--;
        if (this.players.length === 0) this.turn = 0;
        else this.turn = ((this.turn % this.players.length) + this.players.length) % this.players.length;
        if (this.players.length < 2) this.phase = 'lobby';
        this.drawnCardId = null;
      } else {
        // 轮到他时自动过一手，避免卡死
        if (this.turn === i) this._forceSkip(i);
      }
    } else {
      this.players.splice(i, 1);
    }
  }

  /* ---------- 开局 ---------- */

  start(byId, anyStart) {
    if (this.phase === 'playing') throw new Error('游戏已经开始了');
    if (this.players.filter((p) => p.connected).length < 2) throw new Error('至少需要 2 名玩家');
    if (byId && !this.player(byId)) throw new Error('你不在这个房间');
    if (!anyStart && byId && this.players[0] && this.players[0].id !== byId)
      throw new Error('等房主开始游戏');

    this.deck = shuffle(buildDeck());
    this.discard = [];
    this.winner = null;
    this.dir = 1;
    this.drawnCardId = null;
    this.turn = 0;
    for (const p of this.players) {
      p.hand = [];
      p.unoCalled = false;
      p.unoReadyAt = 0;
    }
    for (let r = 0; r < 7; r++) {
      for (const p of this.players) p.hand.push(this.deck.pop());
    }
    // 翻出第一张非功能牌作为起始牌
    let i = this.deck.length - 1;
    while (i >= 0 && this.deck[i].c === 'wild') i--;
    if (i < 0) i = this.deck.length - 1;
    [this.deck[i], this.deck[this.deck.length - 1]] = [this.deck[this.deck.length - 1], this.deck[i]];
    const first = this.deck.pop();
    this.discard.push(first);
    this.color = first.c === 'wild' ? COLORS[Math.floor(Math.random() * 4)] : first.c;
    this.phase = 'playing';
    this.log = [];
    this.addLog(`开局！${this.players[0].name} 先出牌`);
    this._skipDead();
  }

  /* ---------- 出牌 ---------- */

  play(id, cardId, chosenColor) {
    if (this.phase !== 'playing') throw new Error('现在不能出牌');
    const i = this.idx(id);
    if (i < 0) throw new Error('你不在这个房间');
    if (i !== this.turn) throw new Error('还没轮到你');
    const p = this.players[i];
    const ci = p.hand.findIndex((c) => c.id === cardId);
    if (ci < 0) throw new Error('你没有这张牌');
    const card = p.hand[ci];
    if (this.drawnCardId && this.drawnCardId !== cardId) throw new Error('这回合只能打出刚抽到的牌');
    if (!isPlayable(card, this.top(), this.color)) throw new Error('这张牌现在不能出');
    if (card.c === 'wild' && !COLORS.includes(chosenColor)) throw new Error('请先选择颜色');

    p.hand.splice(ci, 1);
    this.discard.push(card);
    this.color = card.c === 'wild' ? chosenColor : card.c;
    this.drawnCardId = null;
    p.unoReadyAt = 0;

    this.addLog(`${p.name} 打出 ${this._cardName(card)}`);

    if (p.hand.length === 1) {
      p.unoCalled = false;
      p.unoReadyAt = Date.now() + 3000; // 3 秒内可自己喊 UNO，之后别人可以抓
    } else if (p.hand.length > 1) {
      p.unoCalled = false;
    }

    if (p.hand.length === 0) {
      this.winner = p.id;
      this.phase = 'ended';
      this.addLog(`🎉 ${p.name} 出完所有牌，赢了！`);
      return;
    }
    this._applyEffect(card);
    this._skipDead();
  }

  _applyEffect(card) {
    let step = 1;
    const n = this.players.length;
    switch (card.t) {
      case 'skip': {
        const t = this.players[this._nextIdx(this.turn, 1)];
        this.addLog(`${t.name} 被跳过`);
        step = 2;
        break;
      }
      case 'rev': {
        this.dir *= -1;
        this.addLog('出牌方向反转');
        if (n === 2) step = 2; // 两人局相当于跳过
        break;
      }
      case 'd2':
      case 'wd4': {
        const cnt = card.t === 'd2' ? 2 : 4;
        const ti = this._nextIdx(this.turn, 1);
        const t = this.players[ti];
        this._drawTo(ti, cnt);
        this.addLog(`${t.name} 抽 ${cnt} 张并跳过`);
        step = 2;
        break;
      }
      default:
        break;
    }
    this.turn = this._nextIdx(this.turn, step);
  }

  _nextIdx(from, step) {
    const n = this.players.length;
    return ((from + this.dir * step) % n + n) % n;
  }

  _drawTo(index, count) {
    const p = this.players[index];
    for (let k = 0; k < count; k++) {
      if (!this.deck.length) this._reshuffle();
      if (!this.deck.length) return;
      p.hand.push(this.deck.pop());
    }
    if (p.hand.length > 1) p.unoCalled = false;
  }

  _reshuffle() {
    if (this.discard.length < 2) return;
    const top = this.discard.pop();
    const rest = this.discard.splice(0, this.discard.length);
    this.discard = [top];
    this.deck = shuffle(rest);
    this.addLog('弃牌堆洗回牌堆');
  }

  /** 抽一张牌；若可出则本回合仍可出这张 */
  draw(id) {
    if (this.phase !== 'playing') throw new Error('现在不能抽牌');
    const i = this.idx(id);
    if (i < 0) throw new Error('你不在这个房间');
    if (i !== this.turn) throw new Error('还没轮到你');
    if (this.drawnCardId) throw new Error('这回合已经抽过牌了');
    const p = this.players[i];
    if (!this.deck.length) this._reshuffle();
    if (!this.deck.length) throw new Error('牌堆空了');
    const c = this.deck.pop();
    p.hand.push(c);
    if (p.hand.length > 1) p.unoCalled = false;
    if (isPlayable(c, this.top(), this.color)) {
      this.drawnCardId = c.id;
      this.addLog(`${p.name} 抽了一张牌`);
      return;
    }
    this.addLog(`${p.name} 抽了一张牌，没有能出的牌，轮到了下家`);
    this._endTurn();
  }

  pass(id) {
    if (this.phase !== 'playing') throw new Error('现在不能跳过');
    const i = this.idx(id);
    if (i !== this.turn) throw new Error('还没轮到你');
    if (!this.drawnCardId) throw new Error('你还没有抽牌');
    this.addLog(`${this.players[i].name} 跳过`);
    this._endTurn();
  }

  _endTurn() {
    this.drawnCardId = null;
    this.turn = this._nextIdx(this.turn, 1);
    this._skipDead();
  }

  /** 掉线玩家轮到就自动抽一张并跳过，避免整局卡死 */
  _skipDead() {
    if (this.phase !== 'playing') return;
    for (let guard = 0; guard < this.players.length; guard++) {
      const p = this.players[this.turn];
      if (!p || p.connected) return;
      this.addLog(`${p.name} 不在，自动跳过`);
      this.drawnCardId = null;
      this._drawTo(this.turn, 1);
      this.turn = this._nextIdx(this.turn, 1);
    }
  }

  _forceSkip(i) {
    this._drawTo(i, 1);
    this.turn = this._nextIdx(i, 1);
    this.drawnCardId = null;
    this.addLog(`${this.players[i].name} 离开，自动跳过`);
  }

  /* ---------- UNO ---------- */

  callUno(id) {
    const i = this.idx(id);
    if (i < 0) throw new Error('你不在这个房间');
    const p = this.players[i];
    if (p.hand.length > 1) throw new Error('手上还有牌，不用喊');
    if (p.unoCalled) return;
    p.unoCalled = true;
    p.unoReadyAt = 0;
    this.addLog(`${p.name} 喊了 UNO！`);
  }

  catchUno(id, targetId) {
    const i = this.idx(id);
    const ti = this.idx(targetId);
    if (i < 0) throw new Error('你不在这个房间');
    if (ti < 0) throw new Error('找不到该玩家');
    if (i === ti) throw new Error('不能抓自己');
    const t = this.players[ti];
    if (t.hand.length !== 1) throw new Error('他手上不是一张牌');
    if (t.unoCalled) throw new Error('他已经喊过 UNO 了');
    if (Date.now() < t.unoReadyAt) throw new Error('再等他喊一下');
    this._drawTo(ti, 2);
    t.unoCalled = true;
    this.addLog(`⚡ ${this.players[i].name} 抓到 ${t.name} 没喊 UNO，罚 2 张`);
  }

  /* ---------- 重开 ---------- */

  restart(id) {
    if (this.phase === 'playing') throw new Error('当前还在游戏中');
    this.phase = 'lobby';
    this.discard = [];
    this.deck = [];
    this.log = [];
    this.winner = null;
    for (const p of this.players) {
      p.hand = [];
      p.unoCalled = false;
      p.unoReadyAt = 0;
    }
    this.start(id, true);
  }

  /* ---------- 输出 ---------- */

  _cardName(card) {
    if (card.c === 'wild') return card.t === 'wd4' ? '变色 +4' : '变色牌';
    return COLOR_NAMES[card.c] + (card.t === 'num' ? card.v : CARD_LABEL[card.t]);
  }

  stateFor(pid) {
    const me = this.player(pid);
    const top = this.top();
    const isMyTurn = me && this.phase === 'playing' && this.players[this.turn].id === me.id;
    return {
      room: this.id,
      phase: this.phase,
      serverNow: Date.now(),
      dir: this.dir,
      color: this.color,
      top: top || null,
      deckCount: this.deck.length,
      discardCount: this.discard.length,
      turnId: this.phase === 'playing' ? this.players[this.turn].id : null,
      hostId: this.players[0] ? this.players[0].id : null,
      winnerId: this.winner,
      drawnCardId: isMyTurn ? this.drawnCardId : null,
      players: this.players.map((p) => ({
        id: p.id,
        name: p.name,
        count: p.hand.length,
        connected: p.connected,
        uno: p.unoCalled && p.hand.length <= 1,
        unoReadyAt: p.hand.length === 1 && !p.unoCalled ? p.unoReadyAt : 0,
        turn: this.phase === 'playing' && this.players[this.turn].id === p.id,
      })),
      me: me
        ? {
            id: me.id,
            name: me.name,
            hand: me.hand,
            isMyTurn,
            playable: isMyTurn ? me.hand.filter((c) => isPlayable(c, top, this.color)).map((c) => c.id) : [],
            canDraw: isMyTurn && !this.drawnCardId,
            canPass: isMyTurn && !!this.drawnCardId,
          }
        : null,
      log: this.log.slice(-50),
    };
  }
}

module.exports = { Room, COLORS, COLOR_NAMES, CARD_LABEL, isPlayable, buildDeck };
