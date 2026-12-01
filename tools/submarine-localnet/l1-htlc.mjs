// Minotari LocalNet qualification of the L1 functionality the sha256-stock-htlc profile needs, with stock wallets:
//   1. claim: wallet A funds a SHA-256 HTLC to wallet B; B verifies it on chain and claims it with the preimage;
//   2. refund: A funds another; nobody claims; blocks are mined to the HTLC's refund height; A's wallet is RESTARTED
//      (the swap is resumed from its database), and A refunds; a premature refund is refused first.
// Every outcome is read back from the base node (payment references, spent heights), not only the wallets.
//
//   L1_WORK=<minotari-localnet WORK> node l1-htlc.mjs
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { createCompanion, loadServices, requireLoopback } from '../l1-companion/companion.mjs';

const require = createRequire(import.meta.url);
const { fundL1Htlc, claimL1Htlc, refundL1Htlc } = require('../../packages/protocol-client/dist/index.js');
const grpc = createRequire(new URL('../l1-companion/package.json', import.meta.url))('@grpc/grpc-js');
const run = promisify(execFile);
const HERE = path.dirname(new URL(import.meta.url).pathname);
const WORK = process.env.L1_WORK;
const log = (...m) => console.log(new Date().toISOString().slice(11, 19), ...m);
const sha256 = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
const sh = (...a) => run(path.join(HERE, 'minotari-localnet.sh'), a, { env: { ...process.env, WORK } });
const mine = (n) => sh('mine', String(n), 'A');

async function address(grpcAddr) {
  const { Wallet } = loadServices();
  const w = new Wallet(requireLoopback(grpcAddr), grpc.credentials.createInsecure());
  return new Promise((res, rej) => w.GetCompleteAddress({}, { deadline: Date.now() + 30_000 }, (e, r) => (w.close(), e ? rej(e) : res(r))));
}
async function waitFor(what, f, tries = 60) {
  for (let i = 0; i < tries; i++) {
    const v = await f();
    if (v) return v;
    await mine(1);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`timed out waiting for ${what}`);
}
const expect = (cond, msg) => {
  if (!cond) throw new Error(`FAILED: ${msg}`);
  log(`✓ ${msg}`);
};

let A = createCompanion({ walletAddress: '127.0.0.1:18143' });
const B = createCompanion({ walletAddress: '127.0.0.1:18153' });
const bAddr = await address('127.0.0.1:18153');
const bSpendKey = Buffer.from(bAddr.one_sided_address).subarray(34, 66).toString('hex');

// ---- 1. fund → verify → claim --------------------------------------------------------------------------------------
log('== HTLC claim');
let tip = await A.tipHeight();
const f1 = await fundL1Htlc(A, { address: bAddr.one_sided_address_base58, amountMicroRaw: '2000000', feePerGramRaw: '5' });
log(`A funded output ${f1.outputHashHex.slice(0, 16)}… (tx ${f1.transactionId}) at tip ${tip}`);
const o1 = await waitFor('the HTLC to be mined', async () => {
  const o = await B.observeOutput(f1.outputHashHex, { role: 'CLAIMANT' });
  return o.kind === 'OUTPUT' && o.confirmations >= 3 ? o : null;
});
expect(o1.hashLockHex === sha256(f1.preImageHex), 'the HTLC on chain locks on SHA-256 of the preimage the wallet returned');
expect(o1.claimPubKeyHex === bSpendKey, "the HTLC's claim branch pays B's address spend key");
expect(o1.scriptRefundHeight >= tip + 720 && o1.scriptRefundHeight <= o1.minedHeight + 719, `refund height ${o1.scriptRefundHeight} = funding tip + 720, within the window a stock wallet sets`);
log(`  stock wallet: minimum value promise on the HTLC output = ${o1.minimumValuePromiseMicro} (the amount is not provable from chain)`);
const c1 = await claimL1Htlc(B, { outputHashHex: f1.outputHashHex, preImageHex: f1.preImageHex, feePerGramRaw: '5' });
log(`B claimed (tx ${c1.transactionId})`);
const s1 = await waitFor('the claim to be mined', async () => {
  const o = await A.observeOutput(f1.outputHashHex, { role: 'FUNDER', ownSpendTxId: undefined });
  return o.kind === 'SPENT' && o.confirmations >= 3 ? o : null;
});
expect(s1.by === 'CLAIM', `the base node reports the HTLC spent (${s1.confirmations} confirmations), and not by A's refund`);

// ---- 2. fund → nobody claims → early refund refused → restart A → refund at the refund height --------------------------
log('== HTLC refund, with a wallet restart');
const f2 = await fundL1Htlc(A, { address: bAddr.one_sided_address_base58, amountMicroRaw: '1500000', feePerGramRaw: '5' });
const o2 = await waitFor('the second HTLC to be mined', async () => {
  const o = await A.observeOutput(f2.outputHashHex, { role: 'FUNDER', ownFundingTxId: f2.transactionId });
  return o.kind === 'OUTPUT' && o.confirmations >= 1 ? o : null;
});
let early;
try {
  early = await refundL1Htlc(A, { outputHashHex: f2.outputHashHex, feePerGramRaw: '5' });
} catch (e) {
  early = { refused: String(e.message ?? e).split('\n')[0] };
}
expect(early.refused !== undefined || early.isSuccess === false, `a refund before height ${o2.scriptRefundHeight} is refused (${JSON.stringify(early).slice(0, 160)})`);

log('restarting wallet A (its HTLC is recovered from the wallet database)');
A.close();
await sh('restart-wallet', 'A');
log('also restarting the base node');
await sh('restart-node');
await new Promise((r) => setTimeout(r, 5000));
A = createCompanion({ walletAddress: '127.0.0.1:18143' });

tip = await A.tipHeight();
const toMine = o2.scriptRefundHeight - tip + 1;
log(`mining ${toMine} blocks to the refund height ${o2.scriptRefundHeight}`);
for (let left = toMine; left > 0; left -= 100) await mine(Math.min(100, left));
await new Promise((r) => setTimeout(r, 5000));
const r2 = await refundL1Htlc(A, { outputHashHex: f2.outputHashHex, feePerGramRaw: '5' });
log(`A refunded (tx ${r2.transactionId}) at tip ${await A.tipHeight()}`);
const s2 = await waitFor('the refund to be mined', async () => {
  const o = await A.observeOutput(f2.outputHashHex, { role: 'FUNDER', ownSpendTxId: r2.transactionId });
  return o.kind === 'SPENT' && o.confirmations >= 3 ? o : null;
});
expect(s2.by === 'REFUND', `the base node reports the HTLC spent by A's own refund transaction (${s2.confirmations} confirmations)`);
log('balances', JSON.stringify({ A: await A.getBalance(), B: await B.getBalance() }));
A.close();
B.close();
log('OK');
