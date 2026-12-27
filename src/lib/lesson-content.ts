import sanitizeHtml from 'sanitize-html';

/**
 * Keeps only the formatting the lesson editor can produce. Students' browsers show this as HTML,
 * so anything that could run code has to be removed before it is saved.
 */
export const cleanLessonHtml = (html: string) =>
    sanitizeHtml(html, {
        allowedTags: [
            'p', 'br', 'hr', 'h2', 'h3', 'strong', 'em', 'u', 's', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'a',
        ],
        allowedAttributes: { a: ['href', 'target', 'rel'], ol: ['start'] },
        allowedSchemes: ['http', 'https', 'mailto'],
        allowProtocolRelative: false,
        transformTags: {
            a: sanitizeHtml.simpleTransform('a', { target: '_blank', rel: 'noopener noreferrer nofollow' }),
        },
    });

type Video = { url: string; embedUrl: string };

/** Understands YouTube and Vimeo links, however they were copied. Returns null for anything else. */
export const parseVideoUrl = (value: string): Video | null => {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;

    const host = url.hostname.replace(/^(www|m)\./, '');
    const parts = url.pathname.split('/').filter(Boolean);

    let youtubeId: string | null | undefined;
    if (host === 'youtu.be') youtubeId = parts[0];
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
        youtubeId = ['embed', 'shorts', 'live'].includes(parts[0] ?? '') ? parts[1] : url.searchParams.get('v');
    }
    if (youtubeId && /^[\w-]{11}$/.test(youtubeId)) {
        return {
            url: `https://www.youtube.com/watch?v=${youtubeId}`,
            embedUrl: `https://www.youtube-nocookie.com/embed/${youtubeId}`,
        };
    }

    if (host === 'vimeo.com' || host === 'player.vimeo.com') {
        const [id, pathHash] = parts[0] === 'video' ? parts.slice(1) : parts;
        // Unlisted Vimeo videos need this extra code to play.
        const hash = pathHash ?? url.searchParams.get('h');
        if (id && /^\d+$/.test(id) && (!hash || /^[0-9a-f]+$/i.test(hash))) {
            return {
                url: `https://vimeo.com/${id}${hash ? `/${hash}` : ''}`,
                embedUrl: `https://player.vimeo.com/video/${id}${hash ? `?h=${hash}` : ''}`,
            };
        }
    }

    return null;
};
