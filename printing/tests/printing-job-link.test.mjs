import assert from 'node:assert/strict';
import test from 'node:test';
import { linkedPrintingPosition, readPrintingJobLink } from '../src/printing-job-link.mjs';

const supplyId = 'RITM_LOCAL_D1_ROLL_PRINTING:501';
const article = 'ST0021.A6687';
const row = { id:'501::roll-source:5',article };

test('parses the usual and stock supply IDs and rejects incomplete or malformed links', () => {
  const parse = options => readPrintingJobLink(new URLSearchParams(options));
  assert.deepEqual(parse({ supply:supplyId,article,position:row.id }),{ supplyId,article,positionId:row.id });
  const stockId = 'ritm-stock-135d4ea1-14ef-466d-a456-06550afbed54:2';
  assert.deepEqual(parse({ supply:stockId,article,stock:'1' }),{ supplyId:stockId,article,positionId:null });
  assert.equal(parse({ supply:supplyId }),null);
  assert.equal(parse({ supply:'https://example.invalid/supply',article }),null);
  assert.equal(parse({ supply:supplyId,article,position:'\n'+row.id }),null);
  assert.equal(parse({ supply:supplyId,article:'A'.repeat(241) }),null);
});

test('selects only the requested live row of the correct article in the already selected supply', () => {
  const duplicate = { ...row,id:'duplicate' };
  const archived = { ...row,id:'archived',stockArchived:true };
  const matchingName = { id:'other',article:'ST0021.A66870',name:article };
  const link = { supplyId,article:article.toLowerCase(),positionId:row.id };
  const rows = [duplicate,archived,matchingName,row];
  assert.equal(linkedPrintingPosition(rows,'WB',link),row);
  assert.equal(linkedPrintingPosition(rows,'WB',{ ...link,positionId:null }),null);
  assert.equal(linkedPrintingPosition(rows,'WB',{ ...link,positionId:'other' }),null);
  assert.equal(linkedPrintingPosition(rows,'WB',{ ...link,positionId:'archived' }),null);
  assert.equal(linkedPrintingPosition(rows,'WB',{ ...link,article:article+'(OZ)' }),null);
  assert.equal(linkedPrintingPosition(rows,'OZON',{ ...link,article:article+'(OZ)' }),row);
  assert.equal(linkedPrintingPosition([matchingName,row],'WB',{ ...link,positionId:null }),row);
});
