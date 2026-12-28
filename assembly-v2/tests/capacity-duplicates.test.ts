import test from 'node:test';
import assert from 'node:assert/strict';
import {duplicateCapacity} from '../shared/catalog';
import type {CatalogRow} from '../shared/catalog';
import {openDatabase} from '../server/local-db';
import {bootstrap, fixture} from './fixtures';
import type { Market, Snapshot } from '../shared/model';
import { boxingBlockedReason } from '../shared/assembly';

test('из нового среза справочника подтягивается норма того же магазина и используется при укладке', async t => {
  const db = await openDatabase();
  t.after(() => db.sqlite.close());
  const { cmd, a: product, supply, employee } = await bootstrap(db);
  const entryId = JSON.stringify([supply.market, supply.store, product.sku]);
  const importRow = db.sqlite.prepare("insert into av2_catalog_imports values(?, '{}', 'active', 'now', 'test')");
  const entryRow = db.sqlite.prepare("insert into av2_catalog_entries values(?,?,?,?,?,?,?,?,?,?)");
  const entry = {
    id: entryId, sku: product.sku, market: supply.market, store: supply.store,
    barcode: product.barcode, name: "Название из нового справочника", boxType: "О", unitsPerBox: 108,
  };
  for (const id of ["older-catalog", "active-catalog"]) {
    importRow.run(id);
    const data = id === "older-catalog" ? { ...entry, unitsPerBox: null, name: product.name } : entry;
    entryRow.run(id + entryId, id, entryId, entry.market, entry.store, entry.sku, entry.sku, "", 0, JSON.stringify(data));
  }
  db.sqlite.prepare("update av2_positions set units_per_box=null,barcode='',catalog_import_id=?,catalog_entry_id=? where id=?")
    .run("older-catalog", entryId, product.id);
  const activate = db.sqlite.prepare("update av2_meta set active_catalog_id=? where id=1");
  activate.run("older-catalog");
  const readProduct = async () => ((await db.snapshot(supply.id)) as Snapshot).positions.find(p => p.id === product.id)!;
  assert.equal((await readProduct()).unitsPerBox, null);
  await cmd("work.save", { positionId: product.id, employeeId: employee.id, operation: "packing", qty: 5 });
  activate.run("active-catalog");
  const resolved = await readProduct();
  assert.equal(resolved.name, entry.name);
  assert.equal(resolved.barcode, entry.barcode);
  assert.equal(resolved.unitsPerBox, 108);
  assert.equal(db.sqlite.prepare("select units_per_box from av2_positions where id=?").get(product.id)?.units_per_box, null);

  const placed = await cmd("allocation.place", { positionId: product.id, qty: 5, newCarton: true });
  assert.equal(placed.shipmentQty, 5);
  const allocation = db.sqlite.prepare("select qty,units_per_box from av2_allocations where position_id=?").get(product.id)!;
  assert.equal(allocation.qty, 5);
  assert.equal(allocation.units_per_box, 108);
  assert.equal((await readProduct()).packing, 5);
});

import { labelsApi } from '../server/labels-api';
import { missingLabelFields } from '../shared/product-label-fields';

test('Одиночная этикетка в Сборке использует только штрихкод своей карточки WB', async t => {
  const wb = familyCard('WB', 350), oz = familyCard('OZON', 350);
  const f = await familyFixture('WB', [wb, oz]);
  t.after(() => f.db.sqlite.close());
  const get = async () => {
    const response = await labelsApi(new Request('https://assembly.test/api/labels?position=' + f.position.id), f.db.store, undefined, 'collector', 'test');
    const data = await response.json() as {items: import('../shared/labels').PrintableLabel[]};
    return data.items[0].product;
  };
  const product = await get();
  assert.equal(product?.barcode, wb.barcode);
  assert.deepEqual(missingLabelFields(product!), []);
  f.db.sqlite.prepare("update av2_positions set barcode=? where id=?").run(oz.barcode, f.position.id);
  assert.equal(await get(), null);
});
test('WB печатает этикетку с подтверждённой общей упаковкой, без изменения карточек', async t => {
  const wb = familyCard('WB', null, '2', { packaging: '' });
  const oz = familyCard('OZON', 350, '2', { packaging: 'Т.20' });
  const f = await familyFixture('WB', [wb, oz]);
  t.after(() => f.db.sqlite.close());
  const get = async (query: string) => {
    const response = await labelsApi(new Request('https://assembly.test/api/labels?' + query), f.db.store, undefined, 'collector', 'test');
    assert.equal(response.status, 200);
    return (await response.json() as {items: import('../shared/labels').PrintableLabel[]}).items[0];
  };
  const positionQuery = 'position=' + encodeURIComponent(f.position.id);
  for (const query of [positionQuery, 'catalogImport=family&entry=' + encodeURIComponent(wb.id)]) {
    const label = await get(query);
    assert.equal(label.product?.packaging, 'Т.20');
    assert.equal(label.product?.barcode, wb.barcode);
    assert.equal(label.product?.store, wb.store);
    assert.deepEqual(missingLabelFields(label.product!), []);
    assert.equal(label.sharedPackagingChecked, true);
  }
  assert.equal(f.db.sqlite.prepare("select json_extract(data,'$.packaging') value from av2_catalog_entries where entry_id=?").get(wb.id)?.value, '');
  const second = familyCard('OZON', 350, '2', {sku: familyBase, id: JSON.stringify(['OZON','2',familyBase]), packaging:'Другая'});
  f.db.sqlite.prepare('insert into av2_catalog_entries values(?,?,?,?,?,?,?,?,?,?)')
    .run('family'+second.id,'family',second.id,second.market,second.store,second.sku,second.sku,'',0,JSON.stringify(second));
  assert.equal((await get(positionQuery)).product?.packaging, '');
  f.db.sqlite.prepare('delete from av2_catalog_entries where entry_id=?').run(second.id);
  f.db.sqlite.prepare("update av2_catalog_entries set store='1',data=json_set(data,'$.store','1') where entry_id=?").run(oz.id);
  assert.equal((await get(positionQuery)).product?.packaging, '');
});
test('Этикетка Ozon по базовому артикулу берёт только ШК своего магазина, даже без связанного ID', async t => {
  const oz = familyCard('OZON', null, '2', { barcode: 'OZN1234567890' });
  const f = await familyFixture('OZON', [familyCard('WB', 350), oz, familyCard('OZON', 350, '1')]);
  t.after(() => f.db.sqlite.close());
  f.db.sqlite.prepare("update av2_positions set sku=?,barcode=?,catalog_entry_id=null,catalog_import_id=null where id=?")
    .run(familyBase, oz.barcode, f.position.id);
  const get = async () => {
    const response = await labelsApi(new Request('https://assembly.test/api/labels?position=' + f.position.id), f.db.store, undefined, 'collector', 'test');
    const data = await response.json() as {items: import('../shared/labels').PrintableLabel[]};
    return data.items[0];
  };
  const label = await get();
  assert.equal(label.sku, oz.sku);
  assert.equal(label.product?.barcode, oz.barcode);
  assert.equal(label.product?.store, '2');
  assert.deepEqual(missingLabelFields(label.product!), []);
  f.db.sqlite.prepare("update av2_positions set barcode='wrong' where id=?").run(f.position.id);
  assert.equal((await get()).product, null);
});
const familyBase = 'FD0007.A0235';
const skuFor = (market: Market) => market === 'WB' ? familyBase : familyBase + '(OZ)';
function familyCard(market: Market, unitsPerBox: number | null, store = '2', extra = {}) {
  const sku = skuFor(market);
  return { id: JSON.stringify([market, store, sku]), market, store, sku,
    barcode: market === 'WB' ? '10000001' : '10000002', name: 'Тест состава слова', aliases: [sku],
    boxType: unitsPerBox === null ? '' : 'М', packaging: unitsPerBox === null ? '' : 'П.22x30',
    unitsPerBox, capacitySource: unitsPerBox === null ? 'review' : 'consistent', rows: [], ...extra };
}
async function familyFixture(market: Market, cards: ReturnType<typeof familyCard>[], savedCapacity: number | null = null) {
  const db = await openDatabase();
  const c = await bootstrap(db);
  db.sqlite.prepare("insert into av2_catalog_imports values('family','{}','active','now','test')").run();
  db.sqlite.prepare("update av2_meta set active_catalog_id='family' where id=1").run();
  for (const card of cards) {
    db.sqlite.prepare('insert into av2_catalog_entries values(?,?,?,?,?,?,?,?,?,?)')
      .run('family' + card.id, 'family', card.id, card.market, card.store, card.sku, card.sku, '', 0, JSON.stringify(card));
    db.sqlite.prepare('insert into av2_catalog_aliases values(?,?,?,?,?,?,?)')
      .run('family' + card.id, 'family', card.market, card.store, card.sku, card.id, 1);
  }
  const own = familyCard(market, null);
  await c.cmd('supply.import', { ...fixture, externalId: 'family-supply', market, store: '2', positions: [{
    ...fixture.positions[0], externalId: 'family-position', sku: own.sku, barcode: own.barcode,
    unitsPerBox: null, plan: 24,
  }] });
  const snapshot = await db.snapshot(null) as Snapshot;
  const supply = snapshot.supplies.find(s => s.externalId === 'family-supply')!;
  const read = async () => await db.snapshot(supply.id) as Snapshot;
  const position = (await read()).positions[0];
  db.sqlite.prepare('update av2_positions set units_per_box=? where id=?').run(savedCapacity, position.id);
  return { db, ...c, supply, position, read };
}

for (const market of ['WB', 'OZON'] as const) test(`Сборка использует общую вместимость WB/Ozon без ручного заполнения (${market})`, async t => {
  const other = market === 'WB' ? 'OZON' : 'WB';
  const f = await familyFixture(market, [familyCard(market, null), familyCard(other, 350)]);
  t.after(() => f.db.sqlite.close());
  if (market === 'OZON') {
    // Managed cards override the original import, as in the live unified catalog.
    const managed = familyCard(other, 350);
    f.db.sqlite.prepare("update av2_catalog_entries set data=json_set(data,'$.unitsPerBox',400) where entry_id=?").run(managed.id);
    f.db.sqlite.prepare('insert into av2_catalog_products values(?,?,?,?,?,?,?,?,?,?,?)')
      .run(managed.id, managed.market, managed.store, managed.sku, managed.sku, '', 0, JSON.stringify(managed), 1, 'test', 'now');
  }
  const p = (await f.read()).positions[0];
  assert.equal(p.unitsPerBox, 350);
  assert.equal(p.catalog?.boxType, 'М');
  assert.equal(p.catalog?.unitsPerBox, 350);
  assert.equal(boxingBlockedReason(p, f.supply), '');
  assert.equal(f.db.sqlite.prepare('select units_per_box from av2_positions where id=?').get(p.id)?.units_per_box, null);
  await f.cmd('work.save', { positionId: p.id, employeeId: f.employee.id, operation: 'packing', qty: 24 });
  const cartonId = market === 'OZON' ? (await f.cmd('carton.create', { supplyId: f.supply.id })).cartonId : undefined;
  const receipt = await f.cmd('allocation.place', { positionId: p.id, qty: 24, ...(cartonId ? { cartonId } : { newCarton: true }) });
  assert.equal(receipt.shipmentQty, 24);
  const allocation = f.db.sqlite.prepare('select qty,units_per_box from av2_allocations where position_id=?').get(p.id)!;
  assert.equal(allocation.qty, 24);
  assert.equal(allocation.units_per_box, 350);
  const result = await f.read();
  assert.equal(result.positions[0].plan, 24);
  assert.equal(result.positions[0].packing, 24);
  assert.equal(result.positions[0].boxed, 24);
  assert.equal(result.cartons.find(c => c.id === receipt.cartonId)?.fill, 24 / 350);
  assert.equal(JSON.parse(f.db.sqlite.prepare('select data from av2_catalog_entries where entry_id=?').get(familyCard(market,null).id)!.data as string).unitsPerBox, null);
});

test('общая вместимость не применяется при разных магазинах, неоднозначности или исходном конфликте', async () => {
  const own = familyCard('WB', null);
  const donor = familyCard('OZON', 350);
  const cases = [
    [own, familyCard('OZON', 350, '1')],
    [familyCard('WB', null, '2', { boxType: 'Б' }), donor],
    [familyCard('WB', null, '2', { rows: [{ raw: { unitsPerBoxNumber: '160' } }] }), donor],
    [own, donor, familyCard('OZON', 400, '2', { sku: familyBase + ' (OZ)', id: JSON.stringify(['OZON','2',familyBase + ' (OZ)']) })],
    [own, familyCard('OZON', 350, '2', { capacitySource: 'review' })],
  ];
  for (const cards of cases) {
    const f = await familyFixture('WB', cards);
    try {
      const p = (await f.read()).positions[0];
      assert.equal(p.unitsPerBox, null);
      assert.match(boxingBlockedReason(p, f.supply), /не задана вместимость/);
      await f.cmd('work.save', { positionId: p.id, employeeId: f.employee.id, operation: 'packing', qty: 24 });
      await assert.rejects(f.cmd('allocation.place', { positionId: p.id, qty: 24, newCarton: true }), /Не задана норма вместимости/);
    } finally { f.db.sqlite.close(); }
  }
});

test('существующая норма и сделанное ранее вложение не пересчитываются общей вместимостью', async t => {
  const f = await familyFixture('WB', [familyCard('WB', null), familyCard('OZON', 350)], 120);
  t.after(() => f.db.sqlite.close());
  const p = (await f.read()).positions[0];
  assert.equal(p.unitsPerBox, 120);
  await f.cmd('work.save', { positionId: p.id, employeeId: f.employee.id, operation: 'packing', qty: 24 });
  await f.cmd('allocation.place', { positionId: p.id, qty: 12, newCarton: true });
  f.db.sqlite.prepare('update av2_positions set units_per_box=null where id=?').run(p.id);
  await f.cmd('allocation.place', { positionId: p.id, qty: 12, newCarton: true });
  assert.deepEqual(f.db.sqlite.prepare('select qty,units_per_box from av2_allocations where position_id=? order by units_per_box').all(p.id).map(a => [a.qty,a.units_per_box]), [[12,120],[12,350]]);
});
const row=(n:string,t='М',text=n ? n+' '+t : ''):CatalogRow=>({sheet:'OZON',row:1,raw:{article:'KT0072.A0094(OZ)',store:'1',boxType:t,unitsPerBoxNumber:n,unitsPerBoxText:text},refs:{}});
test('пустой дубль не отменяет норму, реальные конфликты сохраняются',()=>{
 assert.equal(duplicateCapacity([row('350'),row('','')],'OZON').value,350);
 assert.equal(duplicateCapacity([row('',''),row('350')],'OZON').value,350);
 for(const rows of [[row('350'),row('155')],[row('350'),row('#N/A')],[row('350'),row('','Б')],[row('','')],[row('350','М','155 М')]])assert.equal(duplicateCapacity(rows,'OZON').value,null);
});
test('исправление пересчитывает короб без изменения количеств и кэфов, повтор безопасен',async t=>{
 const db=await openDatabase();t.after(()=>db.sqlite.close());const c=await bootstrap(db);const entry={id:'entry',sku:'TEST',market:'OZON',store:'1',rows:[row('350'),row('','')],unitsPerBox:null,issues:['Вместимость короба требует проверки','Нет фотографии']};
 db.sqlite.prepare("insert into av2_catalog_imports values('cap','{}','active',?,'test')").run(new Date().toISOString());db.sqlite.prepare("update av2_meta set active_catalog_id='cap'").run();
 db.sqlite.prepare("insert into av2_catalog_entries values('e','cap','entry','OZON','1','TEST','TEST','',1,?)").run(JSON.stringify(entry));
 db.sqlite.prepare("update av2_positions set catalog_import_id='cap',catalog_entry_id='entry',units_per_box=null where id=?").run(c.a.id);
 db.sqlite.prepare("insert into av2_cartons(id,label,market,store,destination,state,created_at) values('box','1екб7','OZON','1',?,'open',?)").run(c.supply.destination,new Date().toISOString());
 db.sqlite.prepare("insert into av2_legacy_allocations(id,carton_id,position_id,qty,units_per_box,created_at,actor) values('old','box',?,54,null,?,'test')").run(c.a.id,new Date().toISOString());
 const payload={importId:'cap',reason:'Исправление пустого дубля'};const before=await c.cmd('quality.repairEmptyCapacityDuplicates',payload);assert.equal((before.repaired as unknown[]).length,1);assert.equal(db.sqlite.prepare("select units_per_box n from av2_legacy_allocations").get()!.n,null);
 await c.cmd('quality.repairEmptyCapacityDuplicates',{...payload,apply:true});const second=await c.cmd('quality.repairEmptyCapacityDuplicates',{...payload,apply:true});assert.equal((second.repaired as unknown[]).length,0);
 assert.equal(db.sqlite.prepare("select units_per_box n from av2_legacy_allocations").get()!.n,350);assert.equal(db.sqlite.prepare("select qty from av2_legacy_allocations").get()!.qty,54);assert.equal(db.sqlite.prepare("select count(*) n from av2_work").get()!.n,0);assert.equal(db.sqlite.prepare("select count(*) n from av2_quality_repairs").get()!.n,1);assert.equal(db.sqlite.prepare("select count(*) n from av2_ritm_work_outbox").get()!.n,0);
});
