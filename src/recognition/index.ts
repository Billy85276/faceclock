/**
 * 辨識模組公開入口。主程式只需要：
 *   import { createRecognitionService } from './recognition';
 *   const recognition = createRecognitionService({ settings, db, log });
 *
 * 其餘匯出（純函式 / 類別）供單元測試與後台調參頁取用。
 */
export { createRecognitionService } from './service';
export type { RecognitionDeps } from './service';
export { GateMachine, isEyesOpen, isFrontal, isGazing } from './gate';
export type { GateParams, GateInput, GateOutput } from './gate';
export { Matcher } from './matcher';
export type { MatchResult, MatchParams } from './matcher';
export { computeFaceMetrics, computeGaze, computeEar } from './metrics';
export type { FaceMetrics } from './metrics';
export { evaluateEnrollment } from './enroll';
