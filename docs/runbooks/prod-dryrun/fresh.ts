// A FRESH database made by the NEW code's openDb (to compare a migrated schema with).
//   bun fresh.ts <repo> <new.db>
const [repo, path] = process.argv.slice(2) as [string, string];
const { openDb, closeDb } = await import(`${repo}/src/store/db.ts`);
closeDb(openDb(path));
