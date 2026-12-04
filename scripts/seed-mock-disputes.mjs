/**
 * Local demo data only: five realistic open / under-review disputes.
 *
 *   node --env-file=.env scripts/seed-mock-disputes.mjs
 *
 * Creates (or reuses) demo_* buyer and artist accounts, each artist's profile
 * and one tier, then five DISPUTED commission orders with their updates,
 * payments (the app's own ledger code: PAYMENT + PAYOUT rows, wallet balances)
 * and an active dispute. Everything runs in ONE transaction with parameterized
 * queries ($1..$n): it all lands, or nothing does.
 *
 * It never touches accounts it did not create: only usernames starting with
 * demo_ are looked up or inserted. Re-running is safe: a scenario whose order
 * still has an active dispute is skipped; one an admin has since resolved is
 * seeded again as a fresh dispute, so the demo can be replayed.
 *
 * Reason codes are the ones the database and docs/openapi.json allow:
 *   artist unresponsive   -> UNRESPONSIVE_PARTY
 *   missed deadline       -> MISSED_COMPLETION_DEADLINE / MISSED_UPDATE_DEADLINE
 *   client unpaid final   -> PAYMENT_ISSUE
 *   scope conflict        -> SCOPE_CREEP
 */
import { withTransaction, closePostgres } from '../src/config/postgres.js';
import { hashPassword } from '../src/services/authService.js';
import { recordOrderPayment } from '../src/services/walletService.js';

const DEMO_PASSWORD = 'CozyCrab-Demo-2026!';
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n) => new Date(Date.now() - n * DAY);

const ACCOUNTS = [
  { key: 'maya', username: 'demo_maya_buyer', displayName: 'Maya Fernsby', role: 'CLIENT' },
  { key: 'theo', username: 'demo_theo_buyer', displayName: 'Theo Okafor', role: 'CLIENT' },
  { key: 'priya', username: 'demo_priya_buyer', displayName: 'Priya Lindqvist', role: 'CLIENT' },
  {
    key: 'juniper', username: 'demo_juniper_ink', displayName: 'Juniper Ink', role: 'ARTIST',
    bio: 'Soft watercolor creatures and cozy seaside scenes. Commissions open most months.',
    tier: { title: 'Watercolor character portrait', description: 'One character, waist-up, with a simple painted background. Includes a sketch stage and two revisions.', medium: 'Digital watercolor', priceCents: 18000, turnaround: 21, interval: 7, revisions: 2 },
  },
  {
    key: 'kestrel', username: 'demo_kestrel_studio', displayName: 'Kestrel Studio', role: 'ARTIST',
    bio: 'Bold cel-shaded illustration for streamers, games and book covers.',
    tier: { title: 'Full illustration with background', description: 'Up to two characters in a full scene, cel-shaded, print-ready at 4000px.', medium: 'Digital, cel-shaded', priceCents: 42000, turnaround: 30, interval: 7, revisions: 3 },
  },
  {
    key: 'ollie', username: 'demo_ollie_paints', displayName: 'Ollie Paints', role: 'ARTIST',
    bio: 'Gouache pet portraits and tiny emotes. Slow and careful, always sketch-first.',
    tier: { title: 'Pet portrait in gouache style', description: 'One pet, head and shoulders, painterly gouache look with a flat color background.', medium: 'Digital gouache', priceCents: 9500, turnaround: 14, interval: 5, revisions: 2 },
  },
];

/**
 * Each scenario: who, what was asked for, how far it got and was paid, and the
 * dispute. `startedDaysAgo` is when the order was placed; updates and the
 * dispute are dated relative to it so the timeline reads naturally.
 */
const SCENARIOS = [
  {
    label: 'Artist went silent after the sketch',
    client: 'maya', artist: 'juniper', startedDaysAgo: 34,
    brief: 'Waist-up portrait of my D&D character Brindle, a halfling tea merchant with a copper kettle backpack and freckles. Warm autumn palette, steam curling around her.',
    deposit: { method: 'CARD', daysAgo: 33 }, sketchApprovedDaysAgo: 27,
    updates: [
      { by: 'artist', type: 'SKETCH', daysAgo: 29, notes: 'First sketch is up! I went with a three-quarter pose so the kettle backpack reads clearly. Let me know about the expression.' },
      { by: 'client', type: 'REVISION_NOTE', daysAgo: 28, notes: 'Love it! Could she be smiling a little more, and the steam a bit curlier? Otherwise approved.' },
    ],
    nextUpdateDueDaysAgo: 20,
    dispute: {
      reason: 'UNRESPONSIVE_PARTY', openedBy: 'client', daysAgo: 6, status: 'OPEN',
      details: 'I approved the sketch almost four weeks ago and paid the deposit, but there have been no WIP updates since. I have messaged twice through the order thread with no reply. I would like either a progress update with a new date or a refund of my deposit.',
    },
  },
  {
    label: 'Missed the final delivery date',
    client: 'theo', artist: 'kestrel', startedDaysAgo: 45,
    brief: 'Stream starting-soon screen: my two characters (a fox mechanic and a robot barista) in a neon café at night. Needs space at the top for a title. 1920x1080.',
    deposit: { method: 'ACCOUNT_FUNDS', daysAgo: 44 }, sketchApprovedDaysAgo: 39,
    updates: [
      { by: 'artist', type: 'SKETCH', daysAgo: 41, notes: 'Composition sketch with the title space blocked in at the top. The café counter frames both characters.' },
      { by: 'artist', type: 'WIP_PROGRESS', daysAgo: 32, notes: 'Flats are done for both characters, starting the neon lighting pass next.' },
      { by: 'artist', type: 'WIP_PROGRESS', daysAgo: 22, notes: 'Lighting pass about 60% done. Running a little behind, sorry! Aiming to finish this week.' },
    ],
    targetCompletionDaysAgo: 15,
    dispute: {
      reason: 'MISSED_COMPLETION_DEADLINE', openedBy: 'client', daysAgo: 9, status: 'UNDER_REVIEW',
      notes: 'Contacted the artist; they estimate 5 more days. Waiting on a firm date before deciding.',
      details: 'The agreed turnaround was 30 days and we are now two weeks past it. My channel relaunch was planned around this screen. The last update said it would be finished that week, and nothing has arrived since.',
    },
  },
  {
    label: 'Buyer has not paid the final invoice',
    client: 'priya', artist: 'ollie', startedDaysAgo: 26,
    brief: 'Portrait of my senior cat Biscuit (orange tabby, one ear folded) sitting on a green velvet cushion. A memorial piece, so gentle and warm please.',
    deposit: { method: 'CARD', daysAgo: 25 }, sketchApprovedDaysAgo: 21,
    updates: [
      { by: 'artist', type: 'SKETCH', daysAgo: 23, notes: 'Sketch of Biscuit on the cushion. I kept the folded ear and the white chin patch from your photos.' },
      { by: 'artist', type: 'WIP_PROGRESS', daysAgo: 16, notes: 'Base colors are in. Working on the fur texture and the velvet sheen now.' },
    ],
    deliverableDaysAgo: 12,
    dispute: {
      reason: 'PAYMENT_ISSUE', openedBy: 'artist', daysAgo: 4, status: 'OPEN',
      details: 'The finished piece was uploaded 12 days ago and the buyer confirmed they love it in the thread, but the final payment has not been made. I sent two reminders. I would like help collecting the final payment, or guidance on what happens next.',
    },
  },
  {
    label: 'Scope kept growing after the sketch',
    client: 'maya', artist: 'kestrel', startedDaysAgo: 19,
    brief: 'Book cover for my cozy mystery novel: a lighthouse keeper and her corgi on a stormy cliff, title space at the top, back cover left plain.',
    deposit: { method: 'CARD', daysAgo: 18 },
    updates: [
      { by: 'artist', type: 'SKETCH', daysAgo: 15, notes: 'Cover sketch: keeper and corgi on the cliff edge, lighthouse beam cutting through the storm, title band at the top.' },
      { by: 'client', type: 'REVISION_NOTE', daysAgo: 13, notes: 'Could we add the village below the cliff, plus the antagonist watching from a boat? And wrap the art around the back cover too.' },
      { by: 'client', type: 'REVISION_NOTE', daysAgo: 10, notes: 'Also a second version in daylight for the audiobook, please.' },
    ],
    dispute: {
      reason: 'SCOPE_CREEP', openedBy: 'artist', daysAgo: 8, status: 'OPEN',
      details: 'The order was for a front cover with two figures. Since the sketch, the buyer has asked for a village, a third character, a wraparound back cover and a second daylight version. That is roughly three times the original work. I am happy to do it as an upgraded order but not within the original price.',
    },
  },
  {
    label: 'Updates stopped arriving on schedule',
    client: 'theo', artist: 'ollie', startedDaysAgo: 22,
    brief: 'Set of three chibi emotes of my bunny mascot Pepper: waving, sleepy, and holding a heart. Transparent backgrounds, readable at 28px.',
    deposit: { method: 'CARD', daysAgo: 21 }, sketchApprovedDaysAgo: 17,
    updates: [
      { by: 'artist', type: 'SKETCH', daysAgo: 19, notes: 'Rough sketches of all three emotes. I checked each one at 28px, and the heart pose reads best with the ears down.' },
    ],
    nextUpdateDueDaysAgo: 7,
    dispute: {
      reason: 'MISSED_UPDATE_DEADLINE', openedBy: 'client', daysAgo: 3, status: 'UNDER_REVIEW',
      notes: 'Artist replied that they were ill last week; asked for an update within 48 hours.',
      details: 'Updates were promised every 5 days, and the last one was the sketch nearly three weeks ago. A WIP update was due a week ago and I have not heard anything. I would just like to know whether the emotes are still happening.',
    },
  },
];

async function upsertAccount(tx, account, passwordHash) {
  const email = `${account.username.replace(/_/g, '.')}@crabink.test`;
  const existing = await tx.query('SELECT id, role FROM users WHERE username = $1', [account.username]);
  let id = existing.rows[0]?.id;
  let created = false;
  if (!id) {
    const inserted = await tx.query(
      `INSERT INTO users (email, username, display_name, password_hash, role)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [email, account.username, account.displayName, passwordHash, account.role],
    );
    id = inserted.rows[0].id;
    created = true;
  }

  let tierId = null;
  if (account.tier) {
    await tx.query(
      `INSERT INTO artist_profiles (user_id, bio, default_update_days)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO NOTHING`,
      [id, account.bio, account.tier.interval],
    );
    const t = account.tier;
    const tier = await tx.query('SELECT id FROM commission_tiers WHERE artist_id = $1 AND title = $2', [id, t.title]);
    tierId = tier.rows[0]?.id ?? (await tx.query(
      `INSERT INTO commission_tiers
         (artist_id, title, description, medium_summary, base_price_cents,
          estimated_turnaround_days, update_interval_days, max_revisions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [id, t.title, t.description, t.medium, t.priceCents, t.turnaround, t.interval, t.revisions],
    )).rows[0].id;
  }
  return { ...account, id, tierId, created };
}

async function seedScenario(tx, s, people) {
  const client = people[s.client];
  const artist = people[s.artist];
  const tier = artist.tier;
  const partyId = (who) => (who === 'artist' ? artist.id : client.id);

  const active = await tx.query(
    `SELECT o.id
       FROM commission_orders o
       JOIN disputes d ON d.order_id = o.id AND d.resolution_status IN ('OPEN', 'UNDER_REVIEW')
      WHERE o.client_id = $1 AND o.artist_id = $2 AND o.brief_summary = $3`,
    [client.id, artist.id, s.brief],
  );
  if (active.rows.length > 0) return { skipped: true, orderId: active.rows[0].id };

  const createdAt = daysAgo(s.startedDaysAgo);
  const deposit = Math.floor(tier.priceCents / 2); // same split as the API
  const final = tier.priceCents - deposit;
  const sketchApproved = s.sketchApprovedDaysAgo != null;
  const target = s.targetCompletionDaysAgo != null
    ? daysAgo(s.targetCompletionDaysAgo)
    : new Date(createdAt.getTime() + tier.turnaround * DAY);

  const order = await tx.query(
    `INSERT INTO commission_orders (
       client_id, artist_id, tier_id, brief_summary,
       agreed_price_cents, deposit_amount_cents, final_amount_cents,
       estimated_turnaround_days, update_interval_days, max_revisions_allowed,
       status, deposit_paid, deposit_paid_at, sketch_approved, sketch_approved_at,
       revisions_used, next_update_due_at, target_completion_at, created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
             'DISPUTED', TRUE, $11, $12, $13, $14, $15, $16, $17, $18)
     RETURNING id`,
    [
      client.id, artist.id, artist.tierId, s.brief,
      tier.priceCents, deposit, final,
      tier.turnaround, tier.interval, tier.revisions,
      daysAgo(s.deposit.daysAgo), sketchApproved, sketchApproved ? daysAgo(s.sketchApprovedDaysAgo) : null,
      s.updates.filter((u) => u.type === 'REVISION_NOTE').length > 0 ? 1 : 0,
      s.nextUpdateDueDaysAgo != null ? daysAgo(s.nextUpdateDueDaysAgo) : null,
      target, createdAt, daysAgo(s.dispute.daysAgo),
    ],
  );
  const orderId = order.rows[0].id;

  // Paying from account funds needs funds: the buyer tops up by card first.
  if (s.deposit.method === 'ACCOUNT_FUNDS') {
    const topUp = Math.min(100000, Math.ceil(deposit / 1000) * 1000);
    await tx.query('INSERT INTO user_wallets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [client.id]);
    await tx.query('UPDATE user_wallets SET balance_cents = balance_cents + $2 WHERE user_id = $1', [client.id, topUp]);
    await tx.query(
      `INSERT INTO wallet_transactions (user_id, kind, method, amount_cents, payment_reference, created_at)
       VALUES ($1, 'TOP_UP', 'CARD', $2, $3, $4)`,
      [client.id, topUp, `demo_topup_${orderId.slice(0, 8)}`, daysAgo(s.deposit.daysAgo + 1)],
    );
  }
  await recordOrderPayment(tx, {
    orderId,
    clientId: client.id,
    artistId: artist.id,
    stage: 'DEPOSIT',
    amountCents: deposit,
    source: s.deposit.method,
    paymentReference: `demo_deposit_${orderId.slice(0, 8)}`,
  });
  await tx.query(
    `UPDATE wallet_transactions SET created_at = $2 WHERE order_id = $1 AND stage = 'DEPOSIT'`,
    [orderId, daysAgo(s.deposit.daysAgo)],
  );

  for (const u of s.updates) {
    await tx.query(
      `INSERT INTO order_updates (order_id, author_id, update_type, notes, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [orderId, partyId(u.by), u.type, u.notes, daysAgo(u.daysAgo)],
    );
  }

  if (s.deliverableDaysAgo != null) {
    await tx.query(
      `INSERT INTO order_deliverables
         (order_id, uploaded_by_artist_id, watermark_preview_url, final_asset_key, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5)`,
      [
        orderId, artist.id,
        'https://placehold.co/800x800/png?text=CrabInk+preview',
        `demo/${orderId}/final.png`,
        daysAgo(s.deliverableDaysAgo),
      ],
    );
  }

  const d = s.dispute;
  await tx.query(
    `INSERT INTO disputes (order_id, opened_by_user_id, reason_code, details, resolution_status, resolution_notes, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
    [orderId, partyId(d.openedBy), d.reason, d.details, d.status, d.notes ?? null, daysAgo(d.daysAgo)],
  );
  return { skipped: false, orderId };
}

async function main() {
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const results = await withTransaction(async (tx) => {
    const people = {};
    for (const account of ACCOUNTS) people[account.key] = await upsertAccount(tx, account, passwordHash);
    const seeded = [];
    for (const s of SCENARIOS) seeded.push({ s, ...(await seedScenario(tx, s, people)) });
    return { people, seeded };
  });

  console.log('\nDemo accounts (new ones use the password below; existing ones keep theirs):');
  for (const p of Object.values(results.people)) {
    console.log(`  ${p.created ? 'created ' : 'existing'}  ${p.role.padEnd(6)}  ${p.username}`);
  }
  console.log(`  password: ${DEMO_PASSWORD}\n`);
  console.log('Disputes:');
  for (const r of results.seeded) {
    const tag = r.skipped ? 'already active, skipped' : `${r.s.dispute.status}`;
    console.log(`  ${r.s.dispute.reason.padEnd(27)} ${tag.padEnd(24)} ${r.s.label}  (order ${r.orderId})`);
  }
  console.log('');
}

main()
  .catch((err) => {
    console.error('Seeding failed; nothing was written.');
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => closePostgres());
