"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const scheduler_1 = require("./scheduler");
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 6);
        return ((t ^ (t >>> 22)) >>> 0) / 4294967296;
    };
}
function rss() {
    return (process.memoryUsage().rss / 1024 / 1024).toFixed(1) + 'MB';
}
function phase(label, since) {
    const ms = Date.now() - since;
    console.log(`${label}: ${ms}ms  rss ${rss()}`);
    return Date.now();
}
const n = 1_000_000;
const t0 = Date.now();
const s = new scheduler_1.MillionTaskScheduler({ capacity: n + 16, edgeCapacity: 12_000_000 });
let t = phase('construct', t0);
const rnd = mulberry32(7);
for (let i = 0; i < n; i++)
    s.addTask({ priority: Math.floor(rnd() * 10), due: Math.floor(rnd() * 100_000) });
t = phase('addTask x 1M', t);
for (let i = 20; i < n; i += 10) {
    for (let k = 0; k < 10; k++)
        s.addDependency(i, i - k - 1);
}
t = phase('addDependency x 999,980', t);
console.log('edgeCount', s.edgeCount, 'blockedCount', s.blockedCount);
let picked = 0;
while (true) {
    const id = s.popNext(100_000);
    if (id === -1)
        break;
    s.complete(id, 100_000);
    picked++;
    if (picked % 250_000 === 0)
        console.log(`  drained ${picked}: ${Date.now() - t}ms rss ${rss()}`);
}
phase('drain 1M', t);
console.log('picked', picked, 'done', s.doneCount, 'total', Date.now() - t0, 'ms');
//# sourceMappingURL=bench.js.map