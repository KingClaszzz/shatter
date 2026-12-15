import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { ShatterBridge } from "../types";

const LEFT = 0;
const RIGHT = 1;
const coder = ethers.AbiCoder.defaultAbiCoder();

describe("ShatterBridge", function () {
  let c: ShatterBridge;
  let signers: HardhatEthersSigner[];

  before(async function () {
    if (!fhevm.isMock) {
      console.warn("These tests run on the FHEVM mock only");
      this.skip();
    }
    signers = await ethers.getSigners();
  });

  beforeEach(async () => {
    c = (await (await ethers.getContractFactory("ShatterBridge")).deploy()) as unknown as ShatterBridge;
  });

  async function resolvePending(id: bigint, player: string) {
    const run = await c.getRun(id, player);
    const res = await fhevm.publicDecrypt([run.pendingHandle]);
    await (await c.resolve(id, player, res.abiEncodedClearValues, res.decryptionProof)).wait();
    return res.clearValues[run.pendingHandle as `0x${string}`] as boolean;
  }

  /** Jump with `s` on `side`, resolving if needed. Returns true if the player survived. */
  async function jumpAndSettle(s: HardhatEthersSigner, side: number): Promise<boolean> {
    const id = await c.currentBridge();
    await (await c.connect(s).jump(side)).wait();
    const run = await c.getRun(id, s.address);
    if (run.pending) await resolvePending(id, s.address);
    return (await c.getRun(id, s.address)).alive;
  }

  /** Walk players across the bridge until every row is revealed. Uses known rows, pioneers LEFT. */
  async function revealAll(): Promise<HardhatEthersSigner[]> {
    const id = await c.currentBridge();
    const used: HardhatEthersSigner[] = [];
    let i = 1;
    for (;;) {
      const b = await c.getBridge(id);
      if (Number(b.revealedMask) === 0xff) return used;
      const s = signers[i++];
      used.push(s);
      for (;;) {
        const run = await c.getRun(id, s.address);
        if (run.joined && (!run.alive || run.row === 8n)) break;
        const row = Number(run.row);
        const bb = await c.getBridge(id);
        const known = (Number(bb.revealedMask) >> row) & 1;
        const side = known ? (Number(bb.safeBits) >> row) & 1 : LEFT;
        await jumpAndSettle(s, side);
        if (Number((await c.getBridge(id)).revealedMask) === 0xff) break;
      }
    }
  }

  it("creates bridge #1 with an encrypted path", async () => {
    expect(await c.currentBridge()).to.eq(1n);
    expect(await c.getPathHandle(1)).to.not.eq(ethers.ZeroHash);
    const b = await c.getBridge(1);
    expect(b.revealedMask).to.eq(0);
  });

  it("the path cannot be publicly decrypted while the bridge is open", async () => {
    const handle = await c.getPathHandle(1);
    let failed = false;
    try {
      await fhevm.publicDecrypt([handle]);
    } catch {
      failed = true;
    }
    expect(failed).to.eq(true);
  });

  it("pioneer jump goes pending, resolves with a KMS proof and reveals the row", async () => {
    const s = signers[1];
    await expect(c.connect(s).jump(LEFT)).to.emit(c, "Jumped").withArgs(1, s.address, 0, LEFT, true);
    let run = await c.getRun(1, s.address);
    expect(run.pending).to.eq(true);
    await expect(c.connect(s).jump(LEFT)).to.be.revertedWithCustomError(c, "AlreadyPending");

    const ok = await resolvePending(1n, s.address);
    run = await c.getRun(1, s.address);
    const b = await c.getBridge(1);
    expect(b.revealedMask).to.eq(1);
    const safeSide = Number(b.safeBits) & 1;
    expect(safeSide === LEFT).to.eq(ok);
    if (ok) {
      expect(run.row).to.eq(1n);
      expect(run.points).to.eq(100n);
    } else {
      expect(run.alive).to.eq(false);
      expect(run.points).to.eq(25n);
      await expect(c.connect(s).jump(LEFT)).to.be.revertedWithCustomError(c, "NotAlive");
    }
  });

  it("rejects a forged outcome", async () => {
    const s = signers[1];
    await (await c.connect(s).jump(RIGHT)).wait();
    const run = await c.getRun(1, s.address);
    const res = await fhevm.publicDecrypt([run.pendingHandle]);
    const real = res.clearValues[run.pendingHandle as `0x${string}`] as boolean;
    const forged = coder.encode(["bool"], [!real]);
    await expect(c.resolve(1, s.address, forged, res.decryptionProof)).to.be.reverted;
    await expect(c.resolve(1, s.address, res.abiEncodedClearValues, res.decryptionProof)).to.not.be.reverted;
  });

  it("revealed rows resolve instantly; the safe side always survives", async () => {
    const a = signers[1];
    await jumpAndSettle(a, LEFT);
    const b = await c.getBridge(1);
    const safe = Number(b.safeBits) & 1;

    const f = signers[2];
    await expect(c.connect(f).jump(safe)).to.emit(c, "Landed").withArgs(1, f.address, 0, safe, 10);
    const run = await c.getRun(1, f.address);
    expect(run.pending).to.eq(false);
    expect(run.row).to.eq(1n);

    const g = signers[3];
    await expect(c.connect(g).jump(1 - safe))
      .to.emit(c, "Fell")
      .withArgs(1, g.address, 0, 1 - safe, 0);
  });

  it("two pioneers on the same row both settle consistently", async () => {
    const [a, b] = [signers[1], signers[2]];
    await (await c.connect(a).jump(LEFT)).wait();
    await (await c.connect(b).jump(RIGHT)).wait();
    const okA = await resolvePending(1n, a.address);
    const okB = await resolvePending(1n, b.address);
    expect(okA).to.eq(!okB);
    expect((await c.getRun(1, a.address)).points).to.eq(okA ? 100n : 25n);
    expect((await c.getRun(1, b.address)).points).to.eq(okB ? 100n : 25n);
  });

  it("full bridge: crossing, first-crosser bonus, close, verify, next bridge", async () => {
    await expect(c.closeBridge()).to.be.revertedWithCustomError(c, "BridgeNotComplete");
    await revealAll();

    // Anyone who walks the known path now crosses.
    const walker = signers[15];
    for (let row = 0; row < 8; row++) {
      const b = await c.getBridge(1);
      expect(await jumpAndSettle(walker, (Number(b.safeBits) >> row) & 1)).to.eq(true);
    }
    const b = await c.getBridge(1);
    expect(b.crossers).to.be.gte(1);
    expect(b.firstCrosser).to.not.eq(ethers.ZeroAddress);
    const wRun = await c.getRun(1, walker.address);
    expect(wRun.row).to.eq(8n);
    const expected = b.firstCrosser === walker.address ? 8 * 10 + 200 + 300 : 8 * 10 + 200;
    expect(wRun.points).to.eq(BigInt(expected));
    await expect(c.connect(walker).jump(LEFT)).to.be.revertedWithCustomError(c, "AlreadyCrossed");

    await expect(c.verifyBridge(1, "0x", "0x")).to.be.revertedWithCustomError(c, "BridgeNotClosed");
    await expect(c.closeBridge()).to.emit(c, "BridgeClosed").withArgs(1);
    expect(await c.currentBridge()).to.eq(2n);

    const handle = await c.getPathHandle(1);
    const res = await fhevm.publicDecrypt([handle]);
    expect(Number(res.clearValues[handle as `0x${string}`])).to.eq(Number(b.safeBits));
    await expect(c.verifyBridge(1, res.abiEncodedClearValues, res.decryptionProof))
      .to.emit(c, "BridgeVerified")
      .withArgs(1, b.safeBits);
    await expect(c.verifyBridge(1, res.abiEncodedClearValues, res.decryptionProof)).to.be.revertedWithCustomError(
      c,
      "AlreadyVerified",
    );

    // New bridge is fresh, and players of bridge 1 can play again.
    expect((await c.getBridge(2)).revealedMask).to.eq(0);
    await expect(c.connect(walker).jump(LEFT)).to.emit(c, "Jumped").withArgs(2, walker.address, 0, LEFT, true);
  });

  it("session burner jumps for its owner and gets funded", async () => {
    const owner = signers[1];
    const burner = ethers.Wallet.createRandom().connect(ethers.provider);
    const value = ethers.parseEther("0.01");
    await expect(c.connect(owner).startSession(burner.address, { value }))
      .to.emit(c, "SessionStarted")
      .withArgs(owner.address, burner.address, value);
    expect(await ethers.provider.getBalance(burner.address)).to.eq(value);
    expect(await c.sessionOwner(burner.address)).to.eq(owner.address);

    await expect(c.connect(burner).jump(LEFT)).to.emit(c, "Jumped").withArgs(1, owner.address, 0, LEFT, true);
    expect((await c.getRun(1, owner.address)).pending).to.eq(true);
    expect((await c.getRun(1, burner.address)).joined).to.eq(false);

    await expect(c.connect(signers[2]).startSession(burner.address)).to.be.revertedWithCustomError(c, "BurnerTaken");
  });

  it("rejects invalid sides and empty resolves", async () => {
    await expect(c.connect(signers[1]).jump(2)).to.be.revertedWithCustomError(c, "BadSide");
    await expect(c.resolve(1, signers[1].address, "0x", "0x")).to.be.revertedWithCustomError(c, "NothingPending");
  });

  it("names are set by the owner or its session key, and validated", async () => {
    const owner = signers[1];
    await expect(c.connect(owner).setName("Glass Walker"))
      .to.emit(c, "NameSet")
      .withArgs(owner.address, "Glass Walker");
    const burner = ethers.Wallet.createRandom().connect(ethers.provider);
    await (await c.connect(owner).startSession(burner.address, { value: ethers.parseEther("0.01") })).wait();
    await (await c.connect(burner).setName("aryan_01")).wait();
    expect(await c.names(owner.address)).to.eq("aryan_01");
    expect(await c.getNames([owner.address, signers[2].address])).to.deep.eq(["aryan_01", ""]);
    await expect(c.connect(owner).setName("")).to.be.revertedWithCustomError(c, "BadName");
    await expect(c.connect(owner).setName("x".repeat(17))).to.be.revertedWithCustomError(c, "BadName");
    await expect(c.connect(owner).setName("<script>")).to.be.revertedWithCustomError(c, "BadName");
  });

  it("a fallen player can respawn, and known rows never pay twice", async () => {
    const s = signers[1];
    // Make sure row 0 is known, then fall on it on purpose.
    await jumpAndSettle(signers[2], LEFT);
    const safe0 = Number((await c.getBridge(1)).safeBits) & 1;
    await expect(c.connect(s).respawn()).to.be.revertedWithCustomError(c, "StillAlive");
    await expect(c.connect(s).jump(safe0)).to.emit(c, "Landed").withArgs(1, s.address, 0, safe0, 10);
    await expect(c.connect(s).respawn()).to.be.revertedWithCustomError(c, "StillAlive");

    // Row 1: pioneer, then fall on purpose if needed so we can test respawn.
    let alive = await jumpAndSettle(s, LEFT);
    if (alive) {
      // Row 2 is unknown; keep pioneering until a fall (bounded by the 8 rows).
      while (alive && (await c.getRun(1, s.address)).row < 8n) alive = await jumpAndSettle(s, LEFT);
    }
    if (alive) return; // crossed on pure luck (1/128): nothing to respawn
    const before = (await c.getRun(1, s.address)).points;
    await expect(c.connect(s).respawn()).to.emit(c, "Respawned").withArgs(1, s.address);
    const run = await c.getRun(1, s.address);
    expect(run.alive).to.eq(true);
    expect(run.row).to.eq(0n);

    // Row 0 was already paid to this player: landing again earns 0.
    await expect(c.connect(s).jump(safe0)).to.emit(c, "Landed").withArgs(1, s.address, 0, safe0, 0);
    expect((await c.getRun(1, s.address)).points).to.eq(before);

    const [players, rows] = await c.getFalls(1);
    expect(players).to.include(s.address);
    expect(rows.length).to.be.gte(1);
  });

  it("walkKnown hops every known row in one transaction and crosses", async () => {
    await expect(c.connect(signers[15]).walkKnown()).to.be.revertedWithCustomError(c, "NothingToWalk");
    await revealAll();
    const walker = signers[16];
    const tx = c.connect(walker).walkKnown();
    await expect(tx).to.emit(c, "Crossed");
    const run = await c.getRun(1, walker.address);
    expect(run.row).to.eq(8n);
    expect(run.alive).to.eq(true);
    const b = await c.getBridge(1);
    expect(run.points).to.eq(BigInt(8 * 10 + 200 + (b.firstCrosser === walker.address ? 300 : 0)));
    await expect(c.connect(walker).walkKnown()).to.be.revertedWithCustomError(c, "AlreadyCrossed");
  });

  it("walkKnown stops at the first unknown row", async () => {
    await jumpAndSettle(signers[1], LEFT); // reveals row 0
    const w = signers[2];
    await (await c.connect(w).walkKnown()).wait();
    const run = await c.getRun(1, w.address);
    expect(run.row).to.eq(1n);
    expect(run.points).to.eq(10n);
  });

  it("scout privately reveals one row to its caller only", async () => {
    const s = signers[1];
    const addr = await c.getAddress();
    await expect(c.connect(s).scout(8)).to.be.revertedWithCustomError(c, "BadRow");
    await expect(c.connect(s).scout(3)).to.emit(c, "Scouted").withArgs(1, s.address, 3);
    await expect(c.connect(s).scout(4)).to.be.revertedWithCustomError(c, "AlreadyScouted");

    const [scouted, row, handle] = await c.getScout(1, s.address);
    expect(scouted).to.eq(true);
    expect(row).to.eq(3);
    const isRight = await fhevm.userDecryptEbool(handle, addr, s);

    // Nobody else can read it, and it is not public.
    let otherFailed = false;
    try {
      await fhevm.userDecryptEbool(handle, addr, signers[2]);
    } catch {
      otherFailed = true;
    }
    expect(otherFailed).to.eq(true);
    let publicFailed = false;
    try {
      await fhevm.publicDecrypt([handle]);
    } catch {
      publicFailed = true;
    }
    expect(publicFailed).to.eq(true);

    // The scouted answer matches the real path once the bridge is revealed.
    await revealAll();
    const safeBits = Number((await c.getBridge(1)).safeBits);
    expect(((safeBits >> 3) & 1) === 1).to.eq(isRight);
    await expect(c.connect(signers[17]).scout(3)).to.be.revertedWithCustomError(c, "RowAlreadyKnown");
  });

  it("a session key can scout and both it and the owner can decrypt", async () => {
    const owner = signers[1];
    const burner = ethers.Wallet.createRandom().connect(ethers.provider);
    await (await c.connect(owner).startSession(burner.address, { value: ethers.parseEther("0.01") })).wait();
    await expect(c.connect(burner).scout(5)).to.emit(c, "Scouted").withArgs(1, owner.address, 5);
    const [, , handle] = await c.getScout(1, owner.address);
    const addr = await c.getAddress();
    const a = await fhevm.userDecryptEbool(handle, addr, burner);
    const b = await fhevm.userDecryptEbool(handle, addr, owner);
    expect(a).to.eq(b);
  });

  it("leaderboard tracks points across players", async () => {
    await jumpAndSettle(signers[1], LEFT);
    await jumpAndSettle(signers[2], RIGHT);
    const [players, points] = await c.getLeaderboard();
    expect(players.length).to.eq(2);
    expect(points.reduce((a, b) => a + b, 0n)).to.be.gte(25n);
  });
});
