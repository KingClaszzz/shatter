<p align="center"><img src="docs/banner.png" alt="SHATTER" width="100%"></p>

<p align="center">
  <a href="_LIVE_URL_">Play</a> ·
  <a href="_VIDEO_URL_">Video</a> ·
  <a href="https://sepolia.etherscan.io/address/0xD317f215399e4cFb62e19aea4c11a605460d115e#code">Contract on Sepolia (verified)</a>
</p>

SHATTER is a multiplayer glass bridge game. The bridge has eight rows of two glass panels each, and in every row
only one panel holds your weight. The safe pattern is created and stored encrypted with the Zama Protocol, so the
server, the developer and the chain all have no way to read it. You find out about a row in only two ways: someone jumps
on it, or you scout it in private.

<p align="center"><img src="docs/bridge.jpg" alt="The shared bridge on Sepolia with other players mid-run" width="100%"></p>

<sub>Screenshots and the GIF come from a real session on Sepolia against the deployed contract. "kai" and "mira" are
two test wallets I ran as bots so the bridge wasn't empty during the recording.</sub>

## The problem

A game with hidden information breaks on a public chain, because contract storage can be read by anyone. Every common
workaround hands the secret to somebody:

| Where the answer lives | Who can see it |
| --- | --- |
| A game server | The operator, and whoever breaks into it |
| A normal contract | Everyone |
| Commit-reveal | The developer who made the commitment |
| VRF | Everyone, once the random number is onchain |
| **SHATTER on Zama** | **No one.** It is an `euint8` ciphertext from `FHE.randEuint8()` |

## How the encrypted pattern is used

**1. Jumping (public decryption).** The contract compares your side with the hidden bit without decrypting it. It marks
only the result, held or broke, for public decryption. The Zama KMS decrypts it and signs the answer, and the
contract checks those signatures before it moves you.

<p align="center"><img src="docs/jump.gif" alt="A panel creaks while the KMS decrypts, then shatters" width="720"></p>

While the KMS works, the panel creaks. Then it either holds or breaks.

<table>
  <tr>
    <td><img src="docs/creak.jpg" alt="Waiting on the KMS"></td>
    <td><img src="docs/shatter.jpg" alt="Row 3 shattered"></td>
  </tr>
  <tr>
    <td align="center"><sub>Jump sent, KMS decrypting</sub></td>
    <td align="center"><sub>The panel gave way</sub></td>
  </tr>
</table>

**2. Scouting (user decryption).** You can scout one row per bridge. The contract works out that one bit on the
ciphertext and grants access to you alone with `FHE.allow`. The KMS re-encrypts the bit to a key that only exists in
your browser. Other players can see that you scouted row 5, but not what you learned.

<p align="center"><img src="docs/scout.jpg" alt="Scout result only the scout can see" width="100%"></p>

**3. Audit.** Once every row is known, anyone can decrypt the full pattern with a KMS proof. The contract checks it
against every row that players revealed during the round.

<p align="center"><img src="docs/audit.jpg" alt="Bridge 1 pattern decrypted and verified onchain" width="100%"></p>

No owner exists, and no function can read or change the pattern.

## Rules

- There is one bridge at a time, shared by everyone. You see the other players' avatars, jumps and falls live.
  Names, positions and points are stored in the contract, and there is no game server.
- **Pioneer** a row nobody has tried: +100 if it holds, +25 if you fall. In both cases the row is now known to everyone.
- **Known rows** pay +10 each, once per player per bridge. You can walk every known row ahead of you in one transaction.
- **Scout** one unknown row per bridge, walk up to it, and pioneer it for a sure +100, if no one beats you to it.
- **Fall** and a ghost of you stays under the hole until the bridge closes. Start again from row 1.
- **Cross** for +200, or +500 if you are first.
- When all eight rows are known, anyone can open the next bridge. The previous pattern is then decrypted and checked onchain.

The choices that matter are timing and your scout. You can go first for the big points, or let someone else find the way.

<p align="center"><img src="docs/crowd.jpg" alt="Several players on the same bridge" width="100%"></p>

## Under the hood

```
jump(side)                                   ShatterBridge (Sepolia)
  row known?  ── yes ──> resolve in plaintext, same transaction
      │ no
      ▼
  ok = (path & (1 << row)) != 0   ── on ciphertext, FHE.and / FHE.ne / FHE.not
  FHE.makePubliclyDecryptable(ok)
      │
      ▼
browser: relayer-sdk publicDecrypt(ok)  ──>  Zama KMS returns cleartext + signatures
      │
      ▼
resolve(id, player, cleartext, proof)    ── FHE.checkSignatures, then move or drop the player,
                                            reveal the row, award points (callable by anyone)

scout(row)
  bit = (path & (1 << row)) != 0          ── on ciphertext
  FHE.allow(bit, you)                      ── nobody else gets access
      │
      ▼
browser: relayer-sdk userDecrypt(bit)   ──>  KMS checks your EIP-712 signature and the ACL,
                                             re-encrypts to a keypair that only exists in your browser
```

`verifyBridge` audits a closed bridge. It checks a KMS proof for the full `path` and requires it to agree with every
row revealed during play.

### Contract

[`contracts/contracts/ShatterBridge.sol`](contracts/contracts/ShatterBridge.sol), Solidity 0.8.27, `@fhevm/solidity` 0.11.

| Call | Gas on Sepolia (measured) |
| --- | --- |
| `jump` on an unknown row (3 FHE ops + public-decrypt flag) | 0.47M to 1.12M |
| `resolve` (KMS signature check) | ~0.5M |
| `scout` (2 FHE ops + ACL grant) | ~1.33M |
| `jump` on a known row | ~46k (Hardhat) |

On Sepolia, a pioneer jump that holds takes about 16 seconds from the click until you can move again: one block for
the jump, plus a few seconds for the KMS. Moves with an already public outcome (a known row, walking, starting over)
show up right away while their transactions confirm in the background. A scout takes about 27 seconds, counting its
transaction and the private decryption.

### Frontend

[`web/`](web) uses Vite, TypeScript, three.js and viem, with no UI framework. All models are built in code: blocky
avatars, glass that cracks while the KMS decrypts, shards when a panel breaks, and ghosts under the holes. All sound
is generated with WebAudio. `@zama-fhe/relayer-sdk` handles public decryption (jump results and audits) and user
decryption (scouting).

A single wallet approval starts a session. It registers a gas key kept in the browser and funds it with a little
Sepolia ETH, so jumps don't need a wallet popup each time. Points go to your main wallet, not the gas key. The
contract grants the scouted bit to both keys, and the gas key signs the decryption request.

Desktop only. Controls: A / D to choose a side, Space to jump, W to walk known rows, S to scout, R to try again, M for sound.

## Run it yourself

```bash
# contracts
cd contracts
npm install
npx hardhat test                      # 16 tests on the FHEVM mock
cp .env.example .env                  # set DEPLOYER_PRIVATE_KEY (a funded Sepolia key)
npm run deploy:sepolia                # writes web/src/deployment.json
npx hardhat --network sepolia shatter:jump --side 0   # end-to-end check against the real relayer

# web
cd ../web
npm install
npm run dev
```

No Sepolia ETH? Run `npx hardhat node` in `contracts/`, deploy with `npx hardhat deploy --network localhost`, then
start the web app with `VITE_SEPOLIA_RPC=http://localhost:8545` and `VITE_CONTRACT_ADDRESS=<local address>`. Decryption
then goes through the Hardhat FHEVM mock. In that mode scouting reads the mock's cleartext directly; on Sepolia it
uses the real user-decryption flow.

## Tests

[`contracts/test/ShatterBridge.ts`](contracts/test/ShatterBridge.ts) checks that:
- nobody can decrypt the pattern while a bridge is open
- pioneer jumps settle only with a valid KMS proof, and forged results revert
- two pioneers on the same row get the same outcome
- a full bridge works end to end: crossing, the first-crosser bonus, closing, verifying, the next bridge
- session keys act for their owner
- names can be set by the owner or its session key and are validated onchain
- respawning works, and known rows never pay twice
- walking stops at the first unknown row, and crosses when every row is known
- only the scout and its session owner can decrypt a scouted bit, it is never public, and it matches the real pattern
- the leaderboard is correct

Built for the Zama Developer Program, Mainnet Season 5: Confidential Gaming.

## License

MIT
