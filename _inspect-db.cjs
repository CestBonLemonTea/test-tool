const initSqlJs = require('sql.js');
const fs = require('fs');
(async () => {
  const SQL = await initSqlJs({ locateFile: (f) => require.resolve('sql.js/dist/' + f) });
  const db = new SQL.Database(fs.readFileSync(process.env.TT_TMP_DB));
  const q = (s) => { const r = db.exec(s); return r.length ? r[0].values : []; };
  console.log('counts', JSON.stringify(q('SELECT collection, COUNT(*) FROM records WHERE deleted_at=0 GROUP BY collection')));
  for (const row of q("SELECT id,collection,title,data FROM records WHERE collection='sites' AND deleted_at=0")) {
    console.log('SITE', row[0], row[2], String(row[3]).slice(0, 400));
  }
  for (const row of q("SELECT id,title,data FROM records WHERE collection='apis' AND deleted_at=0 LIMIT 5")) {
    console.log('API', row[0], row[1], String(row[2]).slice(0, 300));
  }
})();
