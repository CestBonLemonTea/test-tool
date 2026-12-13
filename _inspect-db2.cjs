const initSqlJs = require('sql.js');
const fs = require('fs');
(async () => {
  const SQL = await initSqlJs({ locateFile: (f) => require.resolve('sql.js/dist/' + f) });
  const db = new SQL.Database(fs.readFileSync(process.env.TT_TMP_DB));
  const q = (s) => { const r = db.exec(s); return r.length ? r[0].values : []; };
  for (const row of q("SELECT id,title,data FROM records WHERE collection='apis' AND deleted_at=0")) {
    console.log('=== API', row[0], row[1]);
    console.log(row[2]);
  }
  const cols = q("SELECT name FROM pragma_table_info('records')");
  console.log('cols', JSON.stringify(cols));
  const row = q("SELECT id,collection,title,tags,favorite,created_at,updated_at FROM records LIMIT 1");
  console.log('sample row', JSON.stringify(row));
})();
