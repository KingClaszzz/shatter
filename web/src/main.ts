import "./style.css";
import type { Hex } from "viem";
import {
  ABI,
  CONTRACT,
  DEPLOY_BLOCK,
  EXPLORER,
  Session,
  errorText,
  hasWallet,
  publicClient,
  readBridge,
  readPathHandle,
  readRun,
  readSnapshot,
  short,
  type BridgeState,
  type Fall,
  type RunState,
  type Runner,
  type Scout,
} from "./chain";
import { publicDecrypt, userDecryptBool, warmUp } from "./fhe";
import { ROWS, World, colorsFor } from "./scene";
import * as sfx from "./sfx";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const world = new World($<HTMLCanvasElement>("scene"));
const session = new Session();

type Snapshot = Awaited<ReturnType<typeof readSnapshot>>;
let snap: Snapshot | undefined;
let lastBridgeId: bigint | undefined;
let selected: number | null = null;
let busy = false;
let introDismissed = false;
let feedFrom: bigint | undefined;
// A move whose outcome is already known (a known row, a walk, a respawn, a settled KMS answer) plays out at once.
// Its transaction confirms in the background, queued behind the previous one, and until the queue is empty the
// view shows where the player will be rather than what the last block says.
let inflight = 0;
type Expect = { id: bigint; row: number; alive: boolean; points: number; paid: number; mask: number; safe: number };
let expect: Expect | null = null;
const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * Record where a move will leave the player. Call it right before sending the move's transaction, so the snapshot
 * it builds on holds every earlier move and never this one.
 */
function expectNext(id: bigint, c: { row: number; alive: boolean; addPoints: number; addPaid?: number; reveal?: [number, number] }) {
  const run = snap?.run;
  const base: Expect =
    expect && expect.id === id
      ? expect
      : { id, row: run?.row ?? 0, alive: true, points: run?.points ?? 0, paid: run?.paidRows ?? 0, mask: 0, safe: 0 };
  const next: Expect = { ...base, row: c.row, alive: c.alive, points: base.points + c.addPoints, paid: base.paid | (c.addPaid ?? 0) };
  if (c.reveal) {
    const bit = 1 << c.reveal[0];
    next.mask = base.mask | bit;
    next.safe = c.reveal[1] ? base.safe | bit : base.safe & ~bit;
  }
  expect = next;
  if (snap) patchSnapshot(snap);
}

function patchSnapshot(s: Snapshot) {
  if (!expect || s.bridge.id !== expect.id) return;
  const e = expect;
  const r: RunState = s.run ?? { joined: true, alive: true, pending: false, row: 0, pendingSide: 0, points: 0, pendingHandle: ZERO as Hex, paidRows: 0 };
  s.run = { ...r, joined: true, pending: false, alive: e.alive, row: e.row, points: Math.max(r.points, e.points), paidRows: r.paidRows | e.paid };
  s.bridge = { ...s.bridge, revealedMask: s.bridge.revealedMask | e.mask, safeBits: (s.bridge.safeBits & ~e.mask) | e.safe };
}

function background(tx: Promise<unknown>, ignore?: RegExp) {
  inflight++;
  tx.catch((err) => {
    const msg = errorText(err);
    if (!ignore?.test(msg)) toast(msg, true);
    expect = null;
  }).finally(() => {
    if (--inflight === 0) expect = null;
    poll();
  });
}

/** Points the contract will add for reaching the far side. */
const crossBonus = (b: BridgeState) => (b.firstCrosser.toLowerCase() === ZERO ? 500 : 200);

function popPoints(n: number) {
  if (!n) return;
  const el = document.createElement("div");
  el.className = "pop";
  el.textContent = `+${n}`;
  document.getElementById("hud")!.appendChild(el);
  setTimeout(() => el.remove(), 1400);
}
let feedLive = false;
const feedItems: { html: string; cls: string; at?: number }[] = [];

const me = () => session.owner;
const isMe = (a?: string) => !!a && !!me() && a.toLowerCase() === me()!.toLowerCase();
let names = new Map<string, string>();
const nameOf = (a: string) => names.get(a.toLowerCase());
const myName = () => (me() ? nameOf(me()!) : undefined);
const label = (a: string) => nameOf(a) ?? (isMe(a) ? "you" : short(a));
const escapeHtml = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const NAME_RE = /^[A-Za-z0-9_.\- ]{1,16}$/;
const revealed = (b: BridgeState, row: number) => ((b.revealedMask >> row) & 1) === 1;
const safeSide = (b: BridgeState, row: number) => (b.safeBits >> row) & 1;
const sideName = (s: number) => (s === 0 ? "left" : "right");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const knownAhead = (b: BridgeState, row: number) => {
  let n = 0;
  while (row + n < ROWS && revealed(b, row + n)) n++;
  return n;
};
const paid = (run: RunState | undefined, row: number) => !!run && ((run.paidRows >> row) & 1) === 1;

// The scouted answer never touches the chain in clear; this browser keeps it after decrypting.
const scoutKey = (id: bigint) => `shatter:scout:${CONTRACT.toLowerCase()}:${id}:${me()!.toLowerCase()}`;
function scoutSide(): number | null {
  if (!me() || !snap?.scout?.scouted) return null;
  const v = localStorage.getItem(scoutKey(snap.bridge.id));
  return v === null ? null : Number(v);
}

// ------------------------------------------------------------------ toast / modal

let toastTimer: number | undefined;
function toast(text: string, error = false) {
  const t = $("toast");
  t.textContent = text;
  t.className = `toast${error ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.add("hidden"), error ? 7000 : 4000);
}

function openModal(html: string) {
  $("modal-card").innerHTML = `<button class="btn small close" data-close>Close</button>${html}`;
  $("modal").classList.remove("hidden");
}
function closeModal() {
  $("modal").classList.add("hidden");
}
$("modal").addEventListener("click", (e) => {
  const el = e.target as HTMLElement;
  if (el.id === "modal" || el.closest("[data-close]")) closeModal();
});

// ------------------------------------------------------------------ rendering

function renderTop() {
  const b = snap?.bridge;
  $("bridge-id").textContent = b ? `Bridge ${b.id}` : "Bridge";
  const map = $("rowmap");
  const myRow = snap?.run?.joined && snap.run.alive ? snap.run.row : -1;
  map.innerHTML = [...Array(ROWS)]
    .map((_, r) => {
      const known = b && revealed(b, r);
      const safe = b ? safeSide(b, r) : 0;
      const scouted = !known && snap?.scout?.scouted && snap.scout.row === r ? scoutSide() : null;
      const cell = (side: number) =>
        `<span class="cell ${known ? (side === safe ? "safe" : "bad") : scouted === side ? "scout" : ""}"></span>`;
      const title = known ? `: ${sideName(safe)} is safe` : scouted !== null ? `: you scouted ${sideName(scouted)}` : ": unknown";
      return `<span class="row ${r === myRow ? "you" : ""}" title="Row ${r + 1}${title}">${cell(0)}${cell(1)}</span>`;
    })
    .join("");

  const w = $("wallet");
  if (!me()) {
    w.innerHTML = `<button class="btn small" id="connect">Connect wallet</button>`;
    $("connect").onclick = () => connect();
    return;
  }
  const sessionChip = session.registered
    ? `<span class="chip" title="Gas wallet that signs your jumps">Session<small>${session.balanceLabel} ETH</small></span>`
    : "";
  w.innerHTML = `${sessionChip}${session.registered && !session.ready ? `<button class="btn small" id="topup">Top up</button>` : ""}<button class="chip" id="me-chip" title="Change your name"><span class="swatch" style="background:${colorsFor(me()!).shirt}"></span> ${escapeHtml(myName() ?? short(me()))}</button>`;
  $("me-chip").onclick = () => nameModal();
  const top = document.getElementById("topup");
  if (top) top.onclick = () => sessionModal();
}

function renderBoard() {
  const list = $("leaders");
  const rows = snap?.leaderboard ?? [];
  if (!rows.length) {
    list.innerHTML = `<li class="empty">No one has jumped yet.</li>`;
    return;
  }
  const top = rows.slice(0, 10);
  const mine = rows.findIndex((r) => isMe(r.player));
  const item = (r: { player: string; points: number }, i: number) =>
    `<li class="${isMe(r.player) ? "me" : ""}"><span class="who"><span class="swatch" style="background:${colorsFor(r.player).shirt}"></span>${i + 1}. ${escapeHtml(label(r.player))}</span><span>${r.points}</span></li>`;
  list.innerHTML = top.map(item).join("") + (mine >= 10 ? item(rows[mine], mine) : "");
}

function renderFeed() {
  const ul = $("feed");
  if (!feedItems.length) {
    ul.innerHTML = `<li class="empty">Quiet so far. The first jump on a new row is the scary one.</li>`;
    return;
  }
  ul.innerHTML = feedItems
    .slice(0, 30)
    .map((f) => `<li class="${f.cls}">${f.html}${f.at ? `<span class="t">${ago(f.at)}</span>` : ""}</li>`)
    .join("");
}

function ago(t: number) {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? `${s}s` : `${Math.round(s / 60)}m`;
}

type Step = { label: string; state: "todo" | "active" | "done" };
let steps: Step[] = [];
function setSteps(labels: string[]) {
  steps = labels.map((l, i) => ({ label: l, state: i === 0 ? "active" : "todo" }));
  drawSteps();
}
function advance(i: number) {
  steps.forEach((s, j) => (s.state = j <= i ? "done" : j === i + 1 ? "active" : "todo"));
  drawSteps();
}
function drawSteps() {
  const ol = $("steps");
  ol.classList.toggle("hidden", !steps.length);
  ol.innerHTML = steps.map((s) => `<li class="${s.state === "todo" ? "" : s.state}">${s.label}</li>`).join("");
}

function status(main: string, sub = "") {
  $("status").innerHTML = `${main}${sub ? `<small>${sub}</small>` : ""}`;
}

function showControls(on: boolean) {
  $("controls").classList.toggle("hidden", !on);
}

function renderAction() {
  const bar = $("actionbar");
  const intro = $("intro");
  if (!CONTRACT) {
    intro.classList.remove("hidden");
    bar.classList.add("hidden");
    $("play").setAttribute("disabled", "");
    return;
  }
  if (!me() || !introDismissed) {
    intro.classList.remove("hidden");
    bar.classList.add("hidden");
    world.setChoosable(null);
    return;
  }
  intro.classList.add("hidden");
  bar.classList.remove("hidden");
  renderBanner();
  if (busy || !snap) return;

  const b = snap.bridge;
  const run = snap.run;
  steps = [];
  drawSteps();
  world.setChoosable(null);

  if (!session.ready && !directMode) {
    extras("");
    showControls(false);
    status(
      "Start a session to play",
      "One wallet approval sends a little Sepolia ETH to a gas key in this browser, so jumps don't need a popup each time.",
    );
    $("controls").classList.remove("hidden");
    // Only rebuild buttons when they change, so a poll never swaps a button out from under a click.
    if (!document.getElementById("session-start")) {
      $("controls").innerHTML = `<button class="btn primary" id="session-start">Start session</button><button class="btn" id="direct">Play with wallet popups</button>`;
    }
    $("session-start").onclick = () => sessionModal();
    $("direct").onclick = () => {
      directMode = true;
      restoreControls();
      renderAction();
    };
    return;
  }
  restoreControls();

  if (run?.joined && !run.alive) {
    showControls(false);
    status(
      `You fell through row ${run.row + 1}.`,
      "Everyone can see that row now, you included. Start again from row 1. Rows you were already paid for give nothing; new rows still pay.",
    );
    extras(`<button class="btn primary" id="respawn">Try again <kbd>R</kbd></button>`);
    $("respawn").onclick = () => respawn();
    return;
  }
  if (run && run.row >= ROWS) {
    showControls(false);
    extras("");
    status(`You crossed bridge ${b.id}.`, `${run.points} points on this bridge. Watch the others, or open the next bridge once every row is known.`);
    return;
  }
  const row = run?.row ?? 0;
  const known = revealed(b, row);
  const scout = snap.scout;
  const myScout = scout?.scouted && scout.row === row ? scoutSide() : null;
  showControls(true);
  status(
    `Row ${row + 1} of ${ROWS}`,
    known
      ? `Someone already found the safe side here (${sideName(safeSide(b, row))}). ${paid(run, row) ? "You were paid for this row already: +0" : "Safe step: +10"}`
      : myScout !== null
        ? `Your scout says the ${sideName(myScout)} panel holds. Only you know that. Jump on it: +100.`
        : "Nobody has stepped on this row. Survive it: +100. Fall: +25, and the row is revealed for everyone.",
  );
  const buttons: string[] = [];
  const ahead = knownAhead(b, row);
  if (ahead >= 2 || (ahead === 1 && row + 1 === ROWS))
    buttons.push(`<button class="btn" id="walk">Walk ${ahead} known row${ahead > 1 ? "s" : ""} <kbd>W</kbd></button>`);
  if (!scout?.scouted && b.revealedMask !== 0xff) buttons.push(`<button class="btn gold" id="scout">Scout a row <kbd>S</kbd></button>`);
  else if (scout?.scouted && !revealed(b, scout.row) && scoutSide() === null)
    buttons.push(`<button class="btn gold" id="read-scout">Read my scout of row ${scout.row + 1}</button>`);
  extras(buttons.join(""));
  const on = (id: string, f: () => void) => {
    const el = document.getElementById(id);
    if (el) el.onclick = f;
  };
  on("walk", walk);
  on("scout", scoutModal);
  on("read-scout", readScout);
  world.setChoosable(row, (side) => pick(side, true));
  world.setSelected(selected === null ? null : row, selected);
  $("pick-left").classList.toggle("selected", selected === 0);
  $("pick-right").classList.toggle("selected", selected === 1);
  ($("jump") as HTMLButtonElement).disabled = selected === null;
}

let extrasHtml = "";
function extras(html: string) {
  if (html === extrasHtml) return;
  extrasHtml = html;
  $("extras").innerHTML = html;
}

function renderBanner() {
  let el = document.getElementById("banner");
  const b = snap?.bridge;
  const complete = b && b.revealedMask === 0xff && !b.closed;
  if (!complete) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement("div");
    el.id = "banner";
    el.className = "banner panel";
    $("hud").appendChild(el);
  }
  const html = `Every row of bridge ${b!.id} is known.<button class="btn small primary" id="next-bridge">Open bridge ${b!.id + 1n}</button>`;
  if (el.dataset.html !== html) {
    el.dataset.html = html;
    el.innerHTML = html;
    $("next-bridge").onclick = () => openNextBridge();
  }
}

let directMode = false;
const controlsHtml = $("controls").innerHTML;
function restoreControls() {
  if (!document.getElementById("jump")) {
    $("controls").innerHTML = controlsHtml;
    bindControls();
  }
}

function renderAll() {
  renderTop();
  renderBoard();
  renderFeed();
  renderAction();
}

// ------------------------------------------------------------------ polling

function brokenPanels(falls: Fall[]) {
  return new Set(falls.map((f) => `${f.row}:${f.side}`));
}

function syncScout(b: BridgeState, scout?: Scout) {
  const side = scout?.scouted && !revealed(b, scout.row) ? scoutSide() : null;
  world.setScout(side === null ? null : scout!.row, side);
}

async function poll() {
  if (!CONTRACT) return;
  try {
    const s = await readSnapshot(me());
    if (me()) await session.refresh();
    patchSnapshot(s);
    const changed = s.bridge.id !== lastBridgeId;
    snap = s;
    names = s.names;
    if (me()) world.setMe(me(), myName() ?? "you");
    world.setBridge(s.bridge.revealedMask, s.bridge.safeBits, brokenPanels(s.falls), changed);
    world.syncRunners(s.runners, s.bridge.safeBits, label);
    world.syncGhosts(s.bridge.id, s.falls, label);
    syncScout(s.bridge, s.scout);
    if (changed) {
      if (lastBridgeId !== undefined) toast(`Bridge ${s.bridge.id} is open. New pattern, nobody knows it.`);
      lastBridgeId = s.bridge.id;
      world.resetCracks();
      selected = null;
      if (me() && !busy) world.placeMe(0, s.bridge.safeBits);
    }
    if (me() && !busy && s.run) {
      if (s.run.pending && !inflight) resumePending(s.bridge, s.run);
      else if (!changed && s.run.alive) world.placeMe(s.run.row, s.bridge.safeBits);
      else if (!s.run.alive && s.run.joined && world.me?.mode !== "fall") world.hideMe();
    }
    renderAll();
    settleStale(s.bridge, s.runners);
  } catch (e) {
    console.warn("poll failed", e);
  }
}

// Anyone may settle a jump. If another player left mid-decryption, finish it for them after a while.
const pendingSince = new Map<string, number>();
let settlingOther = false;
async function settleStale(b: BridgeState, runners: Runner[]) {
  const now = Date.now();
  for (const r of runners) {
    const key = `${b.id}:${r.player.toLowerCase()}`;
    if (!r.pending || isMe(r.player)) {
      pendingSince.delete(key);
      continue;
    }
    if (!pendingSince.has(key)) pendingSince.set(key, now);
    if (settlingOther || busy || !session.ready || now - pendingSince.get(key)! < 45_000) continue;
    settlingOther = true;
    try {
      const run = await readRun(b.id, r.player);
      if (run.pending) {
        const res = await publicDecrypt(run.pendingHandle, undefined, 60_000);
        await session.send("resolve", [b.id, r.player, res.abiEncodedClearValues, res.decryptionProof]);
      }
    } catch (e) {
      console.warn("settle other failed", e);
    } finally {
      pendingSince.set(key, Date.now());
      settlingOther = false;
    }
    break;
  }
}

async function pollFeed() {
  if (!CONTRACT) return;
  try {
    const head = await publicClient.getBlockNumber({ cacheTime: 0 });
    if (feedFrom === undefined) {
      const back = head > 3000n ? head - 3000n : 0n;
      feedFrom = back > DEPLOY_BLOCK ? back : DEPLOY_BLOCK;
    }
    const getLogs = (toBlock: bigint) =>
      publicClient.getContractEvents({ address: CONTRACT, abi: ABI, fromBlock: feedFrom, toBlock } as never) as unknown as Promise<
        { eventName: string; args: Record<string, unknown> }[]
      >;
    // The load-balanced RPC may route getLogs to a node a block or two behind; fall back to a slightly older head.
    let latest = head;
    let logs;
    try {
      logs = await getLogs(latest);
    } catch {
      latest = head - 2n;
      if (latest < feedFrom) return;
      logs = await getLogs(latest);
    }
    feedFrom = latest + 1n;
    for (const l of logs) addFeed(l.eventName, l.args, feedLive);
    feedLive = true;
    renderFeed();
  } catch (e) {
    console.warn("feed failed", e);
  }
}

function addFeed(name: string, a: Record<string, unknown>, live: boolean) {
  const who = a.player ? `<b>${escapeHtml(label(a.player as string))}</b>` : "";
  const row = typeof a.row === "number" ? a.row + 1 : Number(a.row ?? 0) + 1;
  const at = live ? Date.now() : undefined;
  let item: { html: string; cls: string } | undefined;
  switch (name) {
    case "Landed":
      item = { html: `${who} landed on row ${row}, ${sideName(Number(a.side))}`, cls: "" };
      break;
    case "Fell":
      item = { html: `${who} fell through row ${row}, ${sideName(Number(a.side))}`, cls: "fell" };
      if (live && !isMe(a.player as string)) world.remoteFall(a.player as string, Number(a.row), Number(a.side));
      break;
    case "Crossed":
      item = { html: `${who} crossed${a.first ? " first" : ""}`, cls: "cross" };
      if (live && !isMe(a.player as string)) world.confetti();
      break;
    case "Respawned":
      item = { html: `${who} is back at the start for another try`, cls: "" };
      break;
    case "Scouted":
      item = { html: `${who} scouted row ${row}. Only they know what they saw`, cls: "scout" };
      break;
    case "BridgeCreated":
      item = { html: `Bridge ${a.id} built with a fresh encrypted pattern`, cls: "" };
      break;
    case "BridgeVerified":
      item = { html: `Bridge ${a.id} verified against its ciphertext`, cls: "cross" };
      break;
  }
  if (item) feedItems.unshift({ ...item, at });
}

// ------------------------------------------------------------------ actions

async function connect() {
  if (!hasWallet()) return toast("No wallet found. Install MetaMask, then reload.", true);
  try {
    await session.connect();
    world.setMe(me());
    world.followMe(true);
    introDismissed = true;
    warmUp();
    await poll();
  } catch (e) {
    toast(errorText(e), true);
  }
}

function nameModal() {
  openModal(`
    <h1>Your name</h1>
    <p>Other players see it above your avatar, in the feed and on the leaderboard. It is stored onchain.</p>
    <div class="field"><input id="name" class="wide" maxlength="16" placeholder="Your name" value="${escapeHtml(myName() ?? "")}" /></div>
    <p class="muted">1–16 characters: letters, digits, spaces, _ - and .</p>
    <div class="actions"><button class="btn primary" id="name-go">Save name</button></div>`);
  $("name-go").onclick = async () => {
    const name = ($("name") as HTMLInputElement).value.trim();
    if (!NAME_RE.test(name)) return toast("Names are 1–16 letters, digits, spaces, _ - or .", true);
    const btn = $<HTMLButtonElement>("name-go");
    btn.disabled = true;
    btn.textContent = "Saving…";
    try {
      await session.send("setName", [name]);
      closeModal();
      toast(`Saved. You are ${name} now.`);
      await poll();
    } catch (e) {
      btn.disabled = false;
      btn.textContent = "Save name";
      toast(errorText(e), true);
    }
  };
}

async function sessionModal() {
  const bal = await session.ownerBalance();
  openModal(`
    <h1>Start a session</h1>
    <p>Your browser keeps a small gas key for this game. One approval registers it to your wallet and sends it
    some Sepolia ETH. After that, every jump is signed by the gas key, so there are no popups mid-game.</p>
    <p>Points and lives always belong to your wallet, ${short(me())}, not to the gas key.</p>
    <div class="field"><input id="name" class="wide" maxlength="16" placeholder="Your name" value="${escapeHtml(myName() ?? "")}" />
    <span class="muted">Shown on the bridge and the leaderboard</span></div>
    <div class="field"><input id="fund" value="${session.suggestedFund}" inputmode="decimal" /> Sepolia ETH
    <span class="muted">Your balance: ${(Number(bal) / 1e18).toFixed(4)}</span></div>
    <p class="muted">Need test ETH? Try a Sepolia faucet such as <a href="https://cloud.google.com/application/web3/faucet/ethereum/sepolia" target="_blank" rel="noopener">Google Cloud</a>
    or <a href="https://sepolia-faucet.pk910.de" target="_blank" rel="noopener">pk910</a>.</p>
    <div class="actions"><button class="btn primary" id="fund-go">Approve in wallet</button></div>`);
  $("fund-go").onclick = async () => {
    const btn = $<HTMLButtonElement>("fund-go");
    btn.disabled = true;
    btn.textContent = "Waiting for the wallet…";
    try {
      const name = ($("name") as HTMLInputElement).value.trim();
      if (name && !NAME_RE.test(name)) throw new Error("Names are 1–16 letters, digits, spaces, _ - or .");
      await session.start(($("fund") as HTMLInputElement).value || session.suggestedFund);
      closeModal();
      toast("Session ready. Pick a panel.");
      directMode = false;
      // The name is a separate small transaction; don't make the player wait for it.
      if (name && name !== myName())
        session
          .send("setName", [name])
          .then(() => poll())
          .catch((e) => toast(errorText(e), true));
      await poll();
    } catch (e) {
      btn.disabled = false;
      btn.textContent = "Approve in wallet";
      toast(errorText(e), true);
    }
  };
}

function pick(side: number, fromClick = false) {
  if (busy || !introDismissed || !me() || !(session.ready || directMode)) return;
  if (fromClick && selected === side) return jump();
  selected = side;
  renderAction();
}

async function jump() {
  if (busy || !introDismissed || selected === null || !snap || !me() || !(session.ready || directMode)) return;
  const b = snap.bridge;
  const run = snap.run;
  const row = run?.row ?? 0;
  const side = selected;
  if (run?.joined && (!run.alive || run.row >= ROWS || run.pending)) return;
  if (revealed(b, row) && safeSide(b, row) !== side) {
    return toast(`Row ${row + 1} is known: the ${sideName(side)} panel breaks. Pick the ${sideName(side ^ 1)} one.`);
  }

  busy = true;
  selected = null;
  world.setChoosable(null);
  world.setSelected(null, null);
  world.followMe(true);
  showControls(false);
  const pioneer = !revealed(b, row);
  if (!pioneer && session.usesBurner) {
    // The outcome is public already: land now, let the transaction catch up.
    const pts = (paid(run, row) ? 0 : 10) + (row === ROWS - 1 ? crossBonus(b) : 0);
    expectNext(b.id, { row: row + 1, alive: true, addPoints: pts, addPaid: 1 << row });
    background(session.send("jump", [side]));
    await world.jumpMe(row, side);
    await finish(b.id, row, side, true, pts);
    return;
  }
  setSteps(pioneer ? ["Jump sent", "Confirmed", "Zama decrypts"] : ["Jump sent", "Confirmed"]);
  status(pioneer ? "Jumping onto an unknown panel…" : "Jumping…", session.usesBurner ? "" : "Confirm the transaction in your wallet.");
  const landed = world.jumpMe(row, side);

  try {
    await session.send("jump", [side]);
    advance(0);
    await landed;
    if (!pioneer) {
      advance(1);
      await finish(b.id, row, side, true, (paid(run, row) ? 0 : 10) + (row === ROWS - 1 ? crossBonus(b) : 0), false);
      return;
    }
    advance(1);
    const r = await readRun(b.id, me()!);
    await decryptAndSettle(b.id, r, row, side);
  } catch (e) {
    toast(errorText(e), true);
    world.placeMe(row, b.safeBits);
    busy = false;
    steps = [];
    await poll();
  }
}

let resuming = false;
async function resumePending(b: BridgeState, run: RunState) {
  if (resuming || busy) return;
  resuming = true;
  busy = true;
  showControls(false);
  world.followMe(true);
  world.me?.hoverAt(world.panelPoint(run.row, run.pendingSide));
  setSteps(["Jump sent", "Confirmed", "Zama decrypts", "Settled"]);
  advance(1);
  try {
    await decryptAndSettle(b.id, run, run.row, run.pendingSide);
  } catch (e) {
    toast(errorText(e), true);
    busy = false;
  } finally {
    resuming = false;
  }
}

async function decryptAndSettle(id: bigint, run: RunState, row: number, side: number) {
  if (!run.pending) {
    // Someone else settled it already.
    const r = await readRun(id, me()!);
    await finish(id, row, side, r.alive, 0, false);
    return;
  }
  status("The panel creaks…", "The Zama KMS is decrypting one bit: does this panel hold?");
  let crack = 0.25;
  let ticks = 0;
  const creak = setInterval(() => {
    crack = Math.min(0.7, crack + 0.03);
    world.setCrack(row, side, crack);
    if (ticks++ % 3 === 0) sfx.creak();
  }, 400);
  let res;
  try {
    res = await publicDecrypt(run.pendingHandle, (n) => {
      if (n > 1) status("The panel creaks…", `Still decrypting (attempt ${n}). The coprocessor can take a few blocks.`);
    });
  } finally {
    clearInterval(creak);
  }
  advance(2);
  const ok = res.value === true || res.value === "true" || res.value === 1n;
  // The KMS answer is final; recording it onchain can happen behind the player's next move.
  const pts = ok ? 100 + (row === ROWS - 1 ? crossBonus(snap!.bridge) : 0) : 25;
  expectNext(id, { row: ok ? row + 1 : row, alive: ok, addPoints: pts, addPaid: ok ? 1 << row : 0, reveal: [row, ok ? side : side ^ 1] });
  background(session.send("resolve", [id, me()!, res.abiEncodedClearValues, res.decryptionProof]), /NothingPending/);
  await finish(id, row, side, ok, pts, true, true);
}

/**
 * Show the outcome of a jump on `row`. `pts` is what the contract pays for it. With `optimistic`, the transaction
 * that records it is still in flight and the caller has already recorded the expected state.
 */
async function finish(id: bigint, row: number, side: number, ok: boolean, pts: number, optimistic = true, pioneer = false) {
  const last = row === ROWS - 1;
  if (ok) {
    world.setOverride(row, side, "safe");
    world.setOverride(row, side ^ 1, "unsafe");
    world.setCrack(row, side, 0);
    world.landMe();
    if (pioneer) world.shake(0.25);
    status(`Row ${row + 1} holds.`, last ? "" : "Keep going, or wait and let someone else find the next row.");
    if (last) {
      world.me?.jumpTo(world.standPoint(me()!, ROWS, 0), "cheer");
      world.confetti();
    }
  } else {
    status(`Row ${row + 1} shattered.`);
    world.shatter(row, side);
    world.shake(0.7);
  }
  popPoints(pts);
  steps = [];
  drawSteps();
  await sleep(ok ? (last ? 900 : 250) : 2300);
  if (!ok) world.hideMe();
  busy = false;
  if (optimistic && snap) renderAll();
  else await poll();
  const run = snap?.run;
  if (!ok) resultModal("fell", id, row, run);
  else if (last) resultModal("cross", id, row, run);
}

function resultModal(kind: "fell" | "cross", id: bigint, row: number, run?: RunState) {
  const pts = run?.points ?? 0;
  if (kind === "fell")
    openModal(`<div class="result-big fell">Shattered</div>
      <p>You fell through row ${row + 1} of bridge ${id}. That row is now revealed for everyone behind you, and your ghost stays under the hole.</p>
      <p>${pts} points on this bridge so far. Start again from row 1 and use what you now know.</p>
      <div class="actions"><button class="btn primary" id="again">Try again</button><button class="btn" data-close>Watch for a bit</button></div>`);
  if (kind === "fell") $("again").onclick = () => (closeModal(), respawn());
  else
    openModal(`<div class="result-big cross">Crossed</div>
      <p>You made it over bridge ${id}${snap?.bridge.firstCrosser && isMe(snap.bridge.firstCrosser) ? ", and you were the first" : ""}.</p>
      <p>${pts} points on this bridge.</p>
      <div class="actions"><button class="btn primary" data-close>Nice</button></div>`);
}

async function openNextBridge() {
  if (!me()) return connect();
  const btn = document.getElementById("next-bridge") as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  try {
    await session.send("closeBridge", []);
    toast("Old pattern published for verification. New bridge built.");
  } catch (e) {
    toast(errorText(e), true);
  }
  await poll();
}

async function respawn() {
  if (busy || !snap || !me() || !(session.ready || directMode)) return;
  const run = snap.run;
  if (!run?.joined || run.alive || run.pending) return;
  if (session.usesBurner) {
    expectNext(snap.bridge.id, { row: 0, alive: true, addPoints: 0 });
    background(session.send("respawn", []));
    world.placeMe(0, snap.bridge.safeBits);
    world.followMe(true);
    renderAll();
    return;
  }
  busy = true;
  extras("");
  status("Climbing back to the start…", "Confirm the transaction in your wallet.");
  try {
    await session.send("respawn", []);
    world.placeMe(0, snap.bridge.safeBits);
    world.followMe(true);
  } catch (e) {
    toast(errorText(e), true);
  }
  busy = false;
  await poll();
}

async function walk() {
  if (busy || !snap || !me() || !(session.ready || directMode)) return;
  const b = snap.bridge;
  const run = snap.run;
  if (run?.joined && (!run.alive || run.pending || run.row >= ROWS)) return;
  const row = run?.row ?? 0;
  const n = knownAhead(b, row);
  if (!n) return;
  busy = true;
  selected = null;
  world.setChoosable(null);
  world.setSelected(null, null);
  world.followMe(true);
  showControls(false);
  extras("");
  const crosses = row + n >= ROWS;
  let pts = crosses ? crossBonus(b) : 0;
  let paidBits = 0;
  for (let r = row; r < row + n; r++) {
    if (!paid(run, r)) pts += 10;
    paidBits |= 1 << r;
  }
  status(`Walking ${n} known row${n > 1 ? "s" : ""}…`, session.usesBurner ? "One transaction for the whole walk." : "Confirm the transaction in your wallet.");
  let ok = true;
  if (session.usesBurner) {
    expectNext(b.id, { row: row + n, alive: true, addPoints: pts, addPaid: paidBits });
    background(session.send("walkKnown", []));
    await world.walkMe(row, row + n, b.safeBits);
  } else {
    setSteps(["Walk sent", "Confirmed"]);
    const anim = world.walkMe(row, row + n, b.safeBits);
    try {
      await session.send("walkKnown", []);
      advance(0);
      await anim;
      advance(1);
    } catch (e) {
      ok = false;
      toast(errorText(e), true);
      world.placeMe(row, b.safeBits);
    }
  }
  if (ok) {
    popPoints(pts);
    if (crosses) world.confetti();
  }
  busy = false;
  steps = [];
  if (expect) renderAll();
  else await poll();
  if (ok && crosses) resultModal("cross", b.id, ROWS - 1, snap?.run);
}

function scoutModal() {
  if (busy || !snap || !me() || !(session.ready || directMode)) return;
  const b = snap.bridge;
  if (snap.scout?.scouted) return;
  const rows = [...Array(ROWS).keys()].filter((r) => !revealed(b, r));
  openModal(`
    <h1>Scout one row</h1>
    <p>Pick a row nobody has revealed. The contract reads that one bit of the encrypted pattern and gives
    decryption rights to you alone. Zama's KMS then re-encrypts the answer to a key that exists only in this browser.</p>
    <p>Other players will see that you scouted, and which row, but not what you saw. You get one scout per bridge.</p>
    <div class="row-pick">${[...Array(ROWS).keys()]
      .map((r) => `<button class="btn" data-row="${r}" ${rows.includes(r) ? "" : "disabled"}>Row ${r + 1}</button>`)
      .join("")}</div>
    <p class="muted">A row just ahead of you is the safest bet: walk there, then pioneer it for +100.</p>`);
  document.querySelectorAll<HTMLButtonElement>("[data-row]").forEach((btn) => {
    btn.onclick = () => {
      closeModal();
      doScout(Number(btn.dataset.row));
    };
  });
}

async function doScout(row: number) {
  if (busy || !snap || !me()) return;
  const id = snap.bridge.id;
  busy = true;
  showControls(false);
  extras("");
  world.setChoosable(null);
  setSteps(["Scout sent", "Confirmed", "Private decrypt"]);
  status(`Scouting row ${row + 1}…`, session.usesBurner ? "The contract checks one encrypted bit for you." : "Confirm the transaction in your wallet.");
  const byBurner = session.usesBurner;
  try {
    await session.send("scout", [row]);
    advance(0);
    localStorage.setItem(`${scoutKey(id)}:by`, byBurner ? "burner" : "wallet");
    await poll();
    advance(1);
    busy = true;
    await decryptScout(id, row, byBurner);
    advance(2);
  } catch (e) {
    toast(errorText(e), true);
  }
  busy = false;
  steps = [];
  await poll();
}

async function readScout() {
  if (busy || !snap?.scout?.scouted || !me()) return;
  const id = snap.bridge.id;
  const by = localStorage.getItem(`${scoutKey(id)}:by`);
  busy = true;
  extras("");
  try {
    // Without a record of who scouted, ask the wallet: the owner is always granted access.
    await decryptScout(id, snap.scout.row, by === "burner" && session.registered);
  } catch (e) {
    // The session key may not be the one that scouted. The wallet is always allowed too.
    try {
      await decryptScout(id, snap.scout.row, false);
    } catch {
      toast(errorText(e), true);
    }
  }
  busy = false;
  await poll();
}

async function decryptScout(id: bigint, row: number, byBurner: boolean) {
  const sc = snap?.scout;
  if (!sc?.scouted) throw new Error("No scout found for this bridge yet. Try again in a moment.");
  const title = `Reading your scout of row ${row + 1}…`;
  status(title, "Loading the Zama SDK for private decryption.");
  const isRight = await userDecryptBool(sc.handle, session.signer(byBurner), (n) => {
    if (n === 0) status(title, byBurner ? "Signing the request with your session key." : "Sign the request in your wallet. It costs nothing.");
    else if (n === 1) status(title, "The Zama KMS is re-encrypting the answer for you only.");
    else status(title, `Still waiting for the KMS (attempt ${n}).`);
  });
  const side = isRight ? 1 : 0;
  localStorage.setItem(scoutKey(id), String(side));
  sfx.scout();
  world.setScout(row, side);
  openModal(`
    <h1>Row ${row + 1}</h1>
    <div class="scout-answer">The ${sideName(side)} panel holds.</div>
    <p>Only you can see this. It is marked in gold on the bridge and on the row map.</p>
    <p class="muted">Get to row ${row + 1} and jump on it as a pioneer for +100. If someone else reaches it first, they reveal it for everyone.</p>
    <div class="actions"><button class="btn primary" data-close>Got it</button></div>`);
}

// ------------------------------------------------------------------ fairness

async function fairModal() {
  const current = snap?.bridge.id ?? 1n;
  const closed: BridgeState[] = [];
  for (let i = current - 1n; i >= 1n && closed.length < 8; i--) closed.push(await readBridge(i));
  const rows = closed
    .map(
      (b) =>
        `<tr><td>Bridge ${b.id}</td><td>${b.crossers} crossed, ${b.falls} fell</td><td>${
          b.verified ? "Verified onchain" : `<button class="btn small" data-verify="${b.id}">Verify</button>`
        }</td></tr>`,
    )
    .join("");
  openModal(`
    <h1>How it's fair</h1>
    <ol>
      <li>When a bridge is built, the contract asks the Zama coprocessor for a random byte with <code>FHE.randEuint8()</code>.
      Each bit is the safe side of one row. It is stored only as a ciphertext; no key that can open it exists in one place.</li>
      <li>When you jump onto an unknown row, the contract compares your side with that hidden bit while it is still encrypted.</li>
      <li>Only the yes/no answer is marked for public decryption. Zama's threshold KMS decrypts it and signs the result; the
      contract checks those signatures with <code>FHE.checkSignatures</code> before it moves you.</li>
      <li>Scouting uses user decryption: the contract computes one bit on the ciphertext and calls <code>FHE.allow</code> for
      you only. The KMS checks your signed request and re-encrypts the bit to a key made in your browser, so nobody else can read it.</li>
      <li>When every row is known, anyone can publish the whole byte and verify that it matches every row revealed during play.</li>
    </ol>
    <p>The contract has no owner and no function that reads or changes the pattern.
    <a href="${EXPLORER}/address/${CONTRACT}#code" target="_blank" rel="noopener">Read the contract</a>.</p>
    ${closed.length ? `<table class="bridges">${rows}</table><div id="verify-out"></div>` : `<p class="muted">No bridge has been completed yet. Once all eight rows of a bridge are known, it shows up here for verification.</p>`}
  `);
  document.querySelectorAll<HTMLButtonElement>("[data-verify]").forEach((btn) => {
    btn.onclick = () => verify(BigInt(btn.dataset.verify!), btn);
  });
}

async function verify(id: bigint, btn: HTMLButtonElement) {
  btn.disabled = true;
  btn.textContent = "Decrypting…";
  const out = $("verify-out");
  try {
    const b = await readBridge(id);
    const handle = (await readPathHandle(id)) as Hex;
    const res = await publicDecrypt(handle, undefined, 90_000);
    const path = Number(res.value);
    const bits = [...Array(ROWS)]
      .map((_, r) => {
        const bit = (path >> r) & 1;
        const match = bit === ((b.safeBits >> r) & 1);
        return `<span class="${match ? "ok" : "bad"}" title="Row ${r + 1}">${bit ? "R" : "L"}</span>`;
      })
      .join("");
    out.innerHTML = `<p>Decrypted pattern of bridge ${id} (safe side per row), checked against what players revealed:</p><div class="bits">${bits}</div>`;
    if (me()) {
      btn.textContent = "Recording…";
      const hash = await session.send("verifyBridge", [id, res.abiEncodedClearValues, res.decryptionProof]);
      out.innerHTML += `<p>Verified onchain. <a href="${EXPLORER}/tx/${hash}" target="_blank" rel="noopener">See the transaction</a>.</p>`;
      btn.textContent = "Verified";
    } else {
      btn.textContent = "Checked";
      out.innerHTML += `<p class="muted">Connect a wallet to record the verification onchain.</p>`;
    }
  } catch (e) {
    btn.disabled = false;
    btn.textContent = "Verify";
    toast(errorText(e), true);
  }
}

// ------------------------------------------------------------------ wiring

function bindControls() {
  $("pick-left").onclick = () => pick(0);
  $("pick-right").onclick = () => pick(1);
  $("jump").onclick = () => jump();
}
bindControls();

$("play").onclick = () => {
  if (!me()) connect();
  else {
    introDismissed = true;
    world.followMe(true);
    renderAll();
  }
};
$("fair-open").onclick = () => fairModal();
$("fair-top").onclick = () => fairModal();
const soundLabel = (m: boolean) => ($("sound").textContent = m ? "Sound off" : "Sound on");
soundLabel(sfx.isMuted());
sfx.onMuteChange(soundLabel);
sfx.unlockOnGesture();
$("sound").onclick = () => sfx.toggleMute();

addEventListener("keydown", (e) => {
  if (!$("modal").classList.contains("hidden")) {
    if (e.key === "Escape") closeModal();
    return;
  }
  if ((e.target as HTMLElement).tagName === "INPUT") return;
  if (e.key === "a" || e.key === "A" || e.key === "ArrowLeft") pick(0);
  if (e.key === "d" || e.key === "D" || e.key === "ArrowRight") pick(1);
  if (e.key === "w" || e.key === "W") document.getElementById("walk") && walk();
  if (e.key === "s" || e.key === "S") document.getElementById("scout") && scoutModal();
  if (e.key === "r" || e.key === "R") document.getElementById("respawn") && respawn();
  if (e.key === "m" || e.key === "M") sfx.toggleMute();
  if (e.key === " " || e.key === "Enter") {
    e.preventDefault();
    jump();
  }
});

async function boot() {
  // The Zama SDK downloads its wasm, public key and CRS (several MB) before the first decryption: start right away.
  if (CONTRACT) warmUp();
  if (!CONTRACT) {
    $("intro").querySelector("p")!.innerHTML +=
      "<br/><br/><b>The contract address is not configured yet.</b> Deploy the contract, then rebuild the site.";
    renderAll();
    return;
  }
  const addr = await session.tryReconnect().catch(() => undefined);
  if (addr) {
    // Returning player: skip the intro and go straight to the bridge.
    world.setMe(addr);
    world.followMe(true);
    introDismissed = true;
    warmUp();
  }
  session.onAccountChange(() => location.reload());
  await poll();
  await pollFeed();
  renderAll();
  setInterval(poll, 4000);
  setInterval(pollFeed, 6000);
  setInterval(renderFeed, 15000);
}

boot();
