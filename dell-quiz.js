(() => {
    'use strict';

    const game = window.DellQuizEngine;
    const chat = window.DellQuizChat;
    const commons = window.DellQuizCommons;
    const overlay = new URLSearchParams(location.search).get('mode') === 'overlay';
    const base = FIREBASE_DB_URL.replace(/obs_state\.json$/, 'obs_quiz');
    const owner = crypto.randomUUID();
    const leaseMs = 12_000;
    const labels = { city: 'Угадай город', country: 'Угадай страну', letters: 'Угадай слово', semantic: 'Словотрон' };
    const localDeck = {
        letters: [{ id: 'demo-letter', answer: 'ракета' }],
        semantic: [{ id: 'demo-semantic', answer: 'океан', ranks: { море: 2, вода: 4, корабль: 12, хлеб: 36 } }]
    };
    let deck = null;
    let connected = false;
    let active = null;
    let local = null;
    let shown = game.publicState(game.initial());
    let tail = Promise.resolve();
    let report = () => {};
    let refreshControls = () => {};
    const imageStatus = new Map();
    let pendingPhoto;
    let pendingOnline;
    let photoLoad;

    function node(tag, className, value) {
        const result = document.createElement(tag);
        if (className) result.className = className;
        if (value != null) result.textContent = value;
        return result;
    }

    function request(path, options) {
        return firebaseFetch(base + path + '.json', options);
    }

    function photoRequest(id, options) {
        return request('_photos/' + id, options);
    }

    function deletePhoto(id) {
        photoRequest(id, { method: 'DELETE', signal: AbortSignal.timeout(5_000) }).catch(() => {});
    }

    function transact(change) {
        const run = tail.then(async () => {
            if (local) {
                change(local, Date.now());
                display(game.publicState(local));
                return;
            }
            for (let attempt = 0; attempt < 4; attempt++) {
                const response = await request('', { cache: 'no-store', headers: { 'X-Firebase-ETag': 'true' } });
                if (!response.ok) throw Error('Firebase HTTP ' + response.status + '. Проверь правила obs_quiz.');
                const etag = response.headers.get('ETag');
                if (!etag) throw Error('Firebase не вернул версию состояния игры.');
                const snapshot = await response.json() || {};
                const state = snapshot.game || game.initial();
                const now = Date.now();
                const previousPhoto = state.round?.photoAsset;
                if (snapshot.owner && snapshot.owner !== owner && snapshot.leaseUntil > now) {
                    active = null;
                    throw Error('Серию ведёт другой пульт.');
                }
                if (change(state, now) === false) return;
                const next = { owner, leaseUntil: state.mounted && state.phase !== 'idle' ? now + leaseMs : 0, game: state, view: game.publicState(state) };
                const write = await request('', {
                    method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-Match': etag },
                    body: JSON.stringify(next)
                });
                if (write.status === 412) continue;
                if (!write.ok) throw Error('Firebase не сохранил игру (HTTP ' + write.status + ').');
                active = next;
                display(next.view);
                if (previousPhoto && previousPhoto !== state.round?.photoAsset) deletePhoto(previousPhoto);
                if (pendingOnline && (state.phase !== 'waiting' || !state.mounted || pendingOnline.key !== photoSearchKey(state))) {
                    const unused = pendingOnline.result?.task?.photoAsset;
                    if (unused && unused !== state.round?.photoAsset) deletePhoto(unused);
                    pendingOnline = null;
                }
                return;
            }
            throw Error('Состояние игры изменилось. Повтори действие.');
        });
        tail = run.catch(error => report(error.message));
        return tail;
    }

    async function loadDeck() {
        const response = await firebaseFetch(base + '_deck.json', { cache: 'no-store' });
        if (!response.ok) throw Error('Firebase не открыл задания (HTTP ' + response.status + ').');
        const data = await response.json();
        if (!data) throw Error('Нужно загрузить набор заданий в Firebase.');
        deck = data;
    }

    function taskFor(state) {
        const round = state.round;
        if (round?.photoAsset) return round;
        return round && Object.values((local ? localDeck : deck)?.[round.mode] ?? {})
            .find(task => task.id === round.taskId);
    }

    function accept(message) {
        const state = local || active?.game;
        if (!state?.mounted || state.phase !== 'round') return;
        if (!local && !connected) return;
        if (['city', 'country'].includes(state.round.mode) &&
            !game.guess({ ...state, round: { ...state.round }, scores: {} }, taskFor(state), message, Date.now())) return;
        const nowRound = state.round.id;
        void transact((current, now) => {
            if (current.round?.id !== nowRound || Object.values(current.round.seen ?? {}).includes(message.id)) return false;
            if (!game.guess(current, taskFor(current), message, now)) return false;
            current.round.seen = [...Object.values(current.round.seen ?? {}), message.id].slice(-64);
        });
    }

    const nextDelay = state => local || state.series === 'semantic' ? 1500 : 12_000 + Math.floor(Math.random() * 34_000);
    const rollQuizMode = () => ['city', 'country', 'letters'][Math.floor(Math.random() * 3)];

    const photoSearchKey = state => state.series + ':' + state.deadline + ':' + state.lastModeRoll;

    function startOnlineSearch(state, mode, key) {
        const search = { key, result: null };
        pendingOnline = search;
        report('Ищем новый снимок на Wikimedia Commons…');
        void (async () => {
            try {
                const result = await commons.find(mode, state);
                if (search !== pendingOnline) return;
                if (!result.task) {
                    search.result = result;
                    return;
                }

                const id = crypto.randomUUID();
                const response = await photoRequest(id, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(result.image),
                    signal: AbortSignal.timeout(5_000)
                });
                if (!response.ok) throw Error('Firebase HTTP ' + response.status);
                if (search !== pendingOnline) {
                    deletePhoto(id);
                    return;
                }
                search.result = { task: { ...result.task, photoAsset: id }, offsets: result.offsets };
            } catch (error) {
                search.result = { offsets: {}, unavailable: true };
            }
        })();
    }

    function nextTask(state, now) {
        const pool = local ? localDeck : deck;
        if (!pool) return false;
        const filtered = Object.fromEntries(Object.entries(pool).map(([mode, tasks]) => [mode,
            Object.values(tasks).filter(task => !task.image || imageStatus.get(task.image) !== 'failed')]));
        const requestedMode = state.lastModeRoll;
        const geographic = ['city', 'country'].includes(requestedMode);
        const key = photoSearchKey(state);
        if (!local && commons && geographic) {
            if (pendingOnline?.key !== key) startOnlineSearch(state, requestedMode, key);
            const result = pendingOnline.result;
            if (!result) return false;
            if (Object.keys(result.offsets).length) state.commonsCursor = { ...state.commonsCursor, ...result.offsets };
            if (result.task && game.isUnusedPhoto(result.task, state.usedPhotos)) {
                game.begin(state, { mode: requestedMode, task: result.task }, crypto.randomUUID(), now);
                report('');
                return;
            }
            report(result.unavailable ? 'Commons или хранилище фото недоступно. Используем запасные задания.' : '');
        }
        if (geographic && !game.availableTasks(state, filtered, requestedMode).length && !pendingOnline?.result?.unavailable) {
            report(labels[requestedMode] + ': пока нет новых снимков. Выбираем другой режим.');
        }
        const selection = pendingPhoto?.key === key && imageStatus.get(pendingPhoto.selection.task.image) !== 'failed'
            ? pendingPhoto.selection : game.getTask(state, filtered, Math.random);
        if (!selection) {
            state.phase = 'idle';
            delete state.deadline;
            report('Нет доступных заданий. Пополни подборку фотографий или слов.');
            return;
        }
        const url = selection.task.image;
        if (url && !imageStatus.has(url)) {
            pendingPhoto = { key, selection };
            imageStatus.set(url, 'loading');
            const image = new Image();
            const timeout = setTimeout(() => finishLoad('failed'), 8_000);
            function finishLoad(status) {
                if (imageStatus.get(url) !== 'loading') return;
                clearTimeout(timeout);
                imageStatus.set(url, status);
            }
            image.onload = () => finishLoad('ready');
            image.onerror = () => finishLoad('failed');
            image.src = url;
        }
        if (url && imageStatus.get(url) !== 'ready') return false;
        pendingPhoto = null;
        game.begin(state, selection, crypto.randomUUID(), now);
    }

    let ticking = false;
    async function tick() {
        clock();
        const state = local || active?.game;
        if (!state || ticking) return;
        const now = Date.now();
        const due = state.mounted && state.deadline != null && now >= state.deadline;
        if (!local && connected && commons && active.leaseUntil > now &&
            state.mounted && state.phase === 'waiting' && ['city', 'country'].includes(state.lastModeRoll)) {
            const key = photoSearchKey(state);
            if (pendingOnline?.key !== key) startOnlineSearch(state, state.lastModeRoll, key);
        }
        if (!due && (local || !state.mounted || active.leaseUntil - now > leaseMs / 2)) return;
        ticking = true;
        try {
            await transact((current, time) => {
                if (!current.mounted || current.deadline == null || time < current.deadline) return;
                if (current.phase === 'round') game.finish(current, time);
                else if (current.phase === 'result') {
                    current.phase = 'waiting';
                    current.deadline = time + nextDelay(current);
                    if (current.series !== 'semantic') current.lastModeRoll = rollQuizMode();
                    delete current.round;
                } else if (current.phase === 'waiting' && (local || connected)) {
                    if (current.lastModeRoll == null && current.series !== 'semantic') {
                        current.lastModeRoll = rollQuizMode();
                        current.deadline = time + 100;
                    } else if (nextTask(current, time) === false && (local || (active?.leaseUntil ?? 0) - time > leaseMs / 2)) {
                        return false;
                    }
                } else if (current.phase === 'waiting') {
                    game.pause(current, time);
                    report('Серия сохранена. Подключи чат и нажми «Вернуть в кадр».');
                }
            });
        } finally { ticking = false; }
    }

    const host = document.getElementById(overlay ? 'obs-render-canvas' : 'operator-overlay-canvas');
    const layer = node('div', 'dell-quiz-layer');
    const stage = node('div', 'dell-quiz-stage');
    const board = node('aside', 'dell-quiz-board');
    const card = node('section', 'dell-quiz-card');
    const header = node('header', 'dell-quiz-heading');
    const title = node('h2');
    const timer = node('span', 'dell-quiz-clock');
    const body = node('div', 'dell-quiz-body');
    const result = node('footer', 'dell-quiz-result');
    const tools = node('div', 'dell-quiz-edit');
    header.append(title, timer);
    card.append(header, body, result);
    stage.append(board, card, tools);
    layer.append(stage);
    layer.hidden = true;
    host.parentElement.append(layer);

    const updateScale = () => {
        const width = host.getBoundingClientRect().width;
        layer.style.transform = 'scale(' + width / 1920 + ')';
    };
    new ResizeObserver(updateScale).observe(host.parentElement);
    updateScale();

    function clock() {
        timer.textContent = shown.phase === 'round' && shown.deadline
            ? Math.min(50, Math.max(0, Math.ceil((shown.deadline - Date.now()) / 1000))) + ' с' : '';
        layer.hidden = !shown.mounted || !shown.round || (shown.deadline && Date.now() > shown.deadline + 2000);
    }

    function placement(layout) {
        stage.style.left = (layout?.x ?? 50) + '%';
        stage.style.top = (layout?.y ?? 48) + '%';
        stage.style.setProperty('--quiz-scale', layout?.scale ?? 1);
    }

    let renderedRound;
    let celebrated;
    const celebrationKey = 'dell11q:quiz:celebrated:' + (overlay ? 'obs' : 'operator');
    function wasCelebrated(roundId) {
        try { return sessionStorage.getItem(celebrationKey) === roundId; } catch { return false; }
    }
    let pointer;
    function loadRoundPhoto(photo, id) {
        if (!/^[a-f0-9-]{36}$/i.test(id) || photoLoad) return;
        const load = photoRequest(id, { cache: 'force-cache', signal: AbortSignal.timeout(6_000) })
            .then(response => {
                if (!response.ok) throw Error('Не удалось загрузить фото раунда');
                return response.json();
            })
            .then(image => {
                if (typeof image === 'string' && image.startsWith('data:image/jpeg;base64,')) photo.src = image;
            })
            .catch(() => {})
            .finally(() => { if (photoLoad === load) photoLoad = null; });
        photoLoad = load;
    }

    function display(view) {
        shown = view || game.publicState(game.initial());
        if (!pointer) placement(shown.layout);
        clock();
        refreshControls();
        const round = shown.round;
        if (!round) { renderedRound = null; return; }
        if (round.id !== renderedRound) {
            renderedRound = round.id;
            photoLoad = null;
            stage.classList.remove('dell-quiz-winning');
            stage.classList.remove('dell-quiz-enter');
            void stage.offsetWidth;
            stage.classList.add('dell-quiz-enter');
            title.textContent = labels[round.mode] || 'Викторина';
            body.replaceChildren();
            board.replaceChildren();
            if (round.image || round.photoAsset) {
                const photo = node('img', 'dell-quiz-photo');
                if (round.image) photo.src = round.image;
                photo.alt = 'Фотография-загадка';
                photo.referrerPolicy = 'no-referrer';
                const hint = node('p', 'dell-quiz-geo-hint', 'Пишите ответ по-русски в чат');
                body.append(photo, hint);
            }
        }
        stage.classList.toggle('dell-quiz-finished', shown.phase === 'result');
        if (round.photoAsset && shown.mounted) {
            const photo = body.querySelector('.dell-quiz-photo');
            if (photo && !photo.hasAttribute('src')) loadRoundPhoto(photo, round.photoAsset);
        }
        if (!round.image && !round.photoAsset) {
            body.replaceChildren();
            if (round.mode === 'letters') {
                const cells = node('div', 'dell-quiz-cells');
                for (const letter of Object.values(round.letters ?? {})) cells.append(node('span', '', letter === '·' ? '' : letter));
                body.append(cells);
            } else {
                const guesses = node('ol', 'dell-quiz-guesses');
                for (const entry of Object.values(round.guesses ?? {})) {
                    const line = node('li');
                    line.append(node('span', '', entry.word), node('strong', '', '#' + entry.rank));
                    guesses.append(line);
                }
                if (round.unknown) guesses.append(node('li', '', 'Нет в словаре: ' + round.unknown));
                if (!guesses.children.length) guesses.append(node('li', '', 'Напишите первое слово в чат'));
                body.append(guesses);
            }
        }
        result.replaceChildren();
        if (shown.phase === 'result') {
            result.append(node('strong', '', round.winner ? round.winner + ' угадал(а)' : 'Время вышло'),
                node('span', '', round.answer + (round.winner && round.mode === 'semantic' ? ' · #1' : '')));
            if (round.credit) {
                const attribution = node('small', '', round.credit);
                for (const [url, label] of [[round.source, 'Источник'], [round.licenseUrl, 'Лицензия']]) {
                    if (!url?.startsWith('https://')) continue;
                    const link = node('a', '', label);
                    link.href = url;
                    link.target = '_blank';
                    link.rel = 'noopener noreferrer';
                    attribution.append(' · ', link);
                }
                result.append(attribution);
            }
            board.replaceChildren(node('h3', '', 'Лидеры'));
            for (const score of Object.values(shown.scores ?? {})) {
                const line = node('div', 'dell-quiz-score');
                line.append(node('span', '', score.name), node('strong', '', '🏆 ' + score.wins));
                board.append(line);
            }
            if (round.winner && round.mode === 'semantic' && shown.mounted && celebrated !== round.id &&
                Date.now() - round.finishedAt < 1400 && !wasCelebrated(round.id)) {
                celebrated = round.id;
                try { sessionStorage.setItem(celebrationKey, round.id); } catch {}
                stage.classList.add('dell-quiz-winning');
                const confetti = node('div', 'dell-quiz-confetti');
                for (let index = 0; index < 13; index++) {
                    const piece = node('i');
                    piece.style.setProperty('--piece', index);
                    confetti.append(piece);
                }
                stage.append(confetti);
                setTimeout(() => { confetti.remove(); stage.classList.remove('dell-quiz-winning'); }, 1200);
            }
        }
    }

    function removeFromScene() {
        if (!shown.mounted) return;
        return transact((state, now) => game.pause(state, now));
    }

    if (!overlay) {
        window.hideDellQuiz = removeFromScene;
        const panel = document.getElementById('tab-content-quiz');
        const feedback = panel.querySelector('[data-quiz-status]');
        const status = panel.querySelector('[data-quiz-chat]');
        const connectButton = panel.querySelector('[data-quiz-connect]');
        const clientId = panel.querySelector('[data-quiz-client]');
        const scale = panel.querySelector('[data-quiz-scale]');
        const demoGuess = panel.querySelector('[data-quiz-demo-guess]');
        let stopChat;
        report = message => { feedback.textContent = message; };
        const chatStatus = (message, ready) => { status.textContent = message; connected = ready; };
        clientId.value = localStorage.getItem('dell11q:quiz:client') || '';
        connectButton.onclick = () => {
            if (!moderatorAuth?.uid) return report('Сначала войди в Dell-пульт.');
            try {
                const id = clientId.value.trim();
                localStorage.setItem('dell11q:quiz:client', id);
                report('');
                chatStatus('Открываем авторизацию Twitch…', false);
                chat.authorize(id);
            } catch (error) { chatStatus(error.message, false); }
        };
        async function connectChat() {
            if (!moderatorAuth?.uid) return;
            try {
                if (chat.receiveAuthorization()) switchControlTab('quiz');
                stopChat?.();
                stopChat = await chat.connect(message => { if (!local) accept(message); }, chatStatus);
            } catch (error) {
                switchControlTab('quiz');
                chatStatus(error.message, false);
            }
        }
        function act(handler) {
            return async () => { try { await handler(); } catch (error) { report(error.message); } };
        }
        for (const button of panel.querySelectorAll('[data-quiz-start]')) {
            button.onclick = act(async () => {
                if (local) {
                    await transact((state, now) => game.start(state, button.dataset.quizStart, now));
                    return;
                }
                if (!connected) return report('Подключи чат dell11q перед запуском.');
                await loadDeck();
                await transact((state, now) => {
                    if (state.series && state.phase !== 'idle') {
                        throw Error('Серия уже есть. Верни её в кадр или заверши перед запуском новой.');
                    }
                    game.start(state, button.dataset.quizStart, now);
                });
            });
        }
        panel.querySelector('[data-quiz-demo]').onclick = () => {
            local = local ? null : game.initial();
            display(game.publicState(local || game.initial()));
            if (local) report('Локальная проба. Нажми «Викторина» или «Словотрон» и введи пробный ответ.');
            else if (latest) display(latest);
        };
        demoGuess.onsubmit = event => {
            event.preventDefault();
            const input = demoGuess.querySelector('input');
            if (local) accept({ id: crypto.randomUUID(), text: input.value, userId: 'demo', name: 'Тестовый зритель' });
            input.value = '';
        };
        panel.querySelector('[data-quiz-remove]').onclick = removeFromScene;
        panel.querySelector('[data-quiz-resume]').onclick = act(async () => {
            if (!local) {
                if (!connected) return report('Подключи чат dell11q перед продолжением.');
                await loadDeck();
            }
            await transact((state, now) => {
                if (state.phase === 'idle') throw Error('Сначала запусти серию.');
                game.mount(state, now);
            });
        });
        panel.querySelector('[data-quiz-end]').onclick = () => transact(state => {
            game.pause(state, Date.now());
            state.phase = 'idle';
            delete state.round;
            delete state.remaining;
            delete state.series;
            delete state.seriesTasks;
        });
        const removeButton = node('button', 'dell-quiz-remove', 'Убрать из кадра');
        removeButton.type = 'button';
        removeButton.onclick = removeFromScene;
        tools.append(removeButton);
        const drag = node('button', 'dell-quiz-grab', 'Перетащить');
        drag.type = 'button';
        tools.prepend(drag);
        const saveLayout = layout => {
            placement(layout);
            return transact(state => { state.layout = layout; });
        };
        scale.oninput = () => placement({ ...shown.layout, scale: Number(scale.value) });
        scale.onchange = () => saveLayout({ ...shown.layout, scale: Number(scale.value) });
        drag.onpointerdown = event => {
            if (event.button !== 0) return;
            pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, layout: { ...shown.layout } };
            drag.setPointerCapture(event.pointerId);
        };
        function moved(event) {
            const box = layer.getBoundingClientRect();
            return {
                ...pointer.layout,
                x: Math.max(5, Math.min(95, pointer.layout.x + (event.clientX - pointer.x) / box.width * 100)),
                y: Math.max(5, Math.min(95, pointer.layout.y + (event.clientY - pointer.y) / box.height * 100))
            };
        }
        drag.onpointermove = event => { if (pointer?.id === event.pointerId) placement(moved(event)); };
        drag.onpointerup = event => {
            if (pointer?.id !== event.pointerId) return;
            const layout = moved(event);
            pointer = null;
            void saveLayout(layout);
        };
        drag.onpointercancel = () => { pointer = null; placement(shown.layout); };
        drag.onkeydown = event => {
            const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
            if (!step) return;
            event.preventDefault();
            void saveLayout({ ...shown.layout,
                x: Math.max(5, Math.min(95, shown.layout.x + step[0])),
                y: Math.max(5, Math.min(95, shown.layout.y + step[1])) });
        };
        refreshControls = () => {
            demoGuess.hidden = !local;
            panel.querySelector('[data-quiz-demo]').textContent = local ? 'Закрыть локальную пробу' : 'Локальная проба';
            if (document.activeElement !== scale) scale.value = shown.layout?.scale ?? 1;
            panel.querySelector('[data-quiz-scene]').textContent = shown.mounted ? 'В кадре' :
                shown.phase === 'idle' ? 'Серия не запущена' : 'Серия сохранена вне кадра';
        };
        if (moderatorAuth?.uid) void connectChat();
    } else {
        tools.remove();
    }

    let latest = null;
    if (overlay || moderatorAuth?.uid) {
        let viewRevision = 0;
        let viewRequest = null;
        const stream = openOverlayRealtimeStream(base + '/view', event => {
            try {
                latest = mergeFirebaseStreamEvent(latest, event);
                viewRevision++;
                if (!local) display(latest);
            } catch (error) { report(error.message); }
        });
        const fallback = setInterval(async () => {
            if (stream.connected || viewRequest) return;
            const request = viewRequest = new AbortController();
            const timeout = setTimeout(() => request.abort(), 8_000);
            const revision = viewRevision;
            try {
                const response = await firebaseFetch(base + '/view.json', {
                    cache: 'no-store', signal: request.signal
                });
                if (!response.ok) return;
                const view = await response.json();
                if (request.signal.aborted || revision !== viewRevision) return;
                latest = view;
                if (!local) display(latest);
            } catch (error) {
                if (!request.signal.aborted) console.warn('Не удалось получить экран викторины:', error.message);
            } finally {
                clearTimeout(timeout);
                viewRequest = null;
            }
        }, 3_000);
        window.addEventListener('pagehide', () => {
            clearInterval(fallback);
            viewRequest?.abort();
            stream.close();
        }, { once: true });
    }
    setInterval(tick, 350);
})();
