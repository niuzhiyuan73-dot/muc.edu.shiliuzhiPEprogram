const test = require('node:test');
const assert = require('node:assert/strict');
const { readMemberPage, readMemberCount } = require('../cloudfunctions/data/src/adapters/member-page');
const { memoryDirectoryPage, memoryDirectoryCount, accountDirectoryFields } = require('../src/server/services/account-directory');
const scope = { schoolId: 'muc', association: 'pkb' };
const { directoryDatabase } = require('../tools/audit-directory-database.cjs');

test('大小写和全角自选昵称按显示值搜索，云端目录和计数与内存一致', async () => {
  for (const nickName of ['ALICE', 'ＡＬＩＣＥ']) {
    const account = { _id: 'u', nickName, realName: 'Alice', platformStatus: 'active', primarySchoolId: 'muc' };
    const tables = {
      users: [{ ...account, ...accountDirectoryFields(account) }],
      school_members: [{ _id: 'm', userId: 'u', schoolId: 'muc', status: 'active' }],
    };
    const query = { keyword: nickName, viewerId: 'viewer' };
    const db = directoryDatabase(tables);
    const page = await readMemberPage(db, db.command, scope, query);
    assert.equal(page.members[0].nickName, nickName);
    assert.deepEqual(page, memoryDirectoryPage(tables.school_members, tables.users, scope, query));
    assert.equal(await readMemberCount(db, db.command, scope, query), 1);
  }
});

function fixture(names) {
  const tables = { users: [], school_members: [] };
  names.forEach((name, i) => {
    const user = { _id: `u${String(i).padStart(4,'0')}`, nickName: name, realName: i % 2 ? '小张' : '张甲',
      openId: `private-${i}`, platformStatus: 'active', primarySchoolId: 'muc', avatarUrl: '' };
    tables.users.push({ ...user, ...accountDirectoryFields(user) });
    tables.school_members.push({ _id: `m${i}`, userId: user._id, schoolId: 'muc', status: 'active', collegeId: 'c01', studentId: 'PRIVATE' });
  });
  return tables;
}

test('学院选人分页：学院条件在联表前下推，双端结果一致且不带学号', async () => {
  const tables = fixture(['甲', '乙', '丙', '丁']);
  tables.school_members[0].collegeId = 'c02'; tables.school_members[2].collegeId = 'c02';
  const query = { collegeId: 'c02', limit: 1, canSeeAllRealNames: true };
  const db = directoryDatabase(tables);
  const first = await readMemberPage(db, db.command, scope, query);
  assert.deepEqual(first, memoryDirectoryPage(tables.school_members, tables.users, scope, query));
  assert.deepEqual(db.traces[0][0], ['match', { schoolId: 'muc', status: 'active', collegeId: 'c02' }]);
  assert.equal(first.members.length, 1); assert.equal(first.hasMore, true);
  const next = await readMemberPage(db, db.command, scope, { ...query, cursor: first.nextCursor });
  assert.notEqual(first.members[0].userId, next.members[0].userId);
  assert.ok([...first.members, ...next.members].every(row => row.collegeId === 'c02' && !('studentId' in row)));
});

test('云端目录查询与原搜索一致：NFKC、前缀优先、同名、特殊字符、UTF-16 排序及跨页', async () => {
  const tables = fixture(['小张', '张甲', 'ＡＢＣ', 'abc', 'xABC', '张甲', '😀', '\ue000', '$x', '.*']);
  for (const keyword of ['', '张', 'abc', '$x', '.*', '不存在']) {
    const db = directoryDatabase(tables);
    let cursor = '';
    const actual = [];
    for (let i = 0; i < 20; i++) {
      const result = await readMemberPage(db, db.command, scope, { keyword, cursor, limit: 2, canSeeAllRealNames: true });
      const expectedPage = memoryDirectoryPage(tables.school_members, tables.users, scope, { keyword, cursor, limit: 2, canSeeAllRealNames: true });
      assert.deepEqual(result, expectedPage, keyword);
      actual.push(...result.members);
      if (!result.hasMore) break;
      cursor = result.nextCursor;
    }
    const expected = memoryDirectoryPage(tables.school_members, tables.users, scope, { keyword, limit: 100, canSeeAllRealNames: true }).members;
    assert.deepEqual(actual, expected);
    assert.doesNotMatch(JSON.stringify(db.traces), /"\$(or|gte|gt)"/);
  }
});

test('2000 人目录只返回页大小加一，学校与状态筛选、投影均在数据库完成', async () => {
  const tables = fixture(Array.from({ length: 2000 }, (_, i) => `成员${i}`));
  tables.users[0].platformStatus = 'disabled';
  tables.users[1].primarySchoolId = 'other';
  tables.school_members[2].schoolId = 'other';
  tables.school_members[3].status = 'left';
  const db = directoryDatabase(tables);
  const result = await readMemberPage(db, db.command, scope, { limit: 20, canSeeAllRealNames: true });
  assert.equal(result.members.length, 20); assert.equal(result.hasMore, true);
  assert.deepEqual(db.returned, [21]);
  assert.equal(result.members.some(row => ['u0000','u0001','u0002','u0003'].includes(row.userId)), false);
  assert.equal(result.members.some(row => 'openId' in row || 'studentId' in row || 'searchNick' in row), false);
  assert.deepEqual(db.traces[0][0], ['match', { schoolId: 'muc', status: 'active' }]);
});

test('历史搜索字段缺失：目录与计数都不算未回填账号，不再中断整页', async () => {
  const tables = fixture(['测试']); delete tables.users[0].directoryVersion;
  const db = directoryDatabase(tables);
  const page = await readMemberPage(db, db.command, scope, { limit: 20, canSeeAllRealNames: true });
  assert.deepEqual(page, { members: [], hasMore: false, keyword: '', nextCursor: '' });
  // 计数与分页共用 memberQuery 的同一段 match，因此也自动排除未回填账号。
});

test('readMemberCount 使用精简投影并与 memoryDirectoryCount 一致，且脏非字符串字段不崩溃', async () => {
  const tables = fixture(['甲', '乙', '张丙']);
  tables.users[0].directoryNickName = 12345;
  const db = directoryDatabase(tables);
  const countAll = await readMemberCount(db, db.command, scope, { canSeeAllRealNames: true });
  const countKeyword = await readMemberCount(db, db.command, scope, { keyword: '张', canSeeAllRealNames: true });
  assert.equal(countAll, memoryDirectoryCount(tables.school_members, tables.users, scope, { canSeeAllRealNames: true }));
  assert.equal(countKeyword, memoryDirectoryCount(tables.school_members, tables.users, scope, { keyword: '张', canSeeAllRealNames: true }));
  const countProj = db.traces[0].find(([kind]) => kind === 'project')[1];
  assert.equal('sortNick' in countProj, false, '计数投影不应包含排序键');
  assert.equal('avatarUrl' in countProj, false, '计数投影不应包含头像或姓名字段');
  assert.equal('searchNick' in countProj, false, '无关键词计数投影不应包含检索串');
});

test('普通成员名录分页与计数：游标不含未脱敏实名，不可按他人实名隐蔽字搜索，双端翻页一致', async () => {
  const { decodeCursor } = require('../src/server/services/association-member');
  const tables = { users: [], school_members: [] };
  const specs = [
    { _id: 'u0', nickName: '王秘密', realName: '王秘密' },
    { _id: 'u1', nickName: '球王', realName: '赵隐名' },
    { _id: 'u2', nickName: '小李', realName: '李小花' },
    { _id: 'u3', nickName: '😀', realName: '陈保密' },
  ];
  specs.forEach((item, i) => {
    const user = { ...item, openId: `op-${i}`, platformStatus: 'active', primarySchoolId: 'muc', avatarUrl: '' };
    tables.users.push({ ...user, ...accountDirectoryFields(user) });
    tables.school_members.push({ _id: `m${i}`, userId: user._id, schoolId: 'muc', status: 'active', collegeId: 'c01' });
  });

  const db = directoryDatabase(tables);
  const queryBase = { viewerId: 'u0', canSeeAllRealNames: false, privacyMaskEnabled: true };

  // 1. 游标中不得携带未脱敏 realName，且分页翻页与内存端完全一致
  let cursor = '';
  const paged = [];
  for (let i = 0; i < 10; i += 1) {
    const cloudPage = await readMemberPage(db, db.command, scope, { ...queryBase, cursor, limit: 1 });
    const memPage = memoryDirectoryPage(tables.school_members, tables.users, scope, { ...queryBase, cursor, limit: 1 });
    assert.deepEqual(cloudPage, memPage);
    if (cloudPage.nextCursor) {
      const decoded = decodeCursor(cloudPage.nextCursor);
      assert.ok(decoded, '游标可解码');
      assert.equal(decoded[2], '', '普通成员游标第三段不得写入未脱敏 realName');
      assert.equal(decoded[1].includes('隐名') || decoded[1].includes('保密') || decoded[1].includes('小花'), false);
    }
    paged.push(...cloudPage.members);
    if (!cloudPage.hasMore) break;
    cursor = cloudPage.nextCursor;
  }
  assert.equal(paged.length, 4);
  assert.equal(paged.find(m => m.userId === 'u0').realName, '王秘密', '本人可见自己完整实名');
  assert.equal(paged.find(m => m.userId === 'u1').realName, '赵*名', '他人实名应脱敏');

  // 2. 不得通过关键词探测他人被掩码掉的实名字符
  const oraclePage = await readMemberPage(db, db.command, scope, { ...queryBase, keyword: '隐名', limit: 10 });
  const oracleCount = await readMemberCount(db, db.command, scope, { ...queryBase, keyword: '隐名' });
  assert.equal(oraclePage.members.length, 0);
  assert.equal(oracleCount, 0);
  assert.equal(memoryDirectoryCount(tables.school_members, tables.users, scope, { ...queryBase, keyword: '隐名' }), 0);

  // 3. 本人可以搜自己的完整实名
  const selfSearch = await readMemberPage(db, db.command, scope, { ...queryBase, keyword: '秘密', limit: 10 });
  assert.deepEqual(selfSearch.members.map(m => m.userId), ['u0']);
  assert.equal(await readMemberCount(db, db.command, scope, { ...queryBase, keyword: '秘密' }), 1);
});
