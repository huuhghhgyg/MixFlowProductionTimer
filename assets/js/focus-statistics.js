import { REST_ID } from './constants.js';

export const MINUTE = 60_000;
export const DAY = 1440 * MINUTE;
export const HISTORY_WINDOW = 180 * DAY;

const HALF_LIVES = [7, 14, 30, 60, 90];
const DEFAULT_HALF_LIFE = 30;

export function evidence(samples) {
    return samples.reduce((total, sample) => total + sample.weight, 0);
}

export function quantile(samples, fraction) {
    let remaining = evidence(samples) * fraction;
    for (const sample of [...samples].sort((a, b) => a.minutes - b.minutes)) {
        remaining -= sample.weight;
        if (remaining <= 0) return sample.minutes;
    }
    return null;
}

export function selectHalfLife(sessions, now) {
    const tracks = HALF_LIVES.map(days => ({ days, tasks: new Map(), loss: 0 }));
    const samples = sessions.filter(sample => sample.verified && sample.minutes >= 1 &&
        sample.end > now - HISTORY_WINDOW && sample.end <= now).sort((a, b) => a.end - b.end);
    let predictions = 0;

    for (const sample of samples) {
        const value = Math.log1p(sample.minutes);
        const states = tracks.map(track => {
            const previous = track.tasks.get(sample.taskId);
            const horizon = track.days * DAY;
            const weight = previous ? previous.weight * 2 ** (-(sample.end - previous.end) / horizon) : 0;
            const available = previous && previous.end <= sample.start
                ? previous.weight * 2 ** (-(sample.start - previous.end) / horizon) : 0;
            return { weight, available, mean: previous?.mean ?? value };
        });

        // All candidates are tested against the same later observations.
        const check = sample.start >= now - 90 * DAY && states.every(state => state.available >= 2);
        if (check) predictions++;

        for (const [index, track] of tracks.entries()) {
            const { weight, mean } = states[index];
            if (check) track.loss += (value - mean) ** 2;
            track.tasks.set(sample.taskId, { end: sample.end, weight: weight + 1, mean: mean + (value - mean) / (weight + 1) });
        }
    }

    if (predictions < 12) return DEFAULT_HALF_LIFE;
    const baseline = tracks.find(track => track.days === DEFAULT_HALF_LIFE);
    return tracks.reduce((best, candidate) => candidate.loss < best.loss ? candidate : best, baseline).days;
}

// Weighted product-limit estimate. A timeout contributes to the risk set until it cuts off observation.
export function durationCurve(samples) {
    const sorted = [...samples].sort((a, b) => a.minutes - b.minutes);
    const points = [];
    let atRisk = evidence(samples);
    let probability = 0;
    let completedWeight = 0;

    for (let start = 0; start < sorted.length;) {
        const { minutes } = sorted[start];
        let next = start;
        let observed = 0;
        let removed = 0;
        while (next < sorted.length && sorted[next].minutes === minutes) {
            const sample = sorted[next++];
            removed += sample.weight;
            if (!sample.censored) observed += sample.weight;
        }
        if (observed > 0) {
            probability += (1 - probability) * Math.min(1, observed / atRisk);
            completedWeight += observed;
            points.push({ minutes, probability, completedWeight });
        }
        atRisk -= removed;
        start = next;
    }
    return points;
}

export function durationQuantile(curve, fraction) {
    return curve.find(point => point.probability >= fraction - Number.EPSILON)?.minutes ?? null;
}

export function durationRank(curve, elapsed) {
    let before = 0;
    for (const point of curve) {
        if (point.minutes > elapsed) break;
        if (point.minutes === elapsed) return (before + point.probability) / 2;
        before = point.probability;
    }
    return before;
}

export function timerPolicy(settings = {}) {
    const minutes = (enabled, value) => enabled && Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;
    return { reminder: minutes(settings.reminderEnabled, settings.reminderMinutes), timeout: minutes(settings.timeoutEnabled, settings.timeoutMinutes) };
}

export function focusSessionKey(taskId, start) {
    return `${start}:${taskId}`;
}

export function* activityIntervals(history, active, now = Date.now()) {
    const starts = new Map();
    const ordered = history.filter(entry => entry?.taskId && Number.isFinite(entry.timestamp))
        .sort((a, b) => a.timestamp - b.timestamp);
    for (const entry of ordered) {
        const { taskId, taskName, type, timestamp, startTime, duration, focusScore } = entry;
        if (type === 'start' || type === 'start_rest') {
            starts.set(taskId, entry);
        } else if (type === 'stop' || type === 'stop_rest') {
            const previous = starts.get(taskId);
            const start = startTime ?? previous?.timestamp ?? timestamp - duration;
            if (Number.isFinite(start) && timestamp >= start) {
                yield { taskId, taskName: taskName ?? previous?.taskName, start, end: timestamp, focusScore };
            }
            starts.delete(taskId);
        }
    }
    if (active && Number.isFinite(active.startTime) && Number.isFinite(now) && now >= active.startTime) {
        yield { taskId: active.taskId, taskName: active.taskName, start: active.startTime, end: now };
    }
}

export function summarizeTaskDay(history, active, dayStart, dayEnd, now = Date.now()) {
    const tasks = new Map();
    let restTime = 0;
    let scoredTime = 0;
    let weightedScore = 0;

    for (const { taskId, taskName, start, end, focusScore: score } of activityIntervals(history, active, now)) {
        const time = Math.min(end, dayEnd) - Math.max(start, dayStart);
        if (time <= 0) continue;
        if (taskId === REST_ID) {
            restTime += time;
            continue;
        }

        let task = tasks.get(taskId);
        if (!task) {
            task = { id: taskId, name: taskName, time: 0, scoredTime: 0, weightedScore: 0 };
            tasks.set(taskId, task);
        }
        task.time += time;
        if (Number.isFinite(score) && score >= 0 && score <= 100) {
            task.scoredTime += time;
            task.weightedScore += score * time;
            scoredTime += time;
            weightedScore += score * time;
        }
    }

    return {
        tasks: Array.from(tasks.values(), ({ id, name, time, scoredTime, weightedScore }) => ({
            id, name, time, focusScore: scoredTime ? weightedScore / scoredTime : null
        })),
        restTime,
        focusScore: scoredTime ? weightedScore / scoredTime : null
    };
}
