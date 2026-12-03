// ==========================================
// 🛠️ 言語間契約の期待値生成 (Python 版の契約テスト用)
// ==========================================
// 📌 Node 版の解釈・検知を実フィクスチャへ通した出力を
// tests/fixtures/expected/ へ書き出す。Python 版
// (aegis-lib-xroad-py) は同じフィクスチャ + 本期待値で
// 出力の完全一致を固定する。再生成: npm run build の後に
// node gen-expected.mjs
import { readFileSync, writeFileSync } from "node:fs";
import {
  TrafficBaselineStore,
  parseXroadMeasure,
  timeCodeToIso,
} from "./dist/src/index.js";

const FIX = new URL("./tests/fixtures/xroad/", import.meta.url);
const OUT = new URL("./tests/fixtures/expected/", import.meta.url);
const load = (name) => JSON.parse(readFileSync(new URL(name, FIX), "utf-8"));
const save = (name, value) =>
  writeFileSync(new URL(name, OUT), JSON.stringify(value, null, 1) + "\n");

const PARSE_CASES = [
  ["measure-5m-tokyo-202612031330.json", "counter"],
  ["measure-5m-img-tokyo-202612031330.json", "cctv"],
  ["measure-5m-point3310920-20261203-1300-1330.json", "counter"],
  ["measure-5m-point3310920-20261119-1300-1355.json", "counter"],
  ["measure-5m-point3310920-20261126-1300-1355.json", "counter"],
  ["measure-5m-point3310920-20261203-0300-0330.json", "counter"],
  ["measure-5m-img-point3810080-20261203-1300-1330.json", "cctv"],
  ["measure-5m-img-point3810080-20261119-1300-1355.json", "cctv"],
  ["measure-5m-img-point3810080-20261126-1300-1355.json", "cctv"],
  ["measure-5m-empty-202612031330.json", "counter"],
];
for (const [name, layer] of PARSE_CASES) {
  const parsed = parseXroadMeasure(load(name), layer);
  if (!parsed.ok) throw new Error(`parse failed: ${name}: ${parsed.reason}`);
  save(`parse-${name}`, parsed.value);
}

// 📌 検知シナリオ (baseline.test.ts の発火シナリオと同一手順)
function observations(name, layer) {
  const parsed = parseXroadMeasure(load(name), layer);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value.observations;
}
const store = new TrafficBaselineStore();
for (const o of observations("measure-5m-point3310920-20261119-1300-1355.json", "counter")) store.observe(o);
for (const o of observations("measure-5m-point3310920-20261126-1300-1355.json", "counter")) store.observe(o);
const night = observations("measure-5m-point3310920-20261203-0300-0330.json", "counter");
const at = (src, dst) => {
  const o = night.find((n) => n.timeCode === src);
  return { ...o, timeCode: dst, observedAt: timeCodeToIso(dst) };
};
const steps = [
  store.observe(at(202612030325, 202612031325)),
  store.observe(at(202612030330, 202612031330)),
  store.observe(at(202612030315, 202612031335)),
];
save("scenario-drafts.json", {
  typicalUp: store.typicalFor("3310920", "up", 4, 13),
  steps,
});
console.log("expected outputs written");
