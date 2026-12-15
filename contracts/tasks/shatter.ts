import { task } from "hardhat/config";

// npx hardhat --network sepolia shatter:status
task("shatter:status", "Prints the current bridge state").setAction(async (_args, hre) => {
  const d = await hre.deployments.get("ShatterBridge");
  const c = await hre.ethers.getContractAt("ShatterBridge", d.address);
  const id = await c.currentBridge();
  const b = await c.getBridge(id);
  const mask = Number(b.revealedMask);
  const safe = Number(b.safeBits);
  const rows = [...Array(8)].map((_, i) => ((mask >> i) & 1 ? ((safe >> i) & 1 ? "R" : "L") : "?")).join(" ");
  console.log(`ShatterBridge ${d.address}`);
  console.log(`bridge #${id}  rows: ${rows}  runners: ${b.runnerCount}  falls: ${b.falls}  crossers: ${b.crossers}`);
});

// npx hardhat --network sepolia shatter:jump --side 0
// End-to-end smoke test against the real Zama relayer: jump, public-decrypt the outcome, resolve.
task("shatter:jump", "Jump with the deployer and resolve via the Zama relayer")
  .addParam("side", "0 = left, 1 = right")
  .setAction(async ({ side }, hre) => {
    const { fhevm } = hre;
    await fhevm.initializeCLIApi();
    const [signer] = await hre.ethers.getSigners();
    const d = await hre.deployments.get("ShatterBridge");
    const c = await hre.ethers.getContractAt("ShatterBridge", d.address, signer);
    const id = await c.currentBridge();

    // Public RPCs are load-balanced; read at the receipt's block so we never see pre-jump state.
    let run = await c.getRun(id, signer.address);
    if (!run.pending) {
      const tx = await c.jump(Number(side));
      console.log(`jump tx ${tx.hash}`);
      const receipt = await tx.wait();
      for (;;) {
        try {
          run = await c.getRun(id, signer.address, { blockTag: receipt!.blockNumber });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
      if (!run.pending) {
        console.log(`row was already revealed -> alive=${run.alive} row=${run.row}`);
        return;
      }
    } else {
      console.log("resuming a pending jump");
    }
    console.log(`pending, decrypting handle ${run.pendingHandle} ...`);
    const t0 = Date.now();
    const res = await fhevm.publicDecrypt([run.pendingHandle]);
    console.log(`decrypted in ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${JSON.stringify(res.clearValues)}`);
    const rtx = await c.resolve(id, signer.address, res.abiEncodedClearValues, res.decryptionProof);
    console.log(`resolve tx ${rtx.hash}`);
    await rtx.wait();
    const after = await c.getRun(id, signer.address);
    console.log(`alive=${after.alive} row=${after.row} points=${after.points}`);
  });
