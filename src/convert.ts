// ==========================================
// 🚗 交通量API (WFS) のリクエスト構築と GeoJSON 解釈
// ==========================================
// 📌 出典: 国土交通省「交通量API」(xROAD の取組。提供は
// JARTIC)。仕様はガイダンスサイトの「交通量API仕様書」
// (令和8年1月) に従う。WFS 2.0.0 GetFeature で GeoJSON を
// 取得する。認証・APIキーは不要 (利用規約への同意のみ。
// DESIGN.md §1)
// 📌 CQL フィルタの項目名は仕様書の例どおり引用符なしで
// 書く (引用符付きは 400 になることを 2026-12-03 の実地で
// 確認済み)。必須項目は 道路種別 と 時間コード
import { numOrNull } from "aegis-lib-core";
import type {
  XroadDirectionObservation,
  XroadLayer,
  XroadObservation,
} from "./types.js";

// 🌐 WFS エンドポイント
export const XROAD_WFS_URL = "https://api.jartic-open-traffic.org/geoserver";

// 🚗 レイヤ → 物理レイヤ名 (様式1 = 常設トラカン5分値、
// 様式3 = CCTV トラカン5分値)
export const XROAD_LAYER_TYPE_NAMES: Record<XroadLayer, string> = {
  counter: "t_travospublic_measure_5m",
  cctv: "t_travospublic_measure_5m_img",
};

// 🛣️ 既定の道路種別 ("3" = 一般国道)
export const XROAD_DEFAULT_ROAD_TYPE = "3";

// 📦 解釈結果 (ファミリーの作法: 失敗は例外でなく理由つき)
export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };

export interface XroadBbox {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

export interface XroadMeasureRequest {
  layer: XroadLayer;
  // 🕐 単一時刻 (時間コード)。範囲指定とどちらか一方
  timeCode?: number;
  fromTimeCode?: number;
  toTimeCode?: number;
  // 🛣️ 道路種別コード (既定 "3")
  roadType?: string;
  bbox?: XroadBbox;
  // 🔢 常時観測点コードで絞る場合
  pointId?: string;
}

// 🔗 GetFeature リクエスト URL を組み立てる
export function buildXroadMeasureUrl(req: XroadMeasureRequest): string {
  const roadType = req.roadType ?? XROAD_DEFAULT_ROAD_TYPE;
  const filters: string[] = [`道路種別='${roadType}'`];
  if (req.timeCode !== undefined) {
    filters.push(`時間コード=${req.timeCode}`);
  } else if (req.fromTimeCode !== undefined && req.toTimeCode !== undefined) {
    filters.push(`時間コード>=${req.fromTimeCode}`);
    filters.push(`時間コード<=${req.toTimeCode}`);
  } else {
    throw new Error("時間コード (単一または範囲) の指定が必要です");
  }
  if (req.pointId !== undefined) {
    filters.push(`常時観測点コード=${req.pointId}`);
  }
  if (req.bbox !== undefined) {
    const b = req.bbox;
    filters.push(
      `BBOX(ジオメトリ,${b.minLon},${b.minLat},${b.maxLon},${b.maxLat},'EPSG:4326')`,
    );
  }
  const params = new URLSearchParams({
    service: "WFS",
    version: "2.0.0",
    request: "GetFeature",
    typeNames: XROAD_LAYER_TYPE_NAMES[req.layer],
    srsName: "EPSG:4326",
    outputFormat: "application/json",
    exceptions: "application/json",
    cql_filter: filters.join(" AND "),
  });
  return `${XROAD_WFS_URL}?${params.toString()}`;
}

// 🕐 時間コード (YYYYMMDDhhmm、JST) の部品を取り出す
export function timeCodeParts(timeCode: number): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
} {
  const s = String(Math.trunc(timeCode)).padStart(12, "0");
  return {
    year: Number(s.slice(0, 4)),
    month: Number(s.slice(4, 6)),
    day: Number(s.slice(6, 8)),
    hour: Number(s.slice(8, 10)),
    minute: Number(s.slice(10, 12)),
  };
}

// 🕐 時間コード → ISO 8601 (+09:00)
export function timeCodeToIso(timeCode: number): string {
  const p = timeCodeParts(timeCode);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:00+09:00`;
}

// 📅 時間コードの曜日 (0=日曜〜6=土曜。JST の暦日で決める)
export function weekdayOfTimeCode(timeCode: number): number {
  const p = timeCodeParts(timeCode);
  return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
}

// 暦日 (YYYYMMDD の数値) の曜日 (0=日曜〜6=土曜)
export function weekdayOfDayNum(day: number): number {
  return new Date(
    Date.UTC(Math.floor(day / 10000), Math.floor(day / 100) % 100 - 1, day % 100),
  ).getUTCDay();
}

// 📅 時間コードの暦日キー ("YYYY-MM-DD"、JST)
export function dayKeyOfTimeCode(timeCode: number): string {
  const p = timeCodeParts(timeCode);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

// 🕐 次の5分スロットの時間コード (暦の繰り上がりを処理する)
export function nextTimeCode(timeCode: number): number {
  const p = timeCodeParts(timeCode);
  const t = new Date(
    Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) + 5 * 60_000,
  );
  const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
  return Number(
    `${t.getUTCFullYear()}${pad(t.getUTCMonth() + 1)}${pad(t.getUTCDate())}${pad(t.getUTCHours())}${pad(t.getUTCMinutes())}`,
  );
}

// 🕐 前の5分スロットの時間コード
export function prevTimeCode(timeCode: number): number {
  const p = timeCodeParts(timeCode);
  const t = new Date(
    Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - 5 * 60_000,
  );
  const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
  return Number(
    `${t.getUTCFullYear()}${pad(t.getUTCMonth() + 1)}${pad(t.getUTCDate())}${pad(t.getUTCHours())}${pad(t.getUTCMinutes())}`,
  );
}

// 🕐 現在時刻から「公表済みのはずの最新スロット」の時間コード
// を求める。観測から公表まで概ね20分 (道路データビューアは
// 最新を約30分前と案内) のため、既定で30分の遅延を見込む
export function latestTimeCode(now: Date, lagMinutes = 30): number {
  const shifted = new Date(now.getTime() - lagMinutes * 60_000 + 9 * 3600_000);
  const flooredMinute = Math.floor(shifted.getUTCMinutes() / 5) * 5;
  const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
  return Number(
    `${shifted.getUTCFullYear()}${pad(shifted.getUTCMonth() + 1)}${pad(shifted.getUTCDate())}${pad(shifted.getUTCHours())}${pad(flooredMinute)}`,
  );
}

// 🔢 フラグ項目 ("0"/"1") が異常側かどうか。空文字・欠落は
// 異常ではない (CCTV の判定不能は空欄で返る)
function flagIsFault(v: unknown): boolean {
  return v === "1" || v === 1;
}

// 🚗 常設トラカン (様式1) の方向別交通量。欠測・停電・機器
// 異常のいずれか、または内訳のどれかが欠けていれば、その
// 方向は観測できなかったものとして null を返す (異常値を
// 「交通量0」と誤読しないため)
function counterDirection(
  props: Record<string, unknown>,
  side: "上り" | "下り",
): XroadDirectionObservation | null {
  if (
    flagIsFault(props[`${side}・欠測`]) ||
    flagIsFault(props[`${side}・停電`]) ||
    flagIsFault(props[`${side}・ループ異常`]) ||
    flagIsFault(props[`${side}・超音波異常`])
  ) {
    return null;
  }
  const small = numOrNull(props[`${side}・小型交通量`]);
  const large = numOrNull(props[`${side}・大型交通量`]);
  const unknown = numOrNull(props[`${side}・車種判別不能交通量`]);
  if (small === null || large === null || unknown === null) return null;
  return { volume: small + large + unknown, small, large, unknown };
}

// 🚗 CCTV トラカン (様式3) の方向別交通量。カメラプリセット
// 位置が異常 ("1") のとき、その観測点の値は両方向とも
// 公表されない (実測でも null になる)。合計 (自動車交通量)
// があればそれを volume とし、無ければ内訳の合計を使う。
// 合計も内訳も揃わなければ null
function cctvDirection(
  props: Record<string, unknown>,
  side: "上り" | "下り",
): XroadDirectionObservation | null {
  const total = numOrNull(props[`${side}・自動車交通量（集計値）`]);
  const small = numOrNull(props[`${side}・小型交通量（集計値）`]);
  const large = numOrNull(props[`${side}・大型交通量（集計値）`]);
  const unknown = numOrNull(props[`${side}・小型大型判別不能交通量（集計値）`]);
  if (total !== null) return { volume: total, small, large, unknown };
  if (small === null || large === null || unknown === null) return null;
  return { volume: small + large + unknown, small, large, unknown };
}

export interface XroadMeasurePage {
  observations: XroadObservation[];
  // 🔢 解釈できず見送ったフィーチャ数
  skipped: number;
  // 🔢 サーバ申告の件数 (切り捨て検出用)
  totalFeatures: number | null;
  numberMatched: number | null;
  numberReturned: number | null;
}

// 📥 GetFeature の GeoJSON レスポンスを観測へ解釈する。
// フィーチャの並び順は出典で不定のため、観測点コード→
// 時間コードの昇順に整列して返す。同一 (観測点, 時刻) の
// 重複は先勝ち
export function parseXroadMeasure(
  json: unknown,
  layer: XroadLayer,
): ParseResult<XroadMeasurePage> {
  if (typeof json !== "object" || json === null) {
    return { ok: false, reason: "レスポンスが JSON オブジェクトではありません" };
  }
  const root = json as Record<string, unknown>;
  if (!Array.isArray(root.features)) {
    return { ok: false, reason: "features 配列がありません" };
  }
  const observations: XroadObservation[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const raw of root.features) {
    const f = raw as Record<string, unknown> | null;
    const props = (f?.properties ?? null) as Record<string, unknown> | null;
    const geom = (f?.geometry ?? null) as Record<string, unknown> | null;
    if (!props || !geom) {
      skipped++;
      continue;
    }
    const code = numOrNull(props["常時観測点コード"]);
    const timeCode = numOrNull(props["時間コード"]);
    const coords = Array.isArray(geom.coordinates)
      ? (geom.coordinates as unknown[])[0]
      : null;
    const lon = Array.isArray(coords) ? numOrNull(coords[0]) : null;
    const lat = Array.isArray(coords) ? numOrNull(coords[1]) : null;
    if (code === null || timeCode === null || lon === null || lat === null) {
      skipped++;
      continue;
    }
    const pointId = String(Math.trunc(code));
    const dedupeKey = `${pointId}:${timeCode}`;
    if (seen.has(dedupeKey)) {
      skipped++;
      continue;
    }
    seen.add(dedupeKey);
    let up: XroadDirectionObservation | null;
    let down: XroadDirectionObservation | null;
    if (layer === "counter") {
      up = counterDirection(props, "上り");
      down = counterDirection(props, "下り");
    } else if (flagIsFault(props["カメラプリセット位置"])) {
      // 🎥 カメラ位置異常の観測点は両方向とも観測なし
      up = null;
      down = null;
    } else {
      up = cctvDirection(props, "上り");
      down = cctvDirection(props, "下り");
    }
    observations.push({
      pointId,
      layer,
      roadType: typeof props["道路種別"] === "string" ? props["道路種別"] : "",
      bureauCode: numOrNull(props["地方整備局等番号"]),
      lat,
      lon,
      timeCode: Math.trunc(timeCode),
      observedAt: timeCodeToIso(Math.trunc(timeCode)),
      up,
      down,
    });
  }
  observations.sort((a, b) =>
    a.pointId === b.pointId
      ? a.timeCode - b.timeCode
      : a.pointId < b.pointId
        ? -1
        : 1,
  );
  return {
    ok: true,
    value: {
      observations,
      skipped,
      totalFeatures: numOrNull(root.totalFeatures),
      numberMatched: numOrNull(root.numberMatched),
      numberReturned: numOrNull(root.numberReturned),
    },
  };
}
