// ==========================================
// 🧪 テスト: 交通量ベースラインと異常検知
// ==========================================
// 📌 ベースラインと「現在値」は全て実測フィクスチャ
// (2026-11-19 / 11-26 / 12-03 の交通量API 実レスポンス)
// から組み立てる。発火シナリオだけは、取得期間内に実在の
// 持続的な落ち込みが無かったため、同観測点の実測値同士を
// 組み合わせた「実測値の組み立て」シナリオとし、出所を
// 各値に明記する (CAPTURE.md 参照)。交通量の値そのものは
// 全て実測で、捏造した数値は使わない
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  TrafficBaselineStore,
  medianOf,
  roundRatio,
} from "../src/baseline.js";
import { parseXroadMeasure, timeCodeToIso } from "../src/convert.js";
import type { XroadObservation } from "../src/types.js";

function fixtureJson(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`../../tests/fixtures/xroad/${name}`, import.meta.url), "utf-8"),
  );
}

function observations(name: string, layer: "counter" | "cctv"): XroadObservation[] {
  const parsed = parseXroadMeasure(fixtureJson(name), layer);
  assert.ok(parsed.ok);
  return parsed.value.observations;
}

function feedAll(store: TrafficBaselineStore, obs: XroadObservation[]): number {
  let drafts = 0;
  for (const o of obs) drafts += store.observe(o).length;
  return drafts;
}

// 観測点 3310920 の木曜13時台ベースライン (11/19 + 11/26)
function storeWithHistory(): TrafficBaselineStore {
  const store = new TrafficBaselineStore();
  feedAll(store, observations("measure-5m-point3310920-20261119-1300-1355.json", "counter"));
  feedAll(store, observations("measure-5m-point3310920-20261126-1300-1355.json", "counter"));
  return store;
}

test("中央値と比率丸めの基礎", () => {
  assert.equal(medianOf([3, 1, 2]), 2);
  assert.equal(medianOf([4, 1, 2, 3]), 2.5);
  assert.equal(roundRatio(0.37267), 0.373);
  assert.equal(roundRatio(0.375), 0.375);
});

test("ベースライン: 実測2日分で平常値が日別中央値の中央値と一致する", () => {
  const store = storeWithHistory();
  // 2026-11-19・11-26 はどちらも木曜 (4)、13時台
  const up = store.typicalFor("3310920", "up", 4, 13);
  assert.ok(up);
  assert.equal(up.samples, 24);
  assert.equal(up.days, 2);
  // 日別中央値 (手計算): 11-19 は (83+87)/2 = 85、11-26 は
  // (75+80)/2 = 77.5。平常値 = その中央値 (85+77.5)/2 = 81.25
  // (v0.1.1 の日別集約。DESIGN.md §4)
  assert.equal(up.typical, 81.25);
  const down = store.typicalFor("3310920", "down", 4, 13);
  assert.ok(down);
  // 下りの日別中央値 (手計算): 11-19 は 83、11-26 は 86.5 →
  // 平常値 (83+86.5)/2 = 84.75
  assert.equal(down.typical, 84.75);
  // 別の曜日・時間帯は標本が無いため判定不能
  assert.equal(store.typicalFor("3310920", "up", 3, 13), null);
  assert.equal(store.typicalFor("3310920", "up", 4, 14), null);
});

test("コールドスタート: 1日分だけでは判定不能で、落ち込みを流しても発火しない", () => {
  const store = new TrafficBaselineStore();
  feedAll(store, observations("measure-5m-point3310920-20261119-1300-1355.json", "counter"));
  // 標本12・日数1 → minDays=2 に届かず判定不能
  assert.equal(store.typicalFor("3310920", "up", 4, 13), null);
  const night = observations("measure-5m-point3310920-20261203-0300-0330.json", "counter");
  const low = night.find((o) => o.timeCode === 202612030325);
  assert.ok(low);
  const drafts = store.observe({ ...low, timeCode: 202612031325, observedAt: timeCodeToIso(202612031325) });
  assert.equal(drafts.length, 0);
});

test("通常日: ベースライン構築後に実測の通常系列を流しても発火しない", () => {
  const store = storeWithHistory();
  const today = observations("measure-5m-point3310920-20261203-1300-1330.json", "counter");
  assert.equal(feedAll(store, today), 0);
});

test("下限ルール: 片方向が常時0の実在 CCTV 点 (3810080) は持続しても発火しない", () => {
  const store = new TrafficBaselineStore();
  feedAll(store, observations("measure-5m-img-point3810080-20261119-1300-1355.json", "cctv"));
  feedAll(store, observations("measure-5m-img-point3810080-20261126-1300-1355.json", "cctv"));
  const up = store.typicalFor("3810080", "up", 4, 13);
  assert.ok(up);
  // 上りは2日とも全スロット実測0 → 平常値0 (下限10未満)
  assert.equal(up.typical, 0);
  const down = store.typicalFor("3810080", "down", 4, 13);
  assert.ok(down);
  // 下りの日別中央値は両日とも 110 (手計算) → 平常値も 110
  assert.equal(down.typical, 110);
  // 当日分 (上り0が7スロット連続) を流しても発火しない
  const today = observations("measure-5m-img-point3810080-20261203-1300-1330.json", "cctv");
  assert.equal(feedAll(store, today), 0);
});

test("発火シナリオ (実測値の組み立て): 深夜の実測低交通量を昼のスロットへ流すと2連続で発火する", () => {
  const store = storeWithHistory();
  const night = observations("measure-5m-point3310920-20261203-0300-0330.json", "counter");
  // 実測値の出所: 2026-12-03 03:25 (上り22/下り23) と
  // 03:30 (上り30/下り27) を、同日 13:25 / 13:30 の観測と
  // して組み立てる (値は実測のまま、時刻だけをシナリオ用に
  // 置く)
  const at = (src: number, dst: number): XroadObservation => {
    const o = night.find((n) => n.timeCode === src);
    assert.ok(o);
    return { ...o, timeCode: dst, observedAt: timeCodeToIso(dst) };
  };
  assert.equal(store.observe(at(202612030325, 202612031325)).length, 0);
  const fired = store.observe(at(202612030330, 202612031330));
  assert.equal(fired.length, 2);
  const up = fired.find((d) => d.direction === "up");
  assert.ok(up);
  assert.equal(up.kind, "traffic-anomaly");
  assert.equal(up.key, "traffic-anomaly:3310920:up:202612031325");
  assert.equal(up.observedVolume, 30);
  // 日別中央値 [85, 77.5] に当日途中経過 (22) が加わった
  // 3日分の中央値 = 77.5 (v0.1.1 の日別集約。DESIGN.md §4)
  assert.equal(up.typicalVolume, 77.5);
  assert.equal(up.ratio, 0.387);
  assert.equal(up.baselineSamples, 25);
  assert.equal(up.baselineDays, 3);
  assert.equal(up.streakSlots, 2);
  assert.equal(up.streakStartAt, "2026-12-03T13:25:00+09:00");
  assert.equal(up.roadName, null);
  assert.equal(up.municipality, null);
  const down = fired.find((d) => d.direction === "down");
  assert.ok(down);
  assert.equal(down.observedVolume, 27);
  // 下りも同様に [83, 86.5, 23] の中央値 = 83
  assert.equal(down.typicalVolume, 83);
  assert.equal(down.ratio, 0.325);
  // 3スロット目 (実測 03:15 の上り16/下り35 を組み立て):
  // 上りは継続して同じキーで更新され、下りは比率が戻って
  // 継続が切れる
  const third = store.observe(at(202612030315, 202612031335));
  assert.equal(third.length, 1);
  assert.equal(third[0].direction, "up");
  assert.equal(third[0].key, "traffic-anomaly:3310920:up:202612031325");
  assert.equal(third[0].streakSlots, 3);
  assert.equal(third[0].observedVolume, 16);
  // 当日途中経過が [22, 30] の中央値 26 に育っても、日別
  // 中央値 [85, 77.5, 26] の中央値は 77.5 のまま
  assert.equal(third[0].typicalVolume, 77.5);
  assert.equal(third[0].ratio, 0.206);
});

test("回復で継続が切れる: 低下→通常→低下では発火しない", () => {
  const store = storeWithHistory();
  const night = observations("measure-5m-point3310920-20261203-0300-0330.json", "counter");
  const today = observations("measure-5m-point3310920-20261203-1300-1330.json", "counter");
  const low = night.find((o) => o.timeCode === 202612030325);
  const low2 = night.find((o) => o.timeCode === 202612030315);
  const normal = today.find((o) => o.timeCode === 202612031330);
  assert.ok(low && low2 && normal);
  assert.equal(
    store.observe({ ...low, timeCode: 202612031325, observedAt: timeCodeToIso(202612031325) }).length,
    0,
  );
  assert.equal(store.observe(normal).length, 0);
  assert.equal(
    store.observe({ ...low2, timeCode: 202612031335, observedAt: timeCodeToIso(202612031335) }).length,
    0,
  );
});

test("再投入は冪等: 同じ観測を流し直しても標本も判定も変わらない", () => {
  const store = storeWithHistory();
  const today = observations("measure-5m-point3310920-20261203-1300-1330.json", "counter");
  const first = today[0];
  store.observe(first);
  const before = store.typicalFor("3310920", "up", 4, 13);
  assert.equal(store.observe(first).length, 0);
  assert.deepEqual(store.typicalFor("3310920", "up", 4, 13), before);
});

test("状態の保存と復元: JSON 往復後も平常値と発火が一致する", () => {
  const store = storeWithHistory();
  const restored = TrafficBaselineStore.fromJSON(
    JSON.parse(JSON.stringify(store.toJSON())),
  );
  assert.deepEqual(
    restored.typicalFor("3310920", "up", 4, 13),
    store.typicalFor("3310920", "up", 4, 13),
  );
  const night = observations("measure-5m-point3310920-20261203-0300-0330.json", "counter");
  const at = (src: number, dst: number): XroadObservation => {
    const o = night.find((n) => n.timeCode === src);
    assert.ok(o);
    return { ...o, timeCode: dst, observedAt: timeCodeToIso(dst) };
  };
  restored.observe(at(202612030325, 202612031325));
  const fired = restored.observe(at(202612030330, 202612031330));
  assert.equal(fired.length, 2);
});

test("観測点マスタ: 差し込んだ路線名・市町村が下書きへ載る", () => {
  const store = storeWithHistory();
  store.setPointInfo({
    pointId: "3310920",
    roadName: "テスト用路線名",
    municipality: "テスト市",
  });
  const night = observations("measure-5m-point3310920-20261203-0300-0330.json", "counter");
  const at = (src: number, dst: number): XroadObservation => {
    const o = night.find((n) => n.timeCode === src);
    assert.ok(o);
    return { ...o, timeCode: dst, observedAt: timeCodeToIso(dst) };
  };
  store.observe(at(202612030325, 202612031325));
  const fired = store.observe(at(202612030330, 202612031330));
  assert.equal(fired[0].roadName, "テスト用路線名");
  assert.equal(fired[0].municipality, "テスト市");
});
