// OrderManager — turns a PLACE decision into real broker orders + a persisted position.
// (see docs/specs/design-spec.md §7 step 14: MARKET BUY → on fill F → SL-M at
// F·(1−sl%) and LIMIT target at F·(1+target%) as a protective pair; persist the position.)
//
// Method decomposition (mirrors the real broker flow — a MARKET order fills
// near-instantly, THEN we place protective orders):
//
//   placeEntry(intent)              → places the MARKET BUY, returns its order id plus an
//                                     EntryContext snapshot the fill handler needs later.
//   onEntryFilled(context, fillPrice) → computes SL/target from the ACTUAL fill price,
//                                     places both protective orders, and inserts one
//                                     `open` positions row carrying all three order ids.
//
// Phase-0 persistence note: we write to bun:sqlite directly with a small inline INSERT.
// Task 1.1 refactors this into a typed PositionsRepository.

import type { Database } from "bun:sqlite";
import type { Broker, OrderId } from "../broker/types.ts";
import type { OrderIntent, Product } from "../engine/types.ts";

/**
 * The snapshot carried from placeEntry → onEntryFilled. It pins down everything the
 * fill handler needs so it does not have to re-read the intent (and so the protective
 * percentages used are exactly those that were live at entry time).
 */
export interface EntryContext {
  symbol: string;
  qty: number;
  product: Product;
  slPct: number;
  targetPct: number;
  entryOrderId: OrderId;
}

export interface PlaceEntryResult {
  entryOrderId: OrderId;
  context: EntryContext;
}

export class OrderManager {
  constructor(
    private readonly broker: Broker,
    private readonly db: Database,
  ) {}

  /** Place the MARKET BUY entry. Returns the order id + the context for the fill handler. */
  async placeEntry(intent: OrderIntent): Promise<PlaceEntryResult> {
    const entryOrderId = await this.broker.placeMarketBuy(
      intent.symbol,
      intent.qty,
      intent.product,
    );

    const context: EntryContext = {
      symbol: intent.symbol,
      qty: intent.qty,
      product: intent.product,
      slPct: intent.slPct,
      targetPct: intent.targetPct,
      entryOrderId,
    };

    return { entryOrderId, context };
  }

  /**
   * Handle the entry fill: place protective SL + target derived from the actual fill
   * price, then persist one `open` positions row with all three order ids.
   */
  async onEntryFilled(context: EntryContext, fillPrice: number): Promise<void> {
    // TODO(Task 1.4): these prices MUST be rounded to the ₹0.05 NSE/BSE equity tick
    // before being sent to a real broker — Angel One will reject or silently round
    // off-tick prices. The raw float math below is fine for the mock but NOT live;
    // route both through a `roundToTick` helper when the Angel adapter lands.
    const slPrice = fillPrice * (1 - context.slPct / 100);
    const targetPrice = fillPrice * (1 + context.targetPct / 100);

    const slOrderId = await this.broker.placeStopLoss(
      context.symbol,
      context.qty,
      slPrice,
      context.product,
    );
    const targetOrderId = await this.broker.placeTarget(
      context.symbol,
      context.qty,
      targetPrice,
      context.product,
    );

    this.db
      .query(
        `INSERT INTO positions
           (symbol, qty, entry_price, entry_order_id, sl_order_id, target_order_id, status, opened_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
      )
      .run(
        context.symbol,
        context.qty,
        fillPrice,
        context.entryOrderId,
        slOrderId,
        targetOrderId,
        new Date().toISOString(),
      );
  }
}
