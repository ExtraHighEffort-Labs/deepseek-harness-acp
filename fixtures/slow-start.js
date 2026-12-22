// Test-only plugin that holds Harness's start until a file exists, as on a loaded machine.
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export const name = 'slow-start';

export async function apply(ctx, { until }) {
  while (!existsSync(until)) await delay(50);
}
