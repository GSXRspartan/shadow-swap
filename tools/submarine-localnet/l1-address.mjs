// Prints a LocalNet console wallet's one-sided address (base58), read over its loopback gRPC.
//   node l1-address.mjs 127.0.0.1:18143
import { createRequire } from 'node:module';
import { loadServices, requireLoopback } from '../l1-companion/companion.mjs';

// The companion owns the gRPC dependency.
const grpc = createRequire(new URL('../l1-companion/package.json', import.meta.url))('@grpc/grpc-js');

const { Wallet } = loadServices();
const wallet = new Wallet(requireLoopback(process.argv[2] ?? '127.0.0.1:18143'), grpc.credentials.createInsecure());
wallet.GetCompleteAddress({}, { deadline: Date.now() + 30_000 }, (err, res) => {
  wallet.close();
  if (err) {
    console.error(err.message);
    process.exit(1);
  }
  console.log(res.one_sided_address_base58);
});
