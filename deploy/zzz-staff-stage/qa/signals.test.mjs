import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { subscribe, invalidate } from '../gateway/signals.mjs';

test('expiry and queued notifications cannot write after stream end', t => {
  class Stream extends EventEmitter {
    writeHead() {}
    write(frame) { assert.ok(!this.writableEnded); this.last = frame; return true; }
    end() { this.writableEnded = true; }
    destroy() { this.destroyed = true; }
  }
  t.mock.timers.enable({apis:['setInterval','setTimeout']});
  const res = new Stream();
  subscribe(res);
  t.mock.timers.tick(299900);
  invalidate('catalog');
  t.mock.timers.tick(100);
  assert.ok(res.writableEnded);
  t.mock.timers.tick(15500);
  res.emit('error',new Error('socket reset'));
  assert.ok(res.destroyed);
});
