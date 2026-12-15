# SHATTER

A glass bridge nobody knows the answer to. Eight rows, two panels each, one of them holds. The safe pattern is
generated and kept encrypted by the Zama Protocol, so not the server, not the developer and not the chain can read it.
The only way to learn a row is for someone to jump on it, or to scout it privately.

- Live game: _LIVE_URL_
- Contract (Sepolia, verified): [0xD317f215399e4cFb62e19aea4c11a605460d115e](https://sepolia.etherscan.io/address/0xD317f215399e4cFb62e19aea4c11a605460d115e#code)
- Video: _VIDEO_URL_

Built for the Zama Developer Program, Mainnet Season 5: Confidential Gaming.

## Why this needs FHE

Hidden-information games don't work on a public chain. Whatever the contract stores, anyone can read. The usual fixes
all put someone in the position of knowing the answer:

| Approach | Who knows the safe panels |
| --- | --- |
| Game server | The server, and anyone who breaches it |
| Plain smart contract | Everyone (storage is public) |
| Commit-reveal | The developer who committed the pattern |
| VRF randomness | Everyone, as soon as the random value lands onchain |
| **SHATTER on Zama** | **Nobody.** The pattern is an `euint8` ciphertext from `FHE.randEuint8()` |

SHATTER uses the encrypted pattern in three ways:

1. **Public outcome.** A jump is compared with the hidden bit while it is still encrypted. Only the yes/no outcome
   is marked for public decryption, and the contract checks the KMS signatures before it moves you.
2. **Private knowledge.** Once per bridge you can scout one row. The contract computes that single bit on the
   ciphertext and grants decryption to you alone (`FHE.allow`). The KMS re-encrypts it to a key made in your browser.
   Everyone sees that you scouted row 5; nobody else learns what you saw.
3. **Audit.** When a bridge is finished, the whole pattern is decrypted with a proof and checked onchain against
   every row that players revealed.

There is no owner and no function that can read or change the pattern.

## How a round plays

- There is one shared bridge at a time. Everyone plays on it, whenever they like, and sees the other players'
  avatars, jumps and falls. Names, positions and points all live in the contract; there is no game server.
- Jump onto a row nobody has touched and you are a pioneer: survive for +100, or fall for +25.
  Either way, that row is now revealed for everyone behind you.
- Jump onto a known row for +10, or walk every known row ahead of you in one transaction.
  Each row pays its +10 once per player per bridge.
- Scout one unknown row per bridge. Pick a row just ahead, walk there, then pioneer it for a guaranteed +100,
  unless someone gets there first.
- Fall and you leave a ghost under the hole for the rest of the bridge. Then try again from row 1.
- Reach the far side for +200, or +500 if you are the first.
- When all eight rows are known, anyone can open the next bridge. The old pattern is then decrypted in full and
  checked onchain against every row that players revealed.

So the real decisions are when to go and where to spend your scout: pioneer now for the big points, or wait for
someone else to find the way.

## How it works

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

A closed bridge can be audited with `verifyBridge`, which checks a KMS proof for the full `path` and requires it to
match every row revealed during play.

### Contract

[`contracts/contracts/ShatterBridge.sol`](contracts/contracts/ShatterBridge.sol), Solidity 0.8.27 with
`@fhevm/solidity` 0.11.

| Call | Gas on Sepolia (measured) |
| --- | --- |
| `jump` on an unknown row (3 FHE ops + public-decrypt flag) | 0.47M to 1.12M |
| `resolve` (KMS signature check) | ~0.5M |
| `scout` (2 FHE ops + ACL grant) | ~1.33M |
| `jump` on a known row | ~46k (Hardhat) |

On Sepolia, a pioneer jump that holds takes about 16 seconds from click to the next decision. That covers one block
for the jump and a few seconds for the KMS to decrypt the outcome. The settle transaction runs in the background, and
your next move queues behind it. Moves whose outcome is already public (a known row, walking, starting over) play
out at once, and their transactions confirm in the background. A scout takes about 27 seconds, including its transaction and the private decryption.

### Frontend

[`web/`](web): Vite, TypeScript, three.js and viem, no UI framework. Every model is built in code: blocky
avatars, glass panels that crack while the KMS decrypts, shards when one gives way, and ghosts that stay under the
holes. Every sound is synthesised with WebAudio, including wind, creaking glass, the shatter and landings.
`@zama-fhe/relayer-sdk` handles both public decryption (jump outcomes, bridge audits) and user decryption (scouting).

One wallet approval starts a session: it registers a gas key stored in the browser and sends it a little Sepolia ETH,
so jumps don't open a wallet popup each time. Points belong to the main wallet, not the gas key. The gas key signs
the scout's decryption request, and the contract grants the scouted bit to both keys.

Desktop only. Keys: A / D to pick, Space to jump, W to walk known rows, S to scout, R to try again, M for sound.

## Run it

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

To try everything locally without Sepolia, run `npx hardhat node` in `contracts/`, deploy with
`npx hardhat deploy --network localhost`, and start the web app with `VITE_SEPOLIA_RPC=http://localhost:8545` and
`VITE_CONTRACT_ADDRESS=<local address>`. The app then uses the Hardhat FHEVM mock for decryption. Scouting reads the
mock's cleartext directly in that mode; on Sepolia it goes through the real user-decryption flow.

## Tests

`contracts/test/ShatterBridge.ts` covers:
- the pattern can't be decrypted while a bridge is open
- pioneer jumps settle only with a valid KMS proof, and forged outcomes revert
- two pioneers on the same row settle consistently
- the full bridge lifecycle: crossing, first-crosser bonus, close, verify and the next bridge
- session keys act for their owner
- player names: set by the owner or its session key, validated onchain
- respawn, including that known rows never pay twice
- walking known rows: stops at the first unknown row, and crosses when all rows are known
- scouting: only the scout, and its session owner, can decrypt the bit; it isn't public; it matches the real pattern
- the leaderboard

## License

MIT
