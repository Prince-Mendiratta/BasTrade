// Wave 2 R4 — the trader labels, shared with the dashboard (NOT a copy). The plain-English text for
// every SKIP / HOLD reason and every `alert:P1|P2:<kind>` lives in ONE file,
// web/app/lib/trader-labels.ts (the F6 map); the core imports it as-is so a Telegram message and the
// dashboard's Activity log always say the same thing. That file is dependency-free TypeScript.
//
// A kind with no label still goes out (its raw code), exactly like the dashboard does; the
// catalogue test (tests/unit/notify.catalogue.test.ts) fails when an emitted kind has no label.

export {
  ALERT_LABELS,
  REASON_LABELS,
  alertInfo,
  reasonInfo,
  parseAlertReason,
  type TraderLabel,
  type LabelTone,
} from "../../web/app/lib/trader-labels.ts";
