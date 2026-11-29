import assert from 'node:assert/strict';
import test from 'node:test';
import FocusModel from '../assets/js/focus-model.js';
import { durationCurve, durationQuantile, durationRank, focusSessionKey, selectHalfLife } from '../assets/js/focus-statistics.js';

const minute = 60_000;
const day = 1440 * minute;
const now = Date.UTC(2026, 10, 23, 12);
const tasks = [{ id: 'focus', important: true }, { id: 'admin' }, { id: 'new-focus', important: true }];

function session(taskId, start, minutes, verified = true) {
    const isRest = taskId === 'rest';
    return [
        { taskId, type: isRest ? 'start_rest' : 'start', timestamp: start },
        {
            taskId,
            type: isRest ? 'stop_rest' : 'stop',
            timestamp: start + minutes * minute,
            ...(verified ? { duration: minutes * minute } : {})
        }
    ];
}

test('several short switches interrupt a starred task, while a proper break resets the sequence', () => {
    const start = now - 18 * minute;
    const baseline = Array.from({ length: 12 }, (_, index) =>
        session('admin', now - (index + 1) * day - 15 * minute, 24)
    ).flat();
    const history = [
        ...baseline,
        ...session('focus', start, 5),
        ...session('admin', start + 5 * minute, 4),
        ...session('focus', start + 9 * minute, 5)
    ];
    const active = { taskId: 'admin', startTime: now - 4 * minute };
    const model = new FocusModel();
    const interrupted = model.assess(history, tasks, active, now);
    const steady = new FocusModel().assess(baseline, tasks, active, now);
    assert.ok(interrupted.score < steady.score);
    assert.equal(interrupted.suggestion.reason, 'switching');

    const oldWindowEnd = active.startTime + (model.profile.limits.lookback - 5) * minute;
    const beforeWindowEnd = model.assess(history, tasks, active, oldWindowEnd - 1000).score;
    const afterWindowEnd = model.assess(history, tasks, active, oldWindowEnd + 1000).score;
    assert.ok(beforeWindowEnd > interrupted.score);
    assert.ok(afterWindowEnd >= beforeWindowEnd && afterWindowEnd - beforeWindowEnd <= 5);

    const afterRest = { ...active, startTime: active.startTime + 5 * minute };
    history.push(...session('rest', active.startTime, 5));
    const resumed = new FocusModel().assess(history, tasks, afterRest, now + 5 * minute);
    assert.ok(resumed.score > interrupted.score);
    assert.equal(resumed.suggestion, null);
});

test('brief work stints with a subsequent switch calibrate the recovery half-life', () => {
    const localMorning = new Date(now);
    localMorning.setHours(10, 0, 0, 0);
    const assessmentTime = localMorning.getTime();
    const active = { taskId: 'focus', startTime: assessmentTime - 5 * minute };

    function learnedHalfLife(briefMinutes) {
        const model = new FocusModel();
        const history = [];
        for (let age = 1; age <= 16; age++) {
            const morning = assessmentTime - age * day - 3 * 60 * minute;
            for (const [index, duration] of [6, 14, 25, 35, 42].entries()) {
                const start = morning + index * 50 * minute;
                if (duration === briefMinutes) history.push(...session('admin', start - 2 * minute, 2));
                history.push(...session('focus', start, duration));
                if (duration === briefMinutes) history.push(...session('admin', start + duration * minute, 2));
            }
        }
        model.assess(history, tasks, active, assessmentTime);
        return { durationQuartile: model.profile.limits.shortMinutes, halfLife: model.profile.recoveryHalfLife };
    }

    const fast = learnedHalfLife(6);
    const slow = learnedHalfLife(14);
    assert.equal(fast.durationQuartile, slow.durationQuartile);
    assert.ok(fast.halfLife < slow.halfLife);
});

test('recent samples update the timeout, with a starred profile for a new starred task', () => {
    const model = new FocusModel();
    const history = [];
    for (let i = 0; i < 8; i++) {
        history.push(...session('focus', now - (90 + i) * day, 100));
    }
    const active = { taskId: 'new-focus', startTime: now - 4 * minute };
    assert.equal(model.assess(history, tasks, active, now).timeoutMinutes, null);

    for (let i = 1; i <= 10; i++) {
        history.push(...session('focus', now - i * day, 25));
        history.push(...session('admin', now - i * day + 35 * minute, 45));
    }
    const feedback = model.assess(history, tasks, active, now);
    const admin = model.assess(history, tasks, { ...active, taskId: 'admin' }, now);
    assert.equal(feedback.timeoutMinutes, 35);
    assert.equal(admin.timeoutMinutes, 55);
    assert.equal(model.assess([], tasks, active, now).timeoutMinutes, null);
});

test('incomplete and automatic stops do not train a duration, and idle or resting has no score', () => {
    const model = new FocusModel();
    const history = Array.from({ length: 12 }, (_, index) => session('focus', now - (index + 1) * day, 60, false)).flat();
    history.push(session('focus', now - minute, 3)[0]);
    const active = { taskId: 'focus', startTime: now - minute };
    assert.deepEqual(model.assess(history, tasks, active, now), {
        score: null, timeoutMinutes: null, suggestion: null
    });
    assert.equal(model.assess(history, tasks, null, now).score, null);
    assert.equal(model.assess(history, tasks, { ...active, taskId: 'rest' }, now).score, null);
});

test('rest range learns from completed follow-up sessions, and unusually long tasks can be confirmed', () => {
    const model = new FocusModel();
    const history = [];
    for (let i = 0; i < 36; i++) {
        const start = now - (1 + Math.floor(i / 6)) * day + i * 60 * minute;
        const longerBreak = i % 2 === 0;
        const rest = longerBreak ? 12 : 7;
        history.push(
            ...session('focus', start, 25),
            ...session('rest', start + 25 * minute, rest),
            ...session('focus', start + (25 + rest) * minute, longerBreak ? 20 : 6)
        );
    }
    const active = { taskId: 'focus', startTime: now - 28 * minute };
    assert.deepEqual(model.assess(history, tasks, active, now).suggestion, {
        reason: 'break', breakRange: [10, 15]
    });
    const later = now + 15 * minute;
    const unchecked = model.assess(history, tasks, active, later);
    assert.equal(unchecked.score, null);
    assert.equal(unchecked.suggestion.reason, 'check');
    assert.ok(model.assess(history, tasks, active, later, true).score > 0);
});

test('same reminder configuration and local part of day can each change an otherwise identical score', () => {
    const model = new FocusModel();
    const policies = new Map();
    const history = [];
    for (let offset = 1; offset <= 18; offset++) {
        const base = now - offset * day - 60 * minute;
        const earlierReminder = offset % 2 === 0;
        history.push(
            ...session('focus', base, earlierReminder ? 14 : 44),
            ...session('focus', base + 12 * 60 * minute, earlierReminder ? 24 : 54)
        );
        for (const start of [base, base + 12 * 60 * minute]) {
            policies.set(focusSessionKey('focus', start), { reminder: earlierReminder ? 15 : 45, timeout: 90 });
        }
    }

    const assess = (at, reminderMinutes, timeoutMinutes) => model.assess(history, tasks,
        { taskId: 'focus', startTime: at - 18 * minute }, at, false,
        { settings: { reminderEnabled: true, reminderMinutes, timeoutEnabled: true, timeoutMinutes }, policies });
    const earlier = assess(now, 15, 90);
    const later = assess(now, 45, 90);
    const anotherHour = assess(now + 12 * 60 * minute, 15, 90);
    assert.ok(earlier.score > later.score);
    assert.ok(earlier.score > anotherHour.score);
    assert.ok(assess(now, 30, 25).score > assess(now, 30, 90).score);
});

test('forced cuts leave the duration distribution open when its upper tail cannot be observed', () => {
    const curve = durationCurve([
        { minutes: 20, weight: 1 },
        { minutes: 45, weight: 1, censored: true },
        { minutes: 45, weight: 1, censored: true }
    ]);
    assert.equal(durationRank(curve, 45), 1 / 3);
    assert.equal(durationQuantile(curve, 0.9), null);

    const history = Array.from({ length: 18 }, (_, index) => {
        const voluntary = index % 3 === 0;
        return session('focus', now - (index + 1) * day, voluntary ? 20 : 45, voluntary);
    }).flat();
    const assessment = new FocusModel().assess(history, tasks, { taskId: 'focus', startTime: now - 60 * minute }, now);
    assert.ok(assessment.score > 0 && assessment.score < 100);
    assert.equal(assessment.timeoutMinutes, null);
});

test('the half-life selection responds to a change in durations using earlier observations', () => {
    function observations(lengthAt) {
        return Array.from({ length: 100 }, (_, index) => {
            const start = now - (100 - index) * day;
            const minutes = lengthAt(index);
            return { taskId: 'focus', start, end: start + minutes * minute, minutes, verified: true };
        });
    }
    assert.equal(selectHalfLife(observations(() => 60), now), 30);
    assert.equal(selectHalfLife(observations(index => index < 65 ? 60 : 20), now), 7);
});
