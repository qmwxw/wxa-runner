/**
 * 端到端：wx.cloud 的本地测试适配。
 *
 * 不连接真实 CloudBase：init / callFunction / database 都由 setup 的 cloud 配置提供，
 * 未配置的函数明确失败，不伪造真实执行成功。
 */

import { describe, expect, it } from 'vitest';
import { e2eReady, expectText, startRunner } from './runner';

const PROJECT = {
  'app.json': { pages: ['pages/index/index'] },
  'app.js': `
    App({
      onLaunch() {
        wx.cloud.init({ env: 'local-test', traceUser: true });
      }
    });
  `,
  'pages/index/index.json': {},
  'pages/index/index.wxml': `
    <view id="sum">{{sum}}</view>
    <view id="users">{{users}}</view>
    <view id="error">{{error}}</view>
  `,
  'pages/index/index.js': `
    Page({
      data: { sum: '', users: '', error: '' },
      onLoad() {
        wx.cloud.callFunction({ name: 'add', data: { a: 2, b: 3 } })
          .then(res => this.setData({ sum: String(res.result) }))
          .catch(error => this.setData({ error: error.errMsg || String(error) }));
        wx.cloud.database().collection('users').where({ active: true }).get()
          .then(res => this.setData({ users: res.data.map(user => user.name).join(',') }))
          .catch(error => this.setData({ error: error.errMsg || String(error) }));
      },
      callMissing() {
        return wx.cloud.callFunction({ name: 'missing' })
          .then(() => 'ok')
          .catch(error => error.errMsg || String(error));
      }
    });
  `,
  'wxa.setup.js': `
    export default {
      cloud: {
        env: 'local-test',
        user: { openid: 'openid-e2e', nickName: 'E2E 用户' },
        functions: {
          add: (data, context) => data.a + data.b + (context.openid === 'openid-e2e' ? 0 : 100)
        },
        data: {
          users: [
            { _id: 'u1', name: '甲', active: true },
            { _id: 'u2', name: '乙', active: false }
          ]
        }
      }
    };
  `
};

describe.skipIf(!e2eReady)('云开发本地适配', () => {
  it('callFunction 和 database 使用 setup 配置，不访问真实云环境', async () => {
    const runner = await startRunner(PROJECT);
    try {
      const frame = await runner.open('/?path=pages/index/index');
      await expectText(frame, '#sum', '5');
      await expectText(frame, '#users', '甲');
      expect(await frame.textContent('#error')).toBe('');
      expect(await runner.page.evaluate(() => window.__wxa_test_api__.errors())).toEqual([]);
    } finally {
      await runner.close();
    }
  });

  it('没有配置的云函数返回明确的失败，不伪造成功', async () => {
    const runner = await startRunner(PROJECT);
    try {
      await runner.open('/?path=pages/index/index');
      const message = await runner.page.evaluate(() => window.__wxa_test_api__.callPageMethod('callMissing'));
      expect(message).toContain('没有配置 mock');
    } finally {
      await runner.close();
    }
  });
});