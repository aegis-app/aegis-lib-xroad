// ==========================================
// 🚗 交通量異常 (xROAD 常時観測交通量) の型
// ==========================================
// 📌 国土交通省「交通量API」(xROAD の取組として JARTIC が
// 提供) の常時観測交通量を入力に、観測点・方向ごとの交通量が
// 平常時 (同一曜日・同一時間帯の中央値) から著しく落ちた状態
// を「交通量異常」として表す。渋滞の長さそのものではなく、
// 通行止め・重大な渋滞の兆候を示す代替指標 (プロキシ) で
// ある (DESIGN.md §1)。封筒 (A2sEventBase) は aegis-lib-core
// が正で、本ファイルは種別固有の形だけを持つ
// ⚠️ kind "traffic-anomaly" と経路 "xroad" は aegis-lib-core
// v0.3.0 時点で EventKind / SourceId へ未収録のため、封筒の
// 該当フィールドだけを本パッケージで差し替える (fdma v0.1.0
// と同じ扱い)。core へ収録されたら通常の A2sEventBase 継承
// へ解消する (DESIGN.md §6 の申し送り)
import type { A2sEventBase } from "aegis-lib-core";

// 🚗 観測レイヤ (交通量APIの様式)。counter = 様式1 (常設
// トラカン 5分値)、cctv = 様式3 (CCTV トラカン 5分値)。
// 1時間値 (様式2・4) は v0.1.0 では扱わない (DESIGN.md §2)
export type XroadLayer = "counter" | "cctv";

// 🧭 方向 (出典の「上り」「下り」)
export type XroadDirection = "up" | "down";

// 🔢 方向別の観測交通量 (台/5分)。volume は合計で、内訳は
// 小型・大型・車種判別不能。CCTV で合計だけが得られる場合は
// 内訳が null になりうる
export interface XroadDirectionObservation {
  volume: number;
  small: number | null;
  large: number | null;
  unknown: number | null;
}

// 📍 観測点の1観測 (5分値1スロット)。方向が欠測・機器異常の
// 場合はその方向が null になる (0 とは区別する。null の方向
// は「観測できなかった」であって「交通が無かった」ではない)
export interface XroadObservation {
  // 🔢 常時観測点コード (出典は数値。文字列化して保持する)
  pointId: string;
  layer: XroadLayer;
  // 🛣️ 道路種別コード (出典の表記。"3" = 一般国道、
  // "1" = 高速自動車国道)
  roadType: string;
  // 🏢 地方整備局等番号 (81〜90)。読み取れない場合は null
  bureauCode: number | null;
  // 📍 緯度・経度 (ジオメトリの先頭ポイント)
  lat: number;
  lon: number;
  // 🕐 時間コード (YYYYMMDDhhmm、JST)
  timeCode: number;
  // 🕐 観測時刻 (ISO 8601、+09:00)
  observedAt: string;
  up: XroadDirectionObservation | null;
  down: XroadDirectionObservation | null;
}

// 🏷️ 観測点の付加情報 (路線名・所在市町村)。交通量API 自体は
// 路線名も市町村名も返さないため、呼び出し側が別途マスタを
// 持っている場合にだけ差し込む (DESIGN.md §4)。無い場合は
// イベント側も null のままになる
export interface XroadPointInfo {
  pointId: string;
  roadName: string | null;
  municipality: string | null;
}

// 🚗 交通量異常 (観測点・方向ごとに、平常時からの著しい
// 落ち込みが連続観測で持続した状態。同一視キーは
// "traffic-anomaly:<観測点コード>:<方向>:<継続開始の時間コード>")
export interface TrafficAnomalyEvent
  extends Omit<A2sEventBase, "kind" | "source" | "sources"> {
  kind: "traffic-anomaly";
  source: "xroad";
  sources: Array<"xroad">;
  // 🔢 常時観測点コード
  pointId: string;
  // 🧭 異常の方向
  direction: XroadDirection;
  // 🛣️ 路線名 (呼び出し側マスタがある場合のみ。無ければ null)
  roadName: string | null;
  // 🏙️ 所在市町村 (同上)
  municipality: string | null;
  // 📍 緯度・経度
  lat: number;
  lon: number;
  // 🚗 観測レイヤと道路種別コード
  layer: XroadLayer;
  roadType: string;
  // 🔢 最新スロットの観測交通量 (台/5分)
  observedVolume: number;
  // 🔢 平常時交通量 (同一曜日・同一時間帯の中央値、台/5分)
  typicalVolume: number;
  // 📉 observedVolume / typicalVolume (小数第3位まで)
  ratio: number;
  // 🔢 ベースラインの標本数と distinct な日数
  baselineSamples: number;
  baselineDays: number;
  // 🕐 落ち込みの継続開始時刻 (ISO 8601)
  streakStartAt: string;
  // 🔢 継続スロット数 (この下書きの時点で何スロット連続か)
  streakSlots: number;
  // 🕐 最新スロットの観測時刻 (ISO 8601)
  observedAt: string;
  // 🕐 代表時刻 (= observedAt)
  time: string;
  // 🌐 出典 (この観測点・時刻の交通量API リクエスト) の URL
  sourceUrl: string;
}

export type TrafficAnomalyDraft = Omit<
  TrafficAnomalyEvent,
  "id" | "source" | "sources" | "receivedAt" | "updatedAt"
>;
