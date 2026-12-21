import assert from 'node:assert/strict';
import test from 'node:test';
import { automaticRoute, type CatalogRouteRow } from '../src/CatalogRouteReview';

const row: CatalogRouteRow = { id:'one', kind:'supply', name:'WB', from:'roll', to:'box', fromCode:'CBI', toCode:'X', quantity:12, step:3 };
const preview = (rows: CatalogRouteRow[]) => automaticRoute({status:'ready', token:'proof', rows});
test('catalog auto route preserves exact quantities and excludes started jobs', () => {
  const started = {...row, id:'busy', blocked:'printing_started'};
  assert.deepEqual(preview([row, started, {...row, kind:'stock', id:'stock'}]), {
    token:'proof', choices:[{id:'one', quantity:12}, {id:'stock', quantity:12}]
  });
  assert.deepEqual(preview([started]), {token:'proof',choices:[]});
});
test('no automatic rounding or bypassing preview', () => {
  assert.equal(preview([row, {...row,id:'second',quantity:11}]), undefined);
  assert.equal(automaticRoute({status:'unavailable'}), undefined);
});
