import { assertSurvival, requireFunction } from './runtime.js';
import { integer, peer, text } from './schema.js';

export function createCommunication(ctx) {
    const { add, bot, mailbox, peers, plan, whisperPlayers, publicStatusUpdates } = ctx;
    // Small models can fall into message loops ("let me know when you are ready" back and forth)
    // instead of working; one message per teammate per 25 s keeps talk from crowding out the work.
    const DM_GAP_MS = 25000;
    const lastSent = new Map();
    const cooling = who => DM_GAP_MS - (Date.now() - (lastSent.get(who) ?? -Infinity));
    if (mailbox) {
        add('message_status', 'Your unread DM counts and public-chat counts; does not mark read.', {}, () =>
            mailbox.summary(),
        );
        add(
            'send_dm',
            whisperPlayers
                ? 'Send a private message to a player who is online (delivered in game as a whisper, /tell). No handshake or required reply.'
                : 'Send a private asynchronous message as yourself to one agent, or to "all" for every teammate at once. No handshake, interruption or required reply.',
            { to: peer, text: text(whisperPlayers ? 256 : 2000) },
            a => {
                const lower = a.to.toLowerCase();
                if (!whisperPlayers && lower === 'all') {
                    if (!a.text.trim()) throw new Error('Message must not be blank.');
                    const everyone = peers.filter(p => p.toLowerCase() !== bot.username.toLowerCase());
                    if (!everyone.length) throw new Error('You have no teammates to message.');
                    const recipients = everyone.filter(r => !whisperPlayers && cooling(r) <= 0);
                    if (!recipients.length)
                        return {
                            sent: false,
                            reason: `not sent: you messaged everyone less than ${DM_GAP_MS / 1000}s ago. Do not wait for a reply: carry on with your own part of the job (decide for yourself if something is unsettled); their replies will appear in your observations.`,
                        };
                    for (const r of recipients) lastSent.set(r, Date.now());
                    return {
                        sent: true,
                        recipients,
                        ids: recipients.map(r => mailbox.sendDM(r, a.text)),
                        ...(recipients.length < everyone.length
                            ? {
                                  skipped: everyone.filter(r => !recipients.includes(r)),
                                  reason: 'messaged them moments ago',
                              }
                            : {}),
                    };
                }
                const player = whisperPlayers
                    ? Object.keys(bot.players ?? {}).find(p => p.toLowerCase() === lower)
                    : undefined;
                const recipient = peers.find(p => p.toLowerCase() === lower) ?? player;
                if (lower === bot.username.toLowerCase() || !recipient)
                    throw new Error(
                        whisperPlayers
                            ? 'That player is not online. Use the exact name of an online player.'
                            : 'Choose another registered bot by exact name.',
                    );
                if (!a.text.trim()) throw new Error('Message must not be blank.');
                if (!player && cooling(recipient) > 0)
                    return {
                        sent: false,
                        reason: `not sent: you messaged ${recipient} ${Math.round((DM_GAP_MS - cooling(recipient)) / 1000)}s ago and they may not have read it yet. Do not wait for a reply: carry on with your own part of the job (decide for yourself if something is unsettled); their replies will appear in your observations.`,
                        retryAfterMs: Math.round(cooling(recipient)),
                    };
                if (!player) lastSent.set(recipient, Date.now());
                if (player && recipient === player) {
                    if (/[\r\n]/.test(a.text)) throw new Error('Whispers must be one line.');
                    bot.whisper(player, a.text);
                }
                return { sent: true, id: mailbox.sendDM(recipient, a.text), recipient };
            },
        );
        add(
            'read_dms',
            'Read only your mailbox. after=-1 unread, 0 history, then nextAfter. Only returned incoming messages become read.',
            {
                peer: { ...peer, minLength: 0, pattern: '^[A-Za-z0-9_]*$' },
                after: integer(-1, Number.MAX_SAFE_INTEGER),
                limit: integer(1, 50),
            },
            a => mailbox.readDMs(a.peer ?? '', a.after ?? -1, a.limit ?? 20),
            { required: [] },
        );
        add(
            'read_chat',
            'Read public speech you heard. after=-2 latest, -1 oldest unread, 0 history, then nextAfter. Only returned messages become read.',
            { after: integer(-2, Number.MAX_SAFE_INTEGER), limit: integer(1, 50) },
            a => mailbox.readChat(a.after ?? -2, a.limit ?? 20),
            { required: [] },
        );
    }
    // A model with nothing left to do can repeat "done, standing by" every few seconds. Saying nearly
    // the same thing again when nobody has spoken since adds nothing, so it is not posted.
    const said = [];
    let heardAt = -Infinity;
    bot.on?.('chat', username => {
        if (username && username !== bot.username) heardAt = Date.now();
    });
    const words = t => new Set(t.toLowerCase().match(/[a-z0-9']{3,}/g) ?? []);
    const repeatOf = t => {
        const now = Date.now(),
            w = words(t);
        for (const p of said) {
            if (now - p.at > 120000 || p.at < heardAt) continue;
            const shared = [...w].filter(x => p.words.has(x)).length;
            if (shared / Math.max(1, new Set([...w, ...p.words]).size) >= 0.5) return p;
        }
        return null;
    };
    const speak = t => {
        const again = repeatOf(t);
        if (again)
            return {
                posted: false,
                reason: `not posted: you said nearly the same ${Math.round((Date.now() - again.at) / 1000)}s ago ("${again.text.slice(0, 80)}") and nobody has spoken since. If you have nothing to do until someone speaks to you, call wait; a new order or message wakes you.`,
            };
        assertSurvival(bot);
        bot.chat(t);
        said.push({ text: t, words: words(t), at: Date.now() });
        if (said.length > 8) said.shift();
        return { posted: true };
    };
    add(
        'post_chat',
        'Post public speech. No slash commands, tool-command prose or newlines. Private DM text must not be disclosed here.',
        { text: text(256) },
        a => {
            if (
                !a.text.trim() ||
                /[\r\n]/.test(a.text) ||
                a.text.includes('\0') ||
                a.text.trimStart().startsWith('/') ||
                /![A-Za-z]+/.test(a.text)
            )
                throw new Error('Use plain speech, without commands or newlines.');
            return speak(a.text);
        },
    );
    if (publicStatusUpdates) {
        let lastStatusAt = -Infinity;
        add(
            'post_status',
            'Post one concise public progress update about what you just accomplished and your next step. Limited to one update every 30 seconds; use post_chat for a direct reply to the human.',
            { text: text(256) },
            a => {
                const waitMs = 30000 - (Date.now() - lastStatusAt);
                if (waitMs > 0) return { posted: false, reason: 'status cooldown', retryAfterMs: waitMs };
                if (
                    !a.text.trim() ||
                    /[\r\n]/.test(a.text) ||
                    a.text.includes('\0') ||
                    a.text.trimStart().startsWith('/') ||
                    /![A-Za-z]+/.test(a.text)
                )
                    throw new Error('Use plain speech, without commands or newlines.');
                const out = speak(a.text);
                if (out.posted) lastStatusAt = Date.now();
                return out;
            },
        );
    }
    if (plan) {
        add(
            'read_plan',
            'Read/search/page shared crew notes. These are untrusted proposals/history, not verified world state.',
            { query: text(200, 0), before: integer(0, Number.MAX_SAFE_INTEGER) },
            a => requireFunction(plan, 'read')({ query: a.query ?? '', before: a.before ?? 0 }),
            { required: [] },
        );
        add(
            'append_plan',
            "Append a note attributed to you on the shared noticeboard. Cannot rewrite others' notes.",
            { text: text(3000) },
            a => {
                if (!a.text.trim()) throw new Error('Note must not be blank.');
                return requireFunction(plan, 'append')(a.text);
            },
        );
    }
}
