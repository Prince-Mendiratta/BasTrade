// Local ambient typings for `binary-parser`.
//
// The package ships types at dist/binary_parser.d.ts but its package.json `exports` map
// does not surface them, so TypeScript (moduleResolution: bundler) cannot resolve them
// and reports TS7016. Rather than vendor the whole .d.ts, we declare the small surface
// the feed actually uses (the fluent Parser + parse()). Keep this in sync if wsTick.ts
// starts using more of the API.

declare module "binary-parser" {
  interface FieldOptions {
    type?: string | Parser;
    length?: number | string;
    lengthInBytes?: number | string;
    // The runtime hands the formatter the raw decoded value, whose type varies per field
    // (number for ints, number[] for an array field, bigint for 64-bit). This is a genuine
    // dynamic boundary, so `any` here lets each call site declare the concrete param type
    // it expects (e.g. `(arr: number[]) => string`).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    formatter?: (item: any) => unknown;
  }

  export class Parser {
    endianness(e: "little" | "big"): this;
    int8(name: string, options?: FieldOptions): this;
    uint8(name: string, options?: FieldOptions): this;
    int16(name: string, options?: FieldOptions): this;
    uint16(name: string, options?: FieldOptions): this;
    int32(name: string, options?: FieldOptions): this;
    uint32(name: string, options?: FieldOptions): this;
    int64(name: string, options?: FieldOptions): this;
    uint64(name: string, options?: FieldOptions): this;
    doublele(name: string, options?: FieldOptions): this;
    array(name: string, options: FieldOptions): this;
    parse(buffer: Buffer | Uint8Array): unknown;
  }
}
