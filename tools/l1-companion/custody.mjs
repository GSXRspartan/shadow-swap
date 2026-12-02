// Passphrase-sealed custody for the secret the L1 wallet generates when it funds an HTLC.
//
// The plaintext never touches disk: `store` seals it (AES-256-GCM, PBKDF2-SHA256 600k, bound by
// authenticated data to network + account + swap + hash lock) and writes only the sealed JSON;
// `load` opens and re-verifies it against the hash lock. The same file is what the browser
// imports, with the same passphrase, to claim the L2 escrow — so the secret's only durable copy
// is encrypted, and survives a browser or wallet restart.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pc } from './companion.mjs';

export function defaultCustodyDir() {
  return process.env.SHADOWSWAP_CUSTODY_DIR ?? path.join(os.homedir(), '.shadowswap', 'sealed');
}

export function sealedPath(dir, swapId) {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(swapId)) throw new Error('swapId is not a safe file name');
  return path.join(dir, `${swapId}.sealed.json`);
}

export function fileCustody({ dir = defaultCustodyDir(), passphrase, network, account }) {
  if (typeof passphrase !== 'string' || passphrase.length < 12) {
    throw new Error('Set SHADOWSWAP_SECRET_PASSPHRASE (at least 12 characters): the secret is only ever stored sealed under it.');
  }
  return {
    async store(swapId, hashLockHex, preimageHex) {
      const sealed = await pc.sealSecret({ preimageHex, hashLockHex, binding: { network, swapId, account }, passphrase });
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = sealedPath(dir, swapId);
      if (fs.existsSync(file)) throw new Error(`${file} already exists; refusing to overwrite a sealed secret.`);
      fs.writeFileSync(file, JSON.stringify(sealed, null, 2), { mode: 0o600, flag: 'wx' });
    },
    async load(swapId, hashLockHex) {
      const file = sealedPath(dir, swapId);
      if (!fs.existsSync(file)) return undefined;
      const sealed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return pc.openSealedSecret(sealed, passphrase, { network, swapId, account, hashLockHex });
    },
  };
}
