/**
 * 牌搭搭记分（paidadada-jifen）的本地 CloudBase 验收 mock。
 *
 * 只改测试环境：把 scoreRoom 云函数的常见 action 在浏览器内存里实现，
 * 不连接真实云环境、不写生产数据库。房态保存在当前页面生命周期内，刷新后重置。
 *
 * 用法：
 *   wxa-runner dev /path/to/paidadada-jifen --setup examples/cloud-mocks/paidadada.setup.js
 * 或在管理后台的「Mock / Setup」里粘贴本文件内容。
 */
export default {
  storage: { paidada_nickname: '验收用户' },
  cloud: {
    env: 'local-test',
    user: { openid: 'mock-openid-paidadada', nickName: '验收用户' },
    functions: {
      scoreRoom(event, _context) {
        const rooms = globalThis.__paidadadaRooms || (globalThis.__paidadadaRooms = new Map());
        const entries = globalThis.__paidadadaEntries || (globalThis.__paidadadaEntries = new Map());
        const me = 'm1';
        const ok = data => ({ ok: true, data });
        const fail = (code, msg) => ({ ok: false, code, msg });
        const roomId = String(event.roomId || '');
        const room = rooms.get(roomId);
        const strip = value => ({
          roomId: value._id,
          status: value.status,
          ownerMemberId: value.ownerMemberId,
          version: value.version,
          members: value.members,
          createdAt: value.createdAt,
          finishedAt: value.finishedAt || 0,
          inviteFileID: ''
        });
        const alive = value => value.members.filter(member => !member.left);
        const finish = value => {
          value.status = 'finished';
          value.finishedAt = Date.now();
          value.version += 1;
          const players = value.members
            .map(member => ({ memberId: member.memberId, nickname: member.nickname, score: member.score, left: !!member.left }))
            .sort((a, b) => b.score - a.score);
          value.result = { players, playerCount: players.length };
        };
        const action = event.action;
        if (action === 'warm') return ok({ ts: Date.now() });

        if (action === 'createRoom') {
          const id = 'roommock' + Date.now().toString(36);
          const nickname = String(event.nickname || '验收用户').slice(0, 16);
          const now = Date.now();
          const members = [{ memberId: me, nickname, avatarFileID: '', score: 0, joinedAt: now }];
          const seed = Math.max(0, Math.min(7, Number(event.devSeed) || 0));
          for (let i = 0; i < seed; i++) {
            members.push({ memberId: 'm' + (i + 2), nickname: '模拟牌友' + (i + 1), avatarFileID: '', score: 0, joinedAt: now + i + 1, bot: true });
          }
          rooms.set(id, { _id: id, status: 'active', ownerMemberId: me, version: 1, members, createdAt: now, finishedAt: 0 });
          return ok({ roomId: id, memberId: me, nickname, member: members[0], inviteFileID: '', inviteB64: '', nickFallback: false });
        }

        if (!room && action !== 'listMyRooms') return fail('ROOM_NOT_FOUND', '房间不存在或已失效');
        if (room && room.status !== 'active' && ['addScore', 'undoScore', 'joinRoom', 'seedBots', 'devBotScore', 'updateNickname'].includes(action)) {
          return fail('ROOM_CLOSED', '这桌已结束');
        }

        if (action === 'getRoom') return ok({ room: strip(room), memberId: room.members.some(m => m.memberId === me) ? me : '' });

        if (action === 'joinRoom') {
          if (!room.members.some(m => m.memberId === me)) {
            room.members.push({ memberId: me, nickname: String(event.nickname || '验收用户').slice(0, 16), avatarFileID: '', score: 0, joinedAt: Date.now() });
            room.version += 1;
          }
          return ok({ roomId, memberId: me, nickname: room.members[0].nickname, nickFallback: false, rejoined: false, room: strip(room) });
        }

        if (action === 'seedBots') {
          const want = Math.max(1, Math.min(7, Number(event.count) || 3)) + 1;
          const current = alive(room).length;
          for (let i = current; i < want; i++) {
            room.members.push({ memberId: 'm' + (i + 1), nickname: '模拟牌友' + i, avatarFileID: '', score: 0, joinedAt: Date.now() + i, bot: true });
          }
          room.version += 1;
          return ok({ seeded: Math.max(0, want - current), room: strip(room) });
        }

        if (action === 'devBotScore') {
          const amount = Math.max(1, Math.min(999999, Number(event.amount) || 10));
          const bot = room.members.find(member => member.bot && !member.left);
          if (!bot) return fail('NO_BOT', '没有模拟牌友');
          const target = room.members.find(member => member.memberId === me);
          bot.score -= amount;
          target.score += amount;
          room.version += 1;
          const entryId = `${roomId}_${Date.now().toString(36)}`;
          const record = {
            _id: entryId, roomId, type: 'single', amount, sign: 1,
            targetMemberId: me, operatorMemberId: bot.memberId,
            deltas: [{ memberId: me, nickname: target.nickname, delta: amount }, { memberId: bot.memberId, nickname: bot.nickname, delta: -amount }],
            reversed: false, revokes: '', createdAt: Date.now()
          };
          entries.set(entryId, record);
          return ok({ entryId, operator: bot.nickname, amount });
        }

        if (action === 'addScore') {
          const amount = Number(event.amount);
          const target = room.members.find(member => member.memberId === event.targetMemberId && !member.left);
          const operator = room.members.find(member => member.memberId === me && !member.left);
          if (!target || !operator || !Number.isInteger(amount) || amount < 1) return fail('BAD_ARGS', '记分参数无效');
          if (target.memberId === me) return fail('SELF_SCORE', '不能给自己记分');
          target.score += amount;
          operator.score -= amount;
          room.version += 1;
          room.lastScoreAt = Date.now();
          const entryId = `${roomId}_${String(event.requestId || Date.now().toString(36))}`;
          const record = {
            _id: entryId, roomId, type: 'single', amount, sign: 1,
            targetMemberId: target.memberId, operatorMemberId: me,
            deltas: room.members.map(member => ({
              memberId: member.memberId,
              nickname: member.nickname,
              delta: member.memberId === target.memberId ? amount : member.memberId === me ? -amount : 0
            })),
            reversed: false, revokes: '', createdAt: Date.now()
          };
          entries.set(entryId, record);
          return ok({ entryId, deltas: record.deltas });
        }

        if (action === 'undoScore') {
          const entry = entries.get(String(event.entryId || ''));
          if (!entry || entry.reversed) return fail('UNDO_TARGET', '该记录不存在或已撤销');
          for (const delta of entry.deltas) {
            const member = room.members.find(item => item.memberId === delta.memberId);
            if (member) member.score -= delta.delta;
          }
          entry.reversed = true;
          room.version += 1;
          return ok({ reverseId: entry._id + '_rv' });
        }

        if (action === 'listRecords') {
          return ok({ entries: [...entries.values()].filter(entry => entry.roomId === roomId).sort((a, b) => b.createdAt - a.createdAt) });
        }

        if (action === 'updateNickname') {
          const member = room.members.find(item => item.memberId === me);
          if (member) member.nickname = String(event.nickname || member.nickname).slice(0, 16);
          room.version += 1;
          return ok({ room: strip(room), nickReplaced: false });
        }

        if (action === 'leaveRoom') {
          const member = room.members.find(item => item.memberId === me);
          if (member) member.left = true;
          room.version += 1;
          if (alive(room).length <= 1) finish(room);
          return ok({ room: strip(room) });
        }

        if (action === 'finishRoom') {
          finish(room);
          return ok({ room: strip(room) });
        }

        if (action === 'getInviteCode') return ok({ fileID: '', b64: '', cached: false });

        if (action === 'listMyRooms') {
          return ok({ rooms: [...rooms.values()].filter(item => item.status === 'finished').map(strip) });
        }

        return fail('MOCK_NOT_IMPLEMENTED', `本地 mock 尚未实现 scoreRoom.${action}`);
      }
    }
  }
};