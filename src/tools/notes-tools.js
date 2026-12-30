// File access for agents without a filesystem: each tool touches only the files it names itself.
// - my_notes: the agent's own notes file (read / replace / append), kept across turns and restarts.
// - read_reference: read-only documents the operator put in referenceDir (top-level .md/.txt files,
//   chosen by exact name from the tool's own list; no paths are accepted).
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MAX_NOTES = 8000;
const MAX_REFERENCE = 16000;
const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], details: value });

export function createNotesTools({ file, referenceDir = null }) {
    const readNotes = () => (existsSync(file) ? readFileSync(file, 'utf8') : '');
    const tools = [
        {
            name: 'my_notes',
            label: 'my notes',
            description: `Your private notes file, kept between turns, deaths and restarts (up to ${MAX_NOTES} characters); the end of it is shown to you in every observation as yourNotes, so what you learn and write here stays with you. action=read returns it; write replaces it with text; append adds text as a new line.`,
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['read', 'write', 'append'] },
                    text: { type: 'string', maxLength: MAX_NOTES },
                },
                required: ['action'],
                additionalProperties: false,
            },
            execute: async (_id, args = {}) => {
                if (args.action === 'read') {
                    const notes = readNotes();
                    return result({ notes, chars: notes.length, max: MAX_NOTES });
                }
                if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('write and append need text.');
                const next =
                    args.action === 'append' ? `${readNotes().replace(/\n*$/, '')}\n${args.text}`.trim() : args.text;
                if (next.length > MAX_NOTES)
                    throw new Error(
                        `Notes would be ${next.length} characters; the limit is ${MAX_NOTES}. Read them and write a shorter version.`,
                    );
                mkdirSync(path.dirname(file), { recursive: true });
                writeFileSync(file, next);
                return result({ saved: true, chars: next.length, max: MAX_NOTES });
            },
        },
    ];
    if (referenceDir && existsSync(referenceDir)) {
        const listing = () =>
            readdirSync(referenceDir)
                .filter(n => /^[\w .-]+\.(md|txt)$/i.test(n))
                .filter(n => statSync(path.join(referenceDir, n)).isFile())
                .sort();
        tools.push({
            name: 'read_reference',
            label: 'read reference',
            description:
                'Read-only reference documents the operator provided. Without name, lists them; with name (exactly as listed), returns that document.',
            parameters: {
                type: 'object',
                properties: { name: { type: 'string', maxLength: 120 } },
                additionalProperties: false,
            },
            execute: async (_id, args = {}) => {
                const names = listing();
                if (!args.name)
                    return result({
                        documents: names.map(n => ({ name: n, chars: statSync(path.join(referenceDir, n)).size })),
                    });
                if (!names.includes(args.name))
                    throw new Error(`No document named ${args.name}. Available: ${names.join(', ') || 'none'}.`);
                const text = readFileSync(path.join(referenceDir, args.name), 'utf8');
                return result({
                    name: args.name,
                    text: text.slice(0, MAX_REFERENCE),
                    ...(text.length > MAX_REFERENCE ? { truncated: true, chars: text.length } : {}),
                });
            },
        });
    }
    return tools;
}
