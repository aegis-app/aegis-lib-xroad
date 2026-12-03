// ==========================================
// 🧪 テスト: 交通量API の変換 (WFS リクエスト構築と
// GeoJSON 解釈)
// ==========================================
// 📌 フィクスチャは 2026-12-03 に国土交通省「交通量API」
// (api.jartic-open-traffic.org) から実際に取得した
// レスポンスそのもの (CAPTURE.md 参照)。値は全て実測で、
// 捏造した交通量は含まれない
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildXroadMeasureUrl,
  latestTimeCode,
  nextTimeCode,
  parseXroadMeasure,
  prevTimeCode,
  timeCodeToIso,
  weekdayOfTimeCode,
} from "../src/convert.js";

function fixtureJson(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`../../tests/fixtures/xroad/${name}`, import.meta.url), "utf-8"),
  );
}

test("URL構築: 様式1 (常設トラカン5分値) の必須パラメータと CQL が仕様どおり", () => {
  const url = buildXroadMeasureUrl({
    layer: "counter",
    timeCode: 202612031330,
    pointId: "3310920",
  });
  const u = new URL(url);
  assert.equal(u.origin + u.pathname, "https://api.jartic-open-traffic.org/geoserver");
  assert.equal(u.searchParams.get("service"), "WFS");
  assert.equal(u.searchParams.get("version"), "2.0.0");
  assert.equal(u.searchParams.get("request"), "GetFeature");
  assert.equal(u.searchParams.get("typeNames"), "t_travospublic_measure_5m");
  assert.equal(u.searchParams.get("srsName"), "EPSG:4326");
  assert.equal(u.searchParams.get("outputFormat"), "application/json");
  assert.equal(
    u.searchParams.get("cql_filter"),
    "道路種別='3' AND 時間コード=202612031330 AND 常時観測点コード=3310920",
  );
});

test("URL構築: 様式3 (CCTV 5分値) と範囲指定・BBOX", () => {
  const url = buildXroadMeasureUrl({
    layer: "cctv",
    fromTimeCode: 202612031300,
    toTimeCode: 202612031330,
    bbox: { minLon: 139.6, minLat: 35.6, maxLon: 139.8, maxLat: 35.8 },
  });
  const u = new URL(url);
  assert.equal(u.searchParams.get("typeNames"), "t_travospublic_measure_5m_img");
  assert.equal(
    u.searchParams.get("cql_filter"),
    "道路種別='3' AND 時間コード>=202612031300 AND 時間コード<=202612031330 AND BBOX(ジオメトリ,139.6,35.6,139.8,35.8,'EPSG:4326')",
  );
});

test("時間コード: ISO化・曜日・前後スロット・最新スロット", () => {
  assert.equal(timeCodeToIso(202612031330), "2026-12-03T13:30:00+09:00");
  // 2026-12-03 は木曜 (4)
  assert.equal(weekdayOfTimeCode(202612031330), 4);
  assert.equal(weekdayOfTimeCode(202611191300), 4);
  assert.equal(nextTimeCode(202612031355), 202612031400);
  assert.equal(nextTimeCode(202612032355), 202612040000);
  assert.equal(prevTimeCode(202612030000), 202612022355);
  // 14:05 JST の観測は公表遅延30分を見込んで 13:35 が最新
  assert.equal(latestTimeCode(new Date("2026-12-03T05:05:00Z"), 30), 202612031335);
  assert.equal(latestTimeCode(new Date("2026-12-03T05:05:00Z")), 202612031335);
});

test("解釈: 常設トラカン実データ (東京 BBOX 7件) の方向別合計と整列", () => {
  const parsed = parseXroadMeasure(
    fixtureJson("measure-5m-tokyo-202612031330.json"),
    "counter",
  );
  assert.ok(parsed.ok);
  assert.equal(parsed.value.observations.length, 7);
  assert.equal(parsed.value.skipped, 0);
  assert.equal(parsed.value.numberMatched, 7);
  // 観測点コード昇順に整列される
  assert.deepEqual(
    parsed.value.observations.map((o) => o.pointId),
    ["3110270", "3310820", "3310840", "3310890", "3310900", "3310920", "3310930"],
  );
  const p = parsed.value.observations.find((o) => o.pointId === "3310920");
  assert.ok(p);
  assert.equal(p.lat, 35.74888073);
  assert.equal(p.lon, 139.6969986);
  assert.equal(p.bureauCode, 83);
  assert.equal(p.roadType, "3");
  assert.equal(p.observedAt, "2026-12-03T13:30:00+09:00");
  // 上り 70+8+6=84、下り 69+8+6=83
  assert.equal(p.up?.volume, 84);
  assert.equal(p.up?.small, 70);
  assert.equal(p.down?.volume, 83);
});

test("解釈: CCTV 実データ (14件) — カメラ異常は null、実在の片方向0は 0 として残る", () => {
  const parsed = parseXroadMeasure(
    fixtureJson("measure-5m-img-tokyo-202612031330.json"),
    "cctv",
  );
  assert.ok(parsed.ok);
  assert.equal(parsed.value.observations.length, 14);
  const byId = new Map(parsed.value.observations.map((o) => [o.pointId, o]));
  // カメラプリセット位置が異常の点は両方向とも観測なし
  assert.equal(byId.get("3810050")?.up, null);
  assert.equal(byId.get("3810050")?.down, null);
  assert.equal(byId.get("3810390")?.up, null);
  // 正常な点は合計値がそのまま volume になる
  assert.equal(byId.get("3810060")?.up?.volume, 78);
  assert.equal(byId.get("3810060")?.down?.volume, 91);
  // 実在の片方向0 (カメラ正常): 0 は観測値であって欠測ではない
  assert.equal(byId.get("3810080")?.up?.volume, 0);
  assert.equal(byId.get("3810080")?.down?.volume, 106);
  assert.equal(byId.get("3810210")?.up?.volume, 117);
  assert.equal(byId.get("3810210")?.down?.volume, 0);
  // 片方向だけ値が無い点はその方向だけ null
  assert.equal(byId.get("3811411")?.up, null);
  assert.equal(byId.get("3811411")?.down?.volume, 95);
});

test("解釈: 空レスポンスは観測0件で正常、壊れた入力は理由つきで失敗", () => {
  const empty = parseXroadMeasure(
    fixtureJson("measure-5m-empty-202612031330.json"),
    "counter",
  );
  assert.ok(empty.ok);
  assert.equal(empty.value.observations.length, 0);
  const broken = parseXroadMeasure({ foo: 1 }, "counter");
  assert.equal(broken.ok, false);
  const notObject = parseXroadMeasure("x", "cctv");
  assert.equal(notObject.ok, false);
});

test("解釈: 観測点系列 (3310920) は時刻順でなくても全件そろう", () => {
  const parsed = parseXroadMeasure(
    fixtureJson("measure-5m-point3310920-20261203-1300-1330.json"),
    "counter",
  );
  assert.ok(parsed.ok);
  assert.deepEqual(
    parsed.value.observations.map((o) => o.timeCode),
    [
      202612031300, 202612031305, 202612031310, 202612031315, 202612031320,
      202612031325, 202612031330,
    ],
  );
});
