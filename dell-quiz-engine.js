(() => {
    'use strict';

    const ROUND_MS = 50_000;
    const RESULT_MS = 7_000;
    const MODES = ['city', 'country', 'letters'];
    const normalize = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
        .replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, ' ').trim();

    function initial() {
        return { mounted: false, phase: 'idle', layout: { x: 50, y: 48, scale: 1 }, scores: {}, usedPhotos: {} };
    }

    function pause(state, now) {
        if (state.deadline != null) {
            state.remaining = Math.max(0, state.deadline - now);
            delete state.deadline;
        }
        state.mounted = false;
    }

    function mount(state, now) {
        state.mounted = true;
        if (state.remaining != null) {
            state.deadline = now + state.remaining;
            delete state.remaining;
        }
    }

    function start(state, series, now) {
        mount(state, now);
        state.series = series;
        delete state.seriesTasks;
        state.phase = 'waiting';
        state.deadline = now;
        delete state.round;
        delete state.lastModeRoll;
    }

    function photoHash(task) {
        const filename = task.image?.match(/\/([a-z0-9]{20,64})\.jpg$/)?.[1];
        return task.photoHash || (filename ? 'sha1-' + filename : '');
    }

    function isUnusedPhoto(task, usedPhotos) {
        const hash = photoHash(task);
        return !usedPhotos?.[task.photoId] && !(hash && usedPhotos?.[hash]);
    }

    function availableTasks(state, deck, mode) {
        return Object.values(deck[mode] ?? {}).filter(task => mode === 'city' || mode === 'country'
            ? task.image && task.photoId && isUnusedPhoto(task, state.usedPhotos)
            : true);
    }

    function getTask(state, deck, random) {
        const modes = state.series === 'semantic' ? ['semantic'] : MODES;
        const mode = state.lastModeRoll ?? modes[Math.floor(random() * modes.length)];
        const ordered = [mode, ...modes.filter(candidate => candidate !== mode)];
        const pools = ordered.map(candidate => ({ candidate, tasks: availableTasks(state, deck, candidate) }));
        const hasUnused = pools.some(({ tasks }) => tasks.some(task => !state.seriesTasks?.[task.id]));
        for (const { candidate, tasks: available } of pools) {
            let tasks = hasUnused ? available.filter(task => !state.seriesTasks?.[task.id]) : available;
            if (!tasks.length) continue;
            const freshPlaces = tasks.filter(task => !task.photoId ||
                !(state.recentPlaces ?? []).includes(normalize(task.placeKey || task[candidate] || task.answer)));
            if (freshPlaces.length) tasks = freshPlaces;
            const different = tasks.filter(task => task.id !== state.recentTasks?.[0]);
            if (different.length) tasks = different;
            return { mode: candidate, task: tasks[Math.floor(random() * tasks.length)] };
        }
        return null;
    }

    function begin(state, selection, id, now) {
        const { mode, task } = selection;
        if (task.photoId) {
            state.usedPhotos ??= {};
            state.usedPhotos[task.photoId] = true;
            const hash = photoHash(task);
            if (hash) state.usedPhotos[hash] = true;
            state.recentPlaces = [normalize(task.placeKey || task[mode] || task.answer), ...(state.recentPlaces ?? [])].slice(0, 6);
        }
        state.seriesTasks ??= {};
        state.seriesTasks[task.id] = true;
        state.recentTasks = [task.id, ...(state.recentTasks ?? [])].slice(0, 12);
        state.round = { id, taskId: task.id, mode, answer: task.answer,
            ...(task.image ? { image: task.image } : {}),
            ...(task.photoAsset ? { photoAsset: task.photoAsset, aliases: task.aliases } : {}),
            ...(task.photoId ? { credit: task.credit || '', source: task.source || '', licenseUrl: task.licenseUrl || '' } : {}),
            ...(mode === 'letters' ? { letters: Array.from(task.answer, () => '') } : {}) };
        state.phase = 'round';
        state.deadline = now + ROUND_MS;
        delete state.lastModeRoll;
    }

    function finish(state, now, winner) {
        if (state.phase !== 'round' || !state.round) return;
        const round = state.round;
        round.finishedAt = now;
        state.phase = 'result';
        state.deadline = now + RESULT_MS;
        if (winner) {
            round.winner = winner.name;
            round.winnerId = winner.userId;
            state.scores ??= {};
            const prior = state.scores[winner.userId]?.wins ?? 0;
            state.scores[winner.userId] = { name: winner.name, wins: prior + 1 };
        }
    }

    function guess(state, task, message, now) {
        if (!state.mounted || state.phase !== 'round' || now >= state.deadline || !task) return false;
        const raw = message.text.trim().replace(/^!ответ\s+/i, '');
        if (!/^[\p{L}\p{N}][\p{L}\p{N} .’'\s-]{0,58}$/u.test(raw)) return false;
        const word = normalize(raw);
        const round = state.round;
        if ((round.mode === 'city' || round.mode === 'country') && !/^[а-я]+(?:[ -][а-я]+)*$/u.test(word)) return false;
        if (word === normalize(task.answer) || Object.values(task.aliases ?? {}).some(alias => word === normalize(alias))) {
            finish(state, now, message);
            return true;
        }
        if (round.mode === 'letters') {
            const answer = [...normalize(task.answer)];
            if ([...word].length !== answer.length) return false;
            const previous = round.letters ?? [];
            let changed = false;
            const letters = Array.from(word, (letter, index) => {
                if (previous[index]) return previous[index];
                if (letter !== answer[index]) return '';
                changed = true;
                return [...task.answer][index].toUpperCase();
            });
            if (!changed) return false;
            round.letters = letters;
            if (letters.every(Boolean)) finish(state, now, message);
            return true;
        }
        if (round.mode !== 'semantic' || !/^[а-я]+$/u.test(word)) return false;
        const rank = task.ranks && Object.hasOwn(task.ranks, word) ? task.ranks[word] : null;
        round.tried ??= {};
        if (Object.hasOwn(round.tried, word)) return false;
        round.tried[word] = true;
        if (!Number.isInteger(rank) || rank <= 1) {
            round.unknown = word;
            return true;
        }
        delete round.unknown;
        const guesses = [...Object.values(round.guesses ?? {}), { word, rank }];
        round.guesses = guesses.sort((a, b) => a.rank - b.rank).slice(0, 8);
        return true;
    }

    function publicState(state) {
        const { mounted, layout, phase, deadline, round } = state;
        const result = {
            mounted, layout, phase, ...(deadline == null ? {} : { deadline }),
            scores: Object.values(state.scores ?? {})
                .sort((a, b) => b.wins - a.wins || a.name.localeCompare(b.name, 'ru')).slice(0, 8)
        };
        if (round && ['round', 'result'].includes(phase)) {
            const { id, mode, image, photoAsset, letters, guesses, answer, winner, unknown, credit, source, licenseUrl, finishedAt } = round;
            result.round = { id, mode, ...(image ? { image } : {}),
                ...(photoAsset ? { photoAsset } : {}),
                ...(letters ? { letters: Array.from(answer, (_, index) => letters[index] || '·') } : {}),
                ...(guesses?.length ? { guesses } : {}),
                ...(unknown ? { unknown } : {}) };
            if (phase === 'result') {
                result.round.answer = answer;
                if (credit) result.round.credit = credit;
                if (source) result.round.source = source;
                if (licenseUrl) result.round.licenseUrl = licenseUrl;
                if (finishedAt) result.round.finishedAt = finishedAt;
                if (winner) result.round.winner = winner;
            }
        }
        return result;
    }

    const api = { ROUND_MS, RESULT_MS, initial, normalize, availableTasks, isUnusedPhoto, pause, mount, start, getTask, begin, finish, guess, publicState };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else window.DellQuizEngine = api;
})();
