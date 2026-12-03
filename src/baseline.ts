// ==========================================
// 🚗 交通量ベースラインと異常検知 (呼び出し側が保持する状態)
// ==========================================
// 📌 川の防災情報の KawabouShardRotation と同じ作法で、状態
// は呼び出し側が保持し、本ストアへ観測を流し込む。ストアは
// 観測点・方向ごとに「同一曜日・同一時間帯」の標本を貯め、
// その中央値を平常時交通量として、新しい観測が平常時の
// 一定割合以下に落ちた状態が連続スロットで持続したら
// traffic-anomaly の下書きを返す
// 📌 判定の作法 (DESIGN.md §3):
// - 観測は「評価 → 標本追加」の順。自分自身で自分の平常値を
//   汚さない
// - ベースライン不足 (標本数・日数が下限未満) は異常でなく
//   「まだ判定できない」。コールドスタートで誤報しない
// - 平常値そのものが下限 (typicalFloor) 未満の観測点・方向
//   (夜間しか流れがない点、一方向しか観測できない点など)
//   は異常にしない。実測でも、片方向が常時0の CCTV 点が
//   確認できている (テストフィクスチャの観測点 3810080)
// - 欠測・機器異常の方向 (null) は標本に入れず、継続判定も
//   切る。機器の故障を交通量の消滅と誤読しない
import {
  buildXroadMeasureUrl,
  dayKeyOfTimeCode,
  prevTimeCode,
  timeCodeParts,
  timeCodeToIso,
  weekdayOfTimeCode,
} from "./convert.js";
import type {
  TrafficAnomalyDraft,
  XroadDirection,
  XroadObservation,
  XroadPointInfo,
} from "./types.js";

export interface TrafficBaselineOptions {
  // 📅 ベースラインの対象期間 (直近 N 日。既定28 = 4週間)
  windowDays?: number;
  // 🔢 判定に必要な最小標本数 (既定8)
  minSamples?: number;
  // 📅 判定に必要な最小日数 (distinct な日。既定2)
  minDays?: number;
  // 🔢 平常値の下限 (台/5分。既定10)。これ未満の平常値では
  // 異常にしない (夜間・低交通量のノイズ除け)
  typicalFloor?: number;
  // 📉 異常とする比率の上限 (既定0.4 = 平常時の40%以下)
  ratioThreshold?: number;
  // 🔢 持続とみなす連続スロット数 (既定2 = 10分)
  sustainSlots?: number;
  // 🔢 バケットごとの標本保持上限 (既定96。FIFO で落とす)
  maxSamplesPerBucket?: number;
}

export interface BaselineStats {
  // 🔢 平常時交通量 (中央値、台/5分)
  typical: number;
  samples: number;
  days: number;
}

interface Sample {
  day: string;
  volume: number;
}

interface Streak {
  lastTimeCode: number;
  count: number;
  startTimeCode: number;
}

const DIRECTIONS: readonly XroadDirection[] = ["up", "down"];

// 📉 比率の丸め (小数第3位)。Python 版は JS の Math.round
// (正数の .5 は切り上げ) を再現する (SPLIT-PLAN §7)
export function roundRatio(r: number): number {
  return Math.round(r * 1000) / 1000;
}

// 🔢 中央値 (偶数件は中央2値の平均)
export function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export class TrafficBaselineStore {
  private readonly windowDays: number;
  private readonly minSamples: number;
  private readonly minDays: number;
  private readonly typicalFloor: number;
  private readonly ratioThreshold: number;
  private readonly sustainSlots: number;
  private readonly maxSamplesPerBucket: number;
  // 📦 バケット: "<pointId>|<direction>|<weekday>|<hour>" → 標本
  private buckets = new Map<string, Sample[]>();
  // 🔥 継続中の落ち込み: "<pointId>|<direction>" → 継続状態
  private streaks = new Map<string, Streak>();
  // 🕐 方向ごとに最後に取り込んだ時間コード (再投入の冪等化)
  private lastFed = new Map<string, number>();
  // 🏷️ 呼び出し側マスタ (路線名・市町村)。任意
  private pointInfos = new Map<string, XroadPointInfo>();

  constructor(options: TrafficBaselineOptions = {}) {
    this.windowDays = options.windowDays ?? 28;
    this.minSamples = options.minSamples ?? 8;
    this.minDays = options.minDays ?? 2;
    this.typicalFloor = options.typicalFloor ?? 10;
    this.ratioThreshold = options.ratioThreshold ?? 0.4;
    this.sustainSlots = options.sustainSlots ?? 2;
    this.maxSamplesPerBucket = options.maxSamplesPerBucket ?? 96;
  }

  // 🏷️ 観測点の付加情報 (路線名・市町村) を差し込む
  setPointInfo(info: XroadPointInfo): void {
    this.pointInfos.set(info.pointId, info);
  }

  private bucketKey(
    pointId: string,
    direction: XroadDirection,
    weekday: number,
    hour: number,
  ): string {
    return `${pointId}|${direction}|${weekday}|${hour}`;
  }

  // 📊 平常時交通量。標本・日数が下限に届かなければ null
  // (判定不能であって異常ではない)
  typicalFor(
    pointId: string,
    direction: XroadDirection,
    weekday: number,
    hour: number,
  ): BaselineStats | null {
    const samples = this.buckets.get(
      this.bucketKey(pointId, direction, weekday, hour),
    );
    if (!samples || samples.length < this.minSamples) return null;
    const days = new Set(samples.map((s) => s.day)).size;
    if (days < this.minDays) return null;
    return {
      typical: medianOf(samples.map((s) => s.volume)),
      samples: samples.length,
      days,
    };
  }

  // 📥 観測を1件取り込み、異常の下書き (あれば) を返す。
  // 観測は時刻順に流すこと (再投入・逆行は方向ごとに無視
  // される)
  observe(obs: XroadObservation): TrafficAnomalyDraft[] {
    const drafts: TrafficAnomalyDraft[] = [];
    const weekday = weekdayOfTimeCode(obs.timeCode);
    const hour = timeCodeParts(obs.timeCode).hour;
    for (const direction of DIRECTIONS) {
      const stateKey = `${obs.pointId}|${direction}`;
      const dirObs = obs[direction];
      if (dirObs === null) {
        // 観測できなかった方向は継続を切り、標本にも入れない
        this.streaks.delete(stateKey);
        continue;
      }
      const last = this.lastFed.get(stateKey);
      if (last !== undefined && obs.timeCode <= last) continue;
      // 1) 既存ベースラインで評価する
      const stats = this.typicalFor(obs.pointId, direction, weekday, hour);
      let draft: TrafficAnomalyDraft | null = null;
      if (stats !== null && stats.typical >= this.typicalFloor) {
        const ratio = dirObs.volume / stats.typical;
        if (ratio <= this.ratioThreshold) {
          const prev = this.streaks.get(stateKey);
          const streak: Streak =
            prev && prev.lastTimeCode === prevTimeCode(obs.timeCode)
              ? {
                  lastTimeCode: obs.timeCode,
                  count: prev.count + 1,
                  startTimeCode: prev.startTimeCode,
                }
              : {
                  lastTimeCode: obs.timeCode,
                  count: 1,
                  startTimeCode: obs.timeCode,
                };
          this.streaks.set(stateKey, streak);
          if (streak.count >= this.sustainSlots) {
            const info = this.pointInfos.get(obs.pointId);
            draft = {
              kind: "traffic-anomaly",
              key: `traffic-anomaly:${obs.pointId}:${direction}:${streak.startTimeCode}`,
              pointId: obs.pointId,
              direction,
              roadName: info?.roadName ?? null,
              municipality: info?.municipality ?? null,
              lat: obs.lat,
              lon: obs.lon,
              layer: obs.layer,
              roadType: obs.roadType,
              observedVolume: dirObs.volume,
              typicalVolume: stats.typical,
              ratio: roundRatio(ratio),
              baselineSamples: stats.samples,
              baselineDays: stats.days,
              streakStartAt: timeCodeToIso(streak.startTimeCode),
              streakSlots: streak.count,
              observedAt: obs.observedAt,
              time: obs.observedAt,
              sourceUrl: buildXroadMeasureUrl({
                layer: obs.layer,
                timeCode: obs.timeCode,
                pointId: obs.pointId,
              }),
            };
          }
        } else {
          this.streaks.delete(stateKey);
        }
      } else {
        this.streaks.delete(stateKey);
      }
      // 2) 標本へ追加する (期間外の古い標本は落とす)
      this.addSample(obs, direction, dirObs.volume);
      this.lastFed.set(stateKey, obs.timeCode);
      if (draft !== null) drafts.push(draft);
    }
    return drafts;
  }

  private addSample(
    obs: XroadObservation,
    direction: XroadDirection,
    volume: number,
  ): void {
    const weekday = weekdayOfTimeCode(obs.timeCode);
    const hour = timeCodeParts(obs.timeCode).hour;
    const key = this.bucketKey(obs.pointId, direction, weekday, hour);
    const day = dayKeyOfTimeCode(obs.timeCode);
    // 📅 対象期間より前の日付の標本は落とす (暦日の単純比較)
    const dayStartUtc = Date.UTC(
      Number(day.slice(0, 4)),
      Number(day.slice(5, 7)) - 1,
      Number(day.slice(8, 10)),
    );
    const cutoff = new Date(dayStartUtc - this.windowDays * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const samples = (this.buckets.get(key) ?? []).filter((s) => s.day >= cutoff);
    samples.push({ day, volume });
    while (samples.length > this.maxSamplesPerBucket) samples.shift();
    this.buckets.set(key, samples);
  }

  // 💾 状態の保存 (呼び出し側が永続化するための JSON 化)
  toJSON(): unknown {
    return {
      version: 1,
      options: {
        windowDays: this.windowDays,
        minSamples: this.minSamples,
        minDays: this.minDays,
        typicalFloor: this.typicalFloor,
        ratioThreshold: this.ratioThreshold,
        sustainSlots: this.sustainSlots,
        maxSamplesPerBucket: this.maxSamplesPerBucket,
      },
      buckets: [...this.buckets.entries()],
      streaks: [...this.streaks.entries()],
      lastFed: [...this.lastFed.entries()],
      pointInfos: [...this.pointInfos.values()],
    };
  }

  // 💾 保存した状態の復元
  static fromJSON(data: unknown): TrafficBaselineStore {
    if (!data || typeof data !== "object") {
      throw new Error("TrafficBaselineStore の状態形式が不正です");
    }
    const root = data as {
      options?: TrafficBaselineOptions;
      buckets?: Array<[string, Sample[]]>;
      streaks?: Array<[string, Streak]>;
      lastFed?: Array<[string, number]>;
      pointInfos?: XroadPointInfo[];
    };
    const store = new TrafficBaselineStore(root.options ?? {});
    for (const [k, v] of root.buckets ?? []) store.buckets.set(k, v);
    for (const [k, v] of root.streaks ?? []) store.streaks.set(k, v);
    for (const [k, v] of root.lastFed ?? []) store.lastFed.set(k, v);
    for (const info of root.pointInfos ?? []) {
      store.pointInfos.set(info.pointId, info);
    }
    return store;
  }
}
