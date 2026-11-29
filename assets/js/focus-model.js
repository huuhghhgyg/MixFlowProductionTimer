import { REST_ID } from './constants.js';
import {
    DAY, HISTORY_WINDOW, MINUTE, durationCurve, durationQuantile, durationRank,
    evidence, focusSessionKey, quantile, selectHalfLife, timerPolicy
} from './focus-statistics.js';

const HANDOFF = 5 * MINUTE;
const MIN_EVIDENCE = 6;
const BREAK_RANGES = [[3, 5], [5, 10], [10, 15], [15, 20], [20, 30]];

function hourGroup(timestamp) {
    return Math.floor(new Date(timestamp).getHours() / 6);
}

function enough(samples, minimum) {
    return evidence(samples) >= minimum && evidence(samples.filter(sample => !sample.censored)) >= minimum / 2;
}

function personalSamples(samples, { taskId, starred, hour, policy }, minimum = MIN_EVIDENCE) {
    let cohort = samples;
    if (taskId) {
        const sameTask = samples.filter(sample => sample.taskId === taskId);
        const important = starred.has(taskId);
        const sameGroup = samples.filter(sample => starred.has(sample.taskId) === important);
        if (enough(sameTask, minimum)) cohort = sameTask;
        else if (enough(sameGroup, minimum)) cohort = sameGroup;
    }
    if (!enough(cohort, minimum)) return [];

    const samePolicy = cohort.filter(sample => sample.policy?.reminder === policy.reminder &&
        sample.policy.timeout === policy.timeout);
    const sameReminder = cohort.filter(sample => sample.policy?.reminder === policy.reminder);
    if (enough(samePolicy, minimum)) cohort = samePolicy;
    else if (enough(sameReminder, minimum)) cohort = sameReminder;

    const sameHours = cohort.filter(sample => sample.hour === hour);
    return enough(sameHours, minimum) ? sameHours : cohort;
}

function roundUpToFive(minutes) {
    return Math.ceil(minutes / 5) * 5;
}

function unusualAfter(curve, minimum) {
    const typicalHigh = durationQuantile(curve, 0.9);
    return typicalHigh === null ? null : roundUpToFive(Math.max(minimum, typicalHigh + 10, typicalHigh * 1.2));
}

function breakRangeIndex(minutes) {
    return BREAK_RANGES.findIndex(([, upper], index) => minutes < upper || index === BREAK_RANGES.length - 1);
}

function recommendBreak(samples) {
    const successes = samples.filter(sample => sample.resumed);
    const successWeight = evidence(successes);
    if (successWeight < MIN_EVIDENCE) return BREAK_RANGES[1];

    // Smooth each range toward the person's overall return rate.
    const priorRate = (successWeight + 1) / (evidence(samples) + 2);
    let bestRange = breakRangeIndex(quantile(successes, 0.5));
    let bestRate = priorRate;
    for (const [index] of BREAK_RANGES.entries()) {
        const bucket = samples.filter(sample => breakRangeIndex(sample.minutes) === index);
        const total = evidence(bucket);
        if (total < MIN_EVIDENCE) continue;

        const posteriorWeight = total + MIN_EVIDENCE;
        const rate = (evidence(bucket.filter(sample => sample.resumed)) + MIN_EVIDENCE * priorRate) / posteriorWeight;
        const uncertainty = Math.sqrt(rate * (1 - rate) / (posteriorWeight + 1));
        if (rate - uncertainty > bestRate) {
            bestRange = index;
            bestRate = rate - uncertainty;
        }
    }
    return BREAK_RANGES[bestRange];
}

export default class FocusModel {
    cursor = 0;
    sessions = [];
    pendingStart = null;
    firstEvent = null;
    lastEvent = null;
    profile = null;
    decay = null;

    syncHistory(history) {
        if (this.cursor && (history[0] !== this.firstEvent || history[this.cursor - 1] !== this.lastEvent)) {
            this.cursor = 0;
            this.sessions = [];
            this.pendingStart = null;
            this.profile = null;
            this.decay = null;
        }
        if (this.cursor === history.length) return;

        const events = history.slice(this.cursor);
        if (!this.cursor) events.sort((a, b) => (a?.timestamp ?? 0) - (b?.timestamp ?? 0));
        for (const event of events) this.record(event);
        this.cursor = history.length;
        this.firstEvent = history[0];
        this.lastEvent = history.at(-1);
    }

    record(event) {
        if (!event?.taskId || !Number.isFinite(event.timestamp) || event.timestamp <= 0) return;
        const rest = event.taskId === REST_ID;
        if (event.type === (rest ? 'start_rest' : 'start')) {
            this.pendingStart = event;
            return;
        }

        const start = this.pendingStart;
        if (start?.taskId !== event.taskId || event.type !== (rest ? 'stop_rest' : 'stop')) return;
        const elapsed = event.timestamp - start.timestamp;
        if (elapsed < 0) return;
        this.pendingStart = null;
        if (elapsed === 0) return;

        const minutes = elapsed / MINUTE;
        this.sessions.push({
            taskId: event.taskId,
            start: start.timestamp,
            end: event.timestamp,
            minutes,
            // The timer records forced stops without a duration field.
            censored: !rest && minutes <= 360 && !Object.hasOwn(event, 'duration'),
            verified: minutes <= 360 && Number.isFinite(event.duration) &&
                event.duration > 0 && Math.abs(event.duration - elapsed) <= 1000
        });
        this.profile = null;
        this.decay = null;
    }

    learn(context, now, policies) {
        const { taskId, starred, policy } = context;
        const work = [];
        const rests = [];
        const beforeRest = [];
        const breakOutcomes = [];
        const workingContext = session => ({
            taskId: session.taskId,
            hour: hourGroup(session.start),
            policy: policies.get(focusSessionKey(session.taskId, session.start))
        });

        for (const [index, session] of this.sessions.entries()) {
            const age = now - session.end;
            if (!(session.verified || session.censored) || session.minutes < 1 || age < 0 || age > HISTORY_WINDOW) continue;

            const weight = 2 ** (-age / (this.decay.days * DAY));
            const { taskId: sessionTaskId, minutes } = session;
            if (sessionTaskId !== REST_ID) {
                work.push({ ...workingContext(session), minutes, weight, censored: session.censored, index, start: session.start });
                continue;
            }
            rests.push({ minutes, weight });

            const previous = this.sessions[index - 1];
            if (!previous?.verified || previous.taskId === REST_ID || previous.minutes < 5 ||
                session.start < previous.end || session.start - previous.end > HANDOFF) continue;

            const previousContext = workingContext(previous);
            if (minutes >= 3 && minutes <= 90) beforeRest.push({ ...previousContext, minutes: previous.minutes, weight });

            const next = this.sessions[index + 1];
            if (minutes < 3 || minutes > 30 || !next?.verified || next.taskId === REST_ID ||
                next.start < session.end || next.start - session.end > 10 * MINUTE || next.end > now) continue;

            breakOutcomes.push({ ...previousContext, minutes, weight, resumed: next.minutes >= 15 });
        }

        const currentWork = personalSamples(work, context);
        const curve = durationCurve(currentWork);
        const withinTimeout = policy.timeout ? curve.filter(point => point.minutes <= policy.timeout) : curve;
        const usesShorterWindow = withinTimeout.length < curve.length &&
            (withinTimeout.at(-1)?.completedWeight ?? 0) >= MIN_EVIDENCE / 2;
        const reference = usesShorterWindow ? withinTimeout : curve;
        const referenceMass = usesShorterWindow ? reference.at(-1).probability : 1;
        const workChecks = taskId ? currentWork.filter(sample => sample.taskId === taskId) : rests;
        const lastBeforeRest = personalSamples(beforeRest, context);
        const usualBreak = quantile(lastBeforeRest, 0.65) ?? durationQuantile(curve, 0.7);
        const restAfter = usualBreak === null ? null : roundUpToFive(Math.min(90, Math.max(20, usualBreak)));
        const upper = unusualAfter(curve, 30);
        const timeoutMinutes = upper === null || restAfter === null ? upper : Math.max(restAfter + 10, upper);
        const limits = {
            shortMinutes: durationQuantile(reference, 0.25 * (reference.at(-1)?.probability ?? 1)) ?? 0,
            lookback: durationQuantile(reference, 0.7 * (reference.at(-1)?.probability ?? 1)) ?? 0
        };
        const switchSamples = taskId ? currentWork.filter(sample => !sample.censored).map(sample => {
            const { switches, starSwitches } = this.recentWork(sample, starred, sample.start, 0, limits, sample.index);
            return { switches, starSwitches, weight: sample.weight };
        }) : [];
        const recoveryHalfLife = taskId && reference.length ? this.learnRecoveryHalfLife(work, context, now, limits.shortMinutes) : null;

        return {
            reference, referenceMass, limits, switchSamples, recoveryHalfLife,
            restAfter,
            timeoutMinutes,
            checkAfter: enough(workChecks, MIN_EVIDENCE) ? unusualAfter(durationCurve(workChecks), taskId ? 30 : 40) : null,
            breakRange: recommendBreak(personalSamples(breakOutcomes, context, 12))
        };
    }

    learnRecoveryHalfLife(work, context, now, shortMinutes) {
        const briefReturns = work.filter(sample => {
            if (sample.censored || sample.minutes > shortMinutes) return false;
            const session = this.sessions[sample.index];
            const previous = this.sessions[sample.index - 1];
            const next = this.sessions[sample.index + 1];
            return previous?.verified && previous.taskId !== REST_ID && previous.taskId !== session.taskId &&
                previous.end <= session.start && session.start - previous.end <= HANDOFF &&
                next && next.taskId !== REST_ID && next.taskId !== session.taskId &&
                next.start >= session.end && next.start - session.end <= HANDOFF && next.start <= now;
        });

        // Blend the length of brief starts that switched again with the usual short stint when evidence is sparse.
        const examples = personalSamples(briefReturns, context, MIN_EVIDENCE / 2);
        const typicalRetry = quantile(examples, 0.5) ?? shortMinutes;
        const weight = evidence(examples);
        return Math.max(1, (shortMinutes * MIN_EVIDENCE + typicalRetry * weight) / (MIN_EVIDENCE + weight));
    }

    recentWork(active, starred, now, elapsed, { shortMinutes, lookback }, index = this.sessions.length) {
        let next = active;
        let workMinutes = elapsed;
        let switches = 0;
        let starSwitches = 0;
        for (let i = index - 1; i >= 0; i--) {
            const session = this.sessions[i];
            if (session.end > next.start) continue;
            const ageAtStart = (active.start - session.end) / MINUTE;
            if (ageAtStart > 180 || next.start - session.end > HANDOFF || !session.verified) break;
            if (session.taskId === REST_ID && session.minutes >= 3) break;
            if (session.taskId === REST_ID || session.minutes < 0.5) continue;

            if (now - session.end <= 180 * MINUTE) workMinutes += session.minutes;
            if (ageAtStart <= lookback && session.minutes <= shortMinutes && session.taskId !== next.taskId) {
                switches++;
                if (starred.has(session.taskId) || starred.has(next.taskId)) starSwitches++;
            }
            next = session;
        }
        return { workMinutes, switches, starSwitches };
    }

    relativeScore(elapsed, recent) {
        const { reference, referenceMass, switchSamples, recoveryHalfLife } = this.profile;
        const tail = reference.at(-1);
        if (!tail || (elapsed < 3 && recent.switches < 2)) return null;

        // Use the midpoint of the ranks the still-running segment can reach.
        const elapsedRank = durationRank(reference, elapsed) / referenceMass;
        const startRank = 0.5;
        const durationScore = startRank + elapsedRank / 2;
        if (recent.switches < 2) return Math.round(durationScore * 20) * 5;

        let switchWeight = 0;
        let rankedWeight = 0;
        for (const state of switchSamples) {
            const comparison = state.switches - recent.switches || state.starSwitches - recent.starSwitches;
            switchWeight += state.weight;
            if (comparison > 0) rankedWeight += state.weight;
            else if (comparison === 0) rankedWeight += state.weight / 2;
        }
        const switchRank = switchWeight ? rankedWeight / switchWeight : startRank;
        const initialPenalty = Math.max(0, startRank - switchRank) * switchWeight / (tail.completedWeight + switchWeight);
        const remainingPenalty = initialPenalty * 2 ** (-elapsed / recoveryHalfLife);
        return Math.round((durationScore - remainingPenalty) * 20) * 5;
    }

    assess(history, tasks, active, now = Date.now(), confirmed = false, { settings, policies = new Map() } = {}) {
        this.syncHistory(history);
        const day = Math.floor(now / DAY);
        if (this.decay?.day !== day) {
            this.decay = { day, days: selectHalfLife(this.sessions.filter(session => session.taskId !== REST_ID), now) };
        }
        const taskId = active?.taskId === REST_ID ? null : active?.taskId;
        const starred = new Set(tasks.filter(task => task.important === true).map(task => task.id));
        const hour = hourGroup(active?.startTime ?? now);
        const policy = timerPolicy(settings);
        const key = JSON.stringify([taskId, [...starred], day, hour, policy]);
        if (this.profile?.key !== key) this.profile = { key, ...this.learn({ taskId, starred, hour, policy }, now, policies) };
        const { timeoutMinutes, limits, checkAfter, restAfter, breakRange } = this.profile;

        const result = { score: null, timeoutMinutes, suggestion: null };
        const elapsed = (now - active?.startTime) / MINUTE;
        if (!active || !Number.isFinite(elapsed) || elapsed < 0) return result;
        if (!confirmed && checkAfter !== null && elapsed >= checkAfter) {
            result.suggestion = { reason: 'check' };
            return result;
        }
        if (active.taskId === REST_ID) return result;

        const recent = this.recentWork({ taskId, start: active.startTime }, starred, now, elapsed, limits);
        result.score = this.relativeScore(elapsed, recent);

        if (recent.switches >= 2 && result.score !== null && result.score <= 45 && recent.workMinutes >= 8) {
            result.suggestion = { reason: 'switching', breakRange };
        } else if (restAfter !== null && recent.workMinutes >= restAfter && elapsed >= 3) {
            result.suggestion = { reason: 'break', breakRange };
        }
        return result;
    }
}
