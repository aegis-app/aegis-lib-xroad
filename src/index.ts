// ==========================================
// 🚗 aegis-lib-xroad: 交通量異常 (xROAD 常時観測交通量)
// ==========================================
// 📌 国土交通省「交通量API」の常時観測交通量から、観測点・
// 方向ごとの交通量の著しい落ち込み (通行止め・重大な渋滞の
// 兆候) を検出する種別ライブラリ。共有基盤は aegis-lib-core
export * from "./types.js";
export * from "./convert.js";
export * from "./baseline.js";
export * from "./source.js";
