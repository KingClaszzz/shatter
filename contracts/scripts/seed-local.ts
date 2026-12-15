// Local visual test only: fills the bridge with a few runners in different states.
// npx hardhat run scripts/seed-local.ts --network localhost
import { ethers, fhevm, deployments } from "hardhat";

async function main() {
  await fhevm.initializeCLIApi();
  const d = await deployments.get("ShatterBridge");
  const c = await ethers.getContractAt("ShatterBridge", d.address);
  const signers = await ethers.getSigners();
  const id = await c.currentBridge();

  const settle = async (who: string) => {
    const run = await c.getRun(id, who);
    if (!run.pending) return;
    const res = await fhevm.publicDecrypt([run.pendingHandle]);
    await (await c.resolve(id, who, res.abiEncodedClearValues, res.decryptionProof)).wait();
  };

  // Pioneers walk LEFT until they fall; followers use what is known.
  for (let i = 1; i <= 4; i++) {
    const s = signers[i];
    for (let step = 0; step < 8; step++) {
      const run = await c.getRun(id, s.address);
      if (run.joined && (!run.alive || run.row >= 8n)) break;
      const b = await c.getBridge(id);
      const row = Number(run.row);
      const known = (Number(b.revealedMask) >> row) & 1;
      if (!known && step >= 2 && i < 4) break; // stop some players midway
      const side = known ? (Number(b.safeBits) >> row) & 1 : 0;
      await (await c.connect(s).jump(side)).wait();
      await settle(s.address);
    }
  }
  // One player left pending, balancing on an unknown panel.
  const p = signers[5];
  const b = await c.getBridge(id);
  for (let row = 0; row < 8; row++) {
    if (!((Number(b.revealedMask) >> row) & 1)) {
      await (await c.connect(p).jump(0)).wait();
      break;
    }
    await (await c.connect(p).jump((Number(b.safeBits) >> row) & 1)).wait();
  }
  console.log("seeded", d.address, await c.getBridge(id));
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
