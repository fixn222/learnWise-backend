import path from 'node:path';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;

const startsWith = (...bytes: number[]) => (data: Buffer) => bytes.every((byte, i) => data[i] === byte);
const isZip = startsWith(0x50, 0x4b);
const isText = (data: Buffer) => !data.includes(0);
const isWebp = (data: Buffer) =>
    data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP';

type FileType = { mime: string; matches: (data: Buffer) => boolean; inline?: true };

// Nothing here can run code in a browser. HTML and SVG are left out for that reason.
const FILE_TYPES: Record<string, FileType> = {
    '.pdf': { mime: 'application/pdf', matches: startsWith(0x25, 0x50, 0x44, 0x46), inline: true },
    '.png': { mime: 'image/png', matches: startsWith(0x89, 0x50, 0x4e, 0x47), inline: true },
    '.jpg': { mime: 'image/jpeg', matches: startsWith(0xff, 0xd8, 0xff), inline: true },
    '.jpeg': { mime: 'image/jpeg', matches: startsWith(0xff, 0xd8, 0xff), inline: true },
    '.gif': { mime: 'image/gif', matches: startsWith(0x47, 0x49, 0x46, 0x38), inline: true },
    '.webp': { mime: 'image/webp', matches: isWebp, inline: true },
    '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', matches: isZip },
    '.pptx': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', matches: isZip },
    '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', matches: isZip },
    '.zip': { mime: 'application/zip', matches: isZip },
    '.txt': { mime: 'text/plain; charset=utf-8', matches: isText },
    '.csv': { mime: 'text/csv; charset=utf-8', matches: isText },
};

export const allowedExtensions = Object.keys(FILE_TYPES);

export const fileTypeOf = (name: string): FileType | undefined => FILE_TYPES[path.extname(name).toLowerCase()];

/** Drops folders and control characters from a name chosen by the uploader. */
export const cleanFileName = (name: string): string => {
    const base = name.split(/[/\\]/).at(-1)!.replace(/\p{Cc}/gu, '').trim();
    const extension = path.extname(base);
    return base.slice(0, base.length - extension.length).slice(0, 200) + extension;
};
