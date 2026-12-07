import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shippingCost } from '../src/shipping.ts';

test('shipping cost never decreases with weight', () => {
  for (let weight = 250; weight <= 20000; weight += 250) {
    const lighter = shippingCost(weight - 250, 0);
    const heavier = shippingCost(weight, 0);
    assert.ok(heavier >= lighter, `${weight} g costs ${heavier}, less than ${weight - 250} g at ${lighter}`);
  }
});
