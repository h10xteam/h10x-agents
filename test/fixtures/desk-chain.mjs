// What the chain answered on 4 Dec 2026 (Hedera testnet, eth_call), for the desk tests: the H10X Index testnet vault,
// its SaucerSwap V1 pools and the H10X V2 pool. QuoterV2 is modelled (pool price, 0.3% fee, no price impact), since
// the ladder amounts depend on the price read.

import { strip } from "../../agents/lib/abi.mjs";

export const DESK = {
  vault: "0.0.10872949",
  quote: "0.0.10754526",
  h10x: "0.0.10872951",
  pool: "0x37003a75652e2424268528077230259bff8ca125",
  poolFee: 3000,
  quoterV2: "0.0.1390002",
  rebalancer: "Worker-Claude",
  keeper: "Worker-Sonnet",
  gasHbar: { rebalance: 1.6, keeper: 0.7 },
  tokens: {
    "0.0.10754526": { symbol: "tWHBAR", decimals: 8 },
    "0.0.10754527": { symbol: "tSAUCE", decimals: 6 },
    "0.0.10754528": { symbol: "tDOVU", decimals: 8 },
    "0.0.10754531": { symbol: "tPACK", decimals: 6 },
    "0.0.10754533": { symbol: "tGIB", decimals: 8 },
    "0.0.10754534": { symbol: "tBONZO", decimals: 8 },
    "0.0.10759263": { symbol: "tWBTC", decimals: 8 },
    "0.0.10759264": { symbol: "tWETH", decimals: 8 },
    "0.0.10759267": { symbol: "tDAVINCI", decimals: 9 },
    "0.0.10872951": { symbol: "H10X", decimals: 8 },
  },
};

const VAULT = "0x0000000000000000000000000000000000a5e875";
const ROUTER = "0x0000000000000000000000000000000000004b40";
const FACTORY = "0x00000000000000000000000000000000000026e7";
const QUOTER = "0x00000000000000000000000000000000001535b2";
const w = (h) => strip(h).padStart(64, "0");

export const TOKENS = ["a419de", "a42c5f", "a419df", "a42c60", "a419e6", "a419e0", "a419e5", "a419e3", "a42c63"];
export const BALANCES = ["5cd1a85243f", "44969c", "2bf901d776", "5a9410b", "23f28fca008e", "ca2fe7a59910", "65a65022f134", "2b05872f04", "21b9294f30805"].map((h) => BigInt("0x" + h));
const SUPPLY = BigInt("0x25304fa484f");
const basketHex = (balances) =>
  "0x" + ["60", "1a0", "2e0", "9", ...TOKENS, "9", "846", "629", "41b", "41b", "41b", "41b", "41b", "20d", "20d", "9", ...balances.map((b) => b.toString(16))].map(w).join("");

// pair per component (getPair(component, tWHBAR)) and its reserves (token0 = tWHBAR, the lower address)
const PAIRS = {
  a42c5f: ["b08a2342e04ec242b97aab98e9785b713a8419c5", "4e80110beae", "47b9aa"],
  a419df: ["f566e71315e887fc1376e7396c13719776d473d3", "3e4d538ca18", "42691b2523"],
  a42c60: ["5cb1bda9037cb330a854b26ea170d90da61ddcdd", "49a47283ffe", "95dc401"],
  a419e6: ["47f1b890c8e76e9baaf1607411e41b0b935c1425", "31350449453", "40a8ae5d6ca1"],
  a419e0: ["accbbf7bd9b89d018c45f7ae093d323e89a7a14a", "3d1491c8b50", "130cfc9f6fa83"],
  a419e5: ["c2f50160e6961d39d53a86fc6a4f0df506cc814b", "3ecbe8d1d02", "a14c86123075"],
  a419e3: ["7a3313a8069b9cb7f1e7eab2ea2b476a45422039", "42e4babfc58", "8c6da39583"],
  a42c63: ["d45400fd7dfdde7e6a5ce4959d4f1a96bc579c30", "3c1cb8b33b9", "740feec629ee0"],
};

export const SQRT_PRICE_X96 = BigInt("0x4d866217e19b3f193ad99767");
const SLOT0 = "0x" + [SQRT_PRICE_X96.toString(16), "f".repeat(58) + "ffa2ab", "0", "1", "1", "66", "1"].map(w).join("");

// tWHBAR raw per H10X raw in the V2 pool (H10X is token1): 1 / (sqrtP/2^96)^2
const POOL_PRICE = 1 / (Number(SQRT_PRICE_X96) / 2 ** 96) ** 2;

const W = "a419de";
function v1(amountIn, rIn, rOut) {
  const a = amountIn * 997n;
  return (a * rOut) / (rIn * 1000n + a);
}

export function chainCall({ reserves = PAIRS, poolPrice = POOL_PRICE, calls = [], rebalancer = "a43a7c", balances = BALANCES } = {}) {
  const BASKET = basketHex(balances);
  const reservesOf = (token) => {
    const p = reserves[token];
    return { rW: BigInt("0x" + p[1]), rC: BigInt("0x" + p[2]) };
  };
  return async (to, data) => {
    const t = strip(to).toLowerCase().padStart(40, "0");
    const d = strip(data).toLowerCase();
    const sel = d.slice(0, 8);
    calls.push({ to: t, sel });
    const at = (addr) => t === strip(addr).toLowerCase();
    if (at(VAULT)) {
      if (sel === "092118e2" || sel === "2711be44") {
        const shares = BigInt("0x" + d.slice(8, 72));
        const fee = (shares * 50n) / 10000n;
        if (sel === "092118e2") {
          const need = balances.map((b) => (b * shares + SUPPLY - 1n) / SUPPLY);
          return "0x" + w("40") + w((shares - fee).toString(16)) + w("9") + need.map((x) => w(x.toString(16))).join("");
        }
        const outs = balances.map((b) => (b * (shares - fee)) / SUPPLY);
        return "0x" + w("20") + w("9") + outs.map((x) => w(x.toString(16))).join("");
      }
      const v = { cd6ef2b0: BASKET, "18160ddd": "25304fa484f", "97c8bcc1": "32", "09f6442c": "32", "4656988b": "7d0", dd64d24d: "d", c691af92: "0", "01d22ccd": rebalancer, "714981e0": "4b40", "502f7446": "159398" }[sel];
      if (v === undefined) throw new Error(`vault: unexpected call ${sel}`);
      return v.startsWith("0x") ? v : "0x" + w(v);
    }
    if (at(ROUTER) && sel === "c45a0155") return "0x" + w("26e7");
    if (at(ROUTER) && sel === "d06ca61f") {
      const amountIn = BigInt("0x" + d.slice(8, 72));
      const n = Number(BigInt("0x" + d.slice(136, 200)));
      const path = Array.from({ length: n }, (_, i) => d.slice(200 + i * 64, 264 + i * 64).replace(/^0+/, ""));
      const amounts = [amountIn];
      for (let i = 0; i + 1 < path.length; i++) {
        const [a, b] = [path[i], path[i + 1]];
        const x = amounts.at(-1);
        if (a === W) { const r = reservesOf(b); amounts.push(v1(x, r.rW, r.rC)); }
        else { const r = reservesOf(a); amounts.push(v1(x, r.rC, r.rW)); }
      }
      return "0x" + w("20") + w(amounts.length.toString(16)) + amounts.map((x) => w(x.toString(16))).join("");
    }
    if (at(FACTORY) && sel === "e6a43905") {
      const token = d.slice(8, 72).replace(/^0+/, "");
      const p = reserves[token];
      if (!p) return "0x" + w("0");
      return "0x" + w(p[0]);
    }
    for (const [, [pair, r0, r1]] of Object.entries(reserves)) {
      if (t === pair && sel === "0902f1ac") return "0x" + w(r0) + w(r1) + w("6b0dc940");
    }
    if (t === strip(DESK.pool).toLowerCase()) {
      if (sel === "3850c7bd") return SLOT0;
      if (sel === "0dfe1681") return "0x" + w("a419de");
    }
    if (at(QUOTER) && sel === "cdca1753") {
      const amountIn = BigInt("0x" + d.slice(72, 136));
      const path = d.slice(200, 200 + 86);
      const tokenIn = path.slice(0, 40);
      const sellH10x = tokenIn.endsWith("a5e877");
      const out = sellH10x ? (Number(amountIn) * poolPrice * 0.997) : (Number(amountIn) / poolPrice) * 0.997;
      return "0x" + w(BigInt(Math.floor(out)).toString(16)) + w("80") + w("c0") + w("159c2") + w("1") + w("0") + w("1") + w("0");
    }
    throw new Error(`unexpected call to ${t} ${sel}`);
  };
}
