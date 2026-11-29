// Static scanner for server-function / server-route auth hygiene (M1 a).
//
// Rules (each violation is a string naming the file and the rule):
//   1. createServerFn must not be imported under an alias, nor reached through a
//      namespace import of a Start package (`import * as s` → `s.createServerFn`).
//   2. no generic call `createServerFn<…>(`.
//   3. every createServerFn call must be `export const NAME = createServerFn(` —
//      a non-exported (or inline / default-exported) server fn is still a
//      callable RPC endpoint but would escape the export-based checks.
//   4. any server route handler (`server: { handlers: … }`, createServerFileRoute,
//      createAPIFileRoute) outside the Better Auth route must call
//      requireOperatorSession().
// The global session middleware (app/start.ts) is the primary guard; this scan
// keeps the code in a shape the per-export checks can see.

/** The one server route allowed without an operator-session check (Better Auth's own endpoints). */
export const AUTH_ROUTE = "app/routes/api/auth.$.ts";

/** Remove block and line comments (keeps "://" in URLs intact). */
export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

export function scanSource(relPath: string, rawSrc: string): string[] {
  const src = stripComments(rawSrc);
  const v: string[] = [];

  if (/\bcreateServerFn\s+as\s+\w+/.test(src)) v.push(`${relPath}: createServerFn imported under an alias`);
  if (/import\s+\*\s+as\s+\w+\s+from\s+["']@tanstack\/(?:react-start|start-client-core)["']/.test(src)) {
    v.push(`${relPath}: namespace import of a Start package (createServerFn could be reached as ns.createServerFn)`);
  }
  if (/\.\s*createServerFn\b/.test(src)) v.push(`${relPath}: createServerFn reached through a member access`);
  if (/\bcreateServerFn\s*</.test(src)) v.push(`${relPath}: generic createServerFn<…>( call`);

  const calls = src.match(/\bcreateServerFn\s*[(<]/g)?.length ?? 0;
  const exported = src.match(/^export const \w+\s*=\s*createServerFn\s*\(/gm)?.length ?? 0;
  if (calls !== exported) {
    v.push(
      `${relPath}: ${calls - exported} createServerFn call(s) not in the form "export const NAME = createServerFn(" (non-exported server fns are still RPC endpoints)`,
    );
  }

  const isRoute = /(^|\/)app\/routes\//.test(relPath) || relPath.startsWith("app/routes/");
  const definesServerRoute = /\bhandlers\s*:|\bcreateServerFileRoute\b|\bcreateAPIFileRoute\b/.test(src);
  if (isRoute && definesServerRoute && relPath !== AUTH_ROUTE && !/\brequireOperatorSession\s*\(/.test(src)) {
    v.push(`${relPath}: server route handler without requireOperatorSession()`);
  }
  return v;
}
