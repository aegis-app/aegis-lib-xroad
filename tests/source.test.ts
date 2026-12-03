// ==========================================
// 🧪 テスト: 交通量API の巡回 (取得の統括)
// ==========================================
// 📌 取得関数は差し替え口に実フィクスチャを返すスタブを
// つなぎ、ネットワークには出ない
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { TrafficBaselineStore } from "../src/baseline.js";
import { parseXroadMeasure } from "../src/convert.js";
import { XroadSource } from "../src/source.js";
import type { XroadObservation } from "../src/types.js";

function fixtureJson(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`../../tests/fixtures/xroad/${name}`, import.meta.url), "utf-8"),
  );
}

function stubFetchJson(urls: string[]): (url: string) => Promise<unknown> {
  return (url: string) => {
    urls.push(url);
    return Promise.resolve(
      url.includes("measure_5m_img")
        ? fixtureJson("measure-5m-img-tokyo-202612031330.json")
        : fixtureJson("measure-5m-tokyo-202612031330.json"),
    );
  };
}

test("巡回: 2レイヤを統合し観測点→時刻順で返す", async () => {
  const urls: string[] = [];
  const source = new XroadSource({ fetchJson: stubFetchJson(urls) });
  const result = await source.fetchObservations({ timeCode: 202612031330 });
  assert.equal(urls.length, 2);
  assert.equal(result.observations.length, 21);
  assert.equal(result.skipped, 0);
  assert.equal(result.truncated, false);
  assert.equal(result.observations[0].pointId, "3110270");
  assert.equal(result.observations[20].pointId, "3811440");
});

test("巡回: 最新スロット取得は公表遅延を見込んだ時間コードで要求する", async () => {
  const urls: string[] = [];
  const source = new XroadSource({ fetchJson: stubFetchJson(urls) });
  await source.fetchLatestObservations(new Date("2026-12-03T05:05:00Z"), {
    layers: ["counter"],
  });
  assert.equal(urls.length, 1);
  const cql = new URL(urls[0]).searchParams.get("cql_filter");
  assert.ok(cql?.includes("時間コード=202612031335"));
});

test("巡回: 件数の切り捨て (返却 < 一致) を検出して知らせる", async () => {
  const page = fixtureJson("measure-5m-tokyo-202612031330.json") as {
    numberMatched: number;
  };
  page.numberMatched = 100;
  const source = new XroadSource({
    fetchJson: (url: string) =>
      Promise.resolve(
        url.includes("measure_5m_img")
          ? fixtureJson("measure-5m-img-tokyo-202612031330.json")
          : page,
      ),
  });
  const result = await source.fetchObservations({ timeCode: 202612031330 });
  assert.equal(result.truncated, true);
});

test("巡回+検知: ベースライン済みストアへ通常日を流すと下書きは出ない", async () => {
  const store = new TrafficBaselineStore();
  for (const name of [
    "measure-5m-point3310920-20261119-1300-1355.json",
    "measure-5m-point3310920-20261126-1300-1355.json",
  ]) {
    const parsed = parseXroadMeasure(fixtureJson(name), "counter");
    assert.ok(parsed.ok);
    for (const o of parsed.value.observations) store.observe(o);
  }
  const today = fixtureJson("measure-5m-point3310920-20261203-1300-1330.json");
  const source = new XroadSource({ fetchJson: () => Promise.resolve(today) });
  const { result, drafts } = await source.fetchAndDetect(store, {
    timeCode: 202612031330,
    pointId: "3310920",
    layers: ["counter"],
  });
  assert.equal(result.observations.length, 7);
  assert.equal(drafts.length, 0);
  const obs: XroadObservation[] = result.observations;
  assert.equal(obs[6].timeCode, 202612031330);
});
