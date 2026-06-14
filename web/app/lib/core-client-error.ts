// The core client's error type — deliberately CLIENT-SAFE.
//
// `CoreClientError` is a runtime value (the UI uses `err instanceof CoreClientError`
// to read the core's structured failure body, e.g. the open-position mode-flip
// 409). Because it must be imported as a VALUE (not a type), it cannot live in
// `core-client.ts`: that module holds the core's password + session cookie and
// has a `typeof window` guard that THROWS if it ever reaches the browser. Importing
// a value from it would drag the whole server-only module into the client bundle
// and crash the screen at load.
//
// So the error class lives here, on its own, importing nothing server-only. The
// server-only `core-client.ts` re-exports it (and throws it), and client routes
// import it from here.

export class CoreClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "CoreClientError";
  }
}
