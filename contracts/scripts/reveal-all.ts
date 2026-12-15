// Local visual test only: reveal every remaining row with spare signers.
import { ethers, fhevm, deployments } from "hardhat";

async function main() {
  await fhevm.initializeCLIApi();
  const d = await deployments.get("ShatterBridge");
  const c = await ethers.getContractAt("ShatterBridge", d.address);
  const signers = await ethers.getSigners();
  const id = await c.currentBridge();
  let i = 10;
  while (Number((await c.getBridge(id)).revealedMask) !== 0xff && i < signers.length) {
    const s = signers[i++];
    for (;;) {
      const run = await c.getRun(id, s.address);
      if (run.joined && (!run.alive || run.row >= 8n)) break;
      const b = await c.getBridge(id);
      if (Number(b.revealedMask) === 0xff) break;
      const row = Number(run.row);
      const known = (Number(b.revealedMask) >> row) & 1;
      await (await c.connect(s).jump(known ? (Number(b.safeBits) >> row) & 1 : 1)).wait();
      const r2 = await c.getRun(id, s.address);
      if (r2.pending) {
        const res = await fhevm.publicDecrypt([r2.pendingHandle]);
        await (await c.resolve(id, s.address, res.abiEncodedClearValues, res.decryptionProof)).wait();
      }
    }
  }
  console.log("bridge", id.toString(), await c.getBridge(id));
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
