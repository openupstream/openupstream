import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fullPressureOf, memoryStateOf, reasonToStop, victimOf } from './guard.js';

const GiB = 2 ** 30;
const meminfo = (memAvailableKb: number, swapFreeKb: number) =>
    `MemTotal:       10110848 kB\nMemFree:          212000 kB\nMemAvailable:   ${memAvailableKb} kB\nSwapTotal:       2527228 kB\nSwapFree:       ${swapFreeKb} kB\n`;

test("/proc/meminfo's figures in bytes", () => {
    assert.deepEqual(memoryStateOf(meminfo(1700000, 100000)), {
        memTotal: 10110848 * 1024,
        memAvailable: 1700000 * 1024,
        swapTotal: 2527228 * 1024,
        swapFree: 100000 * 1024,
    });
    assert.equal(memoryStateOf('MemTotal: 1 kB\n'), undefined);
});

test("PSI's full avg10", () => {
    assert.equal(fullPressureOf('some avg10=31.50 avg60=4.00 avg300=1.00 total=1\nfull avg10=24.12 avg60=3.00 avg300=0.50 total=1\n'), 24.12);
    assert.equal(fullPressureOf(undefined), undefined);
});

test('full swap with memory to spare is the design working: nothing is stopped (decision 204)', () => {
    // The Incus test's state before the node froze: swap 96% used, 17% of memory available.
    assert.equal(reasonToStop(memoryStateOf(meminfo(1700000, 100000)) as never, 0.5), undefined);
});

test('a node out of memory and swap together stops a pod', () => {
    assert.match(reasonToStop(memoryStateOf(meminfo(900000, 100000)) as never, 0) ?? '', /^swap 96% used, memory 9% available$/);
});

test('little memory with swap left is left to the kernel, which swaps', () => {
    assert.equal(reasonToStop(memoryStateOf(meminfo(500000, 2000000)) as never, 1), undefined);
});

test('a node stalling on memory stops a pod whatever the figures say', () => {
    assert.match(reasonToStop(memoryStateOf(meminfo(5000000, 2000000)) as never, 35) ?? '', /^memory pressure/);
    const noSwap = { memTotal: 8 * GiB, memAvailable: 0.1 * GiB, swapTotal: 0, swapFree: 0 };
    assert.equal(reasonToStop(noSwap, 1), undefined, 'without swap only the pressure counts');
});

test('the pod holding the most swap is stopped; none when no pod holds any', () => {
    const pod = (uid: string, swapBytes: number) => ({ uid, slice: `/r/${uid}`, swapBytes });
    assert.equal(victimOf([pod('a', 10), pod('b', 425 * 2 ** 20), pod('c', 114 * 2 ** 20)])?.uid, 'b');
    assert.equal(victimOf([pod('a', 0)]), undefined);
    assert.equal(victimOf([]), undefined);
});
