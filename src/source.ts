// ==========================================
// 🚗 交通量API の巡回 (取得 → 解釈 → 検知)
// ==========================================
// 📌 本ファイルは取得と解釈の統括だけを持ち、異常判定の状態
// は TrafficBaselineStore (呼び出し側保持) が担う。取得の
// 作法はファミリー共通 (core の fetchJson、User-Agent +
// 15秒タイムアウト)
// 📌 巡回量: 全国一括でも1スロット = 2リクエスト (常設・
// CCTV の2レイヤ)。範囲指定で過去分 (5分値は過去1ヶ月) の
// 一括取得もでき、ベースラインの初期投入に使える
import { fetchJson, logWarn } from "aegis-lib-core";
import type { TrafficBaselineStore } from "./baseline.js";
import {
  buildXroadMeasureUrl,
  latestTimeCode,
  parseXroadMeasure,
} from "./convert.js";
import type { XroadBbox } from "./convert.js";
import type {
  TrafficAnomalyDraft,
  XroadLayer,
  XroadObservation,
} from "./types.js";

// 🌐 JSON の取得は共有基盤 (aegis-lib-core) の fetchJson を使う
const fetchJsonDefault = (url: string): Promise<unknown> =>
  fetchJson(url, { label: "交通量API" });

export interface XroadFetchOptions {
  fetchJson?: (url: string) => Promise<unknown>;
  // 🛣️ 道路種別コード (既定 "3" = 一般国道)
  roadType?: string;
  // 🕐 最新スロットの遅延見込み (分。既定30)
  lagMinutes?: number;
}

export interface XroadFetchRequest {
  timeCode?: number;
  fromTimeCode?: number;
  toTimeCode?: number;
  bbox?: XroadBbox;
  pointId?: string;
  // 🚗 取得レイヤ (既定は両方)
  layers?: readonly XroadLayer[];
}

export interface XroadFetchResult {
  observations: XroadObservation[];
  // 🔢 解釈できず見送ったフィーチャ数の合計
  skipped: number;
  // ⚠️ サーバ申告の一致件数より返却件数が少ない応答があった
  // (件数上限で切り捨てられた疑い。DESIGN.md §5)
  truncated: boolean;
}

const ALL_LAYERS: readonly XroadLayer[] = ["counter", "cctv"];

export class XroadSource {
  private readonly fetchJson: (url: string) => Promise<unknown>;
  private readonly roadType?: string;
  private readonly lagMinutes: number;

  constructor(options: XroadFetchOptions = {}) {
    this.fetchJson = options.fetchJson ?? fetchJsonDefault;
    this.roadType = options.roadType;
    this.lagMinutes = options.lagMinutes ?? 30;
  }

  // 🔗 リクエスト URL (出典確認用に公開する)
  measureUrl(layer: XroadLayer, req: XroadFetchRequest): string {
    return buildXroadMeasureUrl({
      layer,
      timeCode: req.timeCode,
      fromTimeCode: req.fromTimeCode,
      toTimeCode: req.toTimeCode,
      roadType: this.roadType,
      bbox: req.bbox,
      pointId: req.pointId,
    });
  }

  // 📥 指定条件の観測を取得する (レイヤをまたいで統合し、
  // 観測点→時刻の昇順で返す)
  async fetchObservations(req: XroadFetchRequest): Promise<XroadFetchResult> {
    const observations: XroadObservation[] = [];
    let skipped = 0;
    let truncated = false;
    for (const layer of req.layers ?? ALL_LAYERS) {
      const url = this.measureUrl(layer, req);
      const parsed = parseXroadMeasure(await this.fetchJson(url), layer);
      if (!parsed.ok) {
        throw new Error(`交通量APIの応答を解釈できませんでした: ${parsed.reason}`);
      }
      observations.push(...parsed.value.observations);
      skipped += parsed.value.skipped;
      const { numberMatched, numberReturned } = parsed.value;
      if (
        numberMatched !== null &&
        numberReturned !== null &&
        numberReturned < numberMatched
      ) {
        truncated = true;
        logWarn(
          `交通量API: ${layer} の応答が件数上限で切り捨てられた可能性があります (一致 ${numberMatched} 件 / 返却 ${numberReturned} 件)`,
          "xroad",
        );
      }
    }
    observations.sort((a, b) =>
      a.pointId === b.pointId
        ? a.timeCode - b.timeCode
        : a.pointId < b.pointId
          ? -1
          : 1,
    );
    return { observations, skipped, truncated };
  }

  // 📥 最新スロット (公表済みのはずの直近) の全国観測
  async fetchLatestObservations(
    now: Date = new Date(),
    req: Omit<XroadFetchRequest, "timeCode" | "fromTimeCode" | "toTimeCode"> = {},
  ): Promise<XroadFetchResult> {
    return this.fetchObservations({
      ...req,
      timeCode: latestTimeCode(now, this.lagMinutes),
    });
  }

  // 📥 取得してストアへ流し込み、異常の下書きを返す
  // (ハブの巡回1回分)
  async fetchAndDetect(
    store: TrafficBaselineStore,
    req: XroadFetchRequest,
  ): Promise<{ result: XroadFetchResult; drafts: TrafficAnomalyDraft[] }> {
    const result = await this.fetchObservations(req);
    const drafts: TrafficAnomalyDraft[] = [];
    for (const obs of result.observations) drafts.push(...store.observe(obs));
    return { result, drafts };
  }
}
