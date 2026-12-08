// ==========================================
// 交通量ベースラインと異常検知 (呼び出し側が保持する状態)
// ==========================================
// 状態は呼び出し側が保持し、本ストアへ観測を流し込む。ストアは
// 観測点・方向ごとに「同一曜日・同一時間帯」の平常値を保ち、
// 新しい観測が平常値の一定割合以下に落ちた状態が連続スロット
// で持続したら traffic-anomaly の下書きを返す。
//
// 平常値の集約方式 (v0.1.1 で変更、DESIGN.md §4):
// v0.1.0 は標本 (5分値) をそのまま保持して中央値を取ったが、
// 全国約1,950点 (2026-12-08 実測: 常設957点 + CCTV 994点) を
// ハブで常時保持すると標本は約3,150万件 (655k バケット ×
// 最大48件) に達し、JSON で約900MB・ヒープで数GB になって
// 常駐プロセスに載らない。そのため標本は「日別中央値」へ
// 集約する: バケット (観測点・方向・曜日・時) ごとに、その
// 時間帯の5分値の日別中央値を直近 windowDays 日分だけ保持し、
// 平常値 = 日別中央値の中央値とする。保持量はバケットあたり
// 最大でも同一曜日の日数分 (28日窓で5件) に bounded になる。
// 判定の外形 (平常値の定義域・比率・連続スロット・コールド
// スタートの各ガード) は v0.1.0 から変えていない。
//
// 判定の作法:
// - 観測は「評価 → 標本追加」の順。自分自身で自分の平常値を
//   汚さない (当日の標本は、その日のうちは「当日分の日別
//   中央値 (途中経過)」として1日分だけ評価に加わる。確定は
//   日付が進んだ時点で行う)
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
  prevTimeCode,
  timeCodeParts,
  timeCodeToIso,
  weekdayOfDayNum,
  weekdayOfTimeCode,
} from "./convert.js";
import type {
  TrafficAnomalyDraft,
  XroadDirection,
  XroadObservation,
  XroadPointInfo,
} from "./types.js";

export interface TrafficBaselineOptions {
  // ベースラインの対象期間 (直近 N 日。既定28 = 4週間)
  windowDays?: number;
  // 判定に必要な最小標本数 (平常値の母数となる5分値の総数。
  // 既定8)
  minSamples?: number;
  // 判定に必要な最小日数 (distinct な日。既定2)
  minDays?: number;
  // 平常値の下限 (台/5分。既定10)。これ未満の平常値では
  // 異常にしない (夜間・低交通量のノイズ除け)
  typicalFloor?: number;
  // 異常とする比率の上限 (既定0.4 = 平常時の40%以下)
  ratioThreshold?: number;
  // 持続とみなす連続スロット数 (既定2 = 10分)
  sustainSlots?: number;
}

export interface BaselineStats {
  // 平常時交通量 (日別中央値の中央値、台/5分)
  typical: number;
  // 母数となった5分値の総数
  samples: number;
  // 母数となった日数
  days: number;
}

// バケットに保持する1日分の集約 (その曜日・その時間帯の
// 5分値の日別中央値と、その母数)
interface DayEntry {
  // 暦日 (YYYYMMDD の数値)
  day: number;
  median: number;
  count: number;
}

// 確定前の当日分 (観測点・方向ごと)。日付が進んだ時点で
// 時間帯ごとに日別中央値へ確定する
interface PendingDay {
  day: number;
  // 時 → その時間帯に観測した5分値
  hours: Map<number, number[]>;
}

interface Streak {
  lastTimeCode: number;
  count: number;
  startTimeCode: number;
}

const DIRECTIONS: readonly XroadDirection[] = ["up", "down"];

// 比率の丸め (小数第3位)。Python 版は JS の Math.round
// (正数の .5 は切り上げ) を再現する (SPLIT-PLAN §7)
export function roundRatio(r: number): number {
  return Math.round(r * 1000) / 1000;
}

// 中央値 (偶数件は中央2値の平均)
export function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

// 暦日 (YYYYMMDD) の UTC ミリ秒
function dayNumToUtcMs(day: number): number {
  return Date.UTC(Math.floor(day / 10000), Math.floor(day / 100) % 100 - 1, day % 100);
}

// 基準日から windowDays 日前の暦日 (YYYYMMDD)。これより前の
// 日別エントリは窓の外として落とす
function cutoffDayNum(refDay: number, windowDays: number): number {
  const d = new Date(dayNumToUtcMs(refDay) - windowDays * 86_400_000);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

// 時間コード (YYYYMMDDhhmm) の暦日 (YYYYMMDD)
function dayNumOfTimeCode(timeCode: number): number {
  return Math.floor(timeCode / 10000);
}

export class TrafficBaselineStore {
  private readonly windowDays: number;
  private readonly minSamples: number;
  private readonly minDays: number;
  private readonly typicalFloor: number;
  private readonly ratioThreshold: number;
  private readonly sustainSlots: number;
  // バケット: "<pointId>|<direction>|<weekday>|<hour>" → 日別集約
  private buckets = new Map<string, DayEntry[]>();
  // 確定前の当日分: "<pointId>|<direction>" → 当日分
  private pending = new Map<string, PendingDay>();
  // 継続中の落ち込み: "<pointId>|<direction>" → 継続状態
  private streaks = new Map<string, Streak>();
  // 方向ごとに最後に取り込んだ時間コード (再投入の冪等化)
  private lastFed = new Map<string, number>();
  // 呼び出し側マスタ (路線名・市町村)。任意
  private pointInfos = new Map<string, XroadPointInfo>();

  constructor(options: TrafficBaselineOptions = {}) {
    this.windowDays = options.windowDays ?? 28;
    this.minSamples = options.minSamples ?? 8;
    this.minDays = options.minDays ?? 2;
    this.typicalFloor = options.typicalFloor ?? 10;
    this.ratioThreshold = options.ratioThreshold ?? 0.4;
    this.sustainSlots = options.sustainSlots ?? 2;
  }

  // 観測点の付加情報 (路線名・市町村) を差し込む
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

  private stateKey(pointId: string, direction: XroadDirection): string {
    return `${pointId}|${direction}`;
  }

  // 当日分を日別集約へ確定する (観測点・方向ごと)。確定した
  // 日より windowDays 日以上前のエントリは窓の外として落とす
  private finalizePending(stateKey: string): void {
    const pending = this.pending.get(stateKey);
    if (!pending) return;
    this.pending.delete(stateKey);
    const [pointId, direction] = stateKey.split("|") as [string, XroadDirection];
    const weekday = weekdayOfDayNum(pending.day);
    const cutoff = cutoffDayNum(pending.day, this.windowDays);
    for (const [hour, values] of pending.hours) {
      if (values.length === 0) continue;
      const key = this.bucketKey(pointId, direction, weekday, hour);
      const entries = (this.buckets.get(key) ?? []).filter((e) => e.day >= cutoff);
      const entry: DayEntry = {
        day: pending.day,
        median: medianOf(values),
        count: values.length,
      };
      const at = entries.findIndex((e) => e.day === pending.day);
      if (at >= 0) entries[at] = entry;
      else entries.push(entry);
      entries.sort((a, b) => a.day - b.day);
      this.buckets.set(key, entries);
    }
  }

  // 平常値の材料となる日別エントリを集める。確定済みエントリ
  // (窓の中のもの) に、当日分の途中経過 (評価対象の観測より
  // 前に取り込んだ当日分) を最大1日分だけ加える
  private gatherEntries(
    pointId: string,
    direction: XroadDirection,
    weekday: number,
    hour: number,
    asOfDay: number,
  ): DayEntry[] {
    const key = this.bucketKey(pointId, direction, weekday, hour);
    const cutoff = cutoffDayNum(asOfDay, this.windowDays);
    const entries = (this.buckets.get(key) ?? []).filter((e) => e.day >= cutoff);
    const pending = this.pending.get(this.stateKey(pointId, direction));
    if (
      pending &&
      pending.day >= cutoff &&
      pending.day <= asOfDay &&
      weekdayOfDayNum(pending.day) === weekday
    ) {
      const values = pending.hours.get(hour);
      if (values && values.length > 0 && !entries.some((e) => e.day === pending.day)) {
        entries.push({ day: pending.day, median: medianOf(values), count: values.length });
        entries.sort((a, b) => a.day - b.day);
      }
    }
    return entries;
  }

  private statsFromEntries(entries: readonly DayEntry[]): BaselineStats | null {
    if (entries.length < this.minDays) return null;
    const samples = entries.reduce((sum, e) => sum + e.count, 0);
    if (samples < this.minSamples) return null;
    return {
      typical: medianOf(entries.map((e) => e.median)),
      samples,
      days: entries.length,
    };
  }

  // 平常時交通量。標本・日数が下限に届かなければ null
  // (判定不能であって異常ではない)
  typicalFor(
    pointId: string,
    direction: XroadDirection,
    weekday: number,
    hour: number,
  ): BaselineStats | null {
    // 基準日は、その曜日・時間帯について知っている最新の日
    // (確定済みと当日分のうち新しい方)
    const key = this.bucketKey(pointId, direction, weekday, hour);
    const stored = this.buckets.get(key) ?? [];
    let asOfDay = stored.length > 0 ? stored[stored.length - 1].day : 0;
    const pending = this.pending.get(this.stateKey(pointId, direction));
    if (pending && weekdayOfDayNum(pending.day) === weekday && (pending.hours.get(hour)?.length ?? 0) > 0) {
      asOfDay = Math.max(asOfDay, pending.day);
    }
    if (asOfDay === 0) return null;
    return this.statsFromEntries(this.gatherEntries(pointId, direction, weekday, hour, asOfDay));
  }

  // 観測を1件取り込み、異常の下書き (あれば) を返す。
  // 観測は時刻順に流すこと (再投入・逆行は方向ごとに無視
  // される)
  observe(obs: XroadObservation): TrafficAnomalyDraft[] {
    const drafts: TrafficAnomalyDraft[] = [];
    const weekday = weekdayOfTimeCode(obs.timeCode);
    const hour = timeCodeParts(obs.timeCode).hour;
    const obsDay = dayNumOfTimeCode(obs.timeCode);
    for (const direction of DIRECTIONS) {
      const stateKey = this.stateKey(obs.pointId, direction);
      const dirObs = obs[direction];
      const last = this.lastFed.get(stateKey);
      if (last !== undefined && obs.timeCode <= last) continue;
      // 日付が進んでいたら前日分を確定する (欠測方向でも
      // 確定だけは進める)
      const pendingBefore = this.pending.get(stateKey);
      if (pendingBefore && obsDay > pendingBefore.day) this.finalizePending(stateKey);
      if (dirObs === null) {
        // 観測できなかった方向は継続を切り、標本にも入れない
        this.streaks.delete(stateKey);
        this.lastFed.set(stateKey, obs.timeCode);
        continue;
      }
      // 1) 既存ベースラインで評価する (当日分の途中経過は
      // 1日分として含む。自観測はまだ加わっていない)
      const stats = this.statsFromEntries(
        this.gatherEntries(obs.pointId, direction, weekday, hour, obsDay),
      );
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
      // 2) 当日分の標本へ追加する (確定は日付が進んだ時点)
      let pending = this.pending.get(stateKey);
      if (!pending || pending.day !== obsDay) {
        pending = { day: obsDay, hours: new Map() };
        this.pending.set(stateKey, pending);
      }
      const values = pending.hours.get(hour) ?? [];
      values.push(dirObs.volume);
      pending.hours.set(hour, values);
      this.lastFed.set(stateKey, obs.timeCode);
      if (draft !== null) drafts.push(draft);
    }
    return drafts;
  }

  // 状態の保存 (呼び出し側が永続化するための JSON 化)。
  // 形式 version 2 (日別集約)。version 1 (標本そのまま) は
  // ハブ未配備のため互換を持たない
  toJSON(): unknown {
    return {
      version: 2,
      options: {
        windowDays: this.windowDays,
        minSamples: this.minSamples,
        minDays: this.minDays,
        typicalFloor: this.typicalFloor,
        ratioThreshold: this.ratioThreshold,
        sustainSlots: this.sustainSlots,
      },
      buckets: [...this.buckets.entries()].map(([k, entries]) => [
        k,
        entries.map((e) => [e.day, e.median, e.count]),
      ]),
      pending: [...this.pending.entries()].map(([k, p]) => [
        k,
        { day: p.day, hours: [...p.hours.entries()] },
      ]),
      streaks: [...this.streaks.entries()],
      lastFed: [...this.lastFed.entries()],
      pointInfos: [...this.pointInfos.values()],
    };
  }

  // 保存した状態の復元
  static fromJSON(data: unknown): TrafficBaselineStore {
    if (!data || typeof data !== "object") {
      throw new Error("TrafficBaselineStore の状態形式が不正です");
    }
    const root = data as {
      version?: number;
      options?: TrafficBaselineOptions;
      buckets?: Array<[string, Array<[number, number, number]>]>;
      pending?: Array<[string, { day: number; hours: Array<[number, number[]]> }]>;
      streaks?: Array<[string, Streak]>;
      lastFed?: Array<[string, number]>;
      pointInfos?: XroadPointInfo[];
    };
    if (root.version !== 2) {
      throw new Error(
        `TrafficBaselineStore の状態 version が想定と違います: ${String(root.version)}`,
      );
    }
    const store = new TrafficBaselineStore(root.options ?? {});
    for (const [k, entries] of root.buckets ?? []) {
      store.buckets.set(
        k,
        entries.map(([day, median, count]) => ({ day, median, count })),
      );
    }
    for (const [k, p] of root.pending ?? []) {
      store.pending.set(k, { day: p.day, hours: new Map(p.hours) });
    }
    for (const [k, v] of root.streaks ?? []) store.streaks.set(k, v);
    for (const [k, v] of root.lastFed ?? []) store.lastFed.set(k, v);
    for (const info of root.pointInfos ?? []) {
      store.pointInfos.set(info.pointId, info);
    }
    return store;
  }
}
