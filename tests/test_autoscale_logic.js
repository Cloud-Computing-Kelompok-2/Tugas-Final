'use strict';

const assert = require('node:assert/strict');
const {
  DEFAULT_LIMITS,
  evaluateScaling,
  buildScaleArgs,
  totalProjectedConnections,
} = require('../scripts/autoscale-docker');

assert.equal(DEFAULT_LIMITS['auth-service'].max, 2);
assert.equal(DEFAULT_LIMITS['session-service'].max, 4);
assert.equal(DEFAULT_LIMITS['exam-service'].max, 4);

const out = evaluateScaling({
  currentCounts: { 'auth-service': 1, 'session-service': 1, 'exam-service': 1 },
  serviceMetrics: {
    'auth-service': { avgCpu: 60, maxCpu: 65, avgMem: 30, samples: 1 },
    'session-service': { avgCpu: 72, maxCpu: 75, avgMem: 40, samples: 1 },
    'exam-service': { avgCpu: 20, maxCpu: 25, avgMem: 20, samples: 1 },
  },
  nowMs: 100000,
  lastScaleOutAt: {},
  lastScaleInAt: {},
  idleStreak: {},
  maxDbConnections: 350,
});
assert.equal(out.nextCounts['auth-service'], 2);
assert.equal(out.nextCounts['session-service'], 2);
assert.equal(out.nextCounts['exam-service'], 1);

const args = buildScaleArgs(out.nextCounts, { 'auth-service': 1, 'session-service': 1, 'exam-service': 1 });
assert.deepEqual(args, ['--scale', 'auth-service=2', '--scale', 'session-service=2', '--scale', 'exam-service=1']);
assert.ok(totalProjectedConnections(out.nextCounts, DEFAULT_LIMITS) <= 350);

// Scale-in hanya setelah 6 sampel idle + cooldown
const idleStreak = {};
let resIn = null;
for (let i = 0; i < 6; i++) {
  resIn = evaluateScaling({
    currentCounts: { 'auth-service': 2, 'session-service': 3, 'exam-service': 2 },
    serviceMetrics: {
      'auth-service': { avgCpu: 2, maxCpu: 3, avgMem: 15, samples: 2 },
      'session-service': { avgCpu: 3, maxCpu: 4, avgMem: 20, samples: 3 },
      'exam-service': { avgCpu: 2, maxCpu: 3, avgMem: 15, samples: 2 },
    },
    nowMs: 450000,
    lastScaleOutAt: { 'auth-service': 100000, 'session-service': 100000, 'exam-service': 100000 },
    lastScaleInAt: {},
    idleStreak,
  });
}
assert.equal(resIn.nextCounts['session-service'], 2);
assert.equal(resIn.nextCounts['auth-service'], 1);

console.log('PASS autoscale-docker CBT-Baru logic tests.');
