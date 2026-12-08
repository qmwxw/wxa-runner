import { describe, expect, it } from 'vitest';
import { CloudAdapter } from '../../packages/core/src/runtime/host/api/cloud/adapter';

describe('云开发本地适配', () => {
  it('callFunction 使用配置的函数和用户身份，不连接真实云', async () => {
    const adapter = new CloudAdapter({
      env: 'local-test',
      user: { openid: 'openid-test', nickName: '测试用户' },
      functions: {
        add: ({ a, b }: any) => a + b,
        whoami: (_data: unknown, context: any) => context.openid
      }
    });
    adapter.init({ env: 'local-test' });

    const sum = await adapter.callFunction({ name: 'add', data: { a: 1, b: 2 } });
    expect(sum.result).toBe(3);
    expect(sum.errMsg).toBe('cloud.callFunction:ok');

    const who = await adapter.callFunction({ name: 'whoami' });
    expect(who.result).toBe('openid-test');
  });

  it('没有配置的云函数明确失败，不伪造执行成功', async () => {
    const adapter = new CloudAdapter({ env: 'local-test', functions: {} });
    await expect(adapter.callFunction({ name: 'missing' })).rejects.toThrow(/没有配置 mock/);
  });

  it('数据库支持种子数据、where、update、count、remove 和 watch', async () => {
    const adapter = new CloudAdapter({
      env: 'local-test',
      data: { todos: [{ _id: '1', title: '写文档', done: false }, { _id: '2', title: '写测试', done: true }] }
    });
    const db = adapter.database();
    const collection = db.collection('todos');

    expect((await collection.where({ done: true }).get()).data.map((item: any) => item._id)).toEqual(['2']);
    expect((await collection.count()).total).toBe(2);

    const changes: any[] = [];
    const watcher = collection.where({ done: false }).watch({ onChange: (snapshot: any) => changes.push(snapshot) });

    const updated = await collection.doc('1').update({ data: { done: db.command.set(true) } });
    expect(updated.stats.updated).toBe(1);
    expect((await collection.doc('1').get()).data.done).toBe(true);

    await collection.doc('1').remove();
    expect((await collection.count()).total).toBe(1);
    expect(changes.some(snapshot => snapshot.docChanges.some((change: any) => change.dataType === 'update'))).toBe(true);
    watcher.close();
  });

  it('where 支持常用查询指令和字段投影', async () => {
    const adapter = new CloudAdapter({
      env: 'local-test',
      data: { scores: [{ _id: 'a', score: 10, name: '甲' }, { _id: 'b', score: 20, name: '乙' }, { _id: 'c', score: 30, name: '丙' }] }
    });
    const db = adapter.database();
    const result = await db.collection('scores')
      .where({ score: db.command.gte(20) })
      .orderBy('score', 'desc')
      .limit(1)
      .field({ name: true, score: true })
      .get();
    expect(result.data).toEqual([{ name: '丙', score: 30, _id: 'c' }]);
  });

  it('gateway 模式拒绝非测试 env', async () => {
    const adapter = new CloudAdapter({
      mode: 'gateway',
      env: 'cloud1-production',
      gateway: { url: 'http://127.0.0.1:1' }
    });
    expect(() => adapter.init({ env: 'cloud1-production' })).toThrow(/看起来不是测试环境/);
  });

  it('文件存储支持种子文件和临时地址', async () => {
    const adapter = new CloudAdapter({
      env: 'local-test',
      files: { 'hello.txt': 'hello' }
    });
    const fileID = 'cloud://local-test/hello.txt';
    const urls = await adapter.getTempFileURL({ fileList: [fileID] });
    expect(urls.fileList[0].status).toBe(0);
    expect(await (await fetch(urls.fileList[0].tempFileURL)).text()).toBe('hello');
    const deleted = await adapter.deleteFile({ fileList: [fileID] });
    expect(deleted.fileList[0].status).toBe(0);
  });
});