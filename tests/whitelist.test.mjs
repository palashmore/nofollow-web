import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { WhitelistService } from '../src/services/whitelist-service.mjs';
import { AutomationController } from '../src/automation/automation-controller.mjs';
import { PendingRequestCancellationEngine } from '../src/automation/pending-request-cancellation.mjs';
import { CheckpointService } from '../src/services/checkpoint-service.mjs';
import { PendingRequestStateService } from '../src/services/pending-request-state.mjs';
import { Logger } from '../src/services/logger-service.mjs';
import { AccountService } from '../src/services/account-service.mjs';
import { ProfileMetadataService } from '../src/services/profile-metadata-service.mjs';
import { setup, fake, untilIdle } from './fixtures/engine-helpers.mjs';

test('WhitelistService: basic add, remove, has, toggle, addMany, clear', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-wl-'));
  const file = path.join(dir, 'whitelist.json');
  const wl = new WhitelistService(file);

  assert.equal(wl.has('alice'), false);
  wl.add('@Alice');
  assert.equal(wl.has('alice'), true);
  assert.equal(wl.has('@alice'), true);
  assert.deepEqual(wl.list(), ['alice']);

  // Duplicate add should be no-op
  wl.add('alice');
  assert.equal(wl.list().length, 1);

  // Toggle off
  wl.toggle('alice');
  assert.equal(wl.has('alice'), false);

  // Toggle on
  wl.toggle('alice');
  assert.equal(wl.has('alice'), true);

  // addMany
  wl.addMany(['@bob', 'charlie', 'alice', '  ']);
  assert.deepEqual(wl.list().sort(), ['alice', 'bob', 'charlie']);

  // removeMany
  wl.removeMany(['bob', 'alice']);
  assert.equal(wl.has('bob'), false);
  assert.equal(wl.has('alice'), false);
  assert.deepEqual(wl.list(), ['charlie']);

  // Add back for reload test
  wl.add('alice');

  // Persistence reload
  const wl2 = new WhitelistService(file);
  assert.deepEqual(wl2.list().sort(), ['alice', 'charlie']);

  // Clear
  wl2.clear();
  assert.deepEqual(wl2.list(), []);
  assert.equal(wl2.has('alice'), false);

  // Verify file on disk after clear
  const wl3 = new WhitelistService(file);
  assert.deepEqual(wl3.list(), []);
});

test('AccountService: whitelisted flag and status=WHITELISTED filtering', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-acc-wl-'));
  const wl = new WhitelistService(path.join(dir, 'wl.json'));
  wl.add('vip_friend');

  const importFile = path.join(dir, 'import.json');
  fs.writeFileSync(importFile, JSON.stringify({
    lists: {
      followers: ['vip_friend', 'other_user'],
      following: ['vip_friend', 'stranger'],
      pending: []
    }
  }));

  const checkpoints = {
    unfollow: new CheckpointService(path.join(dir, 'unf.json')),
    cancel: new PendingRequestStateService(path.join(dir, 'can.json'))
  };

  const { AccountService } = await import('../src/services/account-service.mjs');
  const accounts = new AccountService(importFile, checkpoints, wl);
  const qAll = accounts.query({ list: 'following' });
  const vip = qAll.rows.find(r => r.username === 'vip_friend');
  const stranger = qAll.rows.find(r => r.username === 'stranger');
  assert.equal(vip.whitelisted, true);
  assert.equal(stranger.whitelisted, false);

  const qFiltered = accounts.query({ list: 'following', status: 'WHITELISTED' });
  assert.equal(qFiltered.rows.length, 1);
  assert.equal(qFiltered.rows[0].username, 'vip_friend');
});

test('AutomationController: whitelisted accounts are excluded from eligible() and skipped in unfollow', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-wl-ctrl-'));
  const wl = new WhitelistService(path.join(dir, 'wl.json'));
  wl.add('vip_friend');

  const cp = new CheckpointService(path.join(dir, 's.json'));
  const ig = fake({
    vip_friend: 'FOLLOWING',
    regular: 'FOLLOWING',
    late_add: 'FOLLOWING'
  });
  const origInspect = ig.inspect.bind(ig);
  ig.inspect = async u => {
    if (u === 'late_add') wl.add('late_add');
    return origInspect(u);
  };
  const cfg = { executionProfile: 'custom', actionIntervalSec: 0, navigationTimeoutSec: 30, elementTimeoutSec: 10, maxAttempts: 2, maxPerRun: 1000, errorThreshold: 3 };
  
  const engine = new AutomationController({
    ig,
    checkpoint: cp,
    logger: new Logger(dir),
    getSettings: () => cfg,
    job: 'unfollow',
    whitelist: wl
  });

  // eligible() must exclude vip_friend
  const el = engine.eligible(['vip_friend', 'regular', 'late_add']);
  assert.deepEqual(el, ['regular', 'late_add']);

  // Calling start on exclusively whitelisted accounts throws "Nothing to do"
  await assert.rejects(
    () => engine.start(['vip_friend']),
    /Nothing to do/
  );

  // Runtime shield: late_add gets whitelisted during inspection, decide() must shield and record SKIPPED
  await engine.start(['late_add', 'regular']);
  await untilIdle(engine);

  assert.equal(ig.calls.unfollow, 1); // only regular was unfollowed
  assert.equal(cp.statusOf('regular'), 'UNFOLLOWED');
  assert.equal(cp.statusOf('late_add'), 'SKIPPED');
});

test('PendingRequestCancellationEngine: whitelisted accounts are excluded from eligible()', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-wl-cancel-'));
  const wl = new WhitelistService(path.join(dir, 'wl.json'));
  wl.add('vip_private');

  const cp = new PendingRequestStateService(path.join(dir, 's.json'));
  const ig = fake({ vip_private: 'REQUESTED', regular: 'REQUESTED' });
  const cfg = { executionProfile: 'custom', actionIntervalSec: 0, navigationTimeoutSec: 30, elementTimeoutSec: 10, maxAttempts: 2, maxPerRun: 1000, errorThreshold: 3 };

  const engine = new PendingRequestCancellationEngine({
    ig,
    checkpoint: cp,
    logger: new Logger(dir),
    getSettings: () => cfg,
    accountService: { sets: { pendingRequests: ['regular', 'vip_private'] } },
    whitelist: wl
  });

  const el = engine.eligible(['vip_private', 'regular']);
  assert.deepEqual(el, ['regular']);
});

test('Hourly action limit and cooldown tracking in AutomationController snapshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-hourly-'));
  const cp = new CheckpointService(path.join(dir, 's.json'));
  const ig = fake({ a: 'FOLLOWING' }, { unfollowResult: 'NOT_FOLLOWING' });
  const cfg = { executionProfile: 'custom', actionIntervalSec: 0, navigationTimeoutSec: 30, elementTimeoutSec: 10, maxAttempts: 2, maxPerRun: 1000, errorThreshold: 3, hourlyLimit: 50, cooldownMinutes: 15 };

  const engine = new AutomationController({
    ig,
    checkpoint: cp,
    logger: new Logger(dir),
    getSettings: () => cfg,
    job: 'unfollow'
  });

  const snap1 = engine.snapshot();
  assert.equal(snap1.hourlyActions, 0);
  assert.equal(snap1.hourlyLimit, 50);
  assert.equal(snap1.cooldownMinutes, 15);

  await engine.start(['a']);
  await untilIdle(engine);

  const snap2 = engine.snapshot();
  assert.equal(snap2.hourlyActions, 1);
  assert.equal(engine.actionTimestamps.length, 1);
});

test('Daily action limit: counted from persisted history across jobs, engine waits instead of acting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-daily-'));
  const cp = new CheckpointService(path.join(dir, 's.json'));
  const other = new CheckpointService(path.join(dir, 'other.json'));
  for (let i = 0; i < 6; i++) other.set(`old${i}`, { status: 'CANCELLED', lastAttemptAt: new Date().toISOString() });
  for (let i = 0; i < 4; i++) cp.set(`done${i}`, { status: 'UNFOLLOWED', lastAttemptAt: new Date().toISOString() });
  cp.set('stale', { status: 'UNFOLLOWED', lastAttemptAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString() });
  assert.equal(cp.actionsSince(Date.now() - 24 * 3600 * 1000), 4, 'an action from 25 h ago is outside the window');

  const ig = fake({ a: 'FOLLOWING' }, { unfollowResult: 'NOT_FOLLOWING' });
  const cfg = { executionProfile: 'custom', actionIntervalSec: 0, navigationTimeoutSec: 30, elementTimeoutSec: 10, maxAttempts: 2, maxPerRun: 1000, errorThreshold: 3, dailyLimit: 10 };
  const engine = new AutomationController({ ig, checkpoint: cp, logger: new Logger(dir), getSettings: () => cfg, job: 'unfollow',
    actionsSince: t => cp.actionsSince(t) + other.actionsSince(t) });
  assert.equal(engine.snapshot().dailyActions, 10);

  await engine.start(['a']);
  await new Promise(r => setTimeout(r, 700));
  assert.equal(engine.status, 'RUNNING');
  assert.equal(ig.calls.inspect.length, 0, 'no profile is opened while the daily limit is reached');
  assert.match(engine.snapshot().operation, /Daily action limit/);

  cfg.dailyLimit = 11;   // room again: the waiting engine continues on its own
  await untilIdle(engine);
  assert.equal(cp.statusOf('a'), 'UNFOLLOWED');
});

test('AccountService: re-importing data preserves Whitelist and Profile Metadata without resetting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-reimport-'));
  const importFile = path.join(dir, 'import.json');
  const wl = new WhitelistService(path.join(dir, 'wl.json'));
  const meta = new ProfileMetadataService(path.join(dir, 'meta.json'));
  const cp = { unfollow: new CheckpointService(path.join(dir, 'unfollow.json')), cancel: new CheckpointService(path.join(dir, 'cancel.json')) };

  // Set up initial whitelist and profile metadata
  wl.add('best_friend');
  wl.add('favorite_creator');
  meta.set('favorite_creator', { followersCount: 150000, isVerified: true });
  meta.set('other_creator', { followersCount: 45000, isVerified: false });

  const svc = new AccountService(importFile, cp, wl, meta);

  // First import
  svc.addFile('following.json', JSON.stringify({ relationships_following: [{ string_list_data: [{ value: 'best_friend' }, { value: 'favorite_creator' }] }] }));
  svc.addFile('followers_1.json', JSON.stringify([{ string_list_data: [{ value: 'best_friend' }] }]));
  const sum1 = svc.commit();

  assert.equal(wl.has('best_friend'), true);
  assert.equal(wl.has('favorite_creator'), true);
  assert.equal(meta.get('favorite_creator').followersCount, 150000);
  assert.equal(meta.get('favorite_creator').isVerified, true);
  assert.equal(sum1.whitelistCount, 2);
  assert.equal(sum1.scannedProfilesCount, 2);

  // Second import (updated export weeks later for the same user with additional followers)
  svc.addFile('following.json', JSON.stringify({ relationships_following: [{ string_list_data: [{ value: 'best_friend' }, { value: 'favorite_creator' }, { value: 'new_follow' }] }] }));
  svc.addFile('followers_1.json', JSON.stringify([{ string_list_data: [{ value: 'best_friend' }, { value: 'new_follow' }] }]));
  const sum2 = svc.commit();

  // Verify Whitelist is still 100% intact
  assert.equal(wl.has('best_friend'), true);
  assert.equal(wl.has('favorite_creator'), true);
  assert.equal(sum2.whitelistCount, 2);

  // Verify Scanner details are still 100% intact
  assert.equal(meta.get('favorite_creator').followersCount, 150000);
  assert.equal(meta.get('favorite_creator').isVerified, true);
  assert.equal(meta.get('other_creator').followersCount, 45000);
  assert.equal(sum2.scannedProfilesCount, 2);

  // Verify query reflects both whitelist and metadata on the new model
  const res = svc.query({ list: 'following' });
  const fav = res.rows.find(r => r.username === 'favorite_creator');
  assert.equal(fav.whitelisted, true);
  assert.equal(fav.followersCount, 150000);
  assert.equal(fav.isVerified, true);
});

