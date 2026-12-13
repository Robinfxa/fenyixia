import { Hono } from 'hono';
import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { authMiddleware, requireSessionAuth } from '../middleware/auth.js';
import { AppEnv } from '../types.js';

export const groupsRoute = new Hono<AppEnv>();
groupsRoute.use('*', authMiddleware);

async function filterAllowedGroupMemberIds(actorUserId: string, candidateIds: string[], existingGroupId?: string): Promise<string[]> {
  const uniqueIds = [...new Set(candidateIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return [];

  const allowed = new Set<string>([actorUserId]);

  const f1 = await db.query<{ friend_id: string }>(
    "SELECT user_b as friend_id FROM friendships WHERE user_a = ? AND status = 'accepted'",
    actorUserId
  );
  const f2 = await db.query<{ friend_id: string }>(
    "SELECT user_a as friend_id FROM friendships WHERE user_b = ? AND status = 'accepted'",
    actorUserId
  );
  for (const r of f1) allowed.add(r.friend_id);
  for (const r of f2) allowed.add(r.friend_id);

  if (existingGroupId) {
    const existingMembers = await db.query<{ user_id: string }>(
      'SELECT user_id FROM group_members WHERE group_id = ?',
      existingGroupId
    );
    for (const m of existingMembers) allowed.add(m.user_id);
  }

  const permittedCandidates = uniqueIds.filter((id) => allowed.has(id));
  if (permittedCandidates.length === 0) return [];

  const placeholders = permittedCandidates.map(() => '?').join(', ');
  const existingUsers = await db.query<{ id: string }>(
    `SELECT id FROM users WHERE id IN (${placeholders})`,
    ...permittedCandidates
  );
  return existingUsers.map((u) => u.id);
}

// GET /api/groups - List all groups for current user
groupsRoute.get('/', async (c) => {
  const user = c.get('user');

  const groups = await db.query<any>(
    `SELECT DISTINCT g.id, g.name, g.emoji, g.created_by as owner_id, g.created_at
     FROM groups g
     JOIN group_members gm ON gm.group_id = g.id
     WHERE gm.user_id = ?
     ORDER BY g.created_at DESC`,
    user.id
  );

  const result: any[] = [];
  for (const g of groups) {
    const memberRows = await db.query<any>(
      `SELECT u.id, u.name, u.emoji, u.color
       FROM group_members gm
       JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = ?`,
      g.id
    );

    result.push({
      id: g.id,
      name: g.name,
      emoji: g.emoji,
      owner_id: g.owner_id,
      created_at: g.created_at,
      members: memberRows,
    });
  }

  return c.json({ groups: result, data: result });
});

// POST /api/groups - Create a group
groupsRoute.post('/', async (c) => {
  const user = c.get('user');
  const body: any = await c.req.json().catch(() => ({}));
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 50) : '';
  const emoji = (typeof body.emoji === 'string' ? body.emoji.trim().slice(0, 10) : '') || '👥';
  const rawMemberIds: string[] = Array.isArray(body.member_ids) ? body.member_ids : [];

  if (!name) {
    return c.json({ error: '请输入群组名称' }, 400);
  }

  const validFriends = await filterAllowedGroupMemberIds(user.id, rawMemberIds);
  const allMemberIds = [...new Set([user.id, ...validFriends])];
  const groupId = crypto.randomUUID();

  await db.transaction(async (tx) => {
    await tx.run(
      'INSERT INTO groups (id, name, emoji, created_by) VALUES (?, ?, ?, ?)',
      groupId,
      name,
      emoji,
      user.id
    );

    for (const uid of allMemberIds) {
      await tx.run(
        'INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, ?)',
        groupId,
        uid,
        uid === user.id ? 'owner' : 'member'
      );
    }
  });

  const members = await db.query<any>(
    `SELECT u.id, u.name, u.emoji, u.color
     FROM group_members gm
     JOIN users u ON u.id = gm.user_id
     WHERE gm.group_id = ?`,
    groupId
  );

  const group = {
    id: groupId,
    name,
    emoji,
    owner_id: user.id,
    created_at: new Date().toISOString(),
    members,
  };

  return c.json({ group, data: group }, 201);
});

// PUT /api/groups/:id - Update group name/emoji
groupsRoute.put('/:id', async (c) => {
  const user = c.get('user');
  const groupId = c.req.param('id');
  const body: any = await c.req.json().catch(() => ({}));
  const cleanName = body.name !== undefined ? String(body.name).trim().slice(0, 50) || null : null;
  const cleanEmoji = body.emoji !== undefined ? String(body.emoji).trim().slice(0, 10) || null : null;

  const group = await db.queryOne('SELECT * FROM groups WHERE id = ?', groupId);
  if (!group) {
    return c.json({ error: 'Group not found' }, 404);
  }

  const isOwner =
    group.created_by === user.id ||
    Boolean(
      await db.queryOne(
        "SELECT group_id FROM group_members WHERE group_id = ? AND user_id = ? AND role = 'owner'",
        groupId,
        user.id
      )
    );
  if (!isOwner) {
    return c.json({ error: '只有群主可以修改群组信息' }, 403);
  }

  await db.run(
    'UPDATE groups SET name = COALESCE(?, name), emoji = COALESCE(?, emoji) WHERE id = ?',
    cleanName,
    cleanEmoji,
    groupId
  );

  return c.json({ success: true });
});

// DELETE /api/groups/:id - Delete group (owner + session auth)
groupsRoute.delete('/:id', requireSessionAuth, async (c) => {
  const user = c.get('user');
  const groupId = c.req.param('id');

  const group = await db.queryOne('SELECT * FROM groups WHERE id = ?', groupId);
  if (!group) {
    return c.json({ error: 'Group not found' }, 404);
  }

  const isOwner =
    group.created_by === user.id ||
    Boolean(
      await db.queryOne(
        "SELECT group_id FROM group_members WHERE group_id = ? AND user_id = ? AND role = 'owner'",
        groupId,
        user.id
      )
    );
  if (!isOwner) {
    return c.json({ error: '只有群主可以解散群组' }, 403);
  }

  await db.transaction(async (tx) => {
    await tx.run('DELETE FROM group_members WHERE group_id = ?', groupId);
    await tx.run('DELETE FROM groups WHERE id = ?', groupId);
  });

  return c.json({ success: true });
});

// POST /api/groups/:id/members - Add members (validated existing friends)
groupsRoute.post('/:id/members', async (c) => {
  const user = c.get('user');
  const groupId = c.req.param('id');
  const body: any = await c.req.json().catch(() => ({}));
  const rawUserIds: string[] = body.user_ids || body.userIds || [];

  const group = await db.queryOne('SELECT * FROM groups WHERE id = ?', groupId);
  if (!group) {
    return c.json({ error: 'Group not found' }, 404);
  }

  const isMember = await db.queryOne(
    'SELECT group_id FROM group_members WHERE group_id = ? AND user_id = ?',
    groupId,
    user.id
  );
  if (!isMember && group.created_by !== user.id) {
    return c.json({ error: '只有群成员可以添加成员' }, 403);
  }

  const validIds = await filterAllowedGroupMemberIds(user.id, rawUserIds, groupId);
  for (const uid of validIds) {
    const exists = await db.queryOne(
      'SELECT group_id FROM group_members WHERE group_id = ? AND user_id = ?',
      groupId,
      uid
    );
    if (!exists) {
      await db.run('INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, ?)', groupId, uid, 'member');
    }
  }

  return c.json({ success: true });
});

// DELETE /api/groups/:id/members/:userId - Remove member (blocks owner self-removal creating orphan group)
groupsRoute.delete('/:id/members/:userId', async (c) => {
  const user = c.get('user');
  const groupId = c.req.param('id');
  const targetUserId = c.req.param('userId');

  const group = await db.queryOne('SELECT * FROM groups WHERE id = ?', groupId);
  if (!group) {
    return c.json({ error: 'Group not found' }, 404);
  }

  if (targetUserId === group.created_by) {
    return c.json({ error: '群主不能直接退出群组，如需移除请直接解散群组' }, 400);
  }

  const isOwner =
    group.created_by === user.id ||
    Boolean(
      await db.queryOne(
        "SELECT group_id FROM group_members WHERE group_id = ? AND user_id = ? AND role = 'owner'",
        groupId,
        user.id
      )
    );
  if (user.id !== targetUserId && !isOwner) {
    return c.json({ error: '无权移除该成员' }, 403);
  }

  await db.run('DELETE FROM group_members WHERE group_id = ? AND user_id = ?', groupId, targetUserId);
  return c.json({ success: true });
});

// PUT /api/groups/:id/members - Set all members (owner only)
groupsRoute.put('/:id/members', async (c) => {
  const user = c.get('user');
  const groupId = c.req.param('id');
  const body: any = await c.req.json().catch(() => ({}));
  const rawUserIds: string[] = body.user_ids || body.userIds || [];

  const group = await db.queryOne('SELECT * FROM groups WHERE id = ?', groupId);
  if (!group) {
    return c.json({ error: 'Group not found' }, 404);
  }

  const isOwner =
    group.created_by === user.id ||
    Boolean(
      await db.queryOne(
        "SELECT group_id FROM group_members WHERE group_id = ? AND user_id = ? AND role = 'owner'",
        groupId,
        user.id
      )
    );
  if (!isOwner) {
    return c.json({ error: '只有群主可以设置群组成员' }, 403);
  }

  const validIds = await filterAllowedGroupMemberIds(user.id, rawUserIds, groupId);
  const allIds = [...new Set([group.created_by, ...validIds])];

  await db.transaction(async (tx) => {
    await tx.run('DELETE FROM group_members WHERE group_id = ?', groupId);
    for (const uid of allIds) {
      await tx.run(
        'INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, ?)',
        groupId,
        uid,
        uid === group.created_by ? 'owner' : 'member'
      );
    }
  });

  return c.json({ success: true });
});
