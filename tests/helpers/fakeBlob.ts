// Tests PARKED code (backups; Prince, 3 Dec 2026) — kept running so it does not rot.
// R5 — a tiny in-memory stand-in for Azure Blob storage (the subset BasTrade's backups use), on
// loopback with an OS-picked port. Real Blob storage is never contacted by any test.
//
//   PUT    /<container>/<name>?<sas>                       Put Blob (BlockBlob; If-None-Match: * → 409 if it exists)
//   GET    /<container>?restype=container&comp=list&prefix  List Blobs (XML, one page)
//   GET    /<container>/<name>?<sas>                       Get Blob
//   DELETE /<container>/<name>?<sas>                       Delete Blob
// Every request must carry the configured SAS signature (`sig`), else 403 AuthenticationFailed.

export interface FakeBlobServer {
  endpoint: string;
  blobs: Map<string, Uint8Array>;
  lastPut: { name: string; headers: Record<string, string> } | null;
  requests: number;
  stop(): void;
}

const xmlEscape = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function startFakeBlobServer(opts: { account: string; container: string; sas: string }): FakeBlobServer {
  const wantSig = new URLSearchParams(opts.sas.replace(/^\?/, "")).get("sig");
  const state: FakeBlobServer = {
    endpoint: "",
    blobs: new Map(),
    lastPut: null,
    requests: 0,
    stop: () => server.stop(true),
  };
  const err = (status: number, code: string): Response =>
    new Response(`<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`, {
      status,
      headers: { "content-type": "application/xml", "x-ms-error-code": code },
    });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      state.requests += 1;
      const url = new URL(req.url);
      if (url.searchParams.get("sig") !== wantSig) return err(403, "AuthenticationFailed");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (parts[0] !== opts.container) return err(404, "ContainerNotFound");
      const name = parts.slice(1).join("/");
      if (req.method === "GET" && name === "" && url.searchParams.get("comp") === "list") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const items = [...state.blobs.entries()]
          .filter(([n]) => n.startsWith(prefix))
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([n, b]) => `<Blob><Name>${xmlEscape(n)}</Name><Properties><Content-Length>${b.byteLength}</Content-Length></Properties></Blob>`)
          .join("");
        return new Response(
          `<?xml version="1.0" encoding="utf-8"?><EnumerationResults ServiceEndpoint="${state.endpoint}" ContainerName="${opts.container}"><Prefix>${xmlEscape(prefix)}</Prefix><Blobs>${items}</Blobs><NextMarker /></EnumerationResults>`,
          { headers: { "content-type": "application/xml" } },
        );
      }
      if (!name) return err(400, "InvalidUri");
      if (req.method === "PUT") {
        if (req.headers.get("x-ms-blob-type") !== "BlockBlob") return err(400, "MissingRequiredHeader");
        if (req.headers.get("if-none-match") === "*" && state.blobs.has(name)) return err(409, "BlobAlreadyExists");
        state.blobs.set(name, new Uint8Array(await req.arrayBuffer()));
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k] = v;
        });
        state.lastPut = { name, headers };
        return new Response(null, { status: 201 });
      }
      if (req.method === "GET") {
        const b = state.blobs.get(name);
        return b ? new Response(Buffer.from(b), { headers: { "content-type": "application/octet-stream" } }) : err(404, "BlobNotFound");
      }
      if (req.method === "DELETE") {
        if (!state.blobs.delete(name)) return err(404, "BlobNotFound");
        return new Response(null, { status: 202 });
      }
      return err(405, "UnsupportedHttpVerb");
    },
  });
  state.endpoint = `http://127.0.0.1:${server.port}`;
  return state;
}
