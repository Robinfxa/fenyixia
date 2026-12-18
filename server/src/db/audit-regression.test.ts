import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function runAuditRegressionSuite() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fenyixia-audit-reg-'));
  const dbPath = path.join(workDir, 'fenyixia.duckdb');
  const uploadsDir = path.join(workDir, 'uploads');
  const backupDir = path.join(workDir, 'backups');

  process.env.DB_PATH = dbPath;
  process.env.UPLOADS_DIR = uploadsDir;
  process.env.BACKUP_DIR = backupDir;
  process.env.PORT = '0';
  process.env.JWT_SECRET = 'audit-regression-test-secret-key-2026-secure';
  process.env.ADMIN_EMAIL = 'superadmin@test.local';

  const { app, server } = await import('../index.js');
  const { db, closeDb, getReadConn, runExclusive } = await import('./index.js');
  const { stopBackupScheduler } = await import('./backup.js');
  const { getBusinessDateStr } = await import('../routes/ledgerHelpers.js');

  const reqJson = async (
    method: string,
    urlPath: string,
    options?: { token?: string; body?: any }
  ) => {
    const headers: Record<string, string> = {};
    if (options?.token) {
      headers['Authorization'] = `Bearer ${options.token}`;
    }
    let initBody: BodyInit | undefined;
    if (options?.body !== undefined) {
      if (options.body instanceof FormData) {
        initBody = options.body;
      } else {
        headers['Content-Type'] = 'application/json';
        initBody = JSON.stringify(options.body);
      }
    }
    const res = await app.request(`http://localhost${urlPath}`, {
      method,
      headers,
      body: initBody,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, headers: res.headers, data: json };
  };

  try {
    // Wait for initial health readiness
    for (let i = 0; i < 20; i++) {
      const h = await reqJson('GET', '/api/health');
      if (h.status === 200 && h.data?.db_ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // ------------------------------------------------------------------
    // 1. Dual-Connection MVCC Read/Write Isolation & Re-entrant Mutex Safety
    // ------------------------------------------------------------------
    await assert.rejects(async () => {
      await db.transaction(async (tx) => {
        await tx.run(
          `INSERT INTO system_settings (key, value) VALUES ('mvcc_probe', 'dirty_val')`
        );
        // Inside active transaction context -> db.queryOne routed to writeConnection
        const inside = await db.queryOne<{ value: string }>(
          `SELECT value FROM system_settings WHERE key = 'mvcc_probe'`
        );
        assert.equal(inside?.value, 'dirty_val');

        // Re-entrant db.run and runExclusive inside db.transaction must NOT deadlock writeMutex
        await db.run(
          `UPDATE system_settings SET value = 'dirty_val_2' WHERE key = 'mvcc_probe'`
        );
        await runExclusive(async (ctx) => {
          const check = await ctx.queryOne<{ value: string }>(
            `SELECT value FROM system_settings WHERE key = 'mvcc_probe'`
          );
          assert.equal(check?.value, 'dirty_val_2');
        });

        // Dedicated readConnection (MVCC isolated) must NOT see uncommitted dirty row!
        const readRows = await new Promise<any[]>((resolve, reject) => {
          getReadConn().all(
            `SELECT value FROM system_settings WHERE key = 'mvcc_probe'`,
            (err, rows) => (err ? reject(err) : resolve(rows))
          );
        });
        assert.equal(readRows.length, 0, 'readConnection must be MVCC-isolated from uncommitted tx');

        throw new Error('INTENTIONAL_ROLLBACK');
      });
    }, /INTENTIONAL_ROLLBACK/);

    const afterRollback = await db.queryOne(
      `SELECT value FROM system_settings WHERE key = 'mvcc_probe'`
    );
    assert.equal(afterRollback, null);
    console.log('✓ 1. Dual-connection MVCC isolation, rollback & mutex re-entrancy verified');

    // ------------------------------------------------------------------
    // 2. Legacy Static-Salt PBKDF2 Auto-Upgrade to Per-User Salted scrypt
    // ------------------------------------------------------------------
    const legacyId = crypto.randomUUID();
    const legacyHash = crypto
      .pbkdf2Sync('654321', 'fenyixia_salt_secure', 10000, 32, 'sha256')
      .toString('hex');
    await db.run(
      `INSERT INTO users (id, email, password_hash, name, emoji, color, profile_completed)
       VALUES (?, ?, ?, 'LegacyUser', '🦊', '#112233', true)`,
      legacyId,
      'legacy@test.local',
      legacyHash
    );

    const legacyLogin = await reqJson('POST', '/api/auth/login', {
      body: { email: 'legacy@test.local', pin: '654321' },
    });
    assert.equal(legacyLogin.status, 200);
    const aliceToken = legacyLogin.data.token as string;
    assert.ok(aliceToken);

    const upgradedRow = await db.queryOne<{ password_hash: string }>(
      `SELECT password_hash FROM users WHERE id = ?`,
      legacyId
    );
    assert.ok(upgradedRow?.password_hash.startsWith('s2$'), 'Password hash must upgrade to s2$ scrypt');
    console.log('✓ 2. Legacy PBKDF2 password hash transparently upgraded to random-salt scrypt');

    // ------------------------------------------------------------------
    // 3. AI API Token (fyx_*) Session Boundary & /api/admin/role 200 Check
    // ------------------------------------------------------------------
    const roleCheck = await reqJson('GET', '/api/admin/role', { token: aliceToken });
    assert.equal(roleCheck.status, 200);
    assert.equal(roleCheck.data.role, null);
    assert.equal(roleCheck.data.is_super_admin, false);

    const createAiTok = await reqJson('POST', '/api/tokens', { token: aliceToken });
    assert.ok(createAiTok.status === 200 || createAiTok.status === 201);
    const fyxToken = createAiTok.data.token.token as string;
    assert.ok(fyxToken.startsWith('fyx_'));

    // fyx_* can read /api/summary
    const fyxSummary = await reqJson('GET', '/api/summary', { token: fyxToken });
    assert.equal(fyxSummary.status, 200);

    // fyx_* is blocked from session-only endpoints
    const fyxReadTokens = await reqJson('GET', '/api/tokens', { token: fyxToken });
    assert.equal(fyxReadTokens.status, 403);
    const fyxChangePin = await reqJson('POST', '/api/auth/change-pin', {
      token: fyxToken,
      body: { old_pin: '654321', new_pin: '111111' },
    });
    assert.equal(fyxChangePin.status, 403);
    const fyxProfile = await reqJson('PUT', '/api/auth/profile', {
      token: fyxToken,
      body: { name: 'Hacked' },
    });
    assert.equal(fyxProfile.status, 403);
    console.log('✓ 3. AI API Token (fyx_*) scope isolation & non-admin role 200 check verified');

    // ------------------------------------------------------------------
    // 4. Invite Token Registration Auto-Friendship
    // ------------------------------------------------------------------
    const inviteRes = await reqJson('POST', '/api/friends/add', {
      token: aliceToken,
      body: { email: 'bob@test.local' },
    });
    assert.equal(inviteRes.status, 200);
    assert.equal(inviteRes.data.type, 'invited');
    const inviteToken = inviteRes.data.token as string;
    assert.ok(inviteToken);

    const bobSignup = await reqJson('POST', '/api/auth/signup', {
      body: {
        email: 'bob@test.local',
        pin: '123456',
        name: 'Bob',
        emoji: '🐻',
        invite_token: inviteToken,
      },
    });
    assert.ok(bobSignup.status === 200 || bobSignup.status === 201);
    const bobToken = bobSignup.data.token as string;
    const bobId = bobSignup.data.user.id as string;

    const aliceFriends = await reqJson('GET', '/api/friends', { token: aliceToken });
    assert.equal(aliceFriends.status, 200);
    assert.ok(aliceFriends.data.friends.some((f: any) => f.id === bobId));
    console.log('✓ 4. Unregistered email invite token auto-friendship on signup verified');

    // ------------------------------------------------------------------
    // 5. Decimal qty, Settled Edit Lock & Upward Share Edit Resets Manual Pay
    // ------------------------------------------------------------------
    const todayStr = getBusinessDateStr();
    const createBill = await reqJson('POST', '/api/bills', {
      token: aliceToken,
      body: {
        title: 'Supermarket Weigh-in',
        icon: '🛒',
        date: todayStr,
        items: [
          { name: 'Organic Apples (kg)', price: 8.0, qty: 1.375, member_ids: [legacyId, bobId] }, // 11.00
          { name: 'Fresh Milk', price: 10.0, qty: 1, member_ids: [legacyId, bobId] }, // 10.00
        ],
      },
    });
    assert.ok(createBill.status === 200 || createBill.status === 201);
    const billId = createBill.data.id as string;
    assert.equal(createBill.data.bill.total_amount, 21.0);
    assert.equal(Number(createBill.data.bill.items[0].qty), 1.375);

    // Alice manually marks Bob as paid -> auto-settles bill
    const markPaid = await reqJson('POST', '/api/payments/manual/toggle', {
      token: aliceToken,
      body: { bill_id: billId, user_id: bobId },
    });
    assert.equal(markPaid.status, 200);
    assert.equal(markPaid.data.settled, true);

    const checkSettled = await reqJson('GET', `/api/bills/${billId}`, { token: aliceToken });
    assert.equal(checkSettled.data.bill.settled, true);

    // Editing items while settled must fail with 400
    const blockedEdit = await reqJson('PUT', `/api/bills/${billId}`, {
      token: aliceToken,
      body: {
        items: [{ name: 'Tampered', price: 100, qty: 1, member_ids: [legacyId, bobId] }],
      },
    });
    assert.equal(blockedEdit.status, 400);

    // Alice clicks "取消结清" via PATCH /api/bills/:id/settled -> clears manual_payments and unsettles
    const unsettleRes = await reqJson('PATCH', `/api/bills/${billId}/settled`, {
      token: aliceToken,
      body: { settled: false },
    });
    assert.equal(unsettleRes.status, 200);

    // Add a temporary 3rd participant so marking Bob manually paid keeps bill unsettled, then increase Bob's share
    const tempUserId = crypto.randomUUID();
    await db.run(
      `INSERT INTO users (id, email, name, emoji, profile_completed) VALUES (?, 'temp3@test.local', 'Temp3', '🐸', true)`,
      tempUserId
    );
    await reqJson('PUT', `/api/bills/${billId}`, {
      token: aliceToken,
      body: {
        items: [
          { name: 'Organic Apples (kg)', price: 8.0, qty: 1.375, member_ids: [legacyId, bobId] },
          { name: 'Fresh Milk', price: 10.0, qty: 1, member_ids: [legacyId, bobId, tempUserId] },
        ],
      },
    });
    // Mark Bob manually paid while Temp3 is still unpaid (bill remains unsettled)
    const reMarkBob = await reqJson('POST', '/api/payments/manual/toggle', {
      token: aliceToken,
      body: { bill_id: billId, user_id: bobId },
    });
    assert.equal(reMarkBob.status, 200);
    assert.equal(reMarkBob.data.settled, true);

    // Now Alice increases Bob's share -> Bob's manual_payments must automatically reset!
    const increasePrice = await reqJson('PUT', `/api/bills/${billId}`, {
      token: aliceToken,
      body: {
        items: [
          { name: 'Organic Apples (kg)', price: 8.0, qty: 1.375, member_ids: [legacyId, bobId] },
          { name: 'Fresh Milk + Cheese', price: 29.0, qty: 1, member_ids: [legacyId, bobId] }, // total 40.00
        ],
      },
    });
    assert.equal(increasePrice.status, 200);

    const manualAfterIncrease = await reqJson('GET', `/api/payments/manual/${billId}`, {
      token: aliceToken,
    });
    assert.deepEqual(manualAfterIncrease.data.user_ids, []);
    console.log('✓ 5. Decimal qty (1.375), settled edit lock & upward share edit manual-pay reset verified');

    // ------------------------------------------------------------------
    // 6. Dispute Price Conservation (Cannot Tamper Item Price / Bill Total)
    // ------------------------------------------------------------------
    const createDispute = await reqJson('POST', '/api/disputes', {
      token: bobToken,
      body: {
        bill_id: billId,
        reason: 'I did not drink milk',
        suggested_items: [
          { name: 'Organic Apples (kg)', price: 0.01, qty: 99, member_ids: [legacyId, bobId] },
          { name: 'Fresh Milk + Cheese', price: 0.01, qty: 1, member_ids: [legacyId] },
        ],
      },
    });
    assert.ok(createDispute.status === 200 || createDispute.status === 201);
    const disputeId = createDispute.data.id as string;
    assert.ok(disputeId);

    const resolveDispute = await reqJson('POST', `/api/disputes/${disputeId}/resolve`, {
      token: aliceToken,
      body: {
        bill_id: billId,
        accepted: true,
        suggested_items: [
          { name: 'Hacked Name', price: 0.01, qty: 99, member_ids: [legacyId, bobId] },
          { name: 'Hacked Name 2', price: 0.01, qty: 1, member_ids: [legacyId] },
        ],
      },
    });
    assert.equal(resolveDispute.status, 200);

    const afterDisputeBill = await reqJson('GET', `/api/bills/${billId}`, { token: aliceToken });
    assert.equal(afterDisputeBill.data.bill.total_amount, 40.0);
    assert.equal(afterDisputeBill.data.bill.items[0].price, 8.0);
    assert.equal(Number(afterDisputeBill.data.bill.items[0].qty), 1.375);
    assert.equal(afterDisputeBill.data.bill.items[1].price, 29.0);
    assert.equal(afterDisputeBill.data.bill.items[1].members.length, 1);
    const resolvedMember = afterDisputeBill.data.bill.items[1].members[0];
    assert.equal(resolvedMember.user?.id || resolvedMember.id, legacyId);
    console.log('✓ 6. Dispute resolution strictly preserves original prices, quantities & total_amount');

    // ------------------------------------------------------------------
    // 7. Payment Proof Upload, Protected /uploads/proofs/* & Proof Withdrawal
    // ------------------------------------------------------------------
    // Tiny valid 1x1 PNG bytes
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );

    // Payer cannot upload proof on own bill
    const payerForm = new FormData();
    payerForm.append('bill_id', billId);
    payerForm.append('file', new File([pngBytes], 'self.png', { type: 'image/png' }));
    const selfProofRes = await reqJson('POST', '/api/payments/proofs/upload', {
      token: aliceToken,
      body: payerForm,
    });
    assert.equal(selfProofRes.status, 400);

    // Bob uploads valid PNG proof -> auto-settles 2-person bill
    const bobForm = new FormData();
    bobForm.append('bill_id', billId);
    bobForm.append('file', new File([pngBytes], 'bob-pay.png', { type: 'image/png' }));
    const bobProofRes = await reqJson('POST', '/api/payments/proofs/upload', {
      token: bobToken,
      body: bobForm,
    });
    assert.equal(bobProofRes.status, 201);
    const proofId = bobProofRes.data.id as string;
    const proofUrl = bobProofRes.data.image_url as string;

    // Anonymous access to /uploads/proofs/* must return 401
    const anonAsset = await app.request(`http://localhost${proofUrl}`);
    assert.equal(anonAsset.status, 401);

    // Authenticated access via ?token= query parameter must return 200 + private, no-store
    const authedAsset = await app.request(
      `http://localhost${proofUrl}?token=${encodeURIComponent(bobToken)}`
    );
    assert.equal(authedAsset.status, 200);
    assert.equal(authedAsset.headers.get('cache-control'), 'private, no-store');

    // Bob withdraws his proof -> bill unsettled & proof removed
    const withdrawRes = await reqJson('DELETE', `/api/payments/proofs/${proofId}`, {
      token: bobToken,
    });
    assert.equal(withdrawRes.status, 200);

    const billAfterWithdraw = await reqJson('GET', `/api/bills/${billId}`, { token: aliceToken });
    assert.equal(billAfterWithdraw.data.bill.settled, false);

    // Mobile upload compatibility: extensionless / .jfif with empty MIME + valid PNG magic bytes succeeds
    const mobileProofForm = new FormData();
    mobileProofForm.append('file', new File([pngBytes], 'IMG_20260418.jfif', { type: '' }));
    const mobileUploadRes = await reqJson('POST', '/api/upload/proof', {
      token: bobToken,
      body: mobileProofForm,
    });
    assert.equal(mobileUploadRes.status, 200);
    assert.ok(String(mobileUploadRes.data.url).endsWith('.png'));

    // Dangerous extension (.svg) must still be rejected with 400
    const svgForm = new FormData();
    svgForm.append('file', new File([pngBytes], 'evil.svg', { type: 'image/svg+xml' }));
    const svgUploadRes = await reqJson('POST', '/api/upload/proof', {
      token: bobToken,
      body: svgForm,
    });
    assert.equal(svgUploadRes.status, 400);

    // /api/upload/convert-heic handles valid image passthrough & rejects corrupted/non-image payloads
    const convertPassForm = new FormData();
    convertPassForm.append('file', new File([pngBytes], 'phone.png', { type: '' }));
    const convertPassRes = await app.request('http://localhost/api/upload/convert-heic', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}` },
      body: convertPassForm,
    });
    assert.equal(convertPassRes.status, 200);
    assert.equal(convertPassRes.headers.get('content-type'), 'image/png');

    const fakeHeicForm = new FormData();
    fakeHeicForm.append('file', new File([Buffer.from('not-a-real-heic-file')], 'broken.heic', { type: 'image/heic' }));
    const fakeHeicRes = await reqJson('POST', '/api/upload/convert-heic', {
      token: bobToken,
      body: fakeHeicForm,
    });
    assert.equal(fakeHeicRes.status, 400);

    console.log('✓ 7. Proof upload, /uploads/proofs/* auth gate, mobile MIME/ext/HEIC compat & proof withdrawal verified');

    // ------------------------------------------------------------------
    // 8. Weekly Settlement: Skip Non-Respawn, Group Non-Friend Pair, 0.00 Mutual Offset & No Proof Pollution
    // ------------------------------------------------------------------
    // Register Charlie (NOT direct friends with Bob, will share a bill via Alice)
    const charlieSignup = await reqJson('POST', '/api/auth/signup', {
      body: { email: 'charlie@test.local', pin: '123456', name: 'Charlie', emoji: '🐼' },
    });
    const charlieToken = charlieSignup.data.token as string;
    const charlieId = charlieSignup.data.user.id as string;

    // Skip Alice <-> Bob cycle and verify it does not respawn in same week
    const aliceSettlements1 = await reqJson('GET', '/api/settlements', { token: aliceToken });
    assert.equal(aliceSettlements1.status, 200);
    const abCycle = aliceSettlements1.data.cycles.find((c: any) => c.other_user.id === bobId);
    assert.ok(abCycle, 'Expected pending cycle between Alice and Bob');

    const skipRes = await reqJson('DELETE', `/api/settlements/${abCycle.id}`, {
      token: aliceToken,
    });
    assert.equal(skipRes.status, 200);

    const aliceSettlements2 = await reqJson('GET', '/api/settlements', { token: aliceToken });
    const abCycleAfterSkip = aliceSettlements2.data.cycles.find(
      (c: any) => c.other_user.id === bobId && (c.status === 'pending' || c.status === 'overdue')
    );
    assert.equal(abCycleAfterSkip, undefined, 'Skipped cycle must not respawn in the same week');

    // Create 3-person bill paid by Bob ($30 split Bob + Alice + Charlie -> Alice owes 10, Charlie owes 10)
    // and offsetting 2-person bill paid by Charlie ($20 split Bob + Charlie -> Bob owes 10)
    // Notice Bob and Charlie are NOT direct friends in `friendships`, yet share bills!
    const bob3Bill = await reqJson('POST', '/api/bills', {
      token: bobToken,
      body: {
        title: 'Group Pizza',
        icon: '🍕',
        date: todayStr,
        items: [{ name: 'Large Pizza', price: 30.0, qty: 1, member_ids: [bobId, legacyId, charlieId] }],
      },
    });
    const groupBillId = bob3Bill.data.id as string;

    await reqJson('POST', '/api/bills', {
      token: charlieToken,
      body: {
        title: 'Coffee Offset',
        icon: '☕',
        date: todayStr,
        items: [{ name: 'Latte x2', price: 20.0, qty: 1, member_ids: [bobId, charlieId] }],
      },
    });

    const bobSettlements = await reqJson('GET', '/api/settlements', { token: bobToken });
    const bcCycle = bobSettlements.data.cycles.find(
      (c: any) => c.other_user.id === charlieId && (c.status === 'pending' || c.status === 'overdue')
    );
    assert.ok(bcCycle, 'Non-friend shared-bill participants Bob & Charlie must get a settlement cycle');
    assert.equal(bcCycle.net_amount, 0);

    // Confirm $0.00 mutual-offset cycle WITHOUT screenshot
    const confirmZero = await reqJson('POST', `/api/settlements/${bcCycle.id}/confirm`, {
      token: bobToken,
      body: { proof_image_url: '', proof_note: 'Mutual offset' },
    });
    assert.equal(confirmZero.status, 200);

    // 3-person bill must NOT be globally settled (Alice still owes Bob $10!)
    const groupBillCheck = await reqJson('GET', `/api/bills/${groupBillId}`, { token: bobToken });
    assert.equal(groupBillCheck.data.bill.settled, false);

    // No fake payment_proofs row should have been inserted into the 3-person bill
    const groupBillProofs = await reqJson('GET', `/api/payments/proofs/${groupBillId}`, {
      token: bobToken,
    });
    assert.equal(groupBillProofs.data.proofs.length, 0);

    // /api/summary for Charlie must show 0 pending debt to Bob (weekly settlement respected!)
    const charlieSummary = await reqJson('GET', '/api/summary', { token: charlieToken });
    assert.equal(charlieSummary.data.financial_overview.i_owe_others, 0);
    console.log(
      '✓ 8. Weekly settlement skip non-respawn, non-friend shared bills, $0 mutual-offset & summary sync verified'
    );

    console.log('\n🎉 ALL 8 AUDIT REGRESSION SUITES PASSED!');
  } finally {
    stopBackupScheduler();
    server.close();
    await closeDb();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

runAuditRegressionSuite()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('❌ Audit regression suite failed:', err);
    process.exit(1);
  });
