(() => {
    'use strict';

    const overlay = new URLSearchParams(location.search).get('mode') === 'overlay';
    const validId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
    const leaseMs = 20_000;
    const renewMs = 5_000;
    const pollMs = 1_250;
    const defaults = { x: 50, y: 50, scale: 1, volume: 1 };
    const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
    const database = FIREBASE_DB_URL.replace(/\/obs_state\.json$/, '');
    const canvas = document.getElementById(overlay ? 'obs-render-canvas' : 'operator-overlay-canvas');
    const ui = name => document.querySelector('[data-capture-' + name + ']');
    const note = message => { if (!overlay) ui('status').textContent = message; };
    function uid() {
        if (!overlay) return moderatorAuth?.uid;
        if (overlayAuth?.uid) return overlayAuth.uid;
        try {
            const payload = overlayAuth?.idToken?.split('.')[1];
            return payload ? JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))).sub : null;
        } catch { return null; }
    }

    let key = overlay ? new URLSearchParams(location.hash.slice(1)).get('capture') : null;
    if (!canvas || (overlay && !validId(key))) return;
    if (!overlay && !uid()) return;

    const video = document.createElement('video');
    video.className = 'dell-capture-video';
    video.dataset.dellCapture = '';
    video.autoplay = true;
    video.playsInline = true;
    video.muted = !overlay;
    video.hidden = true;
    canvas.append(video);

    function attach(stream) {
        video.srcObject = stream;
        video.hidden = !stream;
        if (!stream) return;
        video.play().catch(() => {
            if (overlay && video.srcObject === stream) console.warn('OBS не воспроизводит захват окна. Проверьте настройки браузерного источника.');
        });
    }

    function applyLayout(layout) {
        video.style.left = layout.x + '%';
        video.style.top = layout.y + '%';
        video.style.width = (50 * layout.scale) + '%';
        video.volume = layout.volume;
    }

    async function request(path, method = 'GET', data, extra = {}) {
        const response = await firebaseFetch(database + '/' + path + '.json', {
            method,
            cache: 'no-store',
            signal: AbortSignal.timeout(8_000),
            headers: { ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...extra },
            ...(data === undefined ? {} : { body: JSON.stringify(data) })
        });
        if (!response.ok && response.status !== 412) {
            throw Error('Firebase HTTP ' + response.status + '. Проверьте правила захвата Dell.');
        }
        return response;
    }

    const roomPath = () => 'obs_capture_rooms/' + key;
    const livePath = () => roomPath() + '/live';
    const receiverPath = () => roomPath() + '/receiver';
    const active = value => value?.expiresAt > Date.now();
    const pack = description => ({ type: description.type, sdp: description.sdp });
    const peerId = crypto.randomUUID();

    let sender;
    let incoming;
    let timer;
    let busy = false;
    let selecting = false;
    let disposed = false;
    let renewalAt = 0;
    let otherSender = false;
    let receiverClaimed = false;
    let stopMessage = '';
    let drag;

    function setRoom(linkKey) {
        if (!validId(linkKey)) return;
        key = linkKey;
        const url = new URL(location.pathname, location.origin);
        url.searchParams.set('mode', 'overlay');
        url.hash = 'capture=' + key;
        ui('link').value = url.href;
        ui('link').hidden = false;
        ui('copy').textContent = 'Скопировать ссылку OBS';
    }

    async function prepareRoom() {
        if (key) return;
        for (let attempt = 0; attempt < 3; attempt++) {
            const response = await request('obs_capture_key', 'GET', undefined, { 'X-Firebase-ETag': 'true' });
            const existing = await response.json();
            if (validId(existing)) {
                setRoom(existing);
                return;
            }
            if (existing !== null) throw Error('В Firebase задан неверный ключ захвата.');
            const etag = response.headers.get('ETag');
            if (!etag) throw Error('Firebase не вернул версию ключа захвата.');
            const created = crypto.randomUUID();
            const write = await request('obs_capture_key', 'PUT', created, { 'If-Match': etag });
            if (write.ok) {
                setRoom(created);
                return;
            }
        }
        throw Error('Ключ захвата изменился. Повторите подключение.');
    }

    function refreshControls() {
        if (overlay) return;
        ui('start').disabled = selecting || !!sender || otherSender;
        ui('stop').disabled = !sender;
        ui('scale').disabled = !sender;
        ui('volume').disabled = !sender || !sender.stream.getAudioTracks().some(track => track.readyState === 'live');
        video.tabIndex = sender ? 0 : -1;
    }

    async function release(id) {
        for (let attempt = 0; attempt < 2; attempt++) {
            const response = await request(livePath(), 'GET', undefined, { 'X-Firebase-ETag': 'true' });
            if ((await response.json())?.id !== id) return;
            const etag = response.headers.get('ETag');
            if (!etag) return;
            const deleted = await request(livePath(), 'DELETE', undefined, { 'If-Match': etag });
            if (deleted.ok) return;
        }
    }

    async function updateOwned(current, patch) {
        for (let attempt = 0; attempt < 3 && sender === current; attempt++) {
            const response = await request(livePath(), 'GET', undefined, { 'X-Firebase-ETag': 'true' });
            const live = await response.json();
            if (sender !== current) return;
            if (!active(live) || live.id !== current.id) {
                stop('Соединение захвата истекло. Выберите окно заново.');
                return;
            }
            const etag = response.headers.get('ETag');
            if (!etag) throw Error('Firebase не вернул версию сессии.');
            const write = await request(livePath(), 'PUT', { ...live, ...patch, expiresAt: Date.now() + leaseMs }, { 'If-Match': etag });
            if (write.ok) return;
        }
        if (sender === current) throw Error('Состояние захвата изменилось. Пульт повторит запрос.');
    }

    function stop(message) {
        const current = sender;
        if (!current) return;
        sender = null;
        drag = null;
        current.peer?.close();
        current.stream.getTracks().forEach(track => track.stop());
        attach(null);
        stopMessage = message;
        note(message);
        refreshControls();
        if (key) void release(current.id).catch(() => {
            if (!sender && !disposed) note(message + ' OBS уберёт источник после истечения соединения.');
        });
    }

    async function start() {
        if (selecting || sender || otherSender) return;
        if (!navigator.mediaDevices?.getDisplayMedia || !window.RTCPeerConnection) {
            note('Откройте пульт по HTTPS в браузере с поддержкой захвата экрана.');
            return;
        }
        selecting = true;
        stopMessage = '';
        refreshControls();
        let stream;
        let current;
        try {
            stream = await navigator.mediaDevices.getDisplayMedia({
                video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } },
                audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
                systemAudio: 'include',
                windowAudio: 'window',
                selfBrowserSurface: 'exclude'
            });
            const track = stream.getVideoTracks()[0];
            if (!track || track.readyState !== 'live' || disposed) return;
            current = { id: crypto.randomUUID(), stream, layout: { ...defaults }, dirty: false };
            sender = current;
            track.addEventListener('ended', () => {
                if (sender === current) stop('Захват завершён.');
            }, { once: true });
            for (const audio of stream.getAudioTracks()) audio.addEventListener('ended', refreshControls);
            applyLayout(current.layout);
            ui('scale').value = String(current.layout.scale * 100);
            ui('volume').value = String(current.layout.volume * 100);
            document.querySelector('.dell-layout-editor')?.setAttribute('open', '');
            attach(stream);
            note('Подключаем захват к OBS…');

            await prepareRoom();
            if (sender !== current) return;
            const response = await request(livePath(), 'GET', undefined, { 'X-Firebase-ETag': 'true' });
            const prior = await response.json();
            if (active(prior)) throw Error('Захват уже ведёт другой пульт.');
            const etag = response.headers.get('ETag');
            if (!etag) throw Error('Firebase не вернул версию сессии.');
            if (sender !== current) return;
            const write = await request(livePath(), 'PUT', {
                id: current.id, owner: uid(), layout: current.layout, expiresAt: Date.now() + leaseMs
            }, { 'If-Match': etag });
            if (!write.ok) throw Error('Другой пульт успел запустить захват.');
            if (sender !== current) {
                await release(current.id);
                return;
            }
            current.claimed = true;
            renewalAt = Date.now() + renewMs;
            void tick();
        } catch (error) {
            const message = error.name === 'NotAllowedError' ? 'Выбор окна отменён или браузер запретил захват.' : error.message;
            if (sender && sender === current) stop(message);
            else if (!disposed) {
                stopMessage = message;
                note(message);
            }
        } finally {
            if (!current || sender !== current) stream?.getTracks().forEach(track => track.stop());
            selecting = false;
            refreshControls();
        }
    }

    async function gatherCaptureDescription(peer) {
        await new Promise(resolve => {
            const finish = () => {
                clearTimeout(timeout);
                peer.removeEventListener('icegatheringstatechange', check);
                resolve();
            };
            const check = () => {
                if (peer.iceGatheringState === 'complete') finish();
            };
            // An unreachable ICE server can hold gathering open after other candidates arrive.
            const timeout = setTimeout(finish, 8_000);
            peer.addEventListener('icegatheringstatechange', check);
            check();
        });
        if (peer.signalingState === 'closed') return null;
        const description = peer.localDescription;
        if (!description?.sdp.split(/\r?\n/).some(line => line.startsWith('a=candidate:'))) {
            throw Error('Не удалось получить сетевой адрес для захвата. Проверьте сеть и настройки STUN/TURN.');
        }
        return pack(description);
    }

    async function negotiateSender(current, receiver) {
        current.peer?.close();
        const peer = new RTCPeerConnection(VOICE_RTC_CONFIG);
        current.peer = peer;
        current.receiver = receiver.id;
        current.offerId = crypto.randomUUID();
        for (const track of current.stream.getTracks()) {
            if (track.readyState === 'live') peer.addTrack(track, current.stream);
        }
        await peer.setLocalDescription(await peer.createOffer());
        const description = await gatherCaptureDescription(peer);
        if (!description || sender !== current || current.peer !== peer) return;
        await updateOwned(current, {
            offer: { ...description, id: current.offerId, receiver: receiver.id },
            answer: null
        });
        current.attemptedAt = Date.now();
        renewalAt = current.attemptedAt + renewMs;
    }

    async function updateSender(room) {
        const current = sender;
        if (!current?.claimed) return;
        const { live, receiver } = room;
        if (!active(live) || live.id !== current.id) {
            stop('Соединение захвата истекло. Выберите окно заново.');
            return;
        }
        if (current.dirty || Date.now() >= renewalAt) {
            const patch = {};
            if (current.dirty) {
                patch.layout = { ...current.layout };
                current.dirty = false;
            }
            try {
                await updateOwned(current, patch);
                renewalAt = Date.now() + renewMs;
            } catch (error) {
                current.dirty = true;
                throw error;
            }
        }
        if (sender !== current) return;
        if (!active(receiver)) {
            current.peer?.close();
            current.peer = null;
            note('Захват готов. Откройте в OBS ссылку из этой вкладки.');
            return;
        }
        const peer = current.peer;
        const needsOffer = current.offerId !== live.offer?.id || current.receiver !== receiver.id;
        if (!peer || needsOffer) {
            note('Устанавливаем видеосвязь с OBS…');
            await negotiateSender(current, receiver);
            return;
        }
        if (!peer.remoteDescription && live.answer?.offer === current.offerId && live.answer.receiver === receiver.id) {
            await peer.setRemoteDescription({ type: 'answer', sdp: live.answer.sdp });
            current.attemptedAt = Date.now();
        }
        const retry = peer.connectionState !== 'connected' && Date.now() - current.attemptedAt > 18_000;
        if (retry) {
            note('Повторяем подключение к OBS. Для этой сети может понадобиться TURN.');
            await negotiateSender(current, receiver);
            return;
        }
        if (peer.connectionState === 'connected') {
            const audio = current.stream.getAudioTracks().some(track => track.readyState === 'live');
            note(live.answer?.playbackBlocked ? 'OBS заблокировал воспроизведение. Проверьте настройки браузерного источника.' :
                audio ? 'Захват в OBS со звуком.' : 'Захват в OBS. У этого источника нет звука.');
        } else {
            note(peer.connectionState === 'failed' ? 'Связь с OBS не установилась. Для этой сети может понадобиться TURN.' :
                'Устанавливаем видеосвязь с OBS…');
        }
    }

    function closeIncoming() {
        incoming?.peer.close();
        incoming = null;
        attach(null);
    }

    async function updateReceiver(room) {
        const { live, receiver } = room;
        const ownsReceiver = receiver?.uid === uid() && receiver?.id === peerId;
        const returningReceiver = !receiverClaimed && receiver?.uid === uid();
        if (!active(receiver) || returningReceiver || (ownsReceiver && Date.now() >= renewalAt)) {
            await request(receiverPath(), 'PUT', { uid: uid(), id: peerId, expiresAt: Date.now() + leaseMs });
            receiverClaimed = true;
            renewalAt = Date.now() + renewMs;
        } else if (receiver.id !== peerId) {
            closeIncoming();
            return;
        }
        if (disposed) return;
        if (!active(live) || live.offer?.receiver !== peerId) {
            closeIncoming();
            return;
        }
        applyLayout(live.layout);
        if (incoming?.id === live.offer.id) return;
        closeIncoming();
        const peer = new RTCPeerConnection(VOICE_RTC_CONFIG);
        const current = { id: live.offer.id, peer };
        const stream = new MediaStream();
        incoming = current;
        peer.ontrack = ({ track }) => {
            if (incoming !== current) return;
            stream.addTrack(track);
            if (track.kind === 'video') {
                track.addEventListener('ended', () => { if (incoming === current) closeIncoming(); }, { once: true });
                video.srcObject = stream;
                video.hidden = false;
                video.play().catch(() => {
                    if (incoming === current) current.playbackBlocked = true;
                });
            }
        };
        try {
            await peer.setRemoteDescription({ type: 'offer', sdp: live.offer.sdp });
            await peer.setLocalDescription(await peer.createAnswer());
            const description = await gatherCaptureDescription(peer);
            if (!description || incoming !== current) return;
            const answer = { ...description, offer: current.id, receiver: peerId };
            await request(livePath() + '/answer', 'PUT', answer);
            current.answer = answer;
        } catch (error) {
            if (incoming === current) closeIncoming();
            throw error;
        }
    }

    let remoteExpiry = 0;

    async function tick() {
        if (busy || disposed) return;
        busy = true;
        try {
            if (overlay && !uid()) {
                if (!await ensureOverlayAuth()) return;
            }
            if (!key) {
                const response = await request('obs_capture_key');
                setRoom(await response.json());
                return;
            }
            const response = await request(roomPath());
            const room = await response.json() || {};
            if (disposed) return;
            if (overlay) {
                remoteExpiry = room.live?.expiresAt || 0;
                await updateReceiver(room);
                if (incoming?.playbackBlocked && incoming.answer && !incoming.answer.playbackBlocked) {
                    const answer = { ...incoming.answer, playbackBlocked: true };
                    await request(livePath() + '/answer', 'PUT', answer);
                    if (incoming?.id === answer.offer) incoming.answer = answer;
                }
                return;
            }
            otherSender = !sender && active(room.live);
            refreshControls();
            if (sender) await updateSender(room);
            else if (!selecting) note(otherSender ? 'Захват ведёт другой модератор.' : stopMessage ||
                'Выберите окно, вкладку или экран.');
        } catch (error) {
            if (overlay) {
                if (!active({ expiresAt: remoteExpiry })) closeIncoming();
                console.warn('Захват Dell в OBS:', error.message);
            } else if (!disposed) note(error.message);
        } finally {
            busy = false;
        }
    }

    function changeLayout(patch) {
        if (!sender) return;
        Object.assign(sender.layout, patch);
        sender.dirty = true;
        applyLayout(sender.layout);
    }

    if (!overlay) {
        ui('copy').onclick = async () => {
            try {
                await prepareRoom();
                await navigator.clipboard.writeText(ui('link').value);
                note('Ссылка OBS скопирована.');
            } catch (error) {
                if (key) {
                    ui('link').select();
                    note('Скопируйте выделенную ссылку OBS.');
                } else note(error.message);
            }
        };
        ui('start').onclick = start;
        ui('stop').onclick = () => stop('Захват завершён.');
        ui('scale').oninput = event => changeLayout({ scale: Number(event.target.value) / 100 });
        ui('volume').oninput = event => changeLayout({ volume: Number(event.target.value) / 100 });
        video.setAttribute('aria-label', 'Положение захвата. Используйте клавиши со стрелками');
        video.onkeydown = event => {
            if (!sender) return;
            const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
            if (!direction) return;
            event.preventDefault();
            changeLayout({
                x: clamp(sender.layout.x + direction[0], 0, 100),
                y: clamp(sender.layout.y + direction[1], 0, 100)
            });
        };
        video.onpointerdown = event => {
            if (!sender || event.button !== 0) return;
            event.preventDefault();
            const rect = canvas.getBoundingClientRect();
            drag = { id: event.pointerId, x: event.clientX, y: event.clientY, rect, layout: { ...sender.layout } };
            video.setPointerCapture(event.pointerId);
        };
        video.onpointermove = event => {
            if (!drag || event.pointerId !== drag.id || !drag.rect.width || !drag.rect.height) return;
            changeLayout({
                x: clamp(drag.layout.x + 100 * (event.clientX - drag.x) / drag.rect.width, 0, 100),
                y: clamp(drag.layout.y + 100 * (event.clientY - drag.y) / drag.rect.height, 0, 100)
            });
        };
        video.onlostpointercapture = () => { drag = null; };
        refreshControls();
    }

    function run() {
        disposed = false;
        clearInterval(timer);
        timer = setInterval(() => {
            if (overlay && incoming && Date.now() >= remoteExpiry) closeIncoming();
            void tick();
        }, pollMs);
        void tick();
    }

    window.addEventListener('pagehide', () => {
        disposed = true;
        clearInterval(timer);
        if (overlay) closeIncoming();
        else stop('Захват завершён.');
    });
    window.addEventListener('pageshow', event => { if (event.persisted) run(); });
    run();
})();
