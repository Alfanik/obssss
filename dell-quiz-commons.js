(() => {
    'use strict';

    // Search within known locations so the Russian answers are independent of filenames and captions.
    const places = [
        ['Tokyo', 'Токио', 'Япония'], ['Kyoto', 'Киото', 'Япония'],
        ['Seoul', 'Сеул', 'Южная Корея', 'Республика Корея'],
        ['Taipei', 'Тайбэй', 'Тайвань', '', 'Тайбей'],
        ['Bangkok', 'Бангкок', 'Таиланд', 'Тайланд'],
        ['Hanoi', 'Ханой', 'Вьетнам'], ['Jakarta', 'Джакарта', 'Индонезия'],
        ['Kuala Lumpur', 'Куала-Лумпур', 'Малайзия', '', 'Куала Лумпур'],
        ['Mumbai', 'Мумбаи', 'Индия', '', 'Мумбай|Бомбей'],
        ['Kathmandu', 'Катманду', 'Непал'], ['Tbilisi', 'Тбилиси', 'Грузия'],
        ['Istanbul', 'Стамбул', 'Турция'],
        ['Athens', 'Афины', 'Греция'], ['Lisbon', 'Лиссабон', 'Португалия'],
        ['Porto', 'Порту', 'Португалия'], ['Madrid', 'Мадрид', 'Испания'],
        ['Barcelona', 'Барселона', 'Испания'], ['Paris', 'Париж', 'Франция'],
        ['Lyon', 'Лион', 'Франция'], ['Rome', 'Рим', 'Италия'],
        ['Naples', 'Неаполь', 'Италия'], ['Berlin', 'Берлин', 'Германия'],
        ['Amsterdam', 'Амстердам', 'Нидерланды', 'Голландия'],
        ['Prague', 'Прага', 'Чехия', 'Чешская Республика'],
        ['Warsaw', 'Варшава', 'Польша'], ['Budapest', 'Будапешт', 'Венгрия'],
        ['London', 'Лондон', 'Великобритания', 'Соединённое Королевство'],
        ['Edinburgh', 'Эдинбург', 'Великобритания', 'Соединённое Королевство'],
        ['Dublin', 'Дублин', 'Ирландия'], ['Gothenburg', 'Гётеборг', 'Швеция'],
        ['Oslo', 'Осло', 'Норвегия'], ['Helsinki', 'Хельсинки', 'Финляндия'],
        ['Marrakesh', 'Марракеш', 'Марокко', '', 'Марракэш'],
        ['Tunis', 'Тунис', 'Тунис'], ['Cairo', 'Каир', 'Египет'],
        ['Nairobi', 'Найроби', 'Кения'],
        ['Cape Town', 'Кейптаун', 'ЮАР', 'Южная Африка|Южно-Африканская Республика', 'Кейп Таун|Кейп-Таун'],
        ['Montréal', 'Монреаль', 'Канада'], ['Toronto', 'Торонто', 'Канада'],
        ['San Francisco', 'Сан-Франциско', 'США', 'Соединённые Штаты Америки|Соединённые Штаты', 'Сан Франциско'],
        ['Mexico City', 'Мехико', 'Мексика'], ['Bogotá', 'Богота', 'Колумбия'],
        ['Lima', 'Лима', 'Перу'], ['Buenos Aires', 'Буэнос-Айрес', 'Аргентина', '', 'Буэнос Айрес'],
        ['São Paulo', 'Сан-Паулу', 'Бразилия', '', 'Сан Паулу'],
        ['Rio de Janeiro', 'Рио-де-Жанейро', 'Бразилия', '', 'Рио де Жанейро|Рио'],
        ['Sydney', 'Сидней', 'Австралия'], ['Wellington', 'Веллингтон', 'Новая Зеландия']
    ];

    const endpoint = 'https://commons.wikimedia.org/w/api.php';
    const plain = value => {
        const parsed = new DOMParser().parseFromString(value || '', 'text/html');
        return parsed.body.textContent.replace(/\s+/g, ' ').trim().slice(0, 240);
    };

    function candidate(page, mode, place) {
        const info = page.imageinfo?.[0];
        if (!Number.isSafeInteger(page.pageid) || !info || info.mime !== 'image/jpeg' ||
            !/^https:\/\/upload\.wikimedia\.org\//.test(info.thumburl || '') ||
            !/^[a-z0-9]{20,64}$/.test(info.sha1 || '') || info.width < 680 || info.height < 400 ||
            info.width / info.height < 1.12 || info.width / info.height > 3 ||
            /(?:^|[\s_.-])(map|flag|collage|montage|diagram|aerial|panorama|skyline|portrait|logo|poster|satellite|screenshot)(?=[\s_.-])/i.test(page.title || '')) return null;

        const meta = info.extmetadata || {};
        const license = meta.LicenseShortName?.value ?? '';
        if (!/^(?:CC BY(?:-SA)? [\d.]+(?: [a-z]{2})?|CC0(?: 1\.0)?|Public domain)$/i.test(license)) return null;
        const source = info.descriptionurl;
        if (!/^https:\/\/commons\.wikimedia\.org\/wiki\//.test(source || '')) return null;
        const licenseUrl = meta.LicenseUrl?.value || '';
        if (/^CC BY/i.test(license) && !/^https?:\/\/creativecommons\.org\//i.test(licenseUrl)) return null;
        const author = plain(meta.Artist?.value);
        if (!author) return null;
        const photoId = 'commons-' + page.pageid;
        const [, city, country, countryAliases, cityAliases] = place;
        const answer = mode === 'city' ? city : country;
        return {
            id: mode + '-' + photoId, photoId, photoHash: 'sha1-' + info.sha1,
            answer, placeKey: answer, streetCity: city,
            aliases: ((mode === 'city' ? cityAliases : countryAliases) || '').split('|').filter(Boolean),
            thumbnail: info.thumburl,
            credit: author + ' · ' + plain(meta.ObjectName?.value || (page.title || '').replace(/^File:/, '')) +
                ' · ' + license + ' · размер изменён',
            source, licenseUrl: licenseUrl.replace(/^http:/i, 'https:')
        };
    }

    async function download(thumbnail, signal) {
        const response = await fetch(thumbnail, { signal, credentials: 'omit' });
        if (!response.ok) throw Error('Фото Commons: HTTP ' + response.status);
        const blob = await response.blob();
        if (blob.size > 3_000_000) throw Error('Фото Commons слишком большое');
        const bitmap = await createImageBitmap(blob);
        try {
            const canvas = document.createElement('canvas');
            const scale = Math.min(1, 900 / bitmap.width, 620 / bitmap.height);
            canvas.width = Math.round(bitmap.width * scale);
            canvas.height = Math.round(bitmap.height * scale);
            canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            const image = canvas.toDataURL('image/jpeg', 0.78);
            if (image.length > 420_000) throw Error('Фото Commons слишком большое после обработки');
            return image;
        } finally {
            bitmap.close();
        }
    }

    let retryAfter = 0;
    async function find(mode, state, random = Math.random) {
        const engine = window.DellQuizEngine;
        const offsets = {};
        if (Date.now() < retryAfter) return { offsets, unavailable: true };
        const order = [...places];
        for (let index = order.length - 1; index > 0; index--) {
            const swap = Math.floor(random() * (index + 1));
            [order[index], order[swap]] = [order[swap], order[index]];
        }
        const recent = state.recentPlaces ?? [];
        const answerIndex = mode === 'city' ? 1 : 2;
        const recentlyShown = place => Number(recent.includes(engine.normalize(place[answerIndex])));
        order.sort((a, b) => recentlyShown(a) - recentlyShown(b));
        const signal = AbortSignal.timeout(10_000);
        try {
            for (const place of order.slice(0, 4)) {
                const category = 'Streets in ' + place[0];
                const offset = state.commonsCursor?.[category] || 0;
                const query = new URLSearchParams({
                    action: 'query', format: 'json', formatversion: '2', origin: '*',
                    generator: 'search', gsrnamespace: '6', gsrlimit: '16',
                    gsroffset: String(offset), gsrsearch: 'incategory:"' + category + '" filetype:bitmap',
                    prop: 'imageinfo', iiprop: 'url|sha1|extmetadata|size|mime', iiurlwidth: '960'
                });
                const response = await fetch(endpoint + '?' + query, { signal, credentials: 'omit' });
                if (response.status === 429 || response.status === 503) {
                    const wait = Number(response.headers.get('Retry-After'));
                    retryAfter = Date.now() + Math.max(60, Number.isFinite(wait) ? wait : 0) * 1000;
                    return { offsets, unavailable: true };
                }
                if (!response.ok) throw Error('Поиск Commons: HTTP ' + response.status);
                const data = await response.json();
                if (data.error && offset === 0) throw Error('Поиск Commons недоступен');
                const pages = (data.query?.pages ?? []).sort((a, b) => a.index - b.index);
                const tasks = pages.map((page, index) => ({ task: candidate(page, mode, place), index }))
                    .filter(({ task }) => task && engine.isUnusedPhoto(task, state.usedPhotos));
                for (const { task, index } of tasks) {
                    try {
                        const image = await download(task.thumbnail, signal);
                        delete task.thumbnail;
                        const hasMore = data.continue?.gsroffset || index < pages.length - 1;
                        offsets[category] = hasMore ? offset + index + 1 : 0;
                        return { task, image, offsets };
                    } catch (error) {
                        if (signal.aborted) throw error;
                    }
                }
                offsets[category] = data.continue?.gsroffset || 0;
            }
            return { offsets };
        } catch {
            return { offsets, unavailable: true };
        }
    }

    const api = { find };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else window.DellQuizCommons = api;
})();
