import assert from 'node:assert/strict';
import test from 'node:test';
import { formatSheetArea } from '../src/fbs-fbo-api.mjs';

test('acrylic and PET display area using their own sheet factors', () => {
  assert.equal(formatSheetArea('acrylic',1),'0,32 м²');
  assert.equal(formatSheetArea('pet',1),'0,56 м²');
  assert.equal(formatSheetArea('acrylic',25),'8,00 м²');
  assert.equal(formatSheetArea('pet',25),'14,00 м²');
  assert.equal(formatSheetArea('acrylic',0),'0,00 м²');
});

test('invalid sheet counts and missing materials do not appear as a produced area', () => {
  assert.equal(formatSheetArea('acrylic',-1),'—');
  assert.equal(formatSheetArea('pet',undefined),'—');
  assert.equal(formatSheetArea('unknown',10),'—');
});
