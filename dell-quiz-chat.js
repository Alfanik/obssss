(() => {
    'use strict';

    const CHANNEL = 'dell11q';
    const STORAGE = 'dell11q:quiz:twitch';
    const SOCKET = 'wss://eventsub.wss.twitch.tv/ws';
    const redirect = () => location.origin + location.pathname;

    function authorize(clientId) {
        if (!/^[a-z0-9]{10,64}$/i.test(clientId)) throw Error('Укажи Client ID приложения Twitch.');
        const state = crypto.randomUUID();
        const redirectUri = redirect();
        sessionStorage.setItem(STORAGE + ':request', JSON.stringify({ clientId, state, redirectUri }));
        const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri,
            scope: 'user:read:chat', response_type: 'token', force_verify: 'true', state });
        location.assign('https://id.twitch.tv/oauth2/authorize?' + params);
    }

    function receiveAuthorization() {
        const url = new URL(location.href);
        const fragment = new URLSearchParams(url.hash.slice(1));
        const request = JSON.parse(sessionStorage.getItem(STORAGE + ':request') || 'null');
        const queryError = request && url.searchParams.has('error');
        const errorCode = fragment.get('error') || (queryError ? url.searchParams.get('error') : null);
        const hasCallback = fragment.has('access_token') || fragment.has('error') || queryError;
        if (!request && !hasCallback) return false;

        sessionStorage.removeItem(STORAGE + ':request');
        if (hasCallback) {
            url.hash = '';
            if (queryError) {
                for (const key of ['error', 'error_description', 'state']) url.searchParams.delete(key);
            }
            history.replaceState(null, '', url.pathname + url.search);
        }
        if (!hasCallback) {
            throw Error('Пульт не получил ответ от Twitch. Проверь, что в OAuth Redirect URLs указан точный адрес: ' + (request.redirectUri || redirect()));
        }
        if (queryError || fragment.has('error')) {
            if (errorCode === 'access_denied') {
                throw Error('Доступ к чату Twitch отклонён. Подключи Twitch ещё раз и нажми «Авторизовать».');
            }
            const code = /^[a-z_]{1,40}$/.test(errorCode || '') ? ' (' + errorCode + ')' : '';
            throw Error('Twitch не завершил авторизацию' + code + '. Проверь Client ID и OAuth Redirect URLs.');
        }
        const token = fragment.get('access_token');
        if (!request || fragment.get('state') !== request.state || !token) {
            throw Error('Не удалось подтвердить возврат из Twitch. Начни подключение заново в этой вкладке.');
        }
        sessionStorage.setItem(STORAGE, JSON.stringify({ token, clientId: request.clientId }));
        return true;
    }

    async function fetchJson(url, options) {
        const response = await fetch(url, { ...options, signal: AbortSignal.timeout(8_000) });
        if (!response.ok) throw Error('Twitch ответил HTTP ' + response.status);
        if (response.status !== 202 && response.status !== 204) return response.json();
    }

    async function connect(onMessage, onStatus) {
        const credentials = JSON.parse(sessionStorage.getItem(STORAGE) || 'null');
        if (!credentials) return null;
        const { token, clientId } = credentials;
        onStatus('Проверяем авторизацию Twitch…', false);
        const identity = await fetchJson('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: 'OAuth ' + token } });
        if (identity.client_id !== clientId) {
            throw Error('Авторизация Twitch выдана для другого Client ID. Подключи Twitch заново.');
        }
        if (!identity.scopes?.includes('user:read:chat')) {
            throw Error('Разреши чтение чата Twitch при подключении.');
        }
        const headers = { Authorization: 'Bearer ' + token, 'Client-Id': clientId };
        const channel = await fetchJson('https://api.twitch.tv/helix/users?login=' + CHANNEL, { headers });
        const broadcasterId = channel?.data?.[0]?.id;
        if (!broadcasterId) throw Error('Канал dell11q не найден.');

        const ttl = Math.max(0, identity.expires_in * 1000);
        let active, pending;
        let closed = false;
        let retry;
        let delay = 1500;
        let validation;
        const expiry = setTimeout(() => {
            stop();
            onStatus('Вход в Twitch истёк. Подключи чат ещё раз.', false);
        }, ttl);
        const seen = new Set();
        function stop() {
            closed = true;
            clearTimeout(expiry);
            clearTimeout(retry);
            clearInterval(validation);
            active?.close();
            pending?.close();
        }
        validation = setInterval(async () => {
            try { await fetchJson('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: 'OAuth ' + token } }); }
            catch (error) {
                if (!error.message.endsWith('401')) return;
                stop();
                onStatus('Twitch отозвал вход. Подключи чат ещё раз.', false);
            }
        }, 55 * 60_000);
        function reopen() {
            if (closed || retry) return;
            onStatus('Переподключение к чату dell11q…', false);
            retry = setTimeout(() => { retry = null; open(SOCKET, false); }, delay);
            delay = Math.min(delay * 2, 30_000);
        }
        function open(url, migrate) {
            const endpoint = new URL(url);
            if (endpoint.origin !== new URL(SOCKET).origin) return;
            const socket = new WebSocket(endpoint);
            if (migrate) pending = socket;
            else active = socket;
            let timeout;
            let keepalive = 12;
            const arm = () => {
                clearTimeout(timeout);
                timeout = setTimeout(() => socket.close(), (keepalive + 4) * 1000);
            };
            arm();
            socket.addEventListener('close', () => {
                clearTimeout(timeout);
                if (socket === pending) pending = null;
                if (socket === active && !pending) reopen();
                if (socket !== active && active?.readyState === WebSocket.CLOSED) reopen();
            });
            socket.addEventListener('message', async event => {
                if (closed) return;
                let packet;
                try { packet = JSON.parse(event.data); } catch { return; }
                const { metadata, payload } = packet;
                const type = metadata?.message_type;
                arm();
                if (type === 'session_welcome') {
                    keepalive = payload.session.keepalive_timeout_seconds || 12;
                    arm();
                    if (migrate) {
                        const previous = active;
                        active = socket;
                        pending = null;
                        previous?.close();
                    } else {
                        try {
                            await fetchJson('https://api.twitch.tv/helix/eventsub/subscriptions', {
                                method: 'POST',
                                headers: { ...headers, 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    type: 'channel.chat.message', version: '1',
                                    condition: { broadcaster_user_id: broadcasterId, user_id: identity.user_id },
                                    transport: { method: 'websocket', session_id: payload.session.id }
                                })
                            });
                        } catch (error) {
                            stop();
                            onStatus('Подписка на чат dell11q не создана. ' + error.message, false);
                            return;
                        }
                    }
                    delay = 1500;
                    onStatus('Чат dell11q подключён', true);
                    return;
                }
                if (type === 'session_reconnect' && !pending) {
                    open(payload.session.reconnect_url, true);
                    return;
                }
                if (type === 'revocation') {
                    stop();
                    onStatus('Подписка Twitch отключена. Подключи чат ещё раз.', false);
                    return;
                }
                const chat = payload?.event;
                if (type !== 'notification' || metadata.subscription_type !== 'channel.chat.message' ||
                    chat?.broadcaster_user_id !== broadcasterId || seen.has(chat.message_id) ||
                    !/^\d+$/.test(chat.chatter_user_id) || typeof chat.message?.text !== 'string') return;
                seen.add(chat.message_id);
                if (seen.size > 1024) seen.delete(seen.values().next().value);
                onMessage({ text: chat.message.text, id: chat.message_id, userId: chat.chatter_user_id,
                    name: chat.chatter_user_name || chat.chatter_user_login });
            });
        }
        onStatus('Подключаемся к чату dell11q…', false);
        try {
            open(SOCKET, false);
        } catch (error) {
            stop();
            throw error;
        }
        return stop;
    }

    window.DellQuizChat = { authorize, receiveAuthorization, connect };
})();
