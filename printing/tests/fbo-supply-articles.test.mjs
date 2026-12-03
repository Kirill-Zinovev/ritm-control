import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { boxPrintReporting, confirmFboArticleMaterial, readFboSupplyArticles } from '../worker/fbo-supply-articles.mjs';

test('FBO articles count committed Box print, group by stable row and exclude reopened completions', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE printing_supplies (id TEXT, department TEXT, kind TEXT, retired INTEGER DEFAULT 0);
      CREATE TABLE printing_positions (supply_id TEXT, row_id TEXT, payload TEXT, stock_archived INTEGER DEFAULT 0);
      CREATE TABLE printing_receipts (supply_id TEXT, recorded_at TEXT, commit_token TEXT, payload TEXT, facts TEXT);
      CREATE TABLE printing_fbo_article_materials (supply_id TEXT, row_id TEXT, material TEXT, revision INTEGER, PRIMARY KEY(supply_id,row_id));
      INSERT INTO printing_supplies(id,department,kind) VALUES ('box','box','supply'),('roll','roll','supply'),('stock','box','stock');
      INSERT INTO printing_positions(supply_id,row_id,payload) VALUES ('box','older','{"material":"ПЭТ"}');`);
    const receipt = db.prepare('INSERT INTO printing_receipts VALUES (?,?,?,?,?)');
    const at = time => `2026-12-03T${time}:00.000Z`;
    const row = { id:'item', article:'AK0010.A0042', plan:80, printed:0, material:'Акрил 2 мм' };
    const print = (supply, time, before, count, token = 'live') => {
      const current = {...row,printed:before};
      receipt.run(supply,at(time),token,'[]',JSON.stringify([
        {article:row.article,operation:'print',pieces:count,...boxPrintReporting(current,{printed:before+count})},
      ]));
    };
    print('box','09:00',0,35);
    print('box','09:05',35,45);
    receipt.run('box',at('09:07'),'live','[]',JSON.stringify([
      {article:row.article,operation:'print',correction:true,pieces:-10,
        ...boxPrintReporting({...row,printed:80},{printed:70})},
    ]));
    receipt.run('box',at('10:00'),'live',JSON.stringify(['box',{rowId:'older'}]),JSON.stringify([
      {article:'PE0002.A0014',operation:'print',pieces:12},
    ]));
    print('stock','10:05',0,80);
    print('roll','10:10',0,80);
    print('box','10:15',0,80,'sqlite-import');
    print('box','21:00',70,10);
    const adapter = {prepare: sql => ({ bind: (...args) => ({
      all: async () => ({results:db.prepare(sql).all(...args)}),
    }) })};
    const daily = await readFboSupplyArticles(adapter,'2026-12-03','2026-12-03');
    assert.deepEqual([...daily], [['box', [
      {rowId:'item',article:'AK0010.A0042',quantity:80,material:'acrylic',completed:false},
      {rowId:'older',article:'PE0002.A0014',quantity:12,material:'pet',completed:false},
    ]]]);
    const next = await readFboSupplyArticles(adapter,'2026-12-04','2026-12-04');
    assert.deepEqual(next.get('box'), [
      {rowId:'item',article:'AK0010.A0042',quantity:10,material:'acrylic',completed:true},
    ]);
  } finally { db.close(); }
});

test('a material confirmation is scoped to the exact Box order and is revision-safe', async () => {
  const db = new DatabaseSync(':memory:');
  const supply = 'RITM_LOCAL_D1_BOX_PRINTING:8';
  try {
    db.exec(`CREATE TABLE printing_supplies (id TEXT, department TEXT, kind TEXT, retired INTEGER);
      CREATE TABLE printing_positions (supply_id TEXT, row_id TEXT, payload TEXT, stock_archived INTEGER);
      CREATE TABLE printing_receipts (supply_id TEXT, recorded_at TEXT, commit_token TEXT, payload TEXT, facts TEXT);
      CREATE TABLE printing_fbo_article_materials (supply_id TEXT, row_id TEXT, material TEXT, revision INTEGER, PRIMARY KEY(supply_id,row_id));
      INSERT INTO printing_supplies VALUES ('${supply}','box','supply',0);
      INSERT INTO printing_positions VALUES ('${supply}','native','{}',0),('${supply}','known','{"material":"ПЭТ"}',0);`);
    db.prepare('INSERT INTO printing_receipts VALUES (?,?,?,?,?)').run(supply,'2026-12-03T11:00:00.000Z','native',
      JSON.stringify([supply,{rowId:'native'}]),JSON.stringify([{article:'AK0010.A0042',operation:'print',pieces:80}]));
    const adapter = {prepare: sql => ({ bind: (...args) => ({
      all: async () => ({results:db.prepare(sql).all(...args)}),
      first: async () => db.prepare(sql).get(...args) ?? null,
    }) }), batch: async statements => {
      const results = [];
      for (const statement of statements) results.push(await statement.all());
      return results;
    }};
    const url = new URL(`https://zzz:8673/api/printing-fbs-fbo?view=article-material&supply=${supply}`);
    const save = (rowId, material, expectedRevision) => confirmFboArticleMaterial(adapter,new Request(url,{
      method:'POST', headers:{Origin:url.origin,'Content-Type':'application/json'},
      body:JSON.stringify({rowId,material,expectedRevision}),
    }),url);
    assert.equal((await save('known','acrylic',0)).status,409);
    assert.deepEqual(await (await save('native','acrylic',0)).json(),{material:'acrylic',revision:1});
    assert.deepEqual(await (await save('native','acrylic',0)).json(),{material:'acrylic',revision:1});
    assert.equal((await save('native','pet',0)).status,409);
    assert.deepEqual(await (await save('native','pet',1)).json(),{material:'pet',revision:2});
    assert.deepEqual((await readFboSupplyArticles(adapter,'2026-12-03','2026-12-03')).get(supply),[
      {rowId:'native',article:'AK0010.A0042',quantity:80,material:'pet',materialRevision:2,completed:false},
    ]);
  } finally { db.close(); }
});
